// valun-mandate/1 (fix inbox #54; the mandate design §1-§3, E30, E31): an owner's signed, public grant of a bounded
// authority to its agent, with an optional standing cover, and the book that enforces it. Wired into the server
// (Wave 26, valun 0.8.13; the format approved by Fitz): lib/pilot/mandate-pilot.mjs connects the book to Pilot's deals,
// the tracker and the routes; core.mjs keeps one book (Pilot.mandates), saved in pilot-state.json (s.mandates_v1).
//
// The body: canonical JSON (core.mjs canonical: keys sorted at every depth, no spaces), every key present (null where
// a field has no value), any other key refused:
//   protocol        'valun-mandate/1'
//   network         the network's name (valun-testnet-1); tracker_nft_id: its tracker, so that a mandate signed for
//                   one tracker never reads as one for another; unit: the unit of every amount in it (nanoERG)
//   owner           {participant_id, pubkey}: the owner's own participant and its secp256k1 key, the key its notes are
//                   signed with (so the one that honors cover calls); never the agent's participant or key
//   agent           {participant_id, pubkey}: the agent and its registered key; a new agent key needs a new mandate
//   caps            per_deal        the most one deal may price
//                   outstanding     the most the agent may owe or have promised at once, under every mandate it has
//                                   had: its own open offers, its agreed deals not paid yet and its notes not repaid,
//                                   and what the server counts beside them (Pilot.issueExposure less what this book
//                                   counts: externalExposure)
//                   per_period      with period_seconds (both, or both null): the most it may commit in any window of
//                                   period_seconds (rolling), each commitment counted at the time it was made (its own
//                                   offer, or its acceptance of the payee's), whatever happened to the debt since; one
//                                   that ended without debt (declined, withdrawn, expired, cancelled) counts no more
//                   lifetime        null, or the most it may ever commit under this mandate
//   scope           categories             'any', or the sorted list of the deal categories it may pay for (a deal
//                                          names its category in its terms; see Deals below)
//                   counterparties         'any', or the sorted list of the participants it may pay
//                   only_own_proposals     true: it commits to pay only on terms it proposed itself (the shield's rule,
//                                          lib/pilot/shield.mjs, now signed): an offer a payee sent, however it is
//                                          worded and wherever it fits in the caps, is never accepted
//                   max_offer_ttl_seconds  its own offers stay open at most this long (offer_expires_at), so that an
//                                          unanswered offer holds the agent's room that long and no longer (E31: the
//                                          default validity was 24 hours; MANDATE_DEFAULTS offers 2)
//   backing         null, or {owner_cover}: the owner's standing promise to pay any creditor of the agent what the
//                   agent owes it for a deal made under this mandate, up to cap_total for all creditors together,
//                   ever: {cap_total, call_after_hours, honor_within_hours, expires_at} (the owner cover, below)
//   valid_from, expires_at   when the agent may act under it, both included; times in toISOString's exact form
//   nonce           32 hex, so that two grants of the same authority are two mandates
// mandate_hash = sha256(canonical(body)), 64 hex; mandate_id = 'vm_' + mandate_hash: the whole hash (the design's
// "sha256 of the canonical body"), so anyone who holds the body recomputes the id, and the id commits to all of it.
//
// The envelope: {mandate_id, body, signatures {grant, ack, record {recorded_at, server_pubkey, signature}},
// revocation null | {revoked_at, signature}}. Each signature is Basis's Schnorr signature on secp256k1 (basis_core's,
// as every signature of the pilot) over the UTF-8 bytes of its statement (mandateStatements):
//   grant       the owner's key     valun-pilot/mandate-grant/1\n<mandate_hash>
//   ack         the agent's key     valun-pilot/mandate-ack/1\n<mandate_hash>
//   record      the server's key    valun-pilot/mandate-record/1\n<mandate_hash>\n<recorded_at>
//   revocation  the owner's key, the one that granted it:  valun-pilot/mandate-revoke/1\n<mandate_hash>\n<revoked_at>
// The server's key is a key of the server's own (MandateBook serverKey: mandateRecordKey, the key the operator holds,
// which GET /info names as mandate_record_pubkey), pinned by whoever verifies: its record says "this server enforces this
// mandate". The statements
// name the hash alone because the body names everything else (the network, the tracker, both parties).
// verifyMandateOffline checks all of it from the envelope and the pinned server key alone, reading nothing. It cannot
// show what only the server knows: that no revocation or newer mandate exists, or how much of the room is used.
//
// The owner cover. When a deal under the mandate is agreed (its payee accepts the agent's offer, or the agent accepts
// the payee's), the book binds min(price, cover left) of cap_total to that creditor and that deal, in one step
// (MandateBook.serial, as Pilot.serial: one change at a time), so that no two acceptances, however close, bind more
// than cap_total between them; a creditor that needs a minimum (min_cover) is refused, with nothing agreed, rather than
// bound short. At every moment, for every creditor together:
//   what calls were ever honored + what live bindings hold and was not honored yet <= cap_total
// A binding can be called from the deal's deliver_by + call_after_hours until the cover's expires_at, once the agent's
// note for the deal is issued, for at most what the agent still owes that creditor for that deal. Per debt, the open
// claims of every guarantee of it together never exceed it (fix inbox #19: one debt, every guarantee of it; otherClaims
// gives the claims of guarantees outside this book on the same agent -> creditor debt), so a creditor is never paid
// twice. One open call per binding; a repayment that leaves less owed than it claims makes it lapse (it claims
// nothing; the creditor calls again for what is left), as a guarantee's call does. The owner honors a call with its
// own note within honor_within_hours (statement mandate-honor/1), and the creditor's claim on the agent for that part
// moves to the owner (subrogation, fix inbox #139): the agent owes it still, now to its owner. A binding ends when its
// creditor is owed nothing more (its part not honored comes back to the cover) or its deal ends without debt. What was
// honored never comes back. Revoking or replacing the mandate, or its end, stops new commitments and new bindings,
// never a binding already made (core.mjs STILL_COMMITTED_RULE).
//   call        the creditor's key  valun-pilot/mandate-call/1\n<mandate_hash>\n<deal_id>\n<call_id>\n<amount>
//   honor       the owner's key     valun-pilot/mandate-honor/1\n<mandate_hash>\n<call_id>\n<amount>
//
// Deals. A deal the agent pays under the mandate names it (valun-deal/1's optional terms.mandate {mandate_id,
// category}: terms without it hash as before), so that the payee's acceptance commits to the mandate and
// to the category, and the category is the one both signed. The book takes a deal's steps as the server authenticated
// and verified them (propose, accept, decline, withdraw, noteIssued, repay, end); it checks no deal signature itself.
// An offer the payee sends holds none of the agent's room (E31: griefing a mandated agent with offers frees nothing).
//
// Errors are PilotErrors with codes the API documents already: mandate_exceeded names its rule, the signed field that
// refused (caps.per_period, scope.only_own_proposals, ...; MANDATE_RULES), as checkMandate's rules name theirs.
import crypto from 'node:crypto';
import {PilotError, canonical, sha256} from './core.mjs';
// The /verify page's own Schnorr check and duplicate-name reader (public/verify.js: basis_core's rule, held to OpenSSL's
// points by test/verify-page.test.mjs), so that a mandate checks the same here as in a browser; its curve and blake2b
// for the server's record key (mandateRecordKey).
import {schnorrVerify, duplicateKey, SECP256K1, blake2b} from '../../public/verify.js';

export const MANDATE_PROTOCOL = 'valun-mandate/1';
export const MANDATE_BODY_FIELDS = Object.freeze(['protocol', 'network', 'tracker_nft_id', 'unit', 'owner', 'agent', 'caps', 'scope', 'backing',
  'valid_from', 'expires_at', 'nonce']);
export const PARTY_FIELDS = Object.freeze(['participant_id', 'pubkey']);
export const CAPS_FIELDS = Object.freeze(['per_deal', 'outstanding', 'per_period', 'period_seconds', 'lifetime']);
export const SCOPE_FIELDS = Object.freeze(['categories', 'counterparties', 'only_own_proposals', 'max_offer_ttl_seconds']);
export const OWNER_COVER_FIELDS = Object.freeze(['cap_total', 'call_after_hours', 'honor_within_hours', 'expires_at']);
export const ENVELOPE_FIELDS = Object.freeze(['mandate_id', 'body', 'signatures', 'revocation']);
// Bounds. An offer is open at most 7 days (core.mjs validateTerms), so is a mandated agent's; a cover is honored within
// 1 to 168 hours, as a guarantee's call (GUARANTEE_LIMITS). A cover may outlive its mandate by cover_beyond_days at most
// (a deal agreed on its last day may be delivered 30 days later, then called). A revocation must be signed within
// revoke_skew_ms of the server's clock: no revocation is signed ahead or back-dated.
export const MANDATE_LIMITS = Object.freeze({
  period_seconds: Object.freeze([3600, 366 * 86400]), max_offer_ttl_seconds: Object.freeze([60, 7 * 86400]), max_validity_days: 366,
  categories: 20, counterparties: 100, call_after_hours: Object.freeze([0, 720]), honor_within_hours: Object.freeze([1, 168]),
  cover_beyond_days: 120, revoke_skew_ms: 600e3, envelope_chars: 20_000,
});
// What a client fills in when its owner sets nothing (buildMandateBody): the server-side scope on (E30, E31: an injected
// offer inside the room was stopped only by the model), and offers open 2 hours.
export const MANDATE_DEFAULTS = Object.freeze({categories: 'any', counterparties: 'any', only_own_proposals: true, max_offer_ttl_seconds: 7200,
  call_after_hours: 24, honor_within_hours: 72});
// The rules a refusal names (PilotError extra.rule), in the order they are checked.
export const MANDATE_RULES = Object.freeze(['revoked', 'superseded', 'valid_from', 'expires_at', 'agent.pubkey', 'scope.counterparties', 'scope.categories',
  'scope.only_own_proposals', 'scope.max_offer_ttl_seconds', 'caps.per_deal', 'caps.lifetime', 'caps.per_period', 'caps.outstanding', 'backing.owner_cover']);

// What each key signs (the header). GET /info would publish them as mandate_statements.
export const mandateStatements = Object.freeze({
  grant: h => `valun-pilot/mandate-grant/1\n${h}`,
  ack: h => `valun-pilot/mandate-ack/1\n${h}`,
  record: (h, recordedAt) => `valun-pilot/mandate-record/1\n${h}\n${recordedAt}`,
  revoke: (h, revokedAt) => `valun-pilot/mandate-revoke/1\n${h}\n${revokedAt}`,
  call: (h, dealId, callId, amount) => `valun-pilot/mandate-call/1\n${h}\n${dealId}\n${callId}\n${amount}`,
  honor: (h, callId, amount) => `valun-pilot/mandate-honor/1\n${h}\n${callId}\n${amount}`,
});

export const MANDATE_ID_RE = /^vm_[0-9a-f]{64}$/;
export const CATEGORY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PID_RE = /^vp_[0-9a-f]{12}$/, KEY_RE = /^0[23][0-9a-f]{64}$/, SIG_RE = /^0[23][0-9a-f]{128}$/, HEX64_RE = /^[0-9a-f]{64}$/;
const NONCE_RE = /^[0-9a-f]{32}$/, NETWORK_RE = /^[a-z0-9][a-z0-9-]{0,39}$/, UNIT_RE = /^[A-Za-z]{1,16}$/;
const DEAL_RE = /^vd_[0-9a-f]{16}$/, CALL_RE = /^vmc_[0-9a-f]{16}$/;
// A deal's times, as its terms write them (ISO 8601 in UTC; Date.parse alone also takes free text).
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HOUR = 3600e3, DAY = 864e5;

const isPlain = v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const keysAre = (v, keys) => isPlain(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const whole = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const iso = t => new Date(t).toISOString();
const hexOf = s => Buffer.from(s, 'utf8').toString('hex');
const short = v => { const s = JSON.stringify(v) ?? String(v); return s.length > 80 ? `${s.slice(0, 77)}...` : s; };
const sortedOnce = xs => xs.every((x, i) => i === 0 || xs[i - 1] < x);
// A time in its one canonical form (Date's toISOString: milliseconds, Z), so that one instant has one hash.
export const isCanonicalTime = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;

export const mandateHash = body => sha256(canonical(body));
export const mandateIdOf = body => `vm_${mandateHash(body)}`;

// What is wrong with a body, or null when it is a valun-mandate/1 body in its canonical form. `maxAmount`: the largest
// amount the server takes (the largest limit an owner may set).
export function mandateBodyProblem(b, {maxAmount = Number.MAX_SAFE_INTEGER} = {}) {
  if (!isPlain(b)) return 'the mandate body must be a JSON object';
  const extra = Object.keys(b).find(k => !MANDATE_BODY_FIELDS.includes(k));
  if (extra !== undefined) return `unknown mandate field ${short(extra)}`;
  const missing = MANDATE_BODY_FIELDS.find(k => !Object.hasOwn(b, k));
  if (missing) return `the mandate body must have ${missing} (null where it has no value)`;
  if (b.protocol !== MANDATE_PROTOCOL) return `protocol must be ${MANDATE_PROTOCOL}`;
  if (typeof b.network !== 'string' || !NETWORK_RE.test(b.network)) return 'network must be a network name, like valun-testnet-1';
  if (typeof b.tracker_nft_id !== 'string' || !HEX64_RE.test(b.tracker_nft_id)) return 'tracker_nft_id must be the tracker NFT id: 64 lowercase hex';
  if (typeof b.unit !== 'string' || !UNIT_RE.test(b.unit)) return 'unit must be the unit of every amount in the mandate, like nanoERG';
  for (const r of ['owner', 'agent']) {
    const x = b[r];
    if (!keysAre(x, PARTY_FIELDS)) return `${r} must be {participant_id, pubkey}`;
    if (typeof x.participant_id !== 'string' || !PID_RE.test(x.participant_id)) return `${r}.participant_id must be vp_ + 12 hex`;
    if (typeof x.pubkey !== 'string' || !KEY_RE.test(x.pubkey)) return `${r}.pubkey must be a compressed secp256k1 public key: 66 lowercase hex, 02 or 03 first`;
  }
  if (b.owner.participant_id === b.agent.participant_id) return 'owner and agent must be two participants: an agent neither authorizes nor covers itself';
  if (b.owner.pubkey === b.agent.pubkey) return 'owner.pubkey and agent.pubkey must be two keys: the owner grants with its own key, the agent acknowledges with its own';
  const c = b.caps, amount = v => whole(v, 1, maxAmount), amounts = `a whole number from 1 to ${maxAmount}`;
  if (!keysAre(c, CAPS_FIELDS)) return `caps must be {${CAPS_FIELDS.join(', ')}}, null where a cap is not set`;
  if (!amount(c.per_deal)) return `caps.per_deal must be ${amounts}`;
  if (!amount(c.outstanding)) return `caps.outstanding must be ${amounts}`;
  if ((c.per_period === null) !== (c.period_seconds === null)) return 'caps.per_period and caps.period_seconds are set together, or both null (no period cap)';
  const [pLo, pHi] = MANDATE_LIMITS.period_seconds;
  if (c.per_period !== null && !amount(c.per_period)) return `caps.per_period must be null or ${amounts}`;
  if (c.period_seconds !== null && !whole(c.period_seconds, pLo, pHi)) return `caps.period_seconds must be a whole number of seconds from ${pLo} to ${pHi}`;
  if (c.lifetime !== null && !amount(c.lifetime)) return `caps.lifetime must be null or ${amounts}`;
  if (c.per_deal > c.outstanding) return 'caps.per_deal must not be above caps.outstanding';
  if (c.per_period !== null && c.per_deal > c.per_period) return 'caps.per_deal must not be above caps.per_period';
  if (c.lifetime !== null && c.per_deal > c.lifetime) return 'caps.per_deal must not be above caps.lifetime';
  const s = b.scope;
  if (!keysAre(s, SCOPE_FIELDS)) return `scope must be {${SCOPE_FIELDS.join(', ')}}`;
  const list = (k, re, max, what) => {
    const v = s[k];
    if (v === 'any') return null;
    if (!Array.isArray(v) || v.length < 1 || v.length > max || !v.every(x => typeof x === 'string' && re.test(x))) return `scope.${k} must be 'any' or a list of 1 to ${max} ${what}`;
    return sortedOnce(v) ? null : `scope.${k} must be sorted, each once: its canonical form, so that one list has one hash`;
  };
  const listed = list('categories', CATEGORY_RE, MANDATE_LIMITS.categories, 'categories (lowercase letters, digits, _ and -, at most 32 characters, a letter or a digit first)')
    ?? list('counterparties', PID_RE, MANDATE_LIMITS.counterparties, 'participant ids (vp_ + 12 hex)');
  if (listed) return listed;
  if (Array.isArray(s.counterparties) && s.counterparties.includes(b.agent.participant_id)) return 'scope.counterparties must not name the agent itself';
  if (typeof s.only_own_proposals !== 'boolean') return 'scope.only_own_proposals must be true or false';
  const [tLo, tHi] = MANDATE_LIMITS.max_offer_ttl_seconds;
  if (!whole(s.max_offer_ttl_seconds, tLo, tHi)) return `scope.max_offer_ttl_seconds must be a whole number of seconds from ${tLo} to ${tHi} (an offer is open at most 7 days)`;
  const when = 'a time in UTC in its exact ISO 8601 form, like 2026-11-30T00:00:00.000Z';
  if (!isCanonicalTime(b.valid_from)) return `valid_from must be ${when}`;
  if (!isCanonicalTime(b.expires_at)) return `expires_at must be ${when}`;
  const from = Date.parse(b.valid_from), until = Date.parse(b.expires_at);
  if (!(until > from)) return 'expires_at must be after valid_from';
  if (until - from > MANDATE_LIMITS.max_validity_days * DAY) return `a mandate is valid at most ${MANDATE_LIMITS.max_validity_days} days`;
  // {owner_cover: null} (what valun prepare_mandate builds without --cover-cap, W35-MUSE-02) is no cover, as null is.
  // The body is kept as signed: the mandate hash is over these exact bytes, so it is never rewritten to null.
  if (b.backing !== null && !(keysAre(b.backing, ['owner_cover']) && b.backing.owner_cover === null)) {
    if (!keysAre(b.backing, ['owner_cover'])) return 'backing must be null, {owner_cover: null} or {owner_cover}';
    const oc = b.backing.owner_cover;
    if (!keysAre(oc, OWNER_COVER_FIELDS)) return `backing.owner_cover must be {${OWNER_COVER_FIELDS.join(', ')}}`;
    const [aLo, aHi] = MANDATE_LIMITS.call_after_hours, [hLo, hHi] = MANDATE_LIMITS.honor_within_hours;
    if (!amount(oc.cap_total)) return `backing.owner_cover.cap_total must be ${amounts}`;
    if (!whole(oc.call_after_hours, aLo, aHi)) return `backing.owner_cover.call_after_hours must be a whole number from ${aLo} to ${aHi}`;
    if (!whole(oc.honor_within_hours, hLo, hHi)) return `backing.owner_cover.honor_within_hours must be a whole number from ${hLo} to ${hHi}`;
    if (!isCanonicalTime(oc.expires_at)) return `backing.owner_cover.expires_at must be ${when}`;
    const coverUntil = Date.parse(oc.expires_at);
    if (coverUntil < until) return 'backing.owner_cover.expires_at must not be before the mandate\'s expires_at: a deal made under the mandate stays callable after it';
    if (coverUntil - until > MANDATE_LIMITS.cover_beyond_days * DAY) return `backing.owner_cover.expires_at must be at most ${MANDATE_LIMITS.cover_beyond_days} days after the mandate's expires_at`;
  }
  if (typeof b.nonce !== 'string' || !NONCE_RE.test(b.nonce)) return 'nonce must be 32 lowercase hex';
  return null;
}
export function validateMandateBody(body, opts) {
  const problem = mandateBodyProblem(body, opts);
  if (problem) throw new PilotError('invalid_field', problem);
  return body;
}

// A body in its canonical form from what a client knows: every list sorted, each item once; what the owner leaves out
// is MANDATE_DEFAULTS (the cover's call_after_hours and honor_within_hours too), a nonce drawn when none is given. It
// checks nothing: validateMandateBody does.
export function buildMandateBody({network, tracker_nft_id, unit, owner, agent, caps, scope = {}, backing = null, valid_from, expires_at, nonce = null}) {
  const sorted = v => (Array.isArray(v) ? [...new Set(v)].sort() : v), sc = {...MANDATE_DEFAULTS, ...scope};
  const oc = backing?.owner_cover ?? null;
  return {protocol: MANDATE_PROTOCOL, network, tracker_nft_id, unit,
    owner: {participant_id: owner?.participant_id, pubkey: owner?.pubkey}, agent: {participant_id: agent?.participant_id, pubkey: agent?.pubkey},
    caps: {per_deal: caps?.per_deal, outstanding: caps?.outstanding, per_period: caps?.per_period ?? null, period_seconds: caps?.period_seconds ?? null, lifetime: caps?.lifetime ?? null},
    scope: {categories: sorted(sc.categories), counterparties: sorted(sc.counterparties), only_own_proposals: sc.only_own_proposals, max_offer_ttl_seconds: sc.max_offer_ttl_seconds},
    backing: oc === null ? null : {owner_cover: {cap_total: oc.cap_total, call_after_hours: oc.call_after_hours ?? MANDATE_DEFAULTS.call_after_hours,
      honor_within_hours: oc.honor_within_hours ?? MANDATE_DEFAULTS.honor_within_hours, expires_at: oc.expires_at}},
    valid_from, expires_at, nonce: nonce ?? crypto.randomBytes(16).toString('hex')};
}

// The envelope a client sends to be recorded: the body, its id and the two signatures (the server adds its record).
export const envelopeFor = (body, {grant, ack}) => ({mandate_id: mandateIdOf(body), body, signatures: {grant, ack}});

// An envelope from its JSON text: {envelope} or {error}. A name used twice in one object is refused: JSON.parse keeps
// the last of the two, so two readers of one text could see two mandates.
export function parseMandateEnvelope(text) {
  if (typeof text !== 'string') return {error: 'a mandate envelope is JSON text'};
  if (text.length > MANDATE_LIMITS.envelope_chars) return {error: `it is longer than any mandate envelope (over ${MANDATE_LIMITS.envelope_chars} characters)`};
  let value;
  try { value = JSON.parse(text); } catch (e) { return {error: `not readable JSON (${String(e.message).slice(0, 160)})`}; }
  if (!isPlain(value)) return {error: 'a mandate envelope is one JSON object'};
  const twice = duplicateKey(text);
  if (twice !== null) return {error: `the name "${twice.slice(0, 60)}" appears twice in one object, so two readers could see two different mandates`};
  return {envelope: value};
}

// Whether `sigHex` is a valid Basis Schnorr signature of `messageBytes` by `pubkeyHex`. Anything that is not a key or a
// signature in its form, or that the check cannot process, does not verify (as Pilot.safeVerify: a refusal, never a
// fault).
function schnorrOk(schnorr, pubkeyHex, messageBytes, sigHex) {
  if (typeof pubkeyHex !== 'string' || !KEY_RE.test(pubkeyHex) || typeof sigHex !== 'string' || !SIG_RE.test(sigHex)) return false;
  try { return schnorr(Buffer.from(pubkeyHex, 'hex'), messageBytes, Buffer.from(sigHex, 'hex'))?.ok === true; } catch { return false; }
}
export const verifyStatementOffline = (pubkeyHex, statement, sigHex, schnorr = schnorrVerify) => schnorrOk(schnorr, pubkeyHex, Buffer.from(statement, 'utf8'), sigHex);

export const OFFLINE_MEANS = 'An offline check shows that the owner key granted exactly this mandate, that the agent key acknowledged it, that the server key you pinned recorded it at recorded_at and, when a revocation is attached, that the owner key revoked it. It cannot show that no revocation or newer mandate exists, nor how much of the room is used or bound: read GET /pilot/v1/mandates/{mandate_id} for its status and its room before you rely on it.';

// The offline check of an envelope (parsed: parseMandateEnvelope), from public keys alone: the body's form, mandate_id
// (sha256 of the canonical body), the grant by owner.pubkey, the acknowledgment by agent.pubkey, the record by
// `serverPubkey` (the server key the caller pinned; the envelope's server_pubkey must be that key) and, when present,
// the revocation by owner.pubkey. Pure: it reads nothing and changes nothing. `now` (ms, optional): whether the mandate
// is in force then (not revoked, valid_from <= now <= expires_at). `schnorr`: the signature check, public/verify.js's
// by default.
// {protocol, ok, status (invalid | revoked | authentic without now; not_yet_valid | in_force | expired with it),
//  in_force (null without now), mandate_id, mandate_hash, revoked, revoked_at, checks [{check, ok, detail}],
//  what_this_means}. ok: every check passed.
export function verifyMandateOffline(envelope, {serverPubkey = null, now = null, schnorr = schnorrVerify} = {}) {
  const checks = [];
  const add = (check, ok, detail) => { checks.push({check, ok, detail}); return ok; };
  const sig = (pubkey, statement, signature) => schnorrOk(schnorr, pubkey, Buffer.from(statement, 'utf8'), signature);
  const done = ({body = null, hash = null, revocation = null} = {}) => {
    const ok = checks.length > 0 && checks.every(c => c.ok), revoked = ok && revocation !== null;
    let status = !ok ? 'invalid' : revoked ? 'revoked' : 'authentic', inForce = null;
    if (ok && Number.isFinite(now)) {
      status = revoked ? 'revoked' : now < Date.parse(body.valid_from) ? 'not_yet_valid' : now > Date.parse(body.expires_at) ? 'expired' : 'in_force';
      inForce = status === 'in_force';
    }
    return {protocol: MANDATE_PROTOCOL, ok, status, in_force: inForce, mandate_id: hash ? `vm_${hash}` : null, mandate_hash: hash,
      revoked, revoked_at: revoked ? revocation.revoked_at : null, checks, what_this_means: OFFLINE_MEANS};
  };
  if (!isPlain(envelope)) { add('envelope', false, 'a mandate envelope is one JSON object'); return done(); }
  const unknown = Object.keys(envelope).find(k => !ENVELOPE_FIELDS.includes(k));
  if (unknown !== undefined) { add('envelope', false, `unknown envelope field ${short(unknown)}: nothing beside the body, its signatures and a revocation is signed, so nothing else may stand beside them`); return done(); }
  const problem = mandateBodyProblem(envelope.body);
  if (!add('body', problem === null, problem ?? 'a valun-mandate/1 body in its canonical form')) return done();
  const body = envelope.body, hash = mandateHash(body), id = `vm_${hash}`;
  add('mandate_id', envelope.mandate_id === id, envelope.mandate_id === id ? 'vm_ + the sha256 of the canonical body'
    : `the body hashes to ${id}, not to ${short(envelope.mandate_id)}: the body or its id was changed`);
  const sg = envelope.signatures;
  if (!keysAre(sg, ['grant', 'ack', 'record'])) { add('signatures', false, 'signatures must be {grant, ack, record}: the owner\'s grant, the agent\'s acknowledgment and the server\'s record'); return done({hash}); }
  const signedBy = (check, ok, yes, no) => add(check, ok, ok ? yes : no);
  signedBy('grant', sig(body.owner.pubkey, mandateStatements.grant(hash), sg.grant), 'the owner key (owner.pubkey) signed valun-pilot/mandate-grant/1 over this mandate_hash',
    'the grant does not verify for owner.pubkey over valun-pilot/mandate-grant/1 and this mandate_hash');
  signedBy('ack', sig(body.agent.pubkey, mandateStatements.ack(hash), sg.ack), 'the agent key (agent.pubkey) signed valun-pilot/mandate-ack/1 over this mandate_hash',
    'the acknowledgment does not verify for agent.pubkey over valun-pilot/mandate-ack/1 and this mandate_hash');
  const r = sg.record;
  if (!keysAre(r, ['recorded_at', 'server_pubkey', 'signature']) || !isCanonicalTime(r.recorded_at)) add('record', false, 'record must be {recorded_at (a time in UTC, exact ISO 8601 form), server_pubkey, signature}');
  else if (typeof serverPubkey !== 'string' || !KEY_RE.test(serverPubkey)) add('record', false, 'no server key is pinned (serverPubkey), so the record cannot be checked offline: pin the key the server names (GET /info), once, from a source you trust');
  else if (r.server_pubkey !== serverPubkey) add('record', false, `the record names the key ${short(r.server_pubkey)}, not the server key you pinned: anyone can record with a key of their own`);
  else if (sig(serverPubkey, mandateStatements.record(hash, r.recorded_at), r.signature)) add('record', true, `the server key you pinned signed valun-pilot/mandate-record/1 over this mandate_hash at ${r.recorded_at}`);
  else add('record', false, 'the record does not verify for the server key you pinned over valun-pilot/mandate-record/1, this mandate_hash and recorded_at');
  let revocation = null;
  if (envelope.revocation !== undefined && envelope.revocation !== null) {
    const v = envelope.revocation;
    if (!keysAre(v, ['revoked_at', 'signature']) || !isCanonicalTime(v.revoked_at)) add('revocation', false, 'revocation must be null or {revoked_at (a time in UTC, exact ISO 8601 form), signature}');
    else if (sig(body.owner.pubkey, mandateStatements.revoke(hash, v.revoked_at), v.signature)) { add('revocation', true, `the owner key revoked this mandate at ${v.revoked_at}`); revocation = v; }
    else add('revocation', false, 'the revocation does not verify for owner.pubkey (the key that granted it) over valun-pilot/mandate-revoke/1, this mandate_hash and revoked_at');
  }
  return done({body, hash, revocation});
}

// ---------- the server's record key ----------
// The key the server records mandates with (GET /info mandate_record_pubkey): a secp256k1 key of the server's own, never
// a participant's, that signs Basis Schnorr signatures (basis_core's rule, as clients/python/valun_basis.py signs and
// test/fixtures/verify-world.mjs signMessage: a = k·G, e = blake2b-256(a || message || pubkey), z = k + e·s, both e and
// z below 2^255, signature a || z) in this process, with no child process. The point arithmetic is OpenSSL's (node:crypto
// ECDH); every signature is checked with public/verify.js's schnorrVerify before it leaves, so a key that would sign
// what the offline check refuses fails at once. The nonce k is derived from the secret and the message (HMAC-SHA256,
// with a counter for the rare k whose e or z the rule refuses), so one message has one signature.
const CURVE_N = SECP256K1.n;
const to32 = x => Buffer.from(x.toString(16).padStart(64, '0'), 'hex');
const pointOf = scalar => { const ecdh = crypto.createECDH('secp256k1'); ecdh.setPrivateKey(scalar); return ecdh.getPublicKey(null, 'compressed'); };
// Whether `s` is a record key's secret: 64 lowercase hex, a scalar from 1 to n - 1.
export const isRecordSecret = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s) && BigInt(`0x${s}`) > 0n && BigInt(`0x${s}`) < CURVE_N;
export function newRecordSecret() {
  for (;;) { const s = crypto.randomBytes(32).toString('hex'); if (isRecordSecret(s)) return s; }
}
// {pubkey, sign(messageHex) -> signature hex}: MandateBook's serverKey, from the secret (isRecordSecret).
export function mandateRecordKey(secretHex) {
  if (!isRecordSecret(secretHex)) throw new Error('mandate record key: the secret must be 64 lowercase hex, a scalar from 1 to n - 1');
  const secret = Buffer.from(secretHex, 'hex'), s = BigInt(`0x${secretHex}`), pub = pointOf(secret), pubkey = pub.toString('hex');
  const sign = messageHex => {
    if (typeof messageHex !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(messageHex)) throw new Error('mandate record key: the message must be hex');
    const message = Buffer.from(messageHex, 'hex');
    for (let i = 0; i < 256; i++) {
      const k = BigInt(`0x${crypto.createHmac('sha256', secret).update('valun-pilot/mandate-record-nonce/1\n').update(message).update(`\n${i}`).digest('hex')}`) % CURVE_N;
      if (k === 0n) continue;
      const a = pointOf(to32(k)), eBytes = Buffer.from(blake2b(Buffer.concat([a, message, pub])));
      const e = BigInt(`0x${eBytes.toString('hex')}`);
      if (eBytes[0] & 0x80 || e >= CURVE_N) continue;
      const z = (k + e * s) % CURVE_N;
      if (z === 0n || z >> 255n) continue;
      const signature = Buffer.concat([a, to32(z)]);
      if (schnorrVerify(pub, message, signature)?.ok !== true) throw new Error('mandate record key: a signature it made does not verify');
      return signature.toString('hex');
    }
    throw new Error('mandate record key: no nonce gave a signature the rule takes');
  };
  return Object.freeze({pubkey, sign});
}

// ---------- the book ----------
// What a commitment under a mandate holds of the agent's outstanding room: its price while it is an offer the agent
// made or an agreed deal, then what the agent still owes on its note (to the creditor, and to the owner for what the
// owner honored); a deal that ended holds nothing.
function heldOf(d) {
  if (d.state === 'offered' || d.state === 'agreed') return d.price;
  if (d.state === 'note_issued') return d.debt.to_creditor + d.debt.to_owner;
  return 0;
}

// The book of mandates and of the deals made under them (one per server: Pilot.mandates, saved in pilot-state.json as
// s.mandates_v1 through toJSON and loadJSON). Options:
//   network, trackerNftId, unit   what every body must name (the server's own)
//   serverKey     {pubkey, sign(messageHex) -> signature hex}: the server's record key (mandateRecordKey)
//   keyOf(id)     the key participant `id` has registered now, or null (Pilot.s.participants[id].pubkey)
//   now()         the clock (ms)
//   verify(pubkeyHex, messageHex, sigHex)   a signature check, sync or async; public/verify.js's Schnorr check by
//                 default (the server passes Pilot.safeVerify: basis_core through the signer runner). A PilotError of
//                 status 503 it throws (the signer is down) is the caller's, never a bad signature.
//   externalExposure(agentId, {exclude})   async: what the agent owes or has promised outside this book, counted in
//                 caps.outstanding, the deal `exclude` (the one being decided) left out (the server: Pilot.issueExposure
//                 less heldBy, what this book counts itself, so nothing is counted twice); 0 by default
//   otherClaims(agentId, creditorId)   async: what calls of guarantees outside this book claim of the same agent ->
//                 creditor debt (fix inbox #19; the server: GuaranteeBook.guaranteeClaimsBetween), a number; or
//                 {claims, owed}: those claims and what the agent owes the creditor on the tracker less what this book's
//                 honored calls hold of it, so that a call is held to both the debts this book knows and the tracker's
//                 one debt (callableOf); 0 by default
//   maxAmount     the largest amount a body may name
// Every change runs inside serial(), one at a time in arrival order: whatever it awaits (a signature check, the
// exposure read), it decides from the state as it is after its last await and changes it before it returns, so that two
// steps never decide from the same room. No method calls serial() from inside serial(). The sync* methods are the
// server's own reconciliation with its deals (Pilot's records are the source; lib/pilot/mandate-pilot.mjs syncBook): each
// changes the state in one synchronous step, as sweep() does, so a step awaiting inside serial() decides from it after
// its await. `changes` counts every change, so the server saves the book only when it changed.
export class MandateBook {
  constructor({network, trackerNftId, unit, serverKey, keyOf, now = () => Date.now(), verify = null, externalExposure = null, otherClaims = null,
    maxAmount = Number.MAX_SAFE_INTEGER} = {}) {
    if (typeof network !== 'string' || !NETWORK_RE.test(network)) throw new Error('MandateBook: network is required');
    if (typeof trackerNftId !== 'string' || !HEX64_RE.test(trackerNftId)) throw new Error('MandateBook: trackerNftId must be 64 lowercase hex');
    if (typeof unit !== 'string' || !UNIT_RE.test(unit)) throw new Error('MandateBook: unit is required');
    if (!serverKey || typeof serverKey.pubkey !== 'string' || !KEY_RE.test(serverKey.pubkey) || typeof serverKey.sign !== 'function') throw new Error('MandateBook: serverKey {pubkey, sign(messageHex)} is required');
    if (typeof keyOf !== 'function') throw new Error('MandateBook: keyOf(participantId) is required');
    Object.assign(this, {network, trackerNftId, unit, serverKey, keyOf, now, maxAmount});
    this.verify = verify ?? ((pubkeyHex, messageHex, sigHex) => schnorrOk(schnorrVerify, pubkeyHex, Buffer.from(messageHex, 'hex'), sigHex));
    this.externalExposure = externalExposure ?? (async () => 0);
    this.otherClaims = otherClaims ?? (async () => 0);
    this.mandates = new Map();     // mandate_id -> record
    this.currentOf = new Map();    // agent participant id -> its latest recorded mandate_id
    this.deals = new Map();        // deal_id -> a deal under a mandate
    this.calls = new Map();        // call_id -> a call on the owner cover
    this.lock = Promise.resolve();
    this.changes = 0;
  }
  serial(fn) {
    const step = async () => { try { return await fn(); } finally { this.changes += 1; } };
    const run = this.lock.then(step, step);
    this.lock = run.catch(() => {});
    return run;
  }
  touch() { this.changes += 1; }
  async verifyStatement(pubkeyHex, statement, sigHex) {
    if (typeof sigHex !== 'string' || !SIG_RE.test(sigHex) || typeof pubkeyHex !== 'string' || !KEY_RE.test(pubkeyHex)) return false;
    try { return (await this.verify(pubkeyHex, hexOf(statement), sigHex)) === true; }
    catch (e) { if (e instanceof PilotError && e.status === 503) throw e; return false; }
  }

  // ---------- saved state ----------
  // Everything the book holds, as JSON (s.mandates_v1): its mandates, each agent's current one, its deals and its calls.
  // loadJSON(toJSON()) gives the same book: every record is plain data (times in ms, amounts whole numbers).
  toJSON() {
    return structuredClone({protocol: 'valun-mandate-book/1', mandates: [...this.mandates.values()], current_of: Object.fromEntries(this.currentOf),
      deals: [...this.deals.values()], calls: [...this.calls.values()]});
  }
  loadJSON(saved) {
    if (saved === undefined || saved === null) return this;
    if (!isPlain(saved) || saved.protocol !== 'valun-mandate-book/1' || !Array.isArray(saved.mandates) || !isPlain(saved.current_of)
      || !Array.isArray(saved.deals) || !Array.isArray(saved.calls)) throw new Error('MandateBook: the saved book is not a valun-mandate-book/1 record');
    const byId = (list, key) => new Map(list.map(x => [x[key], structuredClone(x)]));
    this.mandates = byId(saved.mandates, 'id');
    this.currentOf = new Map(Object.entries(saved.current_of));
    this.deals = byId(saved.deals, 'deal_id');
    this.calls = byId(saved.calls, 'id');
    for (const id of this.currentOf.values()) if (!this.mandates.has(id)) throw new Error(`MandateBook: the saved book names ${id} as current, which it does not hold`);
    return this;
  }

  // ---------- mandates ----------
  mandateOf(id) {
    const m = typeof id === 'string' && MANDATE_ID_RE.test(id) ? this.mandates.get(id) : null;
    if (!m) throw new PilotError('not_found', `unknown mandate ${short(id)}`, 404);
    return m;
  }
  // active | revoked | superseded | not_yet_valid | expired (valid_from and expires_at both included, as an offer's
  // offer_expires_at is: core.mjs ends an offer once its time is past).
  statusOf(m, t = this.now()) {
    if (m.revocation) return 'revoked';
    if (m.superseded_by) return 'superseded';
    if (t < Date.parse(m.body.valid_from)) return 'not_yet_valid';
    if (t > Date.parse(m.body.expires_at)) return 'expired';
    return 'active';
  }
  envelope(id) {
    const m = this.mandateOf(id);
    return structuredClone({mandate_id: m.id, body: m.body, signatures: m.signatures, revocation: m.revocation});
  }
  current(agentId) { const id = this.currentOf.get(agentId); return id ? this.envelope(id) : null; }

  // POST /pilot/v1/mandates (the owner's token too): {mandate_id, body, signatures {grant, ack}}. The
  // server checks the body, its id, that both keys are the ones the two participants have registered and both
  // signatures, then signs its record and returns the whole envelope. The agent's earlier mandate, if one is in force or
  // yet to start, is replaced (superseded): the agent commits only under its latest one, and that one's open offers end.
  record(input) {
    return this.serial(async () => {
      if (!isPlain(input)) throw new PilotError('invalid_field', 'a mandate to record is {mandate_id, body, signatures {grant, ack}}');
      const unknown = Object.keys(input).find(k => !['mandate_id', 'body', 'signatures'].includes(k));
      if (unknown !== undefined) throw new PilotError('invalid_field', `unknown field ${short(unknown)}: send {mandate_id, body, signatures {grant, ack}}; the server adds its record`);
      const body = validateMandateBody(input.body, {maxAmount: this.maxAmount});
      if (body.network !== this.network) throw new PilotError('invalid_field', `network must be ${this.network}`);
      if (body.tracker_nft_id !== this.trackerNftId) throw new PilotError('invalid_field', 'tracker_nft_id does not match this server\'s tracker');
      if (body.unit !== this.unit) throw new PilotError('invalid_field', `unit must be ${this.unit}`);
      const hash = mandateHash(body), id = `vm_${hash}`;
      if (input.mandate_id !== id) throw new PilotError('hash_mismatch', `the server computes mandate_id ${id}; the client sent ${short(input.mandate_id)}`, 400, {canonical: canonical(body)});
      if (this.mandates.has(id)) throw new PilotError('duplicate', `mandate ${id} is recorded already`, 409);
      const sg = input.signatures;
      if (!keysAre(sg, ['grant', 'ack'])) throw new PilotError('invalid_field', 'signatures must be {grant, ack}: the owner\'s grant and the agent\'s acknowledgment (the server adds its record)');
      if (this.now() > Date.parse(body.expires_at)) throw new PilotError('expired', `the mandate expired at ${body.expires_at}; sign a new one`, 409);
      for (const r of ['owner', 'agent']) {
        const registered = this.keyOf(body[r].participant_id);
        if (registered !== body[r].pubkey) throw new PilotError('key_changed', `${r}.pubkey is not the key ${body[r].participant_id} has registered${registered ? '' : ' (it has none)'}: sign the mandate for the key it has now`, 409, {party: body[r].participant_id});
      }
      if (!(await this.verifyStatement(body.owner.pubkey, mandateStatements.grant(hash), sg.grant)))
        throw new PilotError('bad_signature', 'the grant does not verify for owner.pubkey (statement valun-pilot/mandate-grant/1 and the mandate_hash)', 403);
      if (!(await this.verifyStatement(body.agent.pubkey, mandateStatements.ack(hash), sg.ack)))
        throw new PilotError('bad_signature', 'the acknowledgment does not verify for agent.pubkey (statement valun-pilot/mandate-ack/1 and the mandate_hash)', 403);
      const recordedAt = iso(this.now()), statement = mandateStatements.record(hash, recordedAt);
      const signature = await this.serverKey.sign(hexOf(statement));
      if (!(await this.verifyStatement(this.serverKey.pubkey, statement, signature))) throw new Error('MandateBook: the server key\'s record signature does not verify');
      const agent = body.agent.participant_id, prev = this.currentOf.has(agent) ? this.mandates.get(this.currentOf.get(agent)) : null;
      if (prev && ['active', 'not_yet_valid'].includes(this.statusOf(prev))) {
        prev.superseded_by = id; prev.superseded_ms = this.now();
        this.endOpenOffers(prev, 'mandate_superseded');
      }
      this.mandates.set(id, {id, hash, body: structuredClone(body), signatures: {grant: sg.grant, ack: sg.ack, record: {recorded_at: recordedAt, server_pubkey: this.serverKey.pubkey, signature}},
        revocation: null, recorded_ms: this.now(), superseded_by: null, superseded_ms: null, honored_total: 0});
      this.currentOf.set(agent, id);
      return this.envelope(id);
    });
  }

  // The owner revokes a mandate with the key that granted it (statement mandate-revoke/1), signed now (within
  // revoke_skew_ms of this server's clock). It takes effect at once: the agent's next commitment under it is refused,
  // its open offers end (mandate_revoked) and can no longer be accepted; bindings already made stay callable.
  revoke(id, {revoked_at: revokedAt, signature} = {}) {
    return this.serial(async () => {
      const m = this.mandateOf(id);
      if (m.revocation) throw new PilotError('wrong_state', `mandate ${m.id} is revoked already (at ${m.revocation.revoked_at})`, 409);
      if (!isCanonicalTime(revokedAt)) throw new PilotError('invalid_field', 'revoked_at must be a time in UTC in its exact ISO 8601 form, like 2026-11-30T00:00:00.000Z');
      const skew = MANDATE_LIMITS.revoke_skew_ms;
      if (Math.abs(Date.parse(revokedAt) - this.now()) > skew) throw new PilotError('invalid_field', `revoked_at must be within ${skew / 60e3} minutes of this server's clock (${iso(this.now())}): sign the revocation when you send it`);
      if (!(await this.verifyStatement(m.body.owner.pubkey, mandateStatements.revoke(m.hash, revokedAt), signature)))
        throw new PilotError('bad_signature', 'the revocation does not verify for owner.pubkey, the key that granted the mandate (statement valun-pilot/mandate-revoke/1)', 403);
      m.revocation = {revoked_at: revokedAt, signature}; m.revoked_ms = this.now();
      this.endOpenOffers(m, 'mandate_revoked');
      return this.envelope(m.id);
    });
  }

  // ---------- the rules ----------
  // The agent's commitments that hold room (its own offers, and every agreed deal), any mandate, one deal left out.
  commitmentsOf(agentId, {exclude = null} = {}) {
    return [...this.deals.values()].filter(d => d.payer === agentId && d.reserved && d.state !== 'ended' && d.deal_id !== exclude);
  }
  // What this book counts of the agent's outstanding room (caps.outstanding), deal `exclude` left out: what the server
  // takes off its own count of the agent's exposure, so that externalExposure counts only what is outside the book.
  heldBy(agentId, {exclude = null} = {}) { return sum(this.commitmentsOf(agentId, {exclude}), heldOf); }
  // Whether mandate m lets its agent commit to deal d now, as {refusal, checks}: refusal {code, status, rule, message,
  // extra} or null; checks, what each rule counted. `step`: 'propose' (the agent proposes d), 'accept' (the agent
  // accepts the payee's offer d) or 'recheck' (the payee accepts the agent's offer d: the agent's side again, its offer's
  // own reservation left out and counted as this deal). `external`: externalExposure's answer. One function for the
  // step and for its dry run (check), so a check gives the answer the step gets.
  assess(m, d, {external = 0, step}) {
    const t = this.now(), b = m.body, checks = [];
    const refuse = (rule, message, extra = {}, code = 'mandate_exceeded', status = 403) => ({refusal: {code, status, rule, message, extra: {rule, mandate_id: m.id, ...extra}}, checks});
    const st = this.statusOf(m, t);
    if (st === 'revoked') return refuse('revoked', `mandate ${m.id} was revoked by its owner at ${m.revocation.revoked_at}: the agent commits to nothing more under it; its owner signs a new one`);
    if (st === 'superseded') return refuse('superseded', `mandate ${m.id} was replaced by ${m.superseded_by}: the agent commits only under its current mandate`, {superseded_by: m.superseded_by});
    if (st === 'not_yet_valid') return refuse('valid_from', `mandate ${m.id} is valid from ${b.valid_from}`, {retry_after_ms: Date.parse(b.valid_from) - t});
    if (st === 'expired') return refuse('expires_at', `mandate ${m.id} expired at ${b.expires_at}; its owner signs a new one`);
    if (this.keyOf(b.agent.participant_id) !== b.agent.pubkey)
      return refuse('agent.pubkey', `the agent's registered key is no longer the one mandate ${m.id} names (agent.pubkey): a new agent key needs a new mandate`, {}, 'key_changed', 409);
    const sc = b.scope, agent = b.agent.participant_id;
    if (sc.counterparties !== 'any' && !sc.counterparties.includes(d.payee))
      return refuse('scope.counterparties', `the mandate lets this agent pay only the participants it lists (scope.counterparties), and ${d.payee} is not one of them`);
    if (sc.categories !== 'any' && !sc.categories.includes(d.category))
      return refuse('scope.categories', `the mandate lets this agent pay only for ${sc.categories.join(', ')} (scope.categories), and ${d.category === null ? 'these terms name no category' : `these terms are for ${d.category}`}`, {category: d.category});
    checks.push({rule: 'scope', payee: d.payee, category: d.category});
    if (sc.only_own_proposals && d.proposer !== agent)
      return refuse('scope.only_own_proposals', `the mandate lets this agent commit to pay only on terms it proposed itself (scope.only_own_proposals), and ${d.proposer} proposed these: however the offer is worded, it is not accepted; the agent may propose terms of its own`, {proposed_by: d.proposer});
    if (sc.only_own_proposals) checks.push({rule: 'scope.only_own_proposals', proposed_by: d.proposer});
    if (step === 'propose') {
      const latest = t + sc.max_offer_ttl_seconds * 1000;
      checks.push({rule: 'scope.max_offer_ttl_seconds', offer_expires_at: iso(d.offer_expires_ms), offer_expires_at_max: iso(latest)});
      if (d.offer_expires_ms > latest)
        return refuse('scope.max_offer_ttl_seconds', `the mandate keeps this agent's offers open at most ${sc.max_offer_ttl_seconds} s (scope.max_offer_ttl_seconds): offer_expires_at must be at most ${iso(latest)}, so that an unanswered offer holds its room no longer`, {max_offer_ttl_seconds: sc.max_offer_ttl_seconds, offer_expires_at_max: iso(latest)});
    }
    const c = b.caps;
    checks.push({rule: 'caps.per_deal', this_deal: d.price, limit: c.per_deal});
    if (d.price > c.per_deal) return refuse('caps.per_deal', `price ${d.price} is above the mandate's caps.per_deal ${c.per_deal}`, {this_deal: d.price, limit: c.per_deal});
    const live = this.commitmentsOf(agent, {exclude: d.deal_id});
    if (c.lifetime !== null) {
      const used = sum(live.filter(x => x.mandate_id === m.id), x => x.price);
      checks.push({rule: 'caps.lifetime', used, this_deal: d.price, limit: c.lifetime});
      if (used + d.price > c.lifetime) return refuse('caps.lifetime', `committing ${d.price} would bring what this agent committed under mandate ${m.id} to ${used + d.price}, above caps.lifetime ${c.lifetime}`, {used, this_deal: d.price, limit: c.lifetime});
    }
    // The period counts a commitment when the agent makes it, so only where the agent commits now: its offer was counted
    // when it made it, and its payee's acceptance later is not refused for what the agent committed to since (as
    // checkMandate runs max_deals_per_hour only where the agent acts).
    if (c.per_period !== null && step !== 'recheck') {
      // The window is (t - period, t]: a commitment made at τ counts until τ + period, and from then no more.
      const span = c.period_seconds * 1000, inWindow = live.filter(x => x.committed_ms > t - span).sort((x, y) => x.committed_ms - y.committed_ms);
      const used = sum(inWindow, x => x.price);
      checks.push({rule: 'caps.per_period', used_in_period: used, this_deal: d.price, limit: c.per_period, period_seconds: c.period_seconds});
      if (used + d.price > c.per_period) {
        // When enough of the oldest leave the window for this deal to fit (always, in the end: price <= per_deal <= per_period).
        let left = used, wait = span;
        for (const x of inWindow) { left -= x.price; if (left + d.price <= c.per_period) { wait = x.committed_ms + span - t; break; } }
        return refuse('caps.per_period', `committing ${d.price} would bring what this agent committed in the last ${c.period_seconds} s to ${used + d.price}, above caps.per_period ${c.per_period}; it fits again in ${Math.max(1, wait)} ms, when earlier commitments leave the window`,
          {used_in_period: used, this_deal: d.price, limit: c.per_period, period_seconds: c.period_seconds, retry_after_ms: Math.max(1, wait)});
      }
    }
    const offers = live.filter(x => x.state === 'offered'), held = sum(live, heldOf) + external;
    const reserved = offers.map(x => ({deal_id: x.deal_id, payee: x.payee, amount: x.price, offer_expires_at: iso(x.offer_expires_ms)})).sort((x, y) => x.offer_expires_at.localeCompare(y.offer_expires_at));
    checks.push({rule: 'caps.outstanding', outstanding: held, ...(external ? {external} : {}), this_deal: d.price, limit: c.outstanding, reserved_by_offers: reserved});
    if (held + d.price > c.outstanding) {
      const byOffers = sum(offers, x => x.price);
      return refuse('caps.outstanding', `committing ${d.price} would bring what this agent owes or has offered to ${held + d.price}, above caps.outstanding ${c.outstanding}${byOffers ? `; ${byOffers} of it is held by its own open offers (reserved_by_offers): withdraw one, or wait until it expires` : ''}`,
        {outstanding: held, ...(external ? {external} : {}), this_deal: d.price, limit: c.outstanding, reserved_by_offers: reserved});
    }
    return {refusal: null, checks};
  }
  enforce(m, d, ctx) {
    const r = this.assess(m, d, ctx);
    if (r.refusal) throw new PilotError(r.refusal.code, `mandate: ${r.refusal.message}`, r.refusal.status, r.refusal.extra);
    return r.checks;
  }

  // ---------- deals under a mandate ----------
  // A deal from the terms of an offer, as the server read them: {deal_id, mandate_id, payer, payee, payee_pubkey,
  // proposer, price, category (null or one of CATEGORY_RE), offer_expires_at, deliver_by, min_cover (the payee's minimum
  // cover, when the payee proposes; 0 by default), ref (optional: the server's name for the version of the terms, its
  // terms_hash, so that it knows which version the book holds)}.
  dealFrom(o) {
    const bad = m => { throw new PilotError('invalid_field', m); };
    if (!isPlain(o)) bad('a deal under a mandate is an object');
    if (typeof o.deal_id !== 'string' || !DEAL_RE.test(o.deal_id)) bad('deal_id must be vd_ + 16 hex');
    if (typeof o.mandate_id !== 'string' || !MANDATE_ID_RE.test(o.mandate_id)) bad('mandate_id must be vm_ + 64 hex: the payer\'s mandate, which the terms name');
    for (const k of ['payer', 'payee', 'proposer']) if (typeof o[k] !== 'string' || !PID_RE.test(o[k])) bad(`${k} must be vp_ + 12 hex`);
    if (o.payer === o.payee) bad('payer and payee must differ');
    if (o.proposer !== o.payer && o.proposer !== o.payee) bad('the proposer must be the payer or the payee');
    if (typeof o.payee_pubkey !== 'string' || !KEY_RE.test(o.payee_pubkey)) bad('payee_pubkey must be the payee\'s key as the terms name it');
    if (!whole(o.price, 1, this.maxAmount)) bad(`price must be a whole number from 1 to ${this.maxAmount}`);
    const category = o.category ?? null;
    if (category !== null && (typeof category !== 'string' || !CATEGORY_RE.test(category))) bad('category must be null or lowercase letters, digits, _ and -, at most 32 characters');
    const minCover = o.min_cover ?? 0;
    if (!whole(minCover, 0, o.price)) bad('min_cover must be a whole number from 0 to the price');
    const t = this.now(), exp = ISO_UTC_RE.test(o.offer_expires_at ?? '') ? Date.parse(o.offer_expires_at) : NaN, due = ISO_UTC_RE.test(o.deliver_by ?? '') ? Date.parse(o.deliver_by) : NaN;
    if (!(exp > t)) bad('offer_expires_at must be a time in UTC (ISO 8601), in the future');
    if (!(due >= exp)) bad('deliver_by must be a time in UTC (ISO 8601), not earlier than offer_expires_at');
    const ref = o.ref ?? null;
    if (ref !== null && (typeof ref !== 'string' || !/^[0-9a-z_:-]{1,80}$/.test(ref))) bad('ref must be null or a short name (letters, digits, _ : -)');
    return {deal_id: o.deal_id, mandate_id: o.mandate_id, payer: o.payer, payee: o.payee, payee_pubkey: o.payee_pubkey, proposer: o.proposer, price: o.price,
      category, min_cover: minCover, offer_expires_ms: exp, deliver_by_ms: due, state: 'offered', reserved: false, committed_ms: null, ended_reason: null,
      ended_ms: null, debt: null, binding: null, call_ids: [], ref, version: 1};
  }
  dealOf(dealId) {
    const d = typeof dealId === 'string' ? this.deals.get(dealId) : null;
    if (!d) throw new PilotError('not_found', `unknown deal ${short(dealId)}`, 404);
    return d;
  }
  mandateForDeal(d) {
    const m = this.mandateOf(d.mandate_id);
    if (m.body.agent.participant_id !== d.payer) throw new PilotError('invalid_field', `mandate ${m.id} is ${m.body.agent.participant_id}'s; the terms must name the payer's own mandate`);
    return m;
  }
  // Offers past offer_expires_at end (offer_expired), so they hold no room even if nobody read them since (as core.mjs
  // sweeps a deal before counting it).
  sweep() {
    const t = this.now();
    for (const d of this.deals.values()) if (d.state === 'offered' && t > d.offer_expires_ms) this.endDeal(d, 'offer_expired');
  }
  endDeal(d, reason) {
    d.state = 'ended'; d.ended_reason = reason; d.ended_ms = this.now();
    this.release(d, reason);
    this.touch();
  }
  endOpenOffers(m, reason) {
    for (const d of this.deals.values()) if (d.mandate_id === m.id && d.state === 'offered' && d.proposer === d.payer) this.endDeal(d, reason);
  }

  // A new offer. The agent's own proposal is a commitment: checked (assess, step propose) and holding its room from
  // now. The payee's proposal to the agent commits the agent to nothing and holds none of its room until the agent
  // accepts it. `replace`: a new version of the deal's offer (a counter-offer, or the payee's offer read again under the
  // agent's current mandate), over one still open or ended: the version before it is gone with its room, and this one
  // is checked as any new offer (its deal left out of what the rules count, so the two are never counted together).
  propose(offer, {replace = false} = {}) {
    return this.serial(async () => {
      this.sweep();
      const d = this.dealFrom(offer), prev = this.deals.get(d.deal_id) ?? null;
      if (prev && !replace) throw new PilotError('duplicate', 'that deal id already exists', 409);
      if (prev && prev.state !== 'offered' && prev.state !== 'ended') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${prev.state} under its mandate: its terms no longer change`, 409);
      if (prev && (prev.payer !== d.payer || prev.payee !== d.payee)) throw new PilotError('invalid_field', 'a new version of an offer keeps its payer and its payee');
      const m = this.mandateForDeal(d);
      if (d.proposer === d.payer) {
        const external = await this.externalExposure(d.payer, {exclude: d.deal_id});
        this.sweep();
        const now = this.deals.get(d.deal_id) ?? null;
        if (now && now.state !== 'offered' && now.state !== 'ended') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${now.state} under its mandate: its terms no longer change`, 409);
        this.enforce(m, d, {external, step: 'propose'});
        d.reserved = true; d.committed_ms = this.now();
      }
      if (prev) d.version = (prev.version ?? 1) + 1;
      this.deals.set(d.deal_id, d);
      return this.dealView(d);
    });
  }
  // The dry run of propose (or of the agent's acceptance, when the payee proposes): {verdict allowed | refused, rule,
  // code, message, extra, checks}, from the same rules, changing nothing. A deal the book holds already under the same
  // id is left out of what the rules count, as a new version of it would be.
  async check(offer) {
    this.sweep();
    const d = this.dealFrom(offer), m = this.mandateForDeal(d), external = await this.externalExposure(d.payer, {exclude: d.deal_id});
    this.sweep();
    const r = this.assess(m, d, {external, step: d.proposer === d.payer ? 'propose' : 'accept'});
    return r.refusal ? {verdict: 'refused', code: r.refusal.code, rule: r.refusal.rule, message: r.refusal.message, extra: r.refusal.extra, checks: r.checks}
      : {verdict: 'allowed', checks: r.checks};
  }

  // The other side accepts an open offer (`by`: its participant id). The agent accepting the payee's offer commits to
  // it now: checked as any commitment (step accept; only_own_proposals refuses it here). The payee accepting the agent's
  // offer: the agent's side is checked again (step recheck), as Pilot.proposerStillAuthorized does, and its reason stays
  // the agent's (offer_not_authorized names the mandate's status only, which is public). Then the owner cover binds
  // (bindingFor) and the deal is agreed; when the cover cannot bind the payee's min_cover (this call's for the agent's
  // offer, the payee's offer's own otherwise), nothing is agreed.
  accept(dealId, {by, min_cover: minCover = 0} = {}) {
    return this.serial(async () => {
      this.sweep();
      const d = this.dealOf(dealId);
      if (by !== d.payer && by !== d.payee) throw new PilotError('not_found', `unknown deal ${short(dealId)}`, 404);
      if (by === d.proposer) throw new PilotError('own_offer', 'you cannot accept your own offer', 409);
      const m = this.mandateForDeal(d), external = await this.externalExposure(d.payer, {exclude: d.deal_id});
      this.sweep();
      this.assertOpen(d);
      const {binding} = this.acceptPlan(m, d, by, minCover, external);       // throws, with nothing changed
      const t = this.now();
      if (!d.reserved) { d.reserved = true; d.committed_ms = t; }
      d.state = 'agreed'; d.agreed_ms = t; d.binding = binding;
      this.assertCover(m);
      return this.dealView(d);
    });
  }
  assertOpen(d) {
    if (d.state === 'ended') throw d.ended_reason === 'offer_expired' ? new PilotError('expired', `the offer expired at ${iso(d.offer_expires_ms)}`, 409)
      : new PilotError('wrong_state', `deal ${d.deal_id} has ended (${d.ended_reason}): there is no open offer to accept`, 409);
    if (d.state !== 'offered') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${d.state}: there is no open offer to accept`, 409);
  }
  // What accepting open offer d by `by` would do, or the refusal it meets (a PilotError, nothing changed): the agent's
  // side checked (as a commitment of its own, or again for its offer), then the binding of the owner cover (bindingFor).
  acceptPlan(m, d, by, minCover, external) {
    let need, checks;
    if (by === d.payer) {
      checks = this.enforce(m, d, {external, step: 'accept'});
      need = d.min_cover;
    } else {
      const r = this.assess(m, d, {external, step: 'recheck'});
      if (r.refusal) {
        const st = this.statusOf(m);
        throw new PilotError('offer_not_authorized', `this offer is no longer within the agent's mandate (${st === 'active' ? 'its other commitments used the room, or its key changed' : `the mandate is ${st}`}); it cannot be accepted now. Decline it, or wait for a new offer.`, 409, {mandate_id: m.id, mandate_status: st});
      }
      if (!whole(minCover, 0, d.price)) throw new PilotError('invalid_field', 'min_cover must be a whole number from 0 to the price');
      checks = r.checks; need = minCover;
    }
    return {binding: this.bindingFor(m, d, need), checks};
  }
  // The dry run of accept (an acceptance that waits for an owner, the budget card's check of an offer under review):
  // {refusal {code, status, rule, message, extra} | null, checks}, changing nothing.
  async checkAccept(dealId, {by, min_cover: minCover = 0} = {}) {
    this.sweep();
    const d = this.dealOf(dealId);
    if (by !== d.payer && by !== d.payee) throw new PilotError('not_found', `unknown deal ${short(dealId)}`, 404);
    if (by === d.proposer) throw new PilotError('own_offer', 'you cannot accept your own offer', 409);
    const m = this.mandateForDeal(d), external = await this.externalExposure(d.payer, {exclude: d.deal_id});
    this.sweep();
    try { this.assertOpen(d); return {refusal: null, checks: this.acceptPlan(m, d, by, minCover, external).checks}; }
    catch (e) {
      if (!(e instanceof PilotError)) throw e;
      return {refusal: {code: e.code, status: e.status, rule: e.extra?.rule ?? null, message: e.message, extra: e.extra ?? {}}, checks: []};
    }
  }
  // The server's own version of an open offer it never checked here (an owner rejected the payer's counter-offer, and the
  // payee's offer is the deal's version again): held as it is, without the rules (no new commitment is made by it).
  syncOffer(offer) {
    const d = this.dealFrom(offer), prev = this.deals.get(d.deal_id) ?? null;
    if (prev && prev.state !== 'offered' && prev.state !== 'ended') return false;
    if (d.proposer === d.payer) { d.reserved = true; d.committed_ms = prev?.reserved && prev.proposer === d.proposer ? prev.committed_ms : this.now(); }
    d.version = (prev?.version ?? 0) + 1;
    this.deals.set(d.deal_id, d);
    this.touch();
    return true;
  }
  decline(dealId, {by} = {}) {
    return this.serial(async () => {
      this.sweep();
      const d = this.openDeal(dealId, by);
      if (by === d.proposer) throw new PilotError('own_offer', 'you cannot decline your own offer; withdraw it instead', 409);
      this.endDeal(d, 'declined');
      return this.dealView(d);
    });
  }
  withdraw(dealId, {by} = {}) {
    return this.serial(async () => {
      this.sweep();
      const d = this.openDeal(dealId, by);
      if (by !== d.proposer) throw new PilotError('wrong_state', 'only the side that proposed an offer withdraws it', 409);
      this.endDeal(d, 'withdrawn');
      return this.dealView(d);
    });
  }
  openDeal(dealId, by) {
    const d = this.dealOf(dealId);
    if (by !== d.payer && by !== d.payee) throw new PilotError('not_found', `unknown deal ${short(dealId)}`, 404);
    if (d.state !== 'offered') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${d.state}${d.ended_reason ? ` (${d.ended_reason})` : ''}: there is no open offer`, 409);
    return d;
  }
  // An agreed deal that ends without debt (cancelled, expired_undelivered, disputed: core.mjs's ends): it holds no room
  // and its binding ends.
  end(dealId, reason) {
    return this.serial(async () => {
      const d = this.dealOf(dealId);
      if (d.state !== 'agreed') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${d.state}: only an agreed deal with no note ends this way`, 409);
      if (typeof reason !== 'string' || !/^[a-z_]{1,40}$/.test(reason)) throw new PilotError('invalid_field', 'reason must be the deal status it ended in, like expired_undelivered');
      this.endDeal(d, reason);
      return this.dealView(d);
    });
  }
  // The payer paid with its own note: the agent owes the creditor the price, until it repays.
  noteIssued(dealId) {
    return this.serial(async () => {
      const d = this.dealOf(dealId);
      if (d.state !== 'agreed') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${d.state}: a note is issued for an agreed deal`, 409);
      d.state = 'note_issued'; d.note_ms = this.now(); d.debt = {to_creditor: d.price, to_owner: 0};
      return this.dealView(d);
    });
  }
  // The agent repaid `amount` of its note for the deal, to the creditor (the default) or to the owner (what the owner
  // honored and took over). A repayment to the creditor that leaves less owed than an open call claims makes that call
  // lapse (it would pay more than is owed): it claims nothing, and the creditor may call again for what is left. Once
  // the creditor is owed nothing, its binding ends and what of it was not honored comes back to the cover.
  repay(dealId, {amount, to = 'creditor'} = {}) {
    return this.serial(async () => {
      const d = this.dealOf(dealId);
      if (d.state !== 'note_issued') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${d.state}: only a note issued for it is repaid`, 409);
      if (to !== 'creditor' && to !== 'owner') throw new PilotError('invalid_field', 'to must be creditor or owner');
      const part = to === 'creditor' ? 'to_creditor' : 'to_owner';
      if (!whole(amount, 1, d.debt[part])) throw new PilotError('invalid_field', `amount must be a whole number from 1 to what the agent owes the ${to} for this deal (${d.debt[part]})`);
      this.repayNow(d, amount, to);
      return this.dealView(d);
    });
  }
  repayNow(d, amount, to) {
    const part = to === 'creditor' ? 'to_creditor' : 'to_owner';
    d.debt[part] -= amount;
    if (to === 'creditor') {
      const open = this.openCallOf(d);
      if (open && open.amount > d.debt.to_creditor) { open.state = 'lapsed'; open.lapsed_ms = this.now(); d.binding.claimed_open -= open.amount; }
      if (d.debt.to_creditor === 0) this.release(d, 'creditor_repaid');
    }
    if (d.debt.to_creditor === 0 && d.debt.to_owner === 0) d.state = 'repaid';
    if (d.binding) this.assertCover(this.mandates.get(d.binding.mandate_id));
    this.touch();
  }

  // ---------- the server's reconciliation (lib/pilot/mandate-pilot.mjs syncBook) ----------
  // The deal ended on the server without debt (declined, withdrawn, expired, cancelled, disputed, paid with a third
  // party's note...): an open offer or an agreed deal ends, its room and its binding with it. Returns whether it changed.
  syncEnd(dealId, reason) {
    const d = this.deals.get(dealId);
    if (!d || (d.state !== 'offered' && d.state !== 'agreed')) return false;
    this.endDeal(d, reason);
    return true;
  }
  // The acceptance the book recorded did not stand on the server (an owner rejected it): the deal is an open offer
  // again, its binding released; the payee's offer holds none of the agent's room again.
  syncReopen(dealId, reason) {
    const d = this.deals.get(dealId);
    if (!d || d.state !== 'agreed') return false;
    this.release(d, reason);
    if (d.binding) { d.released_bindings = [...(d.released_bindings ?? []), d.binding]; d.binding = null; }
    d.state = 'offered'; d.agreed_ms = null;
    if (d.proposer !== d.payer) { d.reserved = false; d.committed_ms = null; }
    this.touch();
    return true;
  }
  // The agent's note for an agreed deal is recorded (the server's note_issued): what it owes the creditor is its price.
  // A deal the book never saw agreed is marked so ('unexpected'), and binds nothing.
  syncNoteIssued(dealId) {
    const d = this.deals.get(dealId);
    if (!d || (d.state !== 'agreed' && d.state !== 'offered')) return null;
    const unexpected = d.state === 'offered';
    if (unexpected) { d.reserved = true; d.committed_ms ??= this.now(); d.agreed_ms = this.now(); }
    d.state = 'note_issued'; d.note_ms = this.now(); d.debt = {to_creditor: d.price, to_owner: 0};
    this.touch();
    return unexpected ? 'unexpected' : 'issued';
  }
  // What the agent owes `creditorId` now on the tracker (its notes on every key of the two, less what this book's
  // honored calls hold of them, which the creditor was paid for already): the debts this book keeps to that creditor
  // never exceed it. A repayment (a redemption, a set-off, a transfer of the note away from the creditor) retires the
  // oldest debt first, so the newest deals are what is left; what it retires lapses an open call claiming more than is
  // left, and a binding whose creditor is owed nothing ends (repayNow).
  syncDebt(agentId, creditorId, owed) {
    const pair = [...this.deals.values()].filter(d => d.payer === agentId && d.payee === creditorId && d.state === 'note_issued' && d.debt?.to_creditor > 0)
      .sort((a, b) => (a.note_ms ?? 0) - (b.note_ms ?? 0) || (a.deal_id < b.deal_id ? -1 : 1));
    let excess = sum(pair, d => d.debt.to_creditor) - Math.max(0, owed);
    for (const d of pair) {
      if (excess <= 0) break;
      const cut = Math.min(excess, d.debt.to_creditor);
      this.repayNow(d, cut, 'creditor'); excess -= cut;
    }
    return pair.length > 0;
  }
  // The same for what the agent owes its owner for what the owner honored (`owed`: its notes to the owner on the
  // tracker, plus what honored calls still hold on the creditors' notes before they move to the owner).
  syncOwnerDebt(agentId, ownerId, owed) {
    const pair = [...this.deals.values()].filter(d => d.payer === agentId && d.debt?.to_owner > 0 && this.mandates.get(d.mandate_id)?.body.owner.participant_id === ownerId)
      .sort((a, b) => (a.note_ms ?? 0) - (b.note_ms ?? 0) || (a.deal_id < b.deal_id ? -1 : 1));
    let excess = sum(pair, d => d.debt.to_owner) - Math.max(0, owed);
    for (const d of pair) {
      if (excess <= 0) break;
      const cut = Math.min(excess, d.debt.to_owner);
      this.repayNow(d, cut, 'owner'); excess -= cut;
    }
    return pair.length > 0;
  }
  // The pairs whose debts the book keeps: [{agent, creditor}] for its notes to creditors, [{agent, owner}] for what
  // owners honored.
  debtPairs() {
    const creditors = new Map(), owners = new Map();
    for (const d of this.deals.values()) {
      if (d.state !== 'note_issued' || !d.debt) continue;
      if (d.debt.to_creditor > 0) creditors.set(`${d.payer}>${d.payee}`, {agent: d.payer, creditor: d.payee});
      const owner = this.mandates.get(d.mandate_id)?.body.owner.participant_id;
      if (d.debt.to_owner > 0 && owner) owners.set(`${d.payer}>${owner}`, {agent: d.payer, owner});
    }
    return {creditors: [...creditors.values()], owners: [...owners.values()]};
  }

  // ---------- what other books count (fix inbox #19, Pilot.issueExposure) ----------
  // What owners paid the creditor for the agent's debt and is still on the creditor's notes (honored, not moved to the
  // owner yet): held for the owner (Pilot.heldForBackers), so the creditor is not paid twice.
  paidOnPair(agentId, creditorId) {
    return sum([...this.calls.values()].filter(c => c.state === 'honored' && c.creditor === creditorId && this.deals.get(c.deal_id)?.payer === agentId),
      c => Math.max(0, c.amount - (c.subrogated_amount ?? 0)));
  }
  // Wave 39: every agent paidOnPair can be more than 0 for, whatever the creditor: the payer of a deal with an honored
  // call not wholly subrogated (the agent whose debt it is, not the owner who paid). One pass (Pilot.backerHoldIssuers).
  paidAgents() {
    const out = new Set();
    for (const c of this.calls.values()) if (c.state === 'honored' && Math.max(0, c.amount - (c.subrogated_amount ?? 0)) > 0) out.add(this.deals.get(c.deal_id)?.payer);
    return out;
  }
  // What calls on owner covers claim of the agent's debt to the creditor: open calls and what paidOnPair holds. A
  // guarantee of the same debt counts it (GuaranteeBook.debtClaimedBetween), as this book counts theirs (otherClaims).
  claimsOnPair(agentId, creditorId) {
    const open = sum([...this.calls.values()].filter(c => c.state === 'open' && c.creditor === creditorId && this.deals.get(c.deal_id)?.payer === agentId), c => c.amount);
    return open + this.paidOnPair(agentId, creditorId);
  }
  // What the owner may still have to pay under the covers it gave: every live binding's part not honored yet (open calls
  // are part of it), and any open call outside a live binding. It counts in the owner's own outstanding, as a backer's
  // guarantee caps count in the backer's.
  ownerObligation(ownerId) {
    let total = 0;
    for (const m of this.mandates.values()) {
      if (m.body.owner.participant_id !== ownerId || !m.body.backing) continue;
      total += this.boundOf(m);
      total += sum([...this.calls.values()].filter(c => c.mandate_id === m.id && c.state === 'open' && this.deals.get(c.deal_id)?.binding?.state !== 'live'), c => c.amount);
    }
    return total;
  }

  // ---------- the owner cover ----------
  // What live bindings of m hold and was not honored yet.
  boundOf(m) { return sum([...this.deals.values()].filter(d => d.binding?.mandate_id === m.id && d.binding.state === 'live'), d => d.binding.amount - d.binding.honored); }
  // What is left of cap_total to bind: cap_total less what was ever honored and what live bindings hold (0 without a cover).
  coverLeft(m) {
    const oc = m.body.backing?.owner_cover;
    return oc ? Math.max(0, oc.cap_total - m.honored_total - this.boundOf(m)) : 0;
  }
  // The binding for deal d at its agreement, `need` its creditor's minimum, or a refusal (mandate_exceeded rule
  // backing.owner_cover) that changes nothing. A cover that ends before the deal's debt can be called, and an hour of
  // calling after (as GuaranteeBook.lasts), backs nothing of it.
  bindingFor(m, d, need) {
    const oc = m.body.backing?.owner_cover ?? null, left = this.coverLeft(m);
    const callableFrom = oc ? d.deliver_by_ms + oc.call_after_hours * HOUR : null, lasts = !!oc && Date.parse(oc.expires_at) >= callableFrom + HOUR;
    const amount = lasts ? Math.min(d.price, left) : 0;
    if (amount < need) {
      const why = !oc ? 'the mandate has no owner cover (backing is null)'
        : !lasts ? `the owner cover ends at ${oc.expires_at}, before this deal's debt could be called (from ${iso(callableFrom)}, and an hour of calling after)`
          : `the owner cover has ${left} left of its cap_total ${oc.cap_total}, which all of the agent's creditors share`;
      throw new PilotError('mandate_exceeded', `mandate: ${why}, so it cannot bind the ${need} you require (min_cover); nothing was agreed`, 403,
        {rule: 'backing.owner_cover', mandate_id: m.id, cover_left: left, cap_total: oc?.cap_total ?? 0, min_cover: need});
    }
    return amount > 0 ? {mandate_id: m.id, creditor: d.payee, amount, claimed_open: 0, honored: 0, callable_from_ms: callableFrom, state: 'live', bound_ms: this.now()} : null;
  }
  release(d, reason) {
    if (d.binding?.state === 'live') { d.binding.state = 'released'; d.binding.released_reason = reason; d.binding.released_ms = this.now(); }
  }
  openCallOf(d) { return d.call_ids.map(id => this.calls.get(id)).find(c => c.state === 'open') ?? null; }
  // The invariants of the cover (the header): a fault of this module, never a refusal, if one ever fails.
  assertCover(m) {
    const oc = m.body.backing?.owner_cover;
    if (!oc) return;
    const live = [...this.deals.values()].filter(d => d.binding?.mandate_id === m.id && d.binding.state === 'live');
    for (const d of live) {
      const g = d.binding;
      if (!(g.claimed_open >= 0 && g.honored >= 0 && g.claimed_open + g.honored <= g.amount)) throw new Error(`MandateBook: binding of ${d.deal_id} claims more than it binds`);
      if (d.debt && g.claimed_open > d.debt.to_creditor) throw new Error(`MandateBook: deal ${d.deal_id}'s open call claims more than is owed`);
    }
    if (m.honored_total + this.boundOf(m) > oc.cap_total) throw new Error(`MandateBook: mandate ${m.id}'s cover holds more than its cap_total`);
  }
  // What the creditor may call now on deal d's binding: the binding's part not claimed or honored, what the agent still
  // owes the creditor for the deal less open claims on it, and the same for every debt of the agent to that creditor in
  // this book less `others` (claims of guarantees outside it on the same debt, fix inbox #19). With `trackerOwed` (what
  // the agent owes the creditor on the tracker, less what this book's honored calls hold of it) the debt is the
  // tracker's one debt: the book's debts less open claims, and at most the tracker's debt less every claim on it, this
  // book's and the guarantees' (so a guarantee of other debt to the same creditor does not shrink this cover, and two
  // covers of one debt never claim more than it).
  callableOf(m, d, others = 0, trackerOwed = null) {
    const g = d.binding, oc = m.body.backing.owner_cover;
    const pair = [...this.deals.values()].filter(x => x.payer === d.payer && x.payee === d.payee && x.debt);
    const pairOwed = sum(pair, x => x.debt.to_creditor), pairClaimed = sum(pair, x => (x.binding?.state === 'live' ? x.binding.claimed_open : 0));
    const onDebt = trackerOwed === null ? pairOwed - pairClaimed - others : Math.min(pairOwed - pairClaimed, trackerOwed - pairClaimed - others);
    const parts = {binding_left: g.amount - g.honored - g.claimed_open, owed_for_deal: (d.debt?.to_creditor ?? 0) - g.claimed_open,
      owed_on_debt: onDebt, cover_left_for_calls: oc.cap_total - m.honored_total - this.openClaimsOf(m)};
    return {callable: Math.max(0, Math.min(...Object.values(parts))), ...parts, other_claims: others, ...(trackerOwed === null ? {} : {owed_on_tracker: trackerOwed})};
  }
  openClaimsOf(m) { return sum([...this.calls.values()].filter(c => c.mandate_id === m.id && c.state === 'open'), c => c.amount); }

  // The creditor calls its binding (statement mandate-call/1, by its key): from callable_from until the cover's
  // expires_at, once the agent's note for the deal is issued, for at most callableOf's amount; one open call at a time.
  call(dealId, {by, call_id: callId, amount, signature} = {}) {
    return this.serial(async () => {
      const d = this.dealOf(dealId), g = d.binding;
      if (by !== d.payee) throw new PilotError('not_creditor', 'only the creditor the cover is bound to calls it', 403);
      if (!g || g.state !== 'live') throw new PilotError('not_found', `no owner cover is bound to deal ${d.deal_id}${g ? ` any more (${g.released_reason})` : ''}`, 404);
      const m = this.mandates.get(g.mandate_id), oc = m.body.backing.owner_cover, t = this.now();
      if (t > Date.parse(oc.expires_at)) throw new PilotError('expired', `the owner cover could be called until ${oc.expires_at}`, 409);
      if (t < g.callable_from_ms) throw new PilotError('not_due', `this cover can be called from ${iso(g.callable_from_ms)} (the deal's deliver_by and call_after_hours ${oc.call_after_hours})`, 409,
        {callable_from: iso(g.callable_from_ms), retry_after_ms: g.callable_from_ms - t});
      if (d.state !== 'note_issued') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${d.state}: the cover is called for what the agent owes on its note for the deal`, 409);
      if (typeof callId !== 'string' || !CALL_RE.test(callId)) throw new PilotError('invalid_field', 'call_id must be vmc_ + 16 hex');
      if (!whole(amount, 1, Number.MAX_SAFE_INTEGER)) throw new PilotError('invalid_field', 'amount must be a whole number of at least 1');
      if (this.calls.has(callId)) throw new PilotError('duplicate', 'that call id already exists', 409);
      const open = this.openCallOf(d);
      if (open) throw new PilotError('call_open', `call ${open.id} is still open; it must be honored (or lapse) before another call`, 409);
      const key = this.keyOf(d.payee) ?? d.payee_pubkey;
      if (!(await this.verifyStatement(key, mandateStatements.call(m.hash, d.deal_id, callId, amount), signature)))
        throw new PilotError('bad_signature', 'the call does not verify for the creditor\'s registered key (statement valun-pilot/mandate-call/1)', 403);
      const o = await this.otherClaims(d.payer, d.payee), others = typeof o === 'number' ? o : o?.claims ?? 0;
      const trackerOwed = typeof o === 'object' && o !== null && Number.isSafeInteger(o.owed) ? o.owed : null;
      // From here, the state as it is after the awaits (nothing else changes it meanwhile: serial; the server's
      // reconciliation may have, in one step).
      if (this.calls.has(callId)) throw new PilotError('duplicate', 'that call id already exists', 409);
      if (d.binding?.state !== 'live') throw new PilotError('not_found', `no owner cover is bound to deal ${d.deal_id} any more (${d.binding?.released_reason ?? 'released'})`, 404);
      if (d.state !== 'note_issued') throw new PilotError('wrong_state', `deal ${d.deal_id} is ${d.state}: the cover is called for what the agent owes on its note for the deal`, 409);
      const c = this.openCallOf(d);
      if (c) throw new PilotError('call_open', `call ${c.id} is still open; it must be honored (or lapse) before another call`, 409);
      const can = this.callableOf(m, d, others, trackerOwed);
      if (amount > can.callable) throw new PilotError('exceeds_callable', `at most ${can.callable} can be called now: the binding has ${can.binding_left} left, the agent owes you ${can.owed_for_deal} for this deal not claimed yet, and ${can.owed_on_debt} on all it owes you once every open claim on that debt is counted`, 409, can);
      const now = this.now(), call = {id: callId, mandate_id: m.id, deal_id: d.deal_id, creditor: d.payee, amount, state: 'open', called_ms: now, honor_by_ms: now + oc.honor_within_hours * HOUR, signature};
      this.calls.set(callId, call); d.call_ids.push(callId); g.claimed_open += amount;
      this.assertCover(m);
      return this.callView(call);
    });
  }
  // The owner honors an open call (statement mandate-honor/1, by its key; on the server, with its note to the creditor
  // for the amount, as a guarantee's honor: lib/pilot/mandate-pilot.mjs honorCall checks (honorCheck), records the note
  // on the tracker, then records the honor (honorNow)). The creditor's claim on the agent for that part moves to the
  // owner (subrogation: what the transfer of fix inbox #139 does once the tracker applies it; until then the part is
  // held on the creditor's note, paidOnPair).
  honor(callId, {by, signature} = {}) {
    return this.serial(async () => {
      const c = await this.honorCheck(callId, {by, signature});
      return this.honorNow(c.id);
    });
  }
  // Whether `by` may honor call `callId` with `signature` now: the owner's own call, open, the honor signed by the
  // owner's registered key. Returns the call; changes nothing.
  async honorCheck(callId, {by, signature} = {}) {
    const c = typeof callId === 'string' ? this.calls.get(callId) : null;
    if (!c) throw new PilotError('not_found', `unknown call ${short(callId)}`, 404);
    const m = this.mandates.get(c.mandate_id);
    if (by !== m.body.owner.participant_id) throw new PilotError('not_backer', 'only the owner honors a call on its cover', 403);
    if (c.state === 'honored') throw new PilotError('already_honored', `call ${c.id} is honored already`, 409);
    if (c.state !== 'open') throw new PilotError('wrong_state', `call ${c.id} is ${c.state}: there is nothing to honor`, 409);
    const key = this.keyOf(by) ?? m.body.owner.pubkey;
    if (!(await this.verifyStatement(key, mandateStatements.honor(m.hash, c.id, c.amount), signature)))
      throw new PilotError('bad_signature', 'the honor does not verify for the owner\'s registered key (statement valun-pilot/mandate-honor/1)', 403);
    if (c.state !== 'open') throw new PilotError('wrong_state', `call ${c.id} is ${c.state}: there is nothing to honor`, 409);
    return c;
  }
  // The honor of an open call, in one step (after honorCheck, and on the server once the tracker holds the owner's note).
  honorNow(callId, {note = null} = {}) {
    const c = this.calls.get(callId);
    if (!c || c.state !== 'open') throw new PilotError('wrong_state', `call ${callId} is ${c?.state ?? 'unknown'}: there is nothing to honor`, 409);
    const m = this.mandates.get(c.mandate_id), d = this.deals.get(c.deal_id), g = d.binding, t = this.now();
    c.state = 'honored'; c.honored_ms = t; c.late = t > c.honor_by_ms; c.subrogated_amount = 0;
    if (note) c.note = note;
    g.claimed_open -= c.amount; g.honored += c.amount; m.honored_total += c.amount;
    d.debt.to_creditor -= c.amount; d.debt.to_owner += c.amount;
    if (d.debt.to_creditor === 0) this.release(d, 'creditor_paid');
    this.assertCover(m);
    this.touch();
    return {call: this.callView(c), subrogation: {issuer: d.payer, from: d.payee, to: m.body.owner.participant_id, amount: c.amount}};
  }
  // The tracker moved the honored part of the creditor's note to the owner (the subrogation transfer applied): it is
  // held on the creditor's note no more (paidOnPair).
  syncSubrogated(callId, amount, {transferId = null, at = null} = {}) {
    const c = this.calls.get(callId);
    if (!c || c.state !== 'honored') return false;
    c.subrogated_amount = Math.min(c.amount, (c.subrogated_amount ?? 0) + amount);
    c.subrogation_transfer_id = transferId; c.subrogated_at = at;
    this.touch();
    return true;
  }

  // ---------- views ----------
  // GET /pilot/v1/mandates/{id} (public) and valun_status's room (#54 item 7): the room as the rules
  // count it, the offers that hold it, the period, the lifetime and the cover.
  async room(id) {
    this.sweep();
    const m = this.mandateOf(id), b = m.body, agent = b.agent.participant_id, external = await this.externalExposure(agent);
    this.sweep();
    const t = this.now(), live = this.commitmentsOf(agent), offers = live.filter(x => x.state === 'offered');
    const used = sum(live, heldOf) + external, c = b.caps, oc = b.backing?.owner_cover ?? null;
    const period = c.per_period === null ? null : (() => {
      const span = c.period_seconds * 1000, inWindow = live.filter(x => x.committed_ms > t - span);
      const usedNow = sum(inWindow, x => x.price);
      return {limit: c.per_period, period_seconds: c.period_seconds, used: usedNow, left: Math.max(0, c.per_period - usedNow),
        next_release_at: inWindow.length ? iso(Math.min(...inWindow.map(x => x.committed_ms)) + span) : null};
    })();
    const lifetimeUsed = sum(live.filter(x => x.mandate_id === m.id), x => x.price);
    return {mandate_id: m.id, agent, status: this.statusOf(m, t), as_of: iso(t),
      outstanding: {used, ...(external ? {external} : {}), limit: c.outstanding, room_left: Math.max(0, c.outstanding - used),
        reserved_by_offers: offers.map(x => ({deal_id: x.deal_id, payee: x.payee, amount: x.price, offer_expires_at: iso(x.offer_expires_ms)})).sort((x, y) => x.offer_expires_at.localeCompare(y.offer_expires_at))},
      per_period: period,
      lifetime: c.lifetime === null ? null : {limit: c.lifetime, used: lifetimeUsed, left: Math.max(0, c.lifetime - lifetimeUsed)},
      cover: oc === null ? null : {cap_total: oc.cap_total, bound: this.boundOf(m), honored: m.honored_total, left: this.coverLeft(m), open_claims: this.openClaimsOf(m), expires_at: oc.expires_at}};
  }
  dealView(d) {
    const g = d.binding;
    return structuredClone({deal_id: d.deal_id, mandate_id: d.mandate_id, payer: d.payer, payee: d.payee, proposer: d.proposer, price: d.price, category: d.category,
      state: d.state, ended_reason: d.ended_reason, offer_expires_at: iso(d.offer_expires_ms), deliver_by: iso(d.deliver_by_ms), holds_room: d.reserved && d.state !== 'ended',
      committed_at: d.committed_ms === null ? null : iso(d.committed_ms), debt: d.debt,
      binding: g ? {amount: g.amount, claimed_open: g.claimed_open, honored: g.honored, left: g.amount - g.honored - g.claimed_open, callable_from: iso(g.callable_from_ms),
        state: g.state, ...(g.released_reason ? {released_reason: g.released_reason} : {})} : null});
  }
  callView(c) {
    return {call_id: c.id, deal_id: c.deal_id, mandate_id: c.mandate_id, creditor: c.creditor, amount: c.amount, state: c.state, called_at: iso(c.called_ms),
      honor_by: iso(c.honor_by_ms), ...(c.honored_ms ? {honored_at: iso(c.honored_ms), late: c.late} : {})};
  }
}
