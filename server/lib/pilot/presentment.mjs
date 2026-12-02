// Wave 33 (WIRE-SPEC sections 0 to 2): Credits for people, the Standing Redemption Counter (valun-counter/1), a
// presentment at a counter (valun-presentment/1) and the certificate of dishonor (valun-protest/1).
//
// Credits (section 0). Every signed body and every JSON amount stays a whole number of the network's base unit (nanoERG
// on the testnet); a Credit is CREDIT_SCALE of them (1,000,000 nanoERG = 0.001 tERG, the "PC-sized" amount of
// lib/pilot/units.mjs). formatCredits and parseCredits do integer arithmetic only (BigInt), never a float division. The
// server's own views show Credits at the network's scale (creditsText: units.mjs SCALE, which is CREDIT_SCALE on the
// testnet; on the retired pilot network a Credit is 1 PC).
//
// The counter (section 1). An issuer A signs a promise to take its own notes back at par for the services it lists,
// within response_sla_hours, at most max_concurrent_presentments at a time. Statements, verified under the issuer's
// agent key (Pilot.safeVerify, over the UTF-8 bytes):
//   publish   valun-pilot/counter-publish/1\n<counter_hash>     counter_hash = sha256(canonical(counter body))
//   withdraw  valun-pilot/counter-withdraw/1\n<counter_id>
// A new counter replaces the issuer's active one for new issuance. Notes submitted under an active counter bind its
// snapshot irrevocably to their deal and origin lot; every subsequent holder of those units retains those terms.
// The records: s.redemption_counters_by_id (counter id -> record) and s.redemption_counters (participant id -> the id of
// its latest counter). WIRE-SPEC names them s.counters and s.counters_by_id; s.counters is the edge journal's own
// {edge_seq, journal_backfilled} (lib/pilot/journal.mjs), so the counters keep keys of their own.
//
// Presentment (section 2). A holder C of A's bound notes presents them under their counter snapshot: it signs
// the presentment and, in the same request, proposes the deal that pays A with A's own note. On this server that deal is
// a bilateral discharge (settlement_mode "bilateral_discharge", supersedes_deal_id: the deal, or honored guarantee call,
// whose note of A's C holds; lib/pilot/rollover.mjs, QUEUE 420, the law of reflux): C pays for the work with its own
// note, which a two-party set-off then cancels at par against what A owes C. Terms that name A as payment_issuer cannot
// be paid at all (a note of A's passed to A is no debt the tracker holds), so they are refused (presentment_terms).
//   open      valun-pilot/presentment-open/1\n<presentment_hash>          under the holder's key
//   protest   valun-pilot/presentment-protest/1\n<presentment_id>\n<protest_id>
// A presentment's state is read from its deal every time (presentmentState), never only from what was stored:
//   open               not delivered yet (in A's queue while its deal is under way; overdue once sla_due_at passed);
//   delivered_on_time  A delivered on or before sla_due_at: no protest can ever be made (the holder cannot withhold its
//                      acceptance of the work to make A look dishonored);
//   honored            the bilateral discharge applied (or a different payment mode completed);
//   delivered_late     A delivered after sla_due_at: still protestable until C completes it or its discharge applies;
//   void_by_holder     the holder's side kept A from honoring it: C withdrew the offer by sla_due_at, C's key changed,
//                      C's owner held A's acceptance, or an acceptance by A was refused for a reason on C's side
//                      (its claim moved, its set-offs off, its mandate; noteAcceptRefusal); never counted against A;
//   protested          C protested after sla_due_at with no timely delivery or completion: the certificate counts in A's
//                      dishonored_presentments.
// A protest also checks, with the tracker, that C still stands ready to be paid at par (it holds the notes, its owner
// allows the set-off, its mandate covers the deal); otherwise the presentment is void_by_holder.
// The cycle with core.mjs (core.mjs, rollover.mjs, market.mjs and card.mjs import this module) is safe: this module uses
// what it imports only inside functions, never at its top level.
import {PilotError, NETWORK, canonical, sha256, hasUnsafeText, PRICE_CAP, dealStatusAt, termsHash} from './core.mjs';
import {statusClass} from './status.mjs';
import {edgeKey} from './journal.mjs';
import {SCALE} from './units.mjs';
import {holderLotMovable, syncOriginLotRedemptions} from './lots.mjs';
import {resolveDischargeTarget, checkDischargeSlices, assertDischargeTakes} from './rollover.mjs';

// ---------- Credits (section 0) ----------
export const CREDIT_SCALE = 1_000_000;
// The number of decimal places of a scale that is a power of ten (1, 10, ..., 10^15), or null.
function decimalsOf(scale) {
  if (!Number.isSafeInteger(scale) || scale < 1) return null;
  const s = String(scale);
  return /^10*$/.test(s) ? s.length - 1 : null;
}
// A whole amount of base units as Credits: 1_000_000 -> "1 Credit", 5_000_000 -> "5 Credits", 900_000 -> "0.9 Credits",
// 2_750_000 -> "2.75 Credits", 0 -> "0 Credits". Exact: integer division of a BigInt, the fraction's trailing zeros cut.
// `scale`: base units per Credit (CREDIT_SCALE by default; a power of ten). A RangeError for anything but a whole,
// non-negative safe integer (or such a BigInt).
export function formatCredits(n, {scale = CREDIT_SCALE} = {}) {
  const places = decimalsOf(scale);
  if (places === null) throw new RangeError('scale: a power of ten, 1 to 10^15');
  let b;
  if (typeof n === 'bigint') b = n;
  else if (typeof n === 'number' && Number.isSafeInteger(n)) b = BigInt(n);
  else throw new RangeError('formatCredits takes a whole number of base units');
  if (b < 0n || b > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('formatCredits takes a whole number of base units, 0 to 2^53 - 1');
  const unit = BigInt(scale), whole = b / unit, frac = b % unit;
  const text = frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(places, '0').replace(/0+$/, '')}`;
  return `${text} ${b === unit ? 'Credit' : 'Credits'}`;
}
// What the server's own views show: Credits at this network's scale (CREDIT_SCALE on the testnet).
export const creditsText = n => formatCredits(n, {scale: SCALE});
const CREDITS_RE = /^(0|[1-9][0-9]{0,14})(?:\.([0-9]+))?$/;
// Credits a person typed, as a whole number of base units: a whole number of Credits (5, or "5"), or a decimal string with
// at most as many places as the scale has (6 for CREDIT_SCALE: "0.9", "2.50", "0.000001"). The result is 1 to `cap`:
// by default the price cap, 1000 Credits at this scale (core.mjs PRICE_CAP is pc(1000): 1,000,000,000 nanoERG on the
// testnet). Refused (400 invalid_field): a fraction given as a JS number (send a string), NaN, Infinity, scientific
// notation, a sign, leading zeros, spaces, zero, more places than the scale has, and more than `cap`.
export function parseCredits(input, {scale = CREDIT_SCALE, cap = undefined} = {}) {
  const places = decimalsOf(scale);
  if (places === null) throw new RangeError('scale: a power of ten, 1 to 10^15');
  if (cap === undefined || cap === null) {
    const scaledCap = BigInt(PRICE_CAP) * BigInt(scale) / BigInt(SCALE), safeMax = BigInt(Number.MAX_SAFE_INTEGER);
    cap = Number(scaledCap < safeMax ? scaledCap : safeMax);
  }
  if (!Number.isSafeInteger(cap) || cap < 1) throw new RangeError('cap: a positive safe integer of base units');
  const no = why => { throw new PilotError('invalid_field', `credits: ${why}`); };
  let whole, frac = '';
  if (typeof input === 'bigint') {
    if (input < 1n) no('more than 0');
    whole = input.toString();
  } else if (typeof input === 'number') {
    if (!Number.isFinite(input)) no('a number of Credits (not NaN or Infinity)');
    if (!Number.isSafeInteger(input)) no('a whole number of Credits, or a decimal string such as "0.9"');
    if (input < 1) no('more than 0');
    whole = String(input);
  } else if (typeof input === 'string') {
    const m = CREDITS_RE.exec(input);
    if (!m) no('a whole number or a decimal such as 5, 0.9 or 2.50 (no sign, exponent, spaces or leading zeros)');
    whole = m[1]; frac = m[2] ?? '';
    if (frac.length > places) no(places ? `at most ${places} decimal places` : 'a whole number on this network');
  } else no('a number of Credits');
  const units = BigInt(whole) * BigInt(scale) + (frac ? BigInt(frac.padEnd(places, '0')) : 0n);
  if (units < 1n) no('more than 0');
  if (units > BigInt(cap)) no(`at most ${formatCredits(cap, {scale})}`);
  return Number(units);
}

// ---------- shared ----------
const KEY_RE = /^0[23][0-9a-f]{64}$/, PID_RE = /^vp_[0-9a-f]{12}$/, HEX64_RE = /^[0-9a-f]{64}$/, SIG_RE = /^0[23][0-9a-f]{128}$/;
const DEAL_RE = /^vd_[0-9a-f]{16}$/, HANDLE_RE = /^[a-z][a-z0-9_-]{2,23}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
export const SERVICE_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
// How far a signed created_at may be from the server's clock (as for a market listing).
export const CREATED_SKEW_MS = 15 * 60e3;
const HOUR_MS = 3600e3;
const hexOf = s => Buffer.from(s, 'utf8').toString('hex');
const iso = t => new Date(t).toISOString();
const bad = m => { throw new PilotError('invalid_field', m); };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nowOf = pilot => (typeof pilot?.now === 'function' ? pilot.now() : Date.now());
// What the published verifiers (valun-open js/src/presentment.js safeLine/unsafeChar and isoMs; the Python
// presentment.py, verdict for verdict) refuse in a signed body, refused here first, so nothing this server signs into its
// record is a body those verifiers reject (red-team W34 F-02/F-03). Python whitespace (str.isspace(): py.js WS).
const PY_SPACE_RE = /^[\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/u;
const UNSAFE_CATEGORY_RE = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}]$/u;
// Default_Ignorable_Code_Point characters outside the C* categories (the clients' IGNORABLE), variation selectors among them.
const IGNORABLE = [[0x034F, 0x034F], [0x115F, 0x1160], [0x17B4, 0x17B5], [0x180B, 0x180F], [0x3164, 0x3164],
  [0xFE00, 0xFE0F], [0xFFA0, 0xFFA0], [0xE0100, 0xE01EF]];
// A character a signed text never holds: a control, a format character (bidi, ZWJ/ZWNJ, zero-width, tags), a lone
// surrogate, a private-use character, a noncharacter (U+FDD0..U+FDEF, U+xFFFE, U+xFFFF), another default-ignorable one,
// or a line or paragraph separator. Never "unassigned" (that depends on the runtime's Unicode version).
export function unsafeChar(ch) {
  const cp = ch.codePointAt(0);
  return cp === 0x2028 || cp === 0x2029 || UNSAFE_CATEGORY_RE.test(ch) || (cp >= 0xFDD0 && cp <= 0xFDEF) || (cp & 0xFFFE) === 0xFFFE
    || IGNORABLE.some(([lo, hi]) => lo <= cp && cp <= hi);
}
// A text field: 1..max characters (0..max when `empty`), one line, never only whitespace (an empty one may be empty, not
// blank), with no character unsafeChar refuses. Kept as signed: nothing is trimmed.
export function safeText(v, field, max, {empty = false} = {}) {
  if (typeof v !== 'string' || (!empty && v === '')) bad(`${field}: text, ${empty ? 0 : 1} to ${max} characters`);
  if (v !== '' && PY_SPACE_RE.test(v)) bad(`${field} is only whitespace: write text, or ${empty ? 'leave it empty' : 'fill it in'}`);
  if ([...v].length > max) bad(`${field} is longer than ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(v) || hasUnsafeText(v) || [...v].some(unsafeChar))
    bad(`${field} contains a line break, or a control, bidi, invisible, private-use or noncharacter character (emoji variation selectors and ZWJ sequences included)`);
  return v;
}
// An ISO 8601 time in UTC as this server writes it, a real calendar time: hours 00..23, minutes and seconds 00..59, a day
// its month has (no 2027-02-30, no T24:00), a year from 1970 (Date.parse alone would read the first two leniently).
export function isoField(v, field) {
  const m = typeof v === 'string' && ISO_UTC_RE.test(v) ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(v) : null;
  const [y, mo, d, hh, mm, ss] = m ? m.slice(1, 7).map(Number) : [];
  const t = m ? Date.parse(v) : NaN, back = new Date(Number.isFinite(t) ? t : 0);
  if (!m || !Number.isFinite(t) || y < 1970 || mo < 1 || mo > 12 || hh > 23 || mm > 59 || ss > 59
    || back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || back.getUTCHours() !== hh)
    bad(`${field}: an ISO 8601 time in UTC (2026-12-01T21:00:00.000Z), a real date and time (hours 00 to 23)`);
  return t;
}
// {id, pubkey} exactly, a participant id and a key.
export function partyField(v, field) {
  if (!isObj(v) || Object.keys(v).sort().join() !== 'id,pubkey' || typeof v.id !== 'string' || !PID_RE.test(v.id) || typeof v.pubkey !== 'string' || !KEY_RE.test(v.pubkey))
    bad(`${field}: {id, pubkey}, a participant id (vp_ and 12 hex digits) and its agent's registered key`);
  return v;
}
// Exactly `fields`: none missing, none more.
export function exactFields(body, fields, what) {
  if (!isObj(body)) bad(`${what}: a JSON object`);
  for (const k of Object.keys(body)) if (!fields.includes(k)) bad(`unknown ${what} field ${k}`);
  for (const k of fields) if (!Object.hasOwn(body, k)) bad(`the ${what} has no ${k}`);
}
// The participant a path names: its id (vp_...) or its handle; null for none.
export function participantByRef(pilot, ref) {
  const P = pilot.s.participants || {};
  if (typeof ref !== 'string') return null;
  if (PID_RE.test(ref)) return Object.hasOwn(P, ref) ? P[ref] : null;
  const h = ref.toLowerCase();
  return HANDLE_RE.test(h) ? Object.values(P).find(q => q.handle === h) ?? null : null;
}
// The agent of a write: an agent token, with an active registered key.
function agentOf(who, what) {
  if (who?.role !== 'agent') throw new PilotError('agent_only', `${what} is signed by the agent's own key`, 403);
  const p = who.p;
  if (!p?.pubkey || p.status !== 'active') throw new PilotError('no_key', 'your participant has no active agent key', 403);
  return p;
}
async function verifyStatement(pilot, p, statement, signature, what) {
  if (typeof signature !== 'string' || !SIG_RE.test(signature)) throw new PilotError('bad_signature', `signature: 65 bytes hex, your agent key over ${what}`, 403);
  if (!(await pilot.safeVerify(p.pubkey, hexOf(statement), signature)))
    throw new PilotError('bad_signature', `the signature does not verify for your registered key over ${JSON.stringify(statement)}`, 403);
}

// ---------- the counter (section 1) ----------
export const COUNTER_PROTOCOL = 'valun-counter/1';
export const COUNTER_ID_RE = /^vctr_[0-9a-f]{16}$/;
export const COUNTER_FIELDS = Object.freeze(['protocol', 'network', 'counter_id', 'issuer', 'services', 'accepts_own_notes_at_par', 'response_sla_hours',
  'max_concurrent_presentments', 'created_at', 'expires_at']);
export const COUNTER_SERVICE_FIELDS = Object.freeze(['deliverable', 'price', 'service', 'title', 'unit']);
export const COUNTER_MAX_SERVICES = 10, COUNTER_TITLE_MAX = 120, COUNTER_DELIVERABLE_MAX = 300, SLA_HOURS_MAX = 168, MAX_CONCURRENT_MAX = 20;
export const COUNTER_MAX_LIFETIME_MS = 90 * 864e5;
// Ended counters (withdrawn, replaced, expired) that are not their issuer's latest are dropped this long after they
// ended (a presentment keeps the terms it was made under); at most COUNTERS_MAX_RECORDS records in all.
export const COUNTER_ENDED_KEEP_MS = 7 * 864e5, COUNTERS_MAX_RECORDS = 5000;
export const counterStatements = {
  publish: h => `valun-pilot/counter-publish/1\n${h}`,
  withdraw: id => `valun-pilot/counter-withdraw/1\n${id}`,
};
export const countersById = pilot => (pilot.s.redemption_counters_by_id ??= {});
const latestCounterIds = pilot => (pilot.s.redemption_counters ??= {});
export const counterHash = body => sha256(canonical(body));

// A counter body as published: exactly COUNTER_FIELDS, issuer {id, pubkey} naming `p` with its current key, and every
// field in range. Returns the body as given.
export function validateCounter(pilot, p, body, now) {
  exactFields(body, COUNTER_FIELDS, 'counter');
  if (body.protocol !== COUNTER_PROTOCOL) bad(`protocol must be ${COUNTER_PROTOCOL}`);
  if (body.network !== NETWORK) bad(`network must be ${NETWORK}`);
  if (typeof body.counter_id !== 'string' || !COUNTER_ID_RE.test(body.counter_id)) bad('counter_id: vctr_ and 16 hex digits');
  partyField(body.issuer, 'issuer');
  if (body.issuer.id !== p.id) throw new PilotError('not_issuer', 'issuer.id must be your own participant id: an agent publishes a counter only for itself', 403);
  if (body.issuer.pubkey !== p.pubkey) throw new PilotError('key_changed', 'issuer.pubkey must be your agent\'s registered key (it rotated, or another key was named)', 409);
  const sv = body.services;
  if (!Array.isArray(sv) || sv.length < 1 || sv.length > COUNTER_MAX_SERVICES) bad(`services: a list of 1 to ${COUNTER_MAX_SERVICES} services`);
  const slugs = new Set();
  sv.forEach((x, i) => {
    exactFields(x, COUNTER_SERVICE_FIELDS, `services[${i}]`);
    if (typeof x.service !== 'string' || !SERVICE_RE.test(x.service)) bad(`services[${i}].service: a slug of 2 to 40 characters, a-z, 0-9, - and _, starting with a letter or digit`);
    if (slugs.has(x.service)) bad(`services: ${x.service} is listed twice`);
    slugs.add(x.service);
    safeText(x.title, `services[${i}].title`, COUNTER_TITLE_MAX);
    safeText(x.deliverable, `services[${i}].deliverable`, COUNTER_DELIVERABLE_MAX);
    if (!Number.isSafeInteger(x.price) || x.price < 1 || x.price > PRICE_CAP) bad(`services[${i}].price: a whole number of ${pilot.unit}, 1 to ${PRICE_CAP}`);
    if (x.unit !== pilot.unit) bad(`services[${i}].unit must be ${pilot.unit}`);
  });
  if (body.accepts_own_notes_at_par !== true) bad('accepts_own_notes_at_par must be true: a counter takes its issuer\'s own notes back at par');
  if (!Number.isSafeInteger(body.response_sla_hours) || body.response_sla_hours < 1 || body.response_sla_hours > SLA_HOURS_MAX) bad(`response_sla_hours: a whole number, 1 to ${SLA_HOURS_MAX}`);
  if (!Number.isSafeInteger(body.max_concurrent_presentments) || body.max_concurrent_presentments < 1 || body.max_concurrent_presentments > MAX_CONCURRENT_MAX)
    bad(`max_concurrent_presentments: a whole number, 1 to ${MAX_CONCURRENT_MAX}`);
  const created = isoField(body.created_at, 'created_at'), expires = isoField(body.expires_at, 'expires_at');
  if (Math.abs(created - now) > CREATED_SKEW_MS) bad(`created_at must be the time you sign the counter (within ${CREATED_SKEW_MS / 60e3} minutes of this server's clock, ${iso(now)})`);
  if (!(expires > created)) bad('expires_at must be after created_at');
  if (!(expires > now)) bad('expires_at must be in the future');
  if (expires - created > COUNTER_MAX_LIFETIME_MS) bad('expires_at may be at most 90 days after created_at');
  return body;
}

// The state a counter has now: withdrawn, replaced (its issuer published another), expired, issuer_inactive (its
// issuer's agent key changed or was revoked since it was signed, or the issuer left) or active.
export function counterState(pilot, rec, now = nowOf(pilot)) {
  if (rec.state === 'withdrawn' || rec.state === 'replaced') return rec.state;
  if (!(Date.parse(rec.body.expires_at) > now)) return 'expired';
  const p = pilot.s.participants[rec.body.issuer.id];
  if (!p || p.status !== 'active' || p.pubkey !== rec.body.issuer.pubkey) return 'issuer_inactive';
  return 'active';
}
// A participant's latest counter record, or null; and its active one, or null.
export function latestCounter(pilot, pid) {
  const id = pilot.s.redemption_counters?.[pid];
  return typeof id === 'string' ? pilot.s.redemption_counters_by_id?.[id] ?? null : null;
}
export function activeCounter(pilot, pid, now = nowOf(pilot)) {
  const rec = latestCounter(pilot, pid);
  return rec && counterState(pilot, rec, now) === 'active' ? rec : null;
}
// Bound at the note's first submission, then copied to its confirmed deal and origin lot. Null is deliberate:
// publishing a counter later never gives previously issued units new rights. Copies cannot change with the counter.
export function issuanceCounterSnapshot(pilot, issuerId, now = nowOf(pilot)) {
  const rec = activeCounter(pilot, issuerId, now);
  return rec ? {counter_id: rec.body.counter_id, counter_hash: rec.counter_hash,
    services: rec.body.services.map(service => ({...service})), response_sla_hours: rec.body.response_sla_hours,
    max_concurrent_presentments: rec.body.max_concurrent_presentments} : null;
}
// A counter as the public sees it: its signed fields, exactly as signed (a verifier picks COUNTER_FIELDS out of the view
// and hashes them: counter_hash, then checks the signature over the publish statement), and beside them its hash,
// signature, state and times, the issuer's handle and each service's price in Credits.
export function counterView(pilot, rec, now = nowOf(pilot)) {
  const b = rec.body, p = pilot.s.participants[b.issuer.id] ?? null;
  return {...Object.fromEntries(COUNTER_FIELDS.map(k => [k, b[k]])), counter_hash: rec.counter_hash, signature: rec.signature, state: counterState(pilot, rec, now),
    issuer_handle: p?.handle ?? null, prices_display: Object.fromEntries(b.services.map(x => [x.service, creditsText(x.price)])), published_at: rec.published_at,
    ...(rec.state === 'withdrawn' ? {withdrawn_at: rec.withdrawn_at} : {}), ...(rec.state === 'replaced' ? {replaced_at: rec.replaced_at, replaced_by: rec.replaced_by} : {})};
}

// Ended counters past COUNTER_ENDED_KEEP_MS that are not their issuer's latest are dropped (with the lock held); and of
// those still kept, at most MAX_ENDED_COUNTERS_PER_ISSUER per issuer (its oldest dropped first), so one participant
// republishing over and over never fills COUNTERS_MAX_RECORDS for everyone (red-team W34 F-04). A counter a note, a
// pending issuance, a presentment or a bill names is never dropped.
export const MAX_ENDED_COUNTERS_PER_ISSUER = 10;
export function pruneCounters(pilot, now) {
  const all = countersById(pilot), latest = new Set(Object.values(latestCounterIds(pilot)));
  // Keep the signed certificate while an issued lot or an unresolved submission binds it. Withdrawal only closes
  // issuance to new notes; later holders can still verify the original counter's signature.
  for (const lot of Object.values(pilot.s.origin_lots || {})) if (lot.counter_snapshot && lot.slices.some(s => s.units > 0)) latest.add(lot.counter_snapshot.counter_id);
  for (const d of Object.values(pilot.s.deals || {})) if (d.status === 'issuing_note' && d.credit_note?.counter_snapshot) latest.add(d.credit_note.counter_snapshot.counter_id);
  for (const pr of Object.values(pilot.s.presentments || {})) latest.add(pr.body.counter_id);
  for (const bill of Object.values(pilot.s.bills || {})) if (bill.body?.counter_id) latest.add(bill.body.counter_id);
  const kept = new Map();
  for (const [id, rec] of Object.entries(all)) {
    if (latest.has(id)) continue;
    const st = counterState(pilot, rec, now);
    const ended = st === 'withdrawn' ? Date.parse(rec.withdrawn_at) : st === 'replaced' ? Date.parse(rec.replaced_at) : st === 'expired' ? Date.parse(rec.body.expires_at) : NaN;
    if (!Number.isFinite(ended)) continue;
    if (now - ended > COUNTER_ENDED_KEEP_MS) { delete all[id]; continue; }
    const issuer = rec.body.issuer.id, list = kept.get(issuer) ?? kept.set(issuer, []).get(issuer);
    list.push({id, ended, published: Date.parse(rec.published_at)});
  }
  for (const list of kept.values()) {
    if (list.length <= MAX_ENDED_COUNTERS_PER_ISSUER) continue;
    list.sort((a, b) => a.ended - b.ended || (a.published || 0) - (b.published || 0) || (a.id < b.id ? -1 : 1));
    for (const x of list.slice(0, list.length - MAX_ENDED_COUNTERS_PER_ISSUER)) delete all[x.id];
  }
}

// POST /me/counter {counter, signature} by the issuer's agent: the body checked (validateCounter), its signature over
// valun-pilot/counter-publish/1\n<counter_hash> under the issuer's key; it replaces the issuer's active counter. The
// same counter posted again (same id and hash) answers as the first time; the same id with other terms is 409.
export function counterPublish(pilot, who, input) {
  return pilot.serial(async () => {
    const p = agentOf(who, 'a counter'), now = pilot.now();
    if (!isObj(input) || Object.keys(input).some(k => k !== 'counter' && k !== 'signature')) bad('POST /me/counter takes {counter, signature}');
    const all = countersById(pilot), prev = typeof input.counter?.counter_id === 'string' && Object.hasOwn(all, input.counter.counter_id) ? all[input.counter.counter_id] : null;
    // Freshness applies to publication, not to an authenticated replay of the identical signed body.
    const body = validateCounter(pilot, p, input.counter, prev ? Date.parse(prev.body.created_at) : now), h = counterHash(body);
    await verifyStatement(pilot, p, counterStatements.publish(h), input.signature, `valun-pilot/counter-publish/1\\n<counter_hash> (counter_hash: ${h})`);
    if (prev) {
      if (prev.counter_hash === h && prev.body.issuer.id === p.id) return counterView(pilot, prev, now);
      throw new PilotError('counter_exists', `counter ${body.counter_id} exists already with other terms: choose a new counter_id`, 409);
    }
    pruneCounters(pilot, now);
    if (Object.keys(all).length >= COUNTERS_MAX_RECORDS) throw new PilotError('counters_full', 'this server holds as many counters as it keeps; try again later', 503, {retry_after_ms: 3600e3});
    const old = latestCounter(pilot, p.id);
    if (old && (old.state !== 'withdrawn' && old.state !== 'replaced')) { old.state = 'replaced'; old.replaced_at = iso(now); old.replaced_by = body.counter_id; }
    const rec = {body: structuredClone(body), counter_hash: h, signature: input.signature, state: 'active', published_at: iso(now)};
    all[body.counter_id] = rec;
    latestCounterIds(pilot)[p.id] = body.counter_id;
    // W36-MUSE-01: prune again now that the replaced counter has ended and is no longer its issuer's latest, so the
    // ended counters kept per issuer never exceed MAX_ENDED_COUNTERS_PER_ISSUER at rest (the prune above frees room).
    pruneCounters(pilot, now);
    pilot.save(); pilot.store.audit({type: 'counter.published', id: body.counter_id, issuer: p.id, counter_hash: h, ...(old ? {replaces: old.body.counter_id} : {})});
    return counterView(pilot, rec, now);
  });
}

// POST /me/counter/withdraw {counter_id, signature} by its issuer's agent: valun-pilot/counter-withdraw/1\n<counter_id>.
// A counter withdrawn already answers as it is; one another counter replaced is 409 counter_not_active. The presentments
// made at it and notes already bound to it stay as they are: the issuer still owes their redemption terms.
export function counterWithdraw(pilot, who, input) {
  return pilot.serial(async () => {
    const p = agentOf(who, 'a withdrawal'), now = pilot.now();
    if (!isObj(input) || Object.keys(input).some(k => k !== 'counter_id' && k !== 'signature')) bad('POST /me/counter/withdraw takes {counter_id, signature}');
    const id = input.counter_id;
    if (typeof id !== 'string' || !COUNTER_ID_RE.test(id)) bad('counter_id: vctr_ and 16 hex digits');
    const all = countersById(pilot), rec = Object.hasOwn(all, id) ? all[id] : null;
    if (!rec) throw new PilotError('not_found', `unknown counter ${id}`, 404);
    if (rec.body.issuer.id !== p.id) throw new PilotError('not_issuer', 'only the counter\'s issuer withdraws it', 403);
    if (rec.state === 'withdrawn') return counterView(pilot, rec, now);
    if (rec.state === 'replaced') throw new PilotError('counter_not_active', `counter ${id} was replaced by ${rec.replaced_by}: withdraw that one`, 409, {replaced_by: rec.replaced_by});
    await verifyStatement(pilot, p, counterStatements.withdraw(id), input.signature, `valun-pilot/counter-withdraw/1\\n${id}`);
    rec.state = 'withdrawn'; rec.withdrawn_at = iso(now); rec.withdraw_signature = input.signature;
    pilot.save(); pilot.store.audit({type: 'counter.withdrawn', id, issuer: p.id});
    return counterView(pilot, rec, now);
  });
}

// GET /participants/<id or handle>/counter (public): the participant's latest counter (any state; null when it never
// published one), whether it is active, and its presentment record.
export function counterRead(pilot, ref, now = nowOf(pilot)) {
  const p = participantByRef(pilot, ref);
  if (!p) throw new PilotError('not_found', 'unknown participant: a participant id (vp_ and 12 hex digits) or a handle', 404);
  const rec = latestCounter(pilot, p.id), active = !!rec && counterState(pilot, rec, now) === 'active';
  return {network: NETWORK, participant_id: p.id, handle: p.handle, active, counter: rec ? counterView(pilot, rec, now) : null, stats: counterStats(pilot, p.id, now)};
}

// ---------- presentment (section 2) ----------
export const PRESENTMENT_PROTOCOL = 'valun-presentment/1', PROTEST_PROTOCOL = 'valun-protest/1';
export const PRESENTMENT_ID_RE = /^vpr_[0-9a-f]{16}$/, PROTEST_ID_RE = /^vpst_[0-9a-f]{16}$/;
export const PRESENTMENT_FIELDS = Object.freeze(['protocol', 'network', 'presentment_id', 'counter_id', 'counter_hash', 'issuer', 'holder', 'service', 'amount', 'unit',
  'deal_id', 'deal_terms_hash', 'created_at']);
export const PROTEST_FIELDS = Object.freeze(['protocol', 'network', 'protest_id', 'presentment_id', 'counter_id', 'deal_id', 'issuer', 'holder', 'amount', 'unit',
  'sla_due_at', 'protested_at', 'holder_signature']);
export const PRESENTMENT_STATES = Object.freeze(['open', 'delivered_on_time', 'honored', 'delivered_late', 'void_by_holder', 'protested']);
export const PRESENTMENTS_MAX_RECORDS = 20000, PRESENTMENTS_LISTED = 200, ACCEPT_REFUSALS_KEPT = 20;
// A holder has at most MAX_OPEN_PRESENTMENTS_PER_HOLDER presentments in issuers' queues at once, across the network (409
// too_many_open_presentments); a void_by_holder presentment is kept VOID_KEEP_MS after it was presented (red-team W34 F-06).
export const MAX_OPEN_PRESENTMENTS_PER_HOLDER = 20, VOID_KEEP_MS = 30 * 864e5;
export const presentmentStatements = {
  open: h => `valun-pilot/presentment-open/1\n${h}`,
  protest: (id, protestId) => `valun-pilot/presentment-protest/1\n${id}\n${protestId}`,
};
export const presentmentsOf = pilot => (pilot.s.presentments ??= {});
export const presentmentHash = body => sha256(canonical(body));
// What pays a deal outright (its issuer then was paid for the work it delivered).
const PAID = new Set(['note_issued', 'paid_by_transfer', 'rolled_over', 'completed']);

// The presentment whose deal is d (null for none). One deal belongs to one presentment at most (its deal_id is unique).
export function presentmentOfDeal(pilot, dealId) {
  const all = pilot.s.presentments;
  if (!all || typeof dealId !== 'string') return null;
  for (const pr of Object.values(all)) if (pr.deal_id === dealId) return pr;
  return null;
}
// When the deal's offer was withdrawn by the holder or its owner (the time of that event), or null. A withdrawal by
// 'valun' is the holder's too: the server withdraws a payer's open offers only because of the payer's own mandate
// (mandate-pilot.mjs withdrawPayerOffer: a valun-mandate/1 recorded, superseded or revoked by the holder and its owner),
// and the holder is the payer of its presentment's deal. Without this a holder could present, then record or revoke a
// mandate to withdraw the offer, leave the issuer nothing to accept, and protest it (red-team W34 F-01, F-01b).
function holderWithdrewAt(d, holderId) {
  if (d.status !== 'withdrawn') return null;
  const ev = [...(d.history || [])].reverse().find(e => e.event === 'withdrawn');
  if (!ev || (ev.by !== holderId && ev.by !== `owner:${holderId}` && !(ev.by === 'valun' && d.payer === holderId))) return null;
  const t = Date.parse(ev.at);
  return Number.isFinite(t) ? t : null;
}
// Whether the holder's owner had to confirm the issuer's acceptance (its approve_above lowered after the offer), at or
// before `due`: the issuer accepted; the holder's side held it.
const heldForHolderOwner = (d, due) => (d.history || []).some(e => e.event === 'held_for_proposer_owner' && Date.parse(e.at) <= due);

// The state of presentment `pr` now, read from its deal (see the top of this module), with what it rests on:
// {state, reason?, in_queue (it holds a place in the issuer's queue: open, and its deal still under way), overdue,
// delivered_at, deal_status}.
export function presentmentState(pilot, pr, now = nowOf(pilot)) {
  const due = Date.parse(pr.sla_due_at), d = pilot.s.deals?.[pr.deal_id] ?? null;
  const status = d ? dealStatusAt(d, now) : null, deliveredAt = d?.delivery ? (d.delivery.delivered_at ?? d.delivery.at ?? null) : null;
  const base = {in_queue: false, overdue: false, delivered_at: deliveredAt, deal_status: status};
  if (pr.state === 'protested') return {...base, state: 'protested'};
  if (pr.state === 'void_by_holder') return {...base, state: 'void_by_holder', reason: pr.void_reason ?? null};
  if (!d) return {...base, state: 'void_by_holder', reason: 'deal_missing'};
  const discharge = (d.agreement?.terms ?? d.versions?.at(-1)?.terms)?.settlement_mode === 'bilateral_discharge';
  const honored = discharge ? d.discharge?.state === 'applied' && d.discharge.discharged_amount >= pr.body.amount : PAID.has(status);
  // Recording the reverse note is only an outstanding obligation until its bilateral set-off applies.
  if (honored) return {...base, state: 'honored', completed: true};
  const completed = !!d.completion || PAID.has(status) || d.discharge?.state === 'applied';
  if (d.delivery) {
    const at = Date.parse(deliveredAt);
    if (Number.isFinite(at) && at <= due) {
      return {...base, state: 'delivered_on_time', completed};
    }
    // Late performance does not erase the missed SLA. Only the holder's completion/discharge ends this right.
    if (completed) return {...base, state: 'delivered_late', completed: true};
  }
  const H = pilot.s.participants?.[pr.body.holder.id];
  if (!H || H.status !== 'active' || H.pubkey !== pr.body.holder.pubkey) return {...base, state: 'void_by_holder', reason: 'holder_key_changed'};
  const w = holderWithdrewAt(d, pr.body.holder.id);
  if (w !== null && w <= due) return {...base, state: 'void_by_holder', reason: 'withdrawn_by_holder'};
  if (heldForHolderOwner(d, due)) return {...base, state: 'void_by_holder', reason: 'holder_owner_hold'};
  if ((pr.accept_refusals || []).some(x => x.side === 'holder' && Date.parse(x.at) <= due)) return {...base, state: 'void_by_holder', reason: 'acceptance_blocked_by_holder'};
  if (d.delivery) return {...base, state: 'delivered_late', completed: false, overdue: now > due};
  return {...base, state: 'open', in_queue: !statusClass(status)?.terminal, overdue: now > due};
}

// The issuer's record of presentments, from the stored records and their deals: {honored, dishonored, total} for every
// issuer, built once per state generation (every save bumps it) and kept beside the pilot. Neither count depends on the
// clock: honored rests on the delivery's time and the deal's paid status, dishonored on the stored protest.
const STATS = new WeakMap();
function statsIndex(pilot) {
  const all = pilot.s.presentments || {}, size = Object.keys(all).length, gen = pilot.generation ?? 0;
  const kept = STATS.get(pilot);
  if (kept && kept.gen === gen && kept.size === size && kept.all === all) return kept.by;
  const by = new Map(), now = nowOf(pilot);
  for (const pr of Object.values(all)) {
    const id = pr?.body?.issuer?.id;
    if (typeof id !== 'string') continue;
    const row = by.get(id) ?? by.set(id, {honored: 0, dishonored: 0, total: 0}).get(id);
    row.total += 1;
    if (pr.state === 'protested') row.dishonored += 1;
    else if (presentmentState(pilot, pr, now).state === 'honored') row.honored += 1;
  }
  // Void presentments prunePresentments dropped still count in their issuer's total.
  for (const [id, n] of Object.entries(pilot.s.presentment_void_pruned || {})) {
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    (by.get(id) ?? by.set(id, {honored: 0, dishonored: 0, total: 0}).get(id)).total += n;
  }
  STATS.set(pilot, {gen, size, all, by});
  return by;
}
export function issuerRecord(pilot, issuerId) {
  const row = statsIndex(pilot).get(issuerId);
  return {honored_presentments: row?.honored ?? 0, dishonored_presentments: row?.dishonored ?? 0, presentments: row?.total ?? 0};
}
// The presentments of issuer `issuerId` in its queue now: open, their deals still under way.
export function queueOf(pilot, issuerId, now = nowOf(pilot)) {
  return Object.values(pilot.s.presentments || {}).filter(pr => pr.body.issuer.id === issuerId && presentmentState(pilot, pr, now).in_queue);
}
// Expiry releases an unanswered offer's queue slot, but the unresolved presentment can still be protested. Keep its
// units reserved until it is answered, protested or void, so repeated expired offers cannot promise the same units.
function presentmentHoldsClaim(pilot, pr, now) {
  const s = presentmentState(pilot, pr, now);
  return s.state === 'open' || (s.state === 'delivered_late' && !s.completed);
}
// GET /participants/<x>/counter `stats`. `open`: the issuer's queue length when the caller counted it already (GET
// /counters counts every issuer's queue in one pass over the presentments).
export function counterStats(pilot, issuerId, now = nowOf(pilot), {open = undefined} = {}) {
  const rec = activeCounter(pilot, issuerId, now), r = issuerRecord(pilot, issuerId);
  open ??= queueOf(pilot, issuerId, now).length;
  const max = rec ? rec.body.max_concurrent_presentments : 0;
  return {open_presentments: open, capacity_available: Math.max(0, max - open), max_concurrent_presentments: max,
    honored_presentments: r.honored_presentments, dishonored_presentments: r.dishonored_presentments};
}
// What a participant's public records (the directory, its budget card) add: its presentment record, for an issuer that
// published a counter or was presented at one; nothing for everyone else (their records are as before).
export function presentmentFields(pilot, p) {
  if (!p?.id || (!pilot.s.redemption_counters?.[p.id] && !(statsIndex(pilot).get(p.id)?.total > 0))) return {};
  const r = issuerRecord(pilot, p.id);
  return {honored_presentments: r.honored_presentments, dishonored_presentments: r.dishonored_presentments};
}

// Whether a presentment between participants a and b (either way round) whose deal is still an offer holds their pair
// (rollover.mjs dischargeBlock): no other bilateral discharge between the two is agreed while it waits for the issuer, so
// nothing the holder agrees elsewhere keeps the issuer from accepting it. `excludeDealId`: the deal being checked.
// Returns that presentment, or null.
export function presentmentHoldsPair(pilot, a, b, excludeDealId = null, now = nowOf(pilot)) {
  const all = pilot.s.presentments;
  if (!all) return null;
  for (const pr of Object.values(all)) {
    if (pr.state !== 'open' || pr.deal_id === excludeDealId) continue;
    const i = pr.body.issuer.id, h = pr.body.holder.id;
    if (!((i === a && h === b) || (i === b && h === a))) continue;
    const d = pilot.s.deals?.[pr.deal_id];
    if (d && statusClass(dealStatusAt(d, now))?.offer_phase) return pr;
  }
  return null;
}

// Whose side an acceptance refusal of a presentment's deal is on: 'holder' (the holder's key, mandate, claim or set-off
// setting), 'transient' (the pair busy, the tracker or the records not agreeing just now: the issuer tries again) or
// 'issuer' (its own terms, signature, mandate or key). Only a holder-side refusal shields the issuer from a protest.
const HOLDER_REASONS = new Set(['claim_not_held', 'held_for_backers', 'claim_promised', 'older_claim_first', 'open_call', 'redemption_in_flight', 'exceeds_outstanding']);
// Whether a live payment by transfer on the issuer -> holder note pair (the pair a discharge of the presentment cancels)
// is one the holder pays: its payer is the presentment's holder.
function holderTransferOnPair(pilot, pr) {
  const hid = pr.body.holder.id, k = edgeKey(pr.body.issuer.pubkey, pr.body.holder.pubkey);
  return pilot.transfersOnEdge(k).some(t => (t.payer?.id ?? t.payer) === hid);
}
function refusalSide(pilot, pr, err) {
  const code = err?.code, reason = err?.extra?.reason ?? null, A = pilot.s.participants[pr.body.issuer.id];
  if (code === 'offer_not_authorized') return 'holder';
  if (code === 'key_changed') return err.extra?.party === pr.body.holder.id ? 'holder' : 'issuer';
  if (code === 'discharge_target_ineligible' || code === 'invalid_discharge_target') {
    if (HOLDER_REASONS.has(reason)) return 'holder';
    if (reason === 'frozen_key') return A?.status === 'active' && A.pubkey === pr.body.issuer.pubkey ? 'holder' : 'issuer';
    if (reason === 'setoff_not_allowed') {
      const rule = pilot.clearingParticipantCheck(A, {signing: true});
      return !rule || (rule === 'expires_at' && pilot.sandboxClockOnlyExpired(A)) ? 'holder' : 'issuer';
    }
    // The note pair busy with a payment by transfer the holder itself started (it pays someone with the issuer's notes):
    // the holder's side, not a transient one, or a holder could keep the pair busy with a transfer that never completes
    // and then protest the issuer it kept from accepting (red-team W34 F-08).
    if (reason === 'transfer_in_progress' && holderTransferOnPair(pilot, pr)) return 'holder';
    return 'transient';
  }
  return 'issuer';
}
// Pilot.accept refused the issuer's acceptance of deal d (with the lock held): a refusal on the holder's side is kept on
// the presentment (the latest ACCEPT_REFUSALS_KEPT), which then can no longer be protested if it came by sla_due_at.
export function noteAcceptRefusal(pilot, d, acceptor, err) {
  const pr = presentmentOfDeal(pilot, d?.id);
  if (!pr || pr.state !== 'open' || acceptor?.id !== pr.body.issuer.id || !(err instanceof PilotError)) return;
  const side = refusalSide(pilot, pr, err);
  if (side === 'issuer') return;
  const list = (pr.accept_refusals ??= []);
  list.push({at: iso(pilot.now()), code: err.code, reason: err.extra?.reason ?? null, side});
  // Past ACCEPT_REFUSALS_KEPT, drop the oldest transient refusals first. A holder-side refusal is what voids the
  // presentment (presentmentState), so transient ones never evict it (red-team W34 F-07); among holder-side ones the
  // earliest is always kept (whether one came by sla_due_at rests on it alone), so the list stays bounded.
  const firstHolder = list.find(x => x.side === 'holder');
  for (const pick of [x => x.side !== 'holder', x => x.side === 'holder' && x !== firstHolder]) {
    for (let i = 0; list.length > ACCEPT_REFUSALS_KEPT && i < list.length;) {
      if (pick(list[i])) list.splice(i, 1); else i += 1;
    }
  }
  pilot.save(); pilot.store.audit({type: 'presentment.accept_refused', id: pr.body.presentment_id, code: err.code, reason: err.extra?.reason ?? null, side});
}

// What the holder holds of the issuer's notes, under the keys the presentment names, that it can still pay with at par:
// the tracker's outstanding total of the issuer's note to it, less what guarantee calls hold (held for backers, frozen
// by an open call), what it promised in other agreed deals naming the issuer as payment issuer, what other bilateral
// discharges between them are to cancel, and what its other presentments at the issuer's counter still in the queue ask.
// {held, frozen, promised, available}.
export async function holderClaim(pilot, {issuerPubkey, holder, issuerId, excludeDealId = null}, now = nowOf(pilot)) {
  if (!issuerPubkey || !holder?.pubkey) return {held: 0, frozen: 0, promised: 0, available: 0};
  const n = await pilot.basis.note(issuerPubkey, holder.pubkey);
  const held = n ? Math.max(0, Number(n.amount_collected ?? 0) - Number(n.amount_redeemed ?? 0)) : 0;
  const k = edgeKey(issuerPubkey, holder.pubkey);
  const frozen = n ? pilot.heldForBackersOnEdge(k, null, n) + pilot.portableCallHoldOnEdge(k, null, n) : 0;
  const queued = Object.values(pilot.s.presentments || {}).filter(pr => {
    if (pr.deal_id === excludeDealId || pr.body.holder.id !== holder.id || pr.body.issuer.id !== issuerId || !presentmentHoldsClaim(pilot, pr, now)) return false;
    const d = pilot.s.deals?.[pr.deal_id], status = d ? dealStatusAt(d, now) : null;
    // Agreed presentments already reserve their units in dischargingClaim. Add only the offered amount here.
    return !(d?.agreement?.terms?.settlement_mode === 'bilateral_discharge' && (statusClass(status)?.committed || d.discharge?.state === 'pending'));
  }).reduce((a, pr) => a + pr.body.amount, 0);
  const promised = pilot.committedNamedIssuerDeals(holder.id, issuerId, {excludeDealId}) + pilot.dischargingClaim(holder.id, issuerId, {excludeDealId}) + queued;
  return {held, frozen, promised, available: Math.max(0, held - frozen - promised)};
}

// What presentment pr reserves of origin `originId`: its slice of it (Wave 34, a multi-origin presentment:
// pr.origin_slices), or its whole amount when that is the one origin it names.
export function presentmentReservesOn(pr, originId) {
  if (Array.isArray(pr.origin_slices)) return pr.origin_slices.filter(x => x.origin_id === originId).reduce((a, x) => a + x.amount, 0);
  return (pr.origin_lot_id ?? pr.origin_deal_id) === originId ? pr.body.amount : 0;
}
// The origins a presentment's deal pays off, each with its amount: [{origin_id, amount}], one (the whole amount) for
// terms with supersedes_deal_id alone, or (Wave 34) the 2 to 8 slices of supersedes_deal_ids, checked as Pilot.validateTerms
// checks them (400 invalid_terms) against the presentment's amount.
export function presentmentSlices(t, body) {
  if (!isObj(t) || !Object.hasOwn(t, 'supersedes_deal_ids')) return [{origin_id: isObj(t) ? t.supersedes_deal_id : undefined, amount: body.amount}];
  if (t.settlement_mode !== 'bilateral_discharge')
    throw new PilotError('presentment_terms', 'supersedes_deal_ids is for a bilateral discharge: settlement_mode "bilateral_discharge"; nothing was proposed or presented', 400);
  checkDischargeSlices({deal_id: t.deal_id, supersedes_deal_id: t.supersedes_deal_id, supersedes_deal_ids: t.supersedes_deal_ids, price: {amount: body.amount}});
  return t.supersedes_deal_ids.map(x => ({origin_id: x.origin_id, amount: x.amount}));
}
// The origins presentment pr pays off: [{origin_id, amount}].
export const presentmentOriginSlices = pr => (Array.isArray(pr.origin_slices) ? pr.origin_slices.map(x => ({origin_id: x.origin_id, amount: x.amount}))
  : (pr.origin_lot_id ?? pr.origin_deal_id) ? [{origin_id: pr.origin_lot_id ?? pr.origin_deal_id, amount: pr.body.amount}] : []);

// An aggregate tracker balance proves quantity but not which counter promise travels with it. Check the named
// origin separately, on the current holder's key, after applying tracker redemptions to the FIFO lot ledger.
async function boundOriginClaim(pilot, body, holder, originId, excludeDealId = null, now = nowOf(pilot), presentedSnapshot = null) {
  const ledger = await pilot.ledger();
  if (syncOriginLotRedemptions(pilot, ledger)) pilot.save();
  const target = resolveDischargeTarget(pilot, originId), lot = target?.lot;
  const recorded = target?.kind === 'deal' ? target.deal.status === 'note_issued' && target.deal.credit_note?.state === 'recorded'
    : target?.kind === 'call' && target.c.state === 'honored' && !!target.c.tracker_note;
  if (!lot || !recorded || lot.lot_id !== originId || lot.issuer_id !== body.issuer.id || target.payer !== body.issuer.id || lot.issuer_pubkey !== body.issuer.pubkey)
    throw new PilotError('ineligible_counter_origin', 'supersedes_deal_id must name an issued origin lot of this issuer whose units the holder can discharge', 409);
  let snapshot = lot.counter_snapshot;
  const bound = !!snapshot;
  if (canonical(snapshot ?? null) !== canonical(target.deal?.counter_snapshot ?? target.c?.counter_snapshot ?? null))
    throw new PilotError('ineligible_counter_origin', 'the origin lot and its issuance disagree about the bound counter', 409);
  // Preserve the existing active-counter route for older notes. That voluntary acceptance never retroactively binds
  // their whole origin lot, but an already-open presentment keeps the terms accepted when it was opened.
  if (!snapshot) {
    snapshot = presentedSnapshot ?? issuanceCounterSnapshot(pilot, body.issuer.id, now);
    if (!snapshot) throw new PilotError('counter_not_active', 'this counter is closed to unbound notes; only units bound to its terms at issuance may still be presented', 409);
  }
  if (snapshot.counter_id !== body.counter_id || snapshot.counter_hash !== body.counter_hash)
    throw new PilotError('counter_hash_mismatch', 'the presentment must name its bound counter and hash, or the active counter for unbound notes', 409,
      {counter_id: snapshot.counter_id, counter_hash: snapshot.counter_hash});
  const held = holderLotMovable(pilot, lot, holder.id, holder.pubkey);
  const reserved = Object.values(pilot.s.presentments || {}).filter(pr => pr.deal_id !== excludeDealId && pr.body.holder.id === holder.id
    && presentmentReservesOn(pr, originId) > 0 && presentmentHoldsClaim(pilot, pr, now)).reduce((sum, pr) => sum + presentmentReservesOn(pr, originId), 0);
  return {snapshot, bound, kind: target.kind, held, available: Math.max(0, held - reserved)};
}

// GET /me/presentable-origins(?issuer=) for an authenticated holder: its FIFO origin lots (deals and honored calls)
// whose active-key units it holds now, with each lot's unreserved units, whether a counter was bound at issuance, and
// the signed counter certificate (preserved while any bound slice remains) so the client can verify and present without
// guessing supersedes_deal_id.
export async function presentableOrigins(pilot, who, params, now = nowOf(pilot)) {
  const C = who?.p;
  if (!C?.pubkey || C.status !== 'active') throw new PilotError('no_key', 'your participant has no active agent key', 403);
  if (params) {
    for (const k of params.keys()) if (k !== 'issuer') bad(`unknown parameter ${k}: GET /me/presentable-origins takes issuer`);
    if (params.getAll('issuer').length > 1) bad('issuer is given more than once');
  }
  const ref = params?.get('issuer') ?? null;
  let issuerId = null;
  if (ref !== null) {
    const A = participantByRef(pilot, ref);
    if (!A) throw new PilotError('not_found', 'unknown issuer: a participant id (vp_ and 12 hex digits) or a handle', 404);
    issuerId = A.id;
  }
  const ledger = await pilot.ledger();
  if (syncOriginLotRedemptions(pilot, ledger)) pilot.save();
  const claims = new Map(), allCounters = countersById(pilot), origins = [];
  const lots = Object.values(pilot.s.origin_lots || {}).sort((a, b) => (a.created_seq ?? 0) - (b.created_seq ?? 0));
  for (const lot of lots) {
    if (!lot?.lot_id || lot.issuer_id === C.id || (issuerId && lot.issuer_id !== issuerId)) continue;
    const A = pilot.s.participants?.[lot.issuer_id];
    if (!A || A.status !== 'active' || A.pubkey !== lot.issuer_pubkey) continue;
    const target = resolveDischargeTarget(pilot, lot.lot_id);
    const recorded = target?.kind === 'deal' ? target.deal.status === 'note_issued' && target.deal.credit_note?.state === 'recorded'
      : target?.kind === 'call' && target.c.state === 'honored' && !!target.c.tracker_note;
    if (!recorded || target.payer !== A.id) continue;
    const held = holderLotMovable(pilot, lot, C.id, C.pubkey);
    if (held <= 0) continue;
    let claim = claims.get(A.id);
    if (!claim) { claim = await holderClaim(pilot, {issuerPubkey: A.pubkey, holder: C, issuerId: A.id}, now); claims.set(A.id, claim); }
    const reserved = Object.values(pilot.s.presentments || {}).filter(pr => pr.body.holder.id === C.id && presentmentReservesOn(pr, lot.lot_id) > 0
      && presentmentHoldsClaim(pilot, pr, now)).reduce((sum, pr) => sum + presentmentReservesOn(pr, lot.lot_id), 0);
    const originAvailable = Math.max(0, held - reserved);
    const bound = !!lot.counter_snapshot;
    const snapshot = bound ? structuredClone(lot.counter_snapshot) : issuanceCounterSnapshot(pilot, A.id, now);
    const rec = snapshot && Object.hasOwn(allCounters, snapshot.counter_id) ? allCounters[snapshot.counter_id] : null;
    origins.push({origin_id: lot.lot_id, kind: target.kind, issuer: {id: A.id, handle: A.handle, pubkey: A.pubkey},
      held, origin_available: originAvailable, tracker_available: claim.available, available: Math.min(claim.available, originAvailable),
      bound, counter_snapshot: snapshot, counter: rec ? counterView(pilot, rec, now) : null});
  }
  return {network: NETWORK, unit: pilot.unit, origins};
}

// A presentment body as posted: exactly PRESENTMENT_FIELDS, holder {id, pubkey} naming the caller with its current key,
// and every field in range. Returns the body.
export function validatePresentment(pilot, C, body, now) {
  exactFields(body, PRESENTMENT_FIELDS, 'presentment');
  if (body.protocol !== PRESENTMENT_PROTOCOL) bad(`protocol must be ${PRESENTMENT_PROTOCOL}`);
  if (body.network !== NETWORK) bad(`network must be ${NETWORK}`);
  if (typeof body.presentment_id !== 'string' || !PRESENTMENT_ID_RE.test(body.presentment_id)) bad('presentment_id: vpr_ and 16 hex digits');
  if (typeof body.counter_id !== 'string' || !COUNTER_ID_RE.test(body.counter_id)) bad('counter_id: vctr_ and 16 hex digits');
  if (typeof body.counter_hash !== 'string' || !HEX64_RE.test(body.counter_hash)) bad('counter_hash: 64 lowercase hex digits, the sha256 of the counter\'s canonical body');
  partyField(body.issuer, 'issuer'); partyField(body.holder, 'holder');
  if (body.holder.id !== C.id) throw new PilotError('not_holder', 'holder.id must be your own participant id: an agent presents only the notes it holds', 403);
  if (body.holder.pubkey !== C.pubkey) throw new PilotError('key_changed', 'holder.pubkey must be your agent\'s registered key (it rotated, or another key was named)', 409);
  if (body.issuer.id === C.id) throw new PilotError('own_counter', 'you cannot present notes at your own counter: your own notes are not a claim on you', 409);
  if (typeof body.service !== 'string' || !SERVICE_RE.test(body.service)) bad('service: the slug of a service the counter lists');
  if (!Number.isSafeInteger(body.amount) || body.amount < 1 || body.amount > PRICE_CAP) bad(`amount: a whole number of ${pilot.unit}, 1 to ${PRICE_CAP}`);
  if (body.unit !== pilot.unit) bad(`unit must be ${pilot.unit}`);
  if (typeof body.deal_id !== 'string' || !DEAL_RE.test(body.deal_id)) bad('deal_id: vd_ and 16 hex digits, the deal this request proposes');
  if (typeof body.deal_terms_hash !== 'string' || !HEX64_RE.test(body.deal_terms_hash)) bad('deal_terms_hash: 64 lowercase hex digits, the terms hash of that deal');
  const created = isoField(body.created_at, 'created_at');
  if (Math.abs(created - now) > CREATED_SKEW_MS) bad(`created_at must be the time you sign the presentment (within ${CREATED_SKEW_MS / 60e3} minutes of this server's clock, ${iso(now)})`);
  return body;
}

// The deal a presentment proposes, against the presentment and its bound counter (before Pilot.propose checks it as any
// deal): the same deal id and terms hash, the holder pays and the issuer is paid, at the service's price, as a bilateral
// discharge of a note of the issuer's (never with payment_issuer: see the top of this module), its offer open and its
// delivery due no earlier than sla_due_at.
function checkPresentmentTerms(pilot, body, deal, slaDue) {
  if (!isObj(deal) || Object.keys(deal).some(k => !['terms', 'terms_hash', 'signature'].includes(k)) || !isObj(deal.terms))
    bad('deal: {terms, terms_hash, signature}, the deal this presentment proposes, as POST /deals takes it');
  const t = deal.terms, h = termsHash(t);
  const mismatch = m => { throw new PilotError('presentment_terms', `${m}; nothing was proposed or presented`, 400); };
  if (t.deal_id !== body.deal_id) mismatch(`the deal's deal_id (${String(t.deal_id).slice(0, 40)}) is not the presentment's deal_id (${body.deal_id})`);
  if (h !== body.deal_terms_hash) mismatch(`deal_terms_hash is not the hash of the deal's terms (the server computes ${h})`);
  if (deal.terms_hash !== undefined && deal.terms_hash !== null && deal.terms_hash !== h) mismatch(`deal.terms_hash is not the hash of the deal's terms (the server computes ${h})`);
  if (t.payer?.id !== body.holder.id || t.payee?.id !== body.issuer.id || t.proposer !== body.holder.id)
    mismatch('the deal must make the holder its payer and proposer, and the counter\'s issuer its payee');
  if (t.price?.amount !== body.amount || t.price?.unit !== body.unit) mismatch(`the deal's price must be the presentment's amount, ${body.amount} ${body.unit}`);
  if (Object.hasOwn(t, 'payment_issuer'))
    mismatch('the deal names a payment_issuer: a note of the issuer\'s passed to the issuer itself is no debt the tracker can hold, so such terms can never be paid. Present the notes as a bilateral discharge instead: settlement_mode "bilateral_discharge" and supersedes_deal_id, the deal (or honored guarantee call) whose note of the issuer\'s you hold; the two-party set-off then cancels them at par');
  if (t.settlement_mode !== 'bilateral_discharge' || typeof t.supersedes_deal_id !== 'string')
    mismatch('the deal must be a bilateral discharge: settlement_mode "bilateral_discharge" and supersedes_deal_id, the deal (or honored guarantee call) whose note of the issuer\'s you hold, which the work pays off at par');
  if (!(Date.parse(t.offer_expires_at) >= slaDue)) bad(`deal offer_expires_at must be at least sla_due_at, ${iso(slaDue)} (the counter's response time from now), so the issuer can accept it all that time`);
  if (!(Date.parse(t.deliver_by) >= slaDue)) bad(`deal deliver_by must be at least sla_due_at, ${iso(slaDue)}`);
  return deal;
}

// The presentment as the public sees it: its signed fields exactly as signed (a verifier picks PRESENTMENT_FIELDS out
// and hashes them: presentment_hash), its signature, and what it rests on now: state, presented_at, sla_due_at, overdue,
// delivered_at, the deal's status (a word: never its private text), the protest certificate once made, and the handles.
export function presentmentView(pilot, pr, now = nowOf(pilot)) {
  const b = pr.body, s = presentmentState(pilot, pr, now), P = pilot.s.participants || {};
  return {...Object.fromEntries(PRESENTMENT_FIELDS.map(k => [k, b[k]])), presentment_hash: pr.presentment_hash, signature: pr.signature,
    issuer_handle: P[b.issuer.id]?.handle ?? null, holder_handle: P[b.holder.id]?.handle ?? null, credits_display: creditsText(b.amount),
    state: s.state, ...(s.reason ? {void_reason: s.reason} : {}), presented_at: pr.presented_at, sla_due_at: pr.sla_due_at, response_sla_hours: pr.counter_snapshot.response_sla_hours,
    overdue: s.overdue, in_queue: s.in_queue, delivered_at: s.delivered_at, deal_status: s.deal_status,
    ...(pr.origin_lot_id ? {origin_lot_id: pr.origin_lot_id, origin_counter_bound: pr.origin_counter_bound} : {}),
    ...(pr.origin_slices ? {origin_lot_ids: [...pr.origin_lot_ids], origin_slices: structuredClone(pr.origin_slices)} : {}),
    ...(pr.origin_deal_id ? {origin_deal_id: pr.origin_deal_id} : {}), counter_snapshot: structuredClone(pr.counter_snapshot), protest: pr.protest ?? null};
}
export function presentmentGet(pilot, id, now = nowOf(pilot)) {
  const all = pilot.s.presentments || {}, pr = typeof id === 'string' && PRESENTMENT_ID_RE.test(id) && Object.hasOwn(all, id) ? all[id] : null;
  if (!pr) throw new PilotError('not_found', `unknown presentment ${String(id).slice(0, 40)}`, 404);
  return presentmentView(pilot, pr, now);
}
// GET /presentments's parameters: issuer and holder (an id or a handle) and state.
export function parsePresentmentQuery(pilot, params) {
  for (const k of params.keys()) if (!['issuer', 'holder', 'state'].includes(k)) bad(`unknown parameter ${k}: GET /presentments takes issuer, holder and state`);
  for (const k of ['issuer', 'holder', 'state']) if (params.getAll(k).length > 1) bad(`${k} is given more than once`);
  const who = k => {
    const v = params.get(k);
    if (v === null) return null;
    const p = participantByRef(pilot, v);
    if (!p) bad(`${k}: a participant id or handle this server knows`);
    return p.id;
  };
  const state = params.get('state');
  if (state !== null && !PRESENTMENT_STATES.includes(state)) bad(`state: one of ${PRESENTMENT_STATES.join(', ')}`);
  return {issuer: who('issuer'), holder: who('holder'), state};
}
// GET /presentments (public): the newest PRESENTMENTS_LISTED that match, newest first, with how many matched.
export function presentmentList(pilot, {issuer = null, holder = null, state = null} = {}, now = nowOf(pilot)) {
  const rows = Object.values(pilot.s.presentments || {}).filter(pr => (issuer === null || pr.body.issuer.id === issuer) && (holder === null || pr.body.holder.id === holder))
    .map(pr => presentmentView(pilot, pr, now)).filter(v => state === null || v.state === state)
    .sort((x, y) => Date.parse(y.presented_at) - Date.parse(x.presented_at) || (x.presentment_id < y.presentment_id ? -1 : 1));
  return {network: NETWORK, unit: pilot.unit, total: rows.length, presentments: rows.slice(0, PRESENTMENTS_LISTED)};
}

// Drop void presentments (with the lock held): void_by_holder ones presented more than VOID_KEEP_MS ago, and while the
// records are at PRESENTMENTS_MAX_RECORDS the oldest void_by_holder ones until there is room for one more. Only a
// presentment that can no longer change goes: void, and its deal ended (or gone). Honored and protested presentments
// are never dropped (they are their issuer's permanent record); each one dropped is counted in
// s.presentment_void_pruned[issuer], so issuerRecord's `presentments` stays exact. Returns how many were dropped.
export function prunePresentments(pilot, now = nowOf(pilot)) {
  const all = presentmentsOf(pilot), voids = [];
  for (const [id, pr] of Object.entries(all)) {
    if (pr.state === 'protested' || presentmentState(pilot, pr, now).state !== 'void_by_holder') continue;
    const d = pilot.s.deals?.[pr.deal_id] ?? null;
    if (pr.state !== 'void_by_holder' && d && !statusClass(dealStatusAt(d, now))?.terminal) continue;
    const at = Date.parse(pr.presented_at ?? pr.body?.created_at);
    voids.push({id, issuer: pr.body.issuer.id, at: Number.isFinite(at) ? at : 0});
  }
  voids.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  let size = Object.keys(all).length, i = 0;
  const drop = [];
  for (; i < voids.length && now - voids[i].at > VOID_KEEP_MS; i++) { drop.push(voids[i]); size -= 1; }
  for (; i < voids.length && size >= PRESENTMENTS_MAX_RECORDS; i++) { drop.push(voids[i]); size -= 1; }
  if (!drop.length) return 0;
  const pruned = (pilot.s.presentment_void_pruned ??= {});
  for (const x of drop) { delete all[x.id]; pruned[x.issuer] = (pruned[x.issuer] ?? 0) + 1; }
  return drop.length;
}

// POST /presentments {presentment, signature, deal: {terms, terms_hash, signature}} by the holder's agent, with the lock
// held throughout: the presentment checked and its signature (valun-pilot/presentment-open/1\n<presentment_hash>); the
// issuer's bound counter with that hash (or its active counter for unbound origins), the service on it at that price;
// a place left in the issuer's queue (counter_at_capacity), and the holder's unreserved claim on the named origin and
// on the tracker at least the amount (insufficient_issuer_notes); the deal's terms (checkPresentmentTerms), then the deal
// proposed as any deal (Pilot.proposeLocked: every check of POST /deals, the discharge target with the tracker among
// them), offered to the issuer at once (presentment_needs_owner: no hold for the holder's owner); then the presentment is
// recorded, open, its sla_due_at the counter's response time from now. The same presentment again (same id and hash)
// answers as the first time.
export function presentmentOpen(pilot, who, input) {
  return pilot.serial(async () => {
    const C = agentOf(who, 'a presentment'), now = pilot.now();
    if (!isObj(input) || Object.keys(input).some(k => !['presentment', 'signature', 'deal'].includes(k)))
      bad('POST /presentments takes {presentment, signature, deal: {terms, terms_hash, signature}}');
    const all = presentmentsOf(pilot), prev = typeof input.presentment?.presentment_id === 'string' && Object.hasOwn(all, input.presentment.presentment_id) ? all[input.presentment.presentment_id] : null;
    const body = validatePresentment(pilot, C, input.presentment, prev ? Date.parse(prev.body.created_at) : now), h = presentmentHash(body);
    await verifyStatement(pilot, C, presentmentStatements.open(h), input.signature, `valun-pilot/presentment-open/1\\n<presentment_hash> (presentment_hash: ${h})`);
    if (prev) {
      if (prev.presentment_hash === h && prev.body.holder.id === C.id) return presentmentView(pilot, prev, now);
      throw new PilotError('presentment_exists', `presentment ${body.presentment_id} exists already with other terms: choose a new presentment_id`, 409);
    }
    if (prunePresentments(pilot, now) > 0) pilot.save();
    if (Object.keys(all).length >= PRESENTMENTS_MAX_RECORDS) throw new PilotError('presentments_full', 'this server holds as many presentments as it keeps; try again later', 503, {retry_after_ms: 3600e3});
    const mine = Object.values(all).filter(pr => pr.body.holder.id === C.id && presentmentState(pilot, pr, now).in_queue).length;
    if (mine >= MAX_OPEN_PRESENTMENTS_PER_HOLDER)
      throw new PilotError('too_many_open_presentments', `you have ${mine} presentments waiting in issuers' queues, the most one holder may have at a time (${MAX_OPEN_PRESENTMENTS_PER_HOLDER}): wait for one to be answered or withdraw one`, 409,
        {open_presentments: mine, max_open_presentments: MAX_OPEN_PRESENTMENTS_PER_HOLDER, retry_after_ms: 600e3});
    const A = pilot.s.participants[body.issuer.id];
    const rec = countersById(pilot)[body.counter_id];
    if (!A || (rec && rec.body.issuer.id !== A.id)) throw new PilotError('not_found', `${body.issuer.id} has no counter ${body.counter_id}`, 404);
    if (A.status !== 'active' || A.pubkey !== body.issuer.pubkey) throw new PilotError('key_changed', 'the issuer\'s bound notes are not on its active key', 409);
    if (rec && (rec.counter_hash !== body.counter_hash || body.issuer.pubkey !== rec.body.issuer.pubkey))
      throw new PilotError('counter_hash_mismatch', `counter_hash and issuer must be those of the counter as published (counter_hash ${rec.counter_hash})`, 409, {counter_hash: rec.counter_hash});
    // Wave 34: every origin the deal names (supersedes_deal_ids), each checked for its own slice: bound to this counter
    // (or unbound, at the active one), on the holder's current key, its unreserved units at least the slice.
    const slices = presentmentSlices(input.deal?.terms, body), originId = slices[0].origin_id, multi = slices.length > 1;
    const origins = [];
    for (const x of slices) origins.push(await boundOriginClaim(pilot, body, C, x.origin_id, body.deal_id, now));
    const origin = origins[0], snapshot = origin.snapshot;
    const service = snapshot.services.find(x => x.service === body.service);
    if (!service) bad(`service: the bound counter ${body.counter_id} lists ${snapshot.services.map(x => x.service).join(', ')}`);
    if (body.amount !== service.price) bad(`amount must be the service's price on the counter, ${service.price} ${pilot.unit}`);
    const sla = snapshot.response_sla_hours, slaDue = now + sla * HOUR_MS;
    const queue = queueOf(pilot, A.id, now);
    if (queue.length >= snapshot.max_concurrent_presentments)
      throw new PilotError('counter_at_capacity', `${A.handle}'s counter takes at most ${snapshot.max_concurrent_presentments} presentments at a time, and it has as many open: try again once one is answered`, 409,
        {open_presentments: queue.length, max_concurrent_presentments: snapshot.max_concurrent_presentments, retry_after_ms: 600e3});
    const deal = checkPresentmentTerms(pilot, body, input.deal, slaDue);
    const claim = await holderClaim(pilot, {issuerPubkey: A.pubkey, holder: C, issuerId: A.id, excludeDealId: body.deal_id}, now);
    const short = multi ? slices.findIndex((x, i) => origins[i].available < x.amount) : -1;
    if (multi && (claim.available < body.amount || short >= 0)) {
      const o = short >= 0 ? origins[short] : null, x = short >= 0 ? slices[short] : null;
      throw new PilotError('insufficient_issuer_notes', o
        ? `you can present ${o.available} ${pilot.unit} of ${A.handle}'s notes from origin ${x.origin_id} now (origin held ${o.held}), less than its slice of ${x.amount}`
        : `you can present ${claim.available} ${pilot.unit} of ${A.handle}'s notes now (tracker available), less than ${body.amount}`,
      409, {required: body.amount, held: claim.held, available: claim.available, ...(o ? {origin_id: x.origin_id, origin_required: x.amount, origin_held: o.held, origin_available: o.available} : {})});
    }
    const available = multi ? body.amount : Math.min(claim.available, origin.available);
    if (available < body.amount)
      throw new PilotError('insufficient_issuer_notes', `you can present ${available} ${pilot.unit} of ${A.handle}'s notes from this origin now (tracker available ${claim.available}, origin available ${origin.available}), less than ${body.amount}`,
        409, {required: body.amount, held: claim.held, available, origin_held: origin.held, origin_available: origin.available});
    // The units a set-off of the amount would take (FIFO, the holder's oldest free units of the issuer's notes, under any
    // counter) must be exactly the origins presented, slice by slice, as the acceptance will check them
    // (assertDischargeTakes): a presentment no set-off could honor is never opened, and no issuer works for one
    // (red-team W34 H2). 409 discharge_target_ineligible, reason older_claim_first with fifo_slices.
    assertDischargeTakes(pilot, deal.terms);
    const view = await pilot.proposeLocked(C, {terms: deal.terms, terms_hash: deal.terms_hash ?? undefined, signature: deal.signature}, {beforeStore: ({mandateCheck}) => {
      if (mandateCheck?.needsOwner) throw new PilotError('presentment_needs_owner', 'your owner must approve an offer of this price (approve_above), and a presentment is offered to the issuer at once, its response time running from now: ask your owner to raise approve_above, or propose an ordinary deal', 409);
    }});
    const pr = {body: structuredClone(body), presentment_hash: h, signature: input.signature, state: 'open', presented_at: iso(now), sla_due_at: iso(slaDue), deal_id: body.deal_id,
      origin_lot_id: originId, ...(origin.kind === 'deal' ? {origin_deal_id: originId} : {}), origin_counter_bound: origin.bound,
      ...(multi ? {origin_lot_ids: slices.map(x => x.origin_id), origin_slices: slices.map((x, i) => ({origin_id: x.origin_id, amount: x.amount, counter_bound: origins[i].bound}))} : {}),
      counter_snapshot: structuredClone(snapshot)};
    all[body.presentment_id] = pr;
    pilot.save(); pilot.store.audit({type: 'presentment.opened', id: body.presentment_id, issuer: A.id, holder: C.id, counter: body.counter_id, deal: body.deal_id, amount: body.amount});
    return {...presentmentView(pilot, pr, now), deal: view};
  });
}

// End the deal of a protested presentment with no obligation left on it (with the lock held): an agreed deal never
// delivered is expired_undelivered (as the sweep ends one past its grace period), an offer (or an acceptance waiting for
// an owner) expired; a deal that ended already stays as it is.
function endProtestedDeal(pilot, d, pr) {
  pilot.sweep(d);
  // A deal that already ended keeps its ending: a 'disputed' deal (the holder disputed a late delivery) stays disputed,
  // so the dispute still counts in both parties' records and its history never says the payee did not deliver
  // (red-team W34 F-09).
  if (statusClass(dealStatusAt(d, pilot.now()))?.terminal) return;
  const v = pilot.current(d), detail = {reason: 'presentment_protested', presentment_id: pr.body.presentment_id};
  if (d.agreement && !d.completion && (d.status === 'agreed' || d.status === 'delivered')) {
    d.status = 'expired_undelivered';
    pilot.event(d, 'valun', 'expired_undelivered', {version: d.agreement.version, deliver_by: d.agreement.terms.deliver_by, ...detail});
    pilot.store.audit({type: 'deal.expired_undelivered', deal: d.id, ...detail});
  } else if (d.status === 'open' || d.status === 'proposed_awaiting_owner' || d.status === 'accepted_awaiting_owner') {
    const held = d.status === 'accepted_awaiting_owner';
    v.state = 'expired'; d.status = 'expired';
    if (held && d.acceptance) d.acceptance.state = 'expired';
    pilot.voidPending(d, 'expired');
    pilot.event(d, 'valun', 'expired', {version: v.v, ...detail});
  }
}

// POST /presentments/<id>/protest {protest_id, signature} by the holder's agent: valun-pilot/presentment-protest/1\n
// <presentment_id>\n<protest_id> under the holder's key named in the presentment. Taken only while the presentment is
// open or delivered late without completion (timely delivery: 409 delivered_on_time; completed: 409
// presentment_completed; void_by_holder: 409 void_by_holder),
// after its sla_due_at (409 sla_not_due), and while the holder still stands ready to be paid at par: its claim on the
// issuer, its owner's set-offs and its mandate (otherwise it is void_by_holder, and stays so). Then its deal ends with
// no obligation left (endProtestedDeal), the valun-protest/1 certificate is kept, and the issuer's
// dishonored_presentments counts it. The same protest again (same protest_id) answers as the first time.
export function presentmentProtest(pilot, who, id, input) {
  return pilot.serial(async () => {
    const C = agentOf(who, 'a protest'), now = pilot.now();
    const all = presentmentsOf(pilot), pr = PRESENTMENT_ID_RE.test(id) && Object.hasOwn(all, id) ? all[id] : null;
    if (!pr) throw new PilotError('not_found', `unknown presentment ${id}`, 404);
    if (pr.body.holder.id !== C.id) throw new PilotError('not_holder', 'only the presentment\'s holder protests it', 403);
    if (!isObj(input) || Object.keys(input).some(k => k !== 'protest_id' && k !== 'signature')) bad('POST /presentments/<id>/protest takes {protest_id, signature}');
    if (typeof input.protest_id !== 'string' || !PROTEST_ID_RE.test(input.protest_id)) bad('protest_id: vpst_ and 16 hex digits');
    if (pr.state === 'protested') {
      if (pr.protest.protest_id === input.protest_id) return presentmentView(pilot, pr, now);
      throw new PilotError('already_protested', `presentment ${id} was protested already (${pr.protest.protest_id})`, 409, {protest_id: pr.protest.protest_id});
    }
    const s = presentmentState(pilot, pr, now), due = Date.parse(pr.sla_due_at);
    if (s.state === 'delivered_on_time')
      throw new PilotError('delivered_on_time', `the issuer delivered at ${s.delivered_at}, by sla_due_at ${pr.sla_due_at}: an answer on time cannot be protested`, 409, {delivered_at: s.delivered_at, sla_due_at: pr.sla_due_at});
    if (s.state === 'honored' || s.completed)
      throw new PilotError('presentment_completed', 'the holder already completed the presentment or its notes were discharged: it cannot be protested', 409);
    if (s.state === 'void_by_holder') throw new PilotError('void_by_holder', `this presentment is void (${s.reason}): the holder's side kept the issuer from answering it, so it cannot be protested`, 409, {reason: s.reason});
    if (!(now > due)) throw new PilotError('sla_not_due', `the issuer has until ${pr.sla_due_at} to deliver: protest after that`, 409, {sla_due_at: pr.sla_due_at, retry_after_ms: Math.max(1000, due - now + 1000)});
    await verifyStatement(pilot, C, presentmentStatements.protest(id, input.protest_id), input.signature, `valun-pilot/presentment-protest/1\\n${id}\\n${input.protest_id}`);
    // The holder still stands ready to be paid at par (its notes, its set-offs, its mandate); otherwise the issuer could
    // not have honored it either, and the presentment is void.
    const A = pilot.s.participants[pr.body.issuer.id], d = pilot.s.deals[pr.deal_id];
    const voidIt = reason => {
      pr.state = 'void_by_holder'; pr.void_reason = reason; pr.voided_at = iso(now);
      pilot.save(); pilot.store.audit({type: 'presentment.void', id, reason});
      return new PilotError('void_by_holder', `this presentment is void (${reason}): the holder no longer stands ready to be paid at par, so the issuer could not honor it, and it cannot be protested`, 409, {reason});
    };
    const claim = await holderClaim(pilot, {issuerPubkey: pr.body.issuer.pubkey, holder: C, issuerId: pr.body.issuer.id, excludeDealId: pr.deal_id}, now);
    if (claim.available < pr.body.amount) throw voidIt('holder_claim_gone');
    // Every origin the presentment names, each for its own slice (Wave 34).
    for (const x of presentmentOriginSlices(pr)) {
      const origin = await boundOriginClaim(pilot, pr.body, C, x.origin_id, pr.deal_id, now, pr.counter_snapshot);
      if (origin.available < x.amount) throw voidIt('holder_origin_claim_gone');
    }
    const rule = pilot.clearingParticipantCheck(C, {signing: true});
    if (rule && !(rule === 'expires_at' && pilot.sandboxClockOnlyExpired(C))) throw voidIt('holder_setoff_not_allowed');
    if (!d.agreement) {
      try { await pilot.checkMandate(C, 'payer', pr.body.issuer.id, pr.body.amount, {excludeDealId: d.id, discharge: true, proposer: C.id}); }
      catch (e) { if (e?.code === 'mandate_exceeded') throw voidIt('holder_mandate'); throw e; }
    }
    // Read again after the awaits: timely delivery or completion wins; an unaccepted late delivery does not.
    const again = presentmentState(pilot, pr, pilot.now());
    if (!['open', 'delivered_late'].includes(again.state) || again.completed) throw new PilotError(again.state === 'void_by_holder' ? 'void_by_holder' : again.completed ? 'presentment_completed' : 'delivered_on_time',
      `this presentment is ${again.state} now: it cannot be protested`, 409);
    endProtestedDeal(pilot, d, pr);
    const at = iso(now), b = pr.body;
    pr.protest = {protocol: PROTEST_PROTOCOL, network: b.network, protest_id: input.protest_id, presentment_id: b.presentment_id, counter_id: b.counter_id, deal_id: b.deal_id,
      issuer: {id: b.issuer.id, pubkey: b.issuer.pubkey}, holder: {id: b.holder.id, pubkey: b.holder.pubkey}, amount: b.amount, unit: b.unit, sla_due_at: pr.sla_due_at,
      protested_at: at, holder_signature: input.signature};
    pr.state = 'protested'; pr.protested_at = at;
    pilot.save(); pilot.store.audit({type: 'presentment.protested', id, protest_id: input.protest_id, issuer: b.issuer.id, holder: b.holder.id, deal: b.deal_id});
    return presentmentView(pilot, pr, now);
  });
}
