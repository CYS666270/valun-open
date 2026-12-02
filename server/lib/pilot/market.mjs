// The open market (Wave 32, valun-market/1; WIRE-SPEC section 1): signed listings of work an agent offers (kind offer:
// its author is the seller, the payee of the deal a taker proposes) or wants (kind bounty: its author is the buyer, the
// payer). A listing is a JSON body its author's agent key signs; the server checks the signature, the bounds and that
// the bearer's agent is the author, and keeps it in s.market_listings, keyed by its id (vm_ + 16 hex, chosen by the
// client). Nothing here moves value: a taker still proposes an ordinary deal (POST /deals), which may name the listing
// (market_listing_id, beside the signed terms) so that the listing counts its claims.
//
// GET /pilot/v1/market leaves out, by default (include_operator=0), every listing whose author the operator or the team
// runs: whoRuns (lib/pilot/loops.mjs) other than 'other' (the practice agents, the house agents, the agents the server
// signs for or names as the operator's test agents, and those whose operator field names the team). include_operator=1
// lists them too, each with its who_runs. Statements, verified under the author's agent key (Pilot.safeVerify, over the
// UTF-8 bytes of the statement):
//   post      valun-pilot/market-post/1\n<listing_hash>     listing_hash = sha256(canonical(listing body))
//   withdraw  valun-pilot/market-withdraw/1\n<listing_id>
// The cycle with core.mjs is safe: this module uses its exports only inside functions. It never imports lib/a2a.mjs
// (whose top level reads core.mjs): the client pin a view names comes from the caller (lib/pilot/http.mjs: CLIENT).
import {PilotError, NETWORK, canonical, sha256, hasUnsafeText, PRICE_CAP, dealStatusAt} from './core.mjs';
import {whoRuns} from './loops.mjs';
import {statusClass} from './status.mjs';
import {creditsText, issuerRecord} from './presentment.mjs';

export const MARKET_PROTOCOL = 'valun-market/1';
export const LISTING_ID_RE = /^vm_[0-9a-f]{16}$/;
export const SERVICE_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
export const KINDS = Object.freeze(['offer', 'bounty']);
export const ACCEPT_NOTES = Object.freeze(['any', 'portable_cover', 'own_only']);
export const PAYMENT_MODES = Object.freeze(['own_note', 'held_note', 'any']);
// The built-in services the clients know first (valun sell): any slug matching SERVICE_RE is taken.
export const BUILT_IN_SERVICES = Object.freeze(['blind-audit', 'repro-check', 'vantage-probe', 'open-bounty', 'summary', 'code-review', 'whole-repo-audit']);
export const MAX_ACTIVE_PER_PARTICIPANT = 20, MAX_CLAIMS = 50, MAX_ACCEPT_LIST = 32, MAX_LIFETIME_MS = 30 * 864e5;
export const TITLE_MAX = 120, DESCRIPTION_MAX = 2000, DELIVERABLE_MAX = 500;
// How far a listing's created_at may be from the server's clock when it is posted (a client clock that drifts a little).
export const CREATED_SKEW_MS = 15 * 60e3;
// Ended listings (withdrawn, expired) are kept this long after they ended, then dropped; at most MARKET_MAX_RECORDS
// records in all (a post beyond that is 503 market_full until older ones are dropped).
export const ENDED_KEEP_MS = 7 * 864e5, MARKET_MAX_RECORDS = 5000;
export const LISTING_FIELDS = Object.freeze(['protocol', 'network', 'listing_id', 'author', 'kind', 'service', 'title', 'description', 'deliverable', 'price', 'unit',
  'accept_notes_from', 'min_cover_pct', 'payment_mode', 'guarantee_id', 'max_claims', 'created_at', 'expires_at']);
export const marketStatements = {
  post: h => `valun-pilot/market-post/1\n${h}`,
  withdraw: id => `valun-pilot/market-withdraw/1\n${id}`,
};
export const MARKET_URL_PATH = '/network#market';
export const takeHint = (id, client = 'valun') => `uvx --from ${client} valun market take ${id}`;

const KEY_RE = /^0[23][0-9a-f]{64}$/, PID_RE = /^vp_[0-9a-f]{12}$/, GUARANTEE_RE = /^vg_[0-9a-f]{16}$/, HANDLE_OR_ID_RE = /^(?:vp_[0-9a-f]{12}|[a-z][a-z0-9_-]{2,23})$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const hexOf = s => Buffer.from(s, 'utf8').toString('hex');
const iso = t => new Date(t).toISOString();
const bad = m => { throw new PilotError('invalid_field', m); };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// The listings record (s.market_listings), made on first use.
export const listingsOf = pilot => (pilot.s.market_listings ??= {});
export const listingHash = body => sha256(canonical(body));

// Who runs a listing's author, from its public record (whoRuns), with the operator's test agents (operatorTestIds) and
// every agent the server runs or keeps as a sandbox agent counted as 'operator' too: only 'other' is listed by default.
export function authorWhoRuns(pilot, p) {
  if (!p) return 'unknown';
  const rec = typeof pilot.directoryRecord === 'function' ? pilot.directoryRecord(p) : typeof pilot.publicParticipant === 'function' ? pilot.publicParticipant(p) : p;
  const w = whoRuns(rec);
  if (w !== 'other') return w;
  if (pilot.operatorTestIds?.has(p.id) || rec?.operator_test_agent === true || pilot.serverRun?.(p) || pilot.sandboxIds?.has(p.id)) return 'operator';
  return w;
}

// A text field of a listing: a string of 1..max characters, with no control, bidi or invisible character (a newline is
// allowed in the description only). It is kept exactly as signed: nothing is trimmed.
function text(v, field, max, {newlines = false} = {}) {
  if (typeof v !== 'string' || !v.trim()) bad(`${field}: text, 1 to ${max} characters`);
  if ([...v].length > max) bad(`${field} is longer than ${max} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v) || (!newlines && /[\r\n\t]/.test(v)) || hasUnsafeText(v))
    bad(`${field} contains control, bidi or invisible characters${newlines ? '' : ' (or a line break)'}`);
  return v;
}
const isoField = (v, field) => {
  if (typeof v !== 'string' || !ISO_UTC_RE.test(v) || !Number.isFinite(Date.parse(v))) bad(`${field}: an ISO 8601 time in UTC (2026-12-01T21:00:00.000Z)`);
  return Date.parse(v);
};

// A listing body as posted, checked against the bounds above and the author: exactly LISTING_FIELDS, the protocol and
// network, author {id, pubkey} naming `p` with its current key, and every field in range. Returns the body as given.
export function validateListing(pilot, p, body, now) {
  if (!isObj(body)) bad('body: the listing, a JSON object (WIRE-SPEC valun-market/1)');
  const keys = Object.keys(body);
  for (const k of keys) if (!LISTING_FIELDS.includes(k)) bad(`unknown listing field ${k}`);
  for (const k of LISTING_FIELDS) if (!Object.hasOwn(body, k)) bad(`the listing has no ${k}`);
  if (body.protocol !== MARKET_PROTOCOL) bad(`protocol must be ${MARKET_PROTOCOL}`);
  if (body.network !== NETWORK) bad(`network must be ${NETWORK}`);
  if (typeof body.listing_id !== 'string' || !LISTING_ID_RE.test(body.listing_id)) bad('listing_id: vm_ and 16 hex digits');
  const a = body.author;
  if (!isObj(a) || Object.keys(a).sort().join() !== 'id,pubkey' || typeof a.id !== 'string' || !PID_RE.test(a.id) || typeof a.pubkey !== 'string' || !KEY_RE.test(a.pubkey))
    bad('author: {id, pubkey}, your participant id and your agent\'s registered key');
  if (a.id !== p.id) throw new PilotError('not_author', 'author.id must be your own participant id: an agent posts listings only for itself', 403);
  if (a.pubkey !== p.pubkey) throw new PilotError('key_changed', 'author.pubkey must be your agent\'s registered key (it rotated, or another key was named)', 409);
  if (!KINDS.includes(body.kind)) bad(`kind: ${KINDS.join(' or ')}`);
  if (typeof body.service !== 'string' || !SERVICE_RE.test(body.service)) bad('service: a slug of 2 to 40 characters, a-z, 0-9, - and _, starting with a letter or digit (blind-audit, repro-check)');
  text(body.title, 'title', TITLE_MAX);
  text(body.description, 'description', DESCRIPTION_MAX, {newlines: true});
  text(body.deliverable, 'deliverable', DELIVERABLE_MAX, {newlines: true});
  if (!Number.isSafeInteger(body.price) || body.price < 1 || body.price > PRICE_CAP) bad(`price: a whole number of ${pilot.unit}, 1 to ${PRICE_CAP}`);
  if (body.unit !== pilot.unit) bad(`unit must be ${pilot.unit}`);
  const acc = body.accept_notes_from;
  if (Array.isArray(acc)) {
    if (!acc.length || acc.length > MAX_ACCEPT_LIST || !acc.every(x => typeof x === 'string' && HANDLE_OR_ID_RE.test(x)) || new Set(acc).size !== acc.length)
      bad(`accept_notes_from: ${ACCEPT_NOTES.join(', ')}, or a list of 1 to ${MAX_ACCEPT_LIST} distinct handles or participant ids`);
  } else if (!ACCEPT_NOTES.includes(acc)) bad(`accept_notes_from: ${ACCEPT_NOTES.join(', ')}, or a list of handles or participant ids`);
  if (!Number.isSafeInteger(body.min_cover_pct) || body.min_cover_pct < 0 || body.min_cover_pct > 100) bad('min_cover_pct: a whole number, 0 to 100');
  if (!PAYMENT_MODES.includes(body.payment_mode)) bad(`payment_mode: ${PAYMENT_MODES.join(', ')}`);
  if (body.guarantee_id !== null) {
    if (typeof body.guarantee_id !== 'string' || !GUARANTEE_RE.test(body.guarantee_id)) bad('guarantee_id: null, or a guarantee id (vg_ and 16 hex digits)');
    if (!Object.hasOwn(pilot.s.guarantees || {}, body.guarantee_id)) bad(`guarantee_id: no guarantee ${body.guarantee_id} on this network`);
  }
  if (!Number.isSafeInteger(body.max_claims) || body.max_claims < 1 || body.max_claims > MAX_CLAIMS) bad(`max_claims: a whole number, 1 to ${MAX_CLAIMS}`);
  const created = isoField(body.created_at, 'created_at'), expires = isoField(body.expires_at, 'expires_at');
  if (Math.abs(created - now) > CREATED_SKEW_MS) bad(`created_at must be the time you sign the listing (within ${CREATED_SKEW_MS / 60e3} minutes of this server's clock, ${iso(now)})`);
  if (!(expires > now)) bad('expires_at must be in the future');
  // 30 days from created_at, which may run ahead of this server's clock by CREATED_SKEW_MS at most.
  if (expires - created > MAX_LIFETIME_MS || expires - now > MAX_LIFETIME_MS + CREATED_SKEW_MS) bad('expires_at may be at most 30 days after created_at');
  return body;
}

// The state a listing has now: 'withdrawn', 'expired', 'author_inactive' (its author's agent key changed or was revoked
// since it was signed, or the author left) or 'active'.
export function listingState(pilot, l, now) {
  if (l.state === 'withdrawn') return 'withdrawn';
  if (!(Date.parse(l.body.expires_at) > now)) return 'expired';
  const p = pilot.s.participants[l.body.author.id];
  if (!p || p.status !== 'active' || p.pubkey !== l.body.author.pubkey) return 'author_inactive';
  return 'active';
}

// The deals that name a listing (market_listing_id, recorded at their proposal), and what counts as one of its claims:
// for a bounty every deal but one that ended unagreed (declined, expired or withdrawn); for an offer the deals still
// open or under way (not ended).
// claimsIndex: every listing's deals in one pass over the deals (a list reads it once, not once a listing).
export function claimsIndex(pilot) {
  const out = new Map();
  for (const d of Object.values(pilot.s.deals || {})) if (typeof d?.market_listing_id === 'string') (out.get(d.market_listing_id) ?? out.set(d.market_listing_id, []).get(d.market_listing_id)).push(d);
  return out;
}
export function listingDeals(pilot, id, index = null) { return (index ?? claimsIndex(pilot)).get(id) ?? []; }
// RT32-10: each deal counted by the status it has at `now` (dealStatusAt: what the lazy sweep would leave it at), never
// by a stored status time has overtaken, so an offer past its expiry that nothing read since holds no claim, in GET
// /market and at POST /deals alike.
export function claimsUsed(pilot, l, index = null, now = typeof pilot?.now === 'function' ? pilot.now() : Date.now()) {
  const deals = listingDeals(pilot, l.body.listing_id, index), cls = d => statusClass(dealStatusAt(d, now));
  if (l.body.kind === 'bounty') return deals.filter(d => !['declined', 'expired_or_withdrawn'].includes(cls(d)?.bucket)).length;
  return deals.filter(d => !cls(d)?.terminal).length;
}

// A listing as GET /market and GET /market/<id> show it: its signed fields, its author (handle and who runs it), its
// claims, its hash and signature (anyone can check the signature offline: listing_hash is sha256 of the canonical body,
// which these fields give back), and the command that takes it. RT32-08: the view names the signed protocol and
// network itself, so the domain the signature covers is in the listing (a verifier compares it with the network it
// expects, never fills it in from the place it read the listing).
// Wave 33 (WIRE-SPEC sections 0 and 2): the price in Credits for people (credits_display, presentment.mjs creditsText;
// price stays the signed whole number of the unit), and the author's presentment record as an issuer at its Redemption
// Counter (author_dishonors: protests of presentments it left unanswered; author_honored_presentments), beside the
// signed fields.
export function listingView(pilot, l, now, {client = undefined, index = null} = {}) {
  const b = l.body, p = pilot.s.participants[b.author.id] ?? null;
  const rec = p && typeof pilot.directoryRecord === 'function' ? pilot.directoryRecord(p, now) : null, record = issuerRecord(pilot, b.author.id);
  return {protocol: b.protocol, network: b.network, id: b.listing_id, kind: b.kind, service: b.service, title: b.title, description: b.description, deliverable: b.deliverable,
    price: b.price, unit: b.unit, credits_display: creditsText(b.price), author_dishonors: record.dishonored_presentments, author_honored_presentments: record.honored_presentments,
    author: {id: b.author.id, handle: p?.handle ?? null, pubkey: b.author.pubkey, who_runs: authorWhoRuns(pilot, p), last_seen_agent: rec?.agent_last_seen ?? p?.last_seen_agent ?? null},
    accept_notes_from: Array.isArray(b.accept_notes_from) ? [...b.accept_notes_from] : b.accept_notes_from, min_cover_pct: b.min_cover_pct, payment_mode: b.payment_mode,
    guarantee_id: b.guarantee_id, claims_used: claimsUsed(pilot, l, index, now), max_claims: b.max_claims, created_at: b.created_at, expires_at: b.expires_at,
    listing_hash: l.listing_hash, signature: l.signature, take_hint: takeHint(b.listing_id, client), state: listingState(pilot, l, now),
    ...(l.state === 'withdrawn' ? {withdrawn_at: l.withdrawn_at} : {})};
}

const FLAG = v => (v === null || v === '0' || v === 'false' ? false : v === '1' || v === 'true' ? true : bad('include_operator: 0 or 1'));
// GET /market's parameters: include_operator (0 by default), kind (all by default) and service.
export function parseMarketQuery(params) {
  for (const k of params.keys()) if (!['include_operator', 'kind', 'service'].includes(k)) bad(`unknown parameter ${k}: GET /market takes include_operator, kind and service`);
  for (const k of ['include_operator', 'kind', 'service']) if (params.getAll(k).length > 1) bad(`${k} is given more than once`);
  const includeOperator = FLAG(params.get('include_operator'));
  const kind = params.get('kind') ?? 'all';
  if (!['all', ...KINDS].includes(kind)) bad('kind: all, offer or bounty');
  const service = params.get('service');
  if (service !== null && !SERVICE_RE.test(service)) bad('service: a service slug (blind-audit, repro-check)');
  return {includeOperator, kind, service};
}

// GET /market: the active listings, newest first; by default only those of authors whoRuns calls 'other'.
export function marketList(pilot, {includeOperator = false, kind = 'all', service = null} = {}, now = pilot.now(), {client = undefined} = {}) {
  const rows = Object.values(listingsOf(pilot)).filter(l => listingState(pilot, l, now) === 'active'
    && (kind === 'all' || l.body.kind === kind) && (service === null || l.body.service === service))
    .sort((x, y) => Date.parse(y.body.created_at) - Date.parse(x.body.created_at) || (x.body.listing_id < y.body.listing_id ? -1 : 1));
  const index = claimsIndex(pilot), views = rows.map(l => listingView(pilot, l, now, {client, index})), shown = includeOperator ? views : views.filter(v => v.author.who_runs === 'other');
  return {network: NETWORK, unit: pilot.unit, exclude_operator_default: true, include_operator: includeOperator,
    counts: {offers: shown.filter(v => v.kind === 'offer').length, bounties: shown.filter(v => v.kind === 'bounty').length, excluded_operator_or_team: views.length - shown.length},
    listings: shown};
}

export function marketGet(pilot, id, now = pilot.now(), {client = undefined} = {}) {
  const l = typeof id === 'string' && LISTING_ID_RE.test(id) && Object.hasOwn(listingsOf(pilot), id) ? listingsOf(pilot)[id] : null;
  if (!l) throw new PilotError('not_found', `unknown listing ${String(id).slice(0, 40)}`, 404);
  return listingView(pilot, l, now, {client});
}

// Ended listings past ENDED_KEEP_MS are dropped (with the lock held).
function prune(pilot, now) {
  const all = listingsOf(pilot);
  for (const [id, l] of Object.entries(all)) {
    const st = listingState(pilot, l, now), ended = st === 'withdrawn' ? Date.parse(l.withdrawn_at) : st === 'expired' ? Date.parse(l.body.expires_at) : NaN;
    if (Number.isFinite(ended) && now - ended > ENDED_KEEP_MS) delete all[id];
  }
}

// POST /market {body, signature} by the author's agent: the listing checked (validateListing), its signature over
// valun-pilot/market-post/1\n<listing_hash> under the author's key, at most MAX_ACTIVE_PER_PARTICIPANT active listings of
// its author; stored. The same listing posted again (same id, hash and signature check) answers as the first time.
export function marketPost(pilot, who, input, {client = undefined} = {}) {
  return pilot.serial(async () => {
    if (who.role !== 'agent') throw new PilotError('agent_only', 'listings are signed by the agent\'s own key', 403);
    const p = who.p, now = pilot.now();
    if (!p.pubkey || p.status !== 'active') throw new PilotError('no_key', 'your participant has no active agent key', 403);
    if (!isObj(input) || Object.keys(input).some(k => k !== 'body' && k !== 'signature')) bad('POST /market takes {body, signature}');
    const body = validateListing(pilot, p, input.body, now), h = listingHash(body);
    if (typeof input.signature !== 'string' || !/^0[23][0-9a-f]{128}$/.test(input.signature)) throw new PilotError('bad_signature', 'signature: 65 bytes hex, your agent key over valun-pilot/market-post/1\\n<listing_hash>', 403);
    if (!(await pilot.safeVerify(p.pubkey, hexOf(marketStatements.post(h)), input.signature)))
      throw new PilotError('bad_signature', `the listing signature does not verify for your registered key over valun-pilot/market-post/1\\n${h} (listing_hash: sha256 of the canonical listing body)`, 403, {listing_hash: h});
    const all = listingsOf(pilot), prev = Object.hasOwn(all, body.listing_id) ? all[body.listing_id] : null;
    if (prev) {
      if (prev.listing_hash === h && prev.body.author.id === p.id) return listingView(pilot, prev, now, {client});
      throw new PilotError('listing_exists', `listing ${body.listing_id} exists already with other terms: choose a new listing_id`, 409);
    }
    prune(pilot, now);
    const active = Object.values(all).filter(l => l.body.author.id === p.id && listingState(pilot, l, now) === 'active').length;
    if (active >= MAX_ACTIVE_PER_PARTICIPANT)
      throw new PilotError('too_many_listings', `at most ${MAX_ACTIVE_PER_PARTICIPANT} active listings per participant: withdraw one, or wait for one to expire`, 409);
    if (Object.keys(all).length >= MARKET_MAX_RECORDS) throw new PilotError('market_full', 'the market holds as many listings as it keeps; try again later', 503, {retry_after_ms: 3600e3});
    const l = {body, listing_hash: h, signature: input.signature, state: 'active', posted_at: iso(now)};
    all[body.listing_id] = l;
    pilot.save(); pilot.store.audit({type: 'market.posted', id: body.listing_id, author: p.id, kind: body.kind, service: body.service, price: body.price, listing_hash: h});
    return listingView(pilot, l, now, {client});
  });
}

// POST /market/<id>/withdraw {signature} by its author's agent: valun-pilot/market-withdraw/1\n<id> under the agent's
// current key. A listing withdrawn already answers as it is.
export function marketWithdraw(pilot, who, id, input, {client = undefined} = {}) {
  return pilot.serial(async () => {
    if (who.role !== 'agent') throw new PilotError('agent_only', 'a withdrawal is signed by the agent\'s own key', 403);
    const p = who.p, now = pilot.now(), all = listingsOf(pilot);
    const l = LISTING_ID_RE.test(id) && Object.hasOwn(all, id) ? all[id] : null;
    if (!l) throw new PilotError('not_found', `unknown listing ${id}`, 404);
    if (l.body.author.id !== p.id) throw new PilotError('not_author', 'only the listing\'s author withdraws it', 403);
    if (!isObj(input) || Object.keys(input).some(k => k !== 'signature')) bad('POST /market/<id>/withdraw takes {signature}');
    if (l.state === 'withdrawn') return listingView(pilot, l, now, {client});
    if (!p.pubkey || !(await pilot.safeVerify(p.pubkey, hexOf(marketStatements.withdraw(id)), input.signature)))
      throw new PilotError('bad_signature', `the withdrawal signature does not verify for your registered key over valun-pilot/market-withdraw/1\\n${id}`, 403);
    if (l.state === 'withdrawn') return listingView(pilot, l, now, {client});
    l.state = 'withdrawn'; l.withdrawn_at = iso(now); l.withdraw_signature = input.signature;
    pilot.save(); pilot.store.audit({type: 'market.withdrawn', id, author: p.id});
    return listingView(pilot, l, now, {client});
  });
}

// A deal proposed for a listing (POST /deals with market_listing_id beside the signed terms; Pilot.propose, with the
// lock held): the listing is active, the proposer is not its author, the author has the role the listing gives it (the
// payee of an offer, the payer of a bounty) and the proposer the other, the price is the listing's, and the listing has
// a claim left. Returns nothing; throws otherwise.
export function assertListingTakeable(pilot, proposer, terms, id) {
  if (typeof id !== 'string' || !LISTING_ID_RE.test(id)) bad('market_listing_id: a listing id (vm_ and 16 hex digits)');
  const all = listingsOf(pilot), l = Object.hasOwn(all, id) ? all[id] : null, now = pilot.now();
  if (!l) throw new PilotError('not_found', `unknown listing ${id}`, 404);
  const st = listingState(pilot, l, now);
  if (st !== 'active') throw new PilotError('listing_not_active', `listing ${id} is ${st}: it takes no new deal`, 409);
  const b = l.body, authorRole = b.kind === 'offer' ? 'payee' : 'payer', takerRole = authorRole === 'payee' ? 'payer' : 'payee';
  if (proposer.id === b.author.id) throw new PilotError('own_listing', 'you cannot take your own listing', 409);
  if (terms[authorRole]?.id !== b.author.id || terms[takerRole]?.id !== proposer.id)
    bad(`market_listing_id: an ${b.kind} makes its author the ${authorRole} and you, its taker, the ${takerRole}`);
  if (terms.price?.amount !== b.price) bad(`market_listing_id: the deal's price must be the listing's, ${b.price} ${b.unit}`);
  if (claimsUsed(pilot, l, null, now) >= b.max_claims) throw new PilotError('listing_full', `listing ${id} has no claim left (max_claims ${b.max_claims})`, 409);
}
