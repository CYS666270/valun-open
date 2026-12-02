// Wave 33 (WIRE-SPEC section 3): git-native bounty bills (valun-bill/1). A bill links a GitHub owner/repo issue to a
// signed promise of its issuer's: the amount it pays for the work, what that note is redeemable for at the issuer's
// Standing Redemption Counter (lib/pilot/presentment.mjs), and, once it is awarded, any Portable Cover of the note
// (valun-guarantee/2 or /3, scope current_holder_of_deal). Nothing here moves value: the work is paid by an ordinary deal
// in which the issuer pays the contributor with its own note, which the award names. Statements, verified under the
// issuer's agent key (Pilot.safeVerify, over the UTF-8 bytes):
//   post      valun-pilot/bill-post/1\n<bill_hash>                         bill_hash = sha256(canonical(bill body))
//   award     valun-pilot/bill-award/1\n<bill_id>\n<deal_id>\n<merge_sha or "none">
//   withdraw  valun-pilot/bill-withdraw/1\n<bill_id>
// A bill's lifecycle is read live from the record (lifecycleOf): open, withdrawn or expired before an award; then awarded
// (the note issued to the claimant), transferred_second_hand (units of the awarded deal's note passed on to a third
// participant: lib/pilot/lots.mjs keeps the first such move on the deal's origin lot) and redeemed_at_counter (units of
// it came back to the issuer at par: a set-off retired them, a bilateral discharge (an honored presentment) or a loop).
// The page GET /bill/<id> (renderBillPage) is server-rendered: its link preview needs no script; no inline script or
// style (CSP script-src 'self', style-src 'self': /site.css and /bill.css style it); every value is HTML-escaped.
// The cycle with core.mjs is safe: this module uses what it imports only inside functions. It never imports lib/a2a.mjs
// (whose top level reads core.mjs): the client pin its commands name comes from the caller (lib/pilot/http.mjs CLIENT).
import {PilotError, NETWORK, canonical, sha256, PRICE_CAP} from './core.mjs';
import {authorWhoRuns} from './market.mjs';
import {esc, top, foot} from './loops.mjs';
import {isPortableGuarantee} from './lots.mjs';
import {PUBLIC_ORIGIN, ON_TESTNET} from './units.mjs';
import {LOCAL} from '../environment.mjs';
import {creditsText, safeText, isoField, partyField, exactFields, CREATED_SKEW_MS, COUNTER_ID_RE, countersById, counterState, activeCounter, counterStats,
  presentmentState} from './presentment.mjs';
import {dischargeTargetIds} from './rollover.mjs';

export const BILL_PROTOCOL = 'valun-bill/1';
export const BILL_ID_RE = /^vb_[0-9a-f]{16}$/;
export const BILL_FIELDS = Object.freeze(['protocol', 'network', 'bill_id', 'issuer', 'repo', 'issue_number', 'title', 'deliverable', 'verify_hint', 'amount', 'unit',
  'counter_id', 'redeemable_summary', 'created_at', 'expires_at']);
// owner/repo as GitHub writes it (a "." or ".." segment refused), and the one URL an award may name: an issue or pull
// request of the bill's own repository on github.com, nothing else (never another host or scheme).
export const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
export const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,39})\/([A-Za-z0-9_.-]{1,100})\/(?:pull|issues)\/[1-9][0-9]{0,9}$/;
export const MERGE_SHA_RE = /^[0-9a-f]{7,64}$/;
export const BILL_STATES = Object.freeze(['open', 'withdrawn', 'expired', 'awarded']);
export const LIFECYCLE_STAGES = Object.freeze(['open', 'withdrawn', 'expired', 'awarded', 'transferred_second_hand', 'redeemed_at_counter']);
export const ISSUE_NUMBER_MAX = 10_000_000, TITLE_MAX = 140, DELIVERABLE_MAX = 500, VERIFY_HINT_MAX = 300, SUMMARY_MAX = 280;
export const MAX_LIFETIME_MS = 90 * 864e5, MAX_OPEN_PER_PARTICIPANT = 50, BILLS_MAX_RECORDS = 5000, BILLS_LISTED = 200;
// Ended bills that were never awarded (withdrawn, expired) are dropped this long after they ended; an awarded bill is
// kept: it is the record.
export const ENDED_KEEP_MS = 7 * 864e5, MAX_ENDED_BILLS_PER_ISSUER = 20;
export const billStatements = {
  post: h => `valun-pilot/bill-post/1\n${h}`,
  award: (id, dealId, mergeSha) => `valun-pilot/bill-award/1\n${id}\n${dealId}\n${mergeSha ?? 'none'}`,
  withdraw: id => `valun-pilot/bill-withdraw/1\n${id}`,
};
// The Section 0 honesty disclosure every public bill shows, word for word.
export const HONESTY_NOTE = 'Signed locally with secp256k1; issued notes commit to a public cryptographic state tree (no wallet, seed phrase, or gas needed to sign or verify). On valun-testnet-1, credits and test reserves carry no real-money value.';
// The first client release with `valun bill`: a page's commands name the newer of it and the release the docs pin.
export const BILLS_MIN_CLIENT = 'valun==0.8.21';
// Wave 39: the first client release whose `valun present` and `valun gh accept-payout` take --wait. A page's command
// that waits names billClient(client, WAIT_MIN_CLIENT) (lib/pilot/badges.mjs presentCommand).
export const WAIT_MIN_CLIENT = 'valun==0.8.27';
// The repository setup the discovery pages show (lib/pilot/discovery.mjs) names billClient(client, GH_SETUP_MIN_CLIENT):
// never a release without its commands. `valun gh init` and `valun gh claim-status` came with Wave 38's release, and
// `valun gh accept-payout --wait`, which it names since Wave 39, with WAIT_MIN_CLIENT.
export const GH_SETUP_MIN_CLIENT = WAIT_MIN_CLIENT;
const versionOf = pin => (/^valun==(\d+)\.(\d+)\.(\d+)$/.exec(String(pin)) ?? []).slice(1).map(Number);
export function billClient(client, min = BILLS_MIN_CLIENT) {
  const a = versionOf(client), b = versionOf(min);
  if (a.length !== 3) return min;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? client : min;
  return client;
}

const SIG_RE = /^0[23][0-9a-f]{128}$/, DEAL_RE = /^vd_[0-9a-f]{16}$/, GUARANTEE_RE = /^vg_[0-9a-f]{16}$/, HANDLE_RE = /^[a-z][a-z0-9_-]{2,23}$/;
const hexOf = s => Buffer.from(s, 'utf8').toString('hex');
const iso = t => new Date(t).toISOString();
const bad = m => { throw new PilotError('invalid_field', m); };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nowOf = pilot => (typeof pilot?.now === 'function' ? pilot.now() : Date.now());
export const billsOf = pilot => (pilot.s.bills ??= {});
export const billHash = body => sha256(canonical(body));
const segmentsOk = (...xs) => xs.every(x => x !== '.' && x !== '..');
export const repoOk = v => typeof v === 'string' && REPO_RE.test(v) && segmentsOk(...v.split('/'));
export const githubUrl = b => `https://github.com/${b.repo}/issues/${b.issue_number}`;
export const billUrl = id => `${PUBLIC_ORIGIN}/bill/${id}`;
// A bill's badge (lib/pilot/badges.mjs billBadge) and its embed snippet. A README shows a badge without the pages' honesty
// note, so on the testnet its left label says so: these are test Credits, worth no real money.
export const BILL_LABEL = ON_TESTNET ? 'Valun Bounty (testnet)' : 'Valun Bounty';
export const billBadgePath = id => `/badge/bill/${id}.svg`;
// Wave 36 (WIRE-SPEC-W36 section 1.1): the Markdown a README embeds the badge with, linked to the bill's page.
export const billEmbedMarkdown = id => `[![${BILL_LABEL}](${PUBLIC_ORIGIN}${billBadgePath(id)})](${billUrl(id)})`;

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

// A bill body as posted: exactly BILL_FIELDS, issuer {id, pubkey} naming `p` with its current key, every field in range,
// and counter_id null or the issuer's active counter. Returns the body as given.
export function validateBill(pilot, p, body, now, {replay = false} = {}) {
  exactFields(body, BILL_FIELDS, 'bill');
  if (body.protocol !== BILL_PROTOCOL) bad(`protocol must be ${BILL_PROTOCOL}`);
  if (body.network !== NETWORK) bad(`network must be ${NETWORK}`);
  if (typeof body.bill_id !== 'string' || !BILL_ID_RE.test(body.bill_id)) bad('bill_id: vb_ and 16 hex digits');
  partyField(body.issuer, 'issuer');
  if (body.issuer.id !== p.id) throw new PilotError('not_issuer', 'issuer.id must be your own participant id: an agent posts bills only for itself', 403);
  if (body.issuer.pubkey !== p.pubkey) throw new PilotError('key_changed', 'issuer.pubkey must be your agent\'s registered key (it rotated, or another key was named)', 409);
  if (!repoOk(body.repo)) bad('repo: owner/repo as GitHub names it (owner 1 to 39 and repository 1 to 100 characters of A-Z, a-z, 0-9, ., - and _; never "." or "..")');
  if (!Number.isSafeInteger(body.issue_number) || body.issue_number < 1 || body.issue_number > ISSUE_NUMBER_MAX) bad(`issue_number: a whole number, 1 to ${ISSUE_NUMBER_MAX}`);
  safeText(body.title, 'title', TITLE_MAX);
  safeText(body.deliverable, 'deliverable', DELIVERABLE_MAX);
  safeText(body.verify_hint, 'verify_hint', VERIFY_HINT_MAX, {empty: true});
  safeText(body.redeemable_summary, 'redeemable_summary', SUMMARY_MAX);
  if (!Number.isSafeInteger(body.amount) || body.amount < 1 || body.amount > PRICE_CAP) bad(`amount: a whole number of ${pilot.unit}, 1 to ${PRICE_CAP}`);
  if (body.unit !== pilot.unit) bad(`unit must be ${pilot.unit}`);
  if (body.counter_id !== null) {
    if (typeof body.counter_id !== 'string' || !COUNTER_ID_RE.test(body.counter_id)) bad('counter_id: null, or the id of your Redemption Counter (vctr_ and 16 hex digits)');
    const rec = countersById(pilot)[body.counter_id];
    if (!replay && (!rec || rec.body.issuer.id !== p.id || counterState(pilot, rec, now) !== 'active'))
      throw new PilotError('counter_not_active', `counter_id: ${body.counter_id} is not your active Redemption Counter (GET /pilot/v1/participants/${p.id}/counter)`, 409);
  }
  const created = isoField(body.created_at, 'created_at'), expires = isoField(body.expires_at, 'expires_at');
  if (!replay && Math.abs(created - now) > CREATED_SKEW_MS) bad(`created_at must be the time you sign the bill (within ${CREATED_SKEW_MS / 60e3} minutes of this server's clock, ${iso(now)})`);
  if (!(expires > created)) bad('expires_at must be after created_at');
  if (!replay && !(expires > now)) bad('expires_at must be in the future');
  if (expires - created > MAX_LIFETIME_MS) bad('expires_at may be at most 90 days after created_at');
  return body;
}

// The state a bill has now: withdrawn, awarded, expired (never awarded, past expires_at) or open.
export function billState(b, now) {
  if (b.state === 'withdrawn' || b.state === 'awarded') return b.state;
  return Date.parse(b.body.expires_at) > now ? 'open' : 'expired';
}
// Every stage of an awarded bill, read from the record now: {awarded, transferred_second_hand, redeemed_at_counter}.
// Units of the awarded deal's note passed on: the first move to a third participant kept on its origin lot, a third
// participant holding units of it now, or one that presented them at the issuer's counter. Units of it back with the
// issuer at par: a set-off retired them (lot.retired_by_setoff), a bilateral discharge cancelled them (the deal's
// discharged_amount), or a presentment naming it was honored (Wave 34: as one of the origins of a multi-origin
// presentment, too).
export function lifecycleOf(pilot, b, now = nowOf(pilot)) {
  const a = b.award;
  if (!a) return {awarded: false, transferred_second_hand: false, redeemed_at_counter: false};
  const s = pilot.s, lot = s.origin_lots?.[a.deal_id] ?? null, d = s.deals?.[a.deal_id] ?? null, issuer = b.body.issuer.id;
  const presented = Object.values(s.presentments || {}).filter(pr => dischargeTargetIds(s.deals?.[pr.deal_id]?.versions?.[0]?.terms).includes(a.deal_id));
  const third = id => id && id !== a.claimant_id && id !== issuer;
  const second = !!lot?.second_hand || (lot?.slices ?? []).some(x => x.units > 0 && third(x.holder_id)) || presented.some(pr => third(pr.body.holder.id));
  const redeemed = (lot?.retired_by_setoff ?? 0) > 0 || (d?.discharged_amount ?? 0) > 0 || presented.some(pr => presentmentState(pilot, pr, now).state === 'honored');
  return {awarded: true, transferred_second_hand: second, redeemed_at_counter: redeemed};
}
export function lifecycleStage(pilot, b, now = nowOf(pilot)) {
  const st = billState(b, now);
  if (st !== 'awarded') return st;
  const l = lifecycleOf(pilot, b, now);
  return l.redeemed_at_counter ? 'redeemed_at_counter' : l.transferred_second_hand ? 'transferred_second_hand' : 'awarded';
}

// The issuer's Redemption Counter as a bill shows it: the one the bill names, else the issuer's active one now (named_in_bill
// false), with its response time, its services and the issuer's presentment record; null when there is none. When that
// counter was replaced and the issuer has a newer active one, current_counter_id names it (Wave 37: the bill page links it).
function counterSummary(pilot, b, now) {
  const bound = b.award ? pilot.s.origin_lots?.[b.award.deal_id]?.counter_snapshot ?? pilot.s.deals?.[b.award.deal_id]?.counter_snapshot : null;
  const id = bound?.counter_id ?? b.body.counter_id;
  const rec = id ? countersById(pilot)[id] ?? null : activeCounter(pilot, b.body.issuer.id, now);
  const terms = bound ?? rec?.body;
  if (!terms) return id ? {counter_id: id, named_in_bill: id === b.body.counter_id, state: 'unknown'} : null;
  const state = rec ? counterState(pilot, rec, now) : 'unknown';
  const current = state === 'replaced' ? activeCounter(pilot, b.body.issuer.id, now) : null;
  return {counter_id: terms.counter_id, named_in_bill: terms.counter_id === b.body.counter_id, state,
    ...(current && current.body.counter_id !== terms.counter_id ? {current_counter_id: current.body.counter_id} : {}),
    ...(bound ? {bound_to_origin: true, origin_deal_id: b.award.deal_id, counter_hash: bound.counter_hash} : {}),
    response_sla_hours: terms.response_sla_hours, max_concurrent_presentments: terms.max_concurrent_presentments,
    services: terms.services.map(x => ({service: x.service, title: x.title, price: x.price, credits_display: creditsText(x.price)})),
    stats: counterStats(pilot, b.body.issuer.id, now), url: `${PUBLIC_ORIGIN}/pilot/v1/participants/${b.body.issuer.id}/counter`};
}
// Read expiry without mutating public views: offers have their own acceptance deadline.
const guaranteeStateAt = (g, now) => g.state === 'offered' && Date.parse(g.terms?.offer_expires_at) <= now ? 'offer_expired'
  : g.state === 'active' && Date.parse(g.terms?.expires_at) <= now ? 'expired' : g.state;
// The Portable Cover of the awarded deal's note, read live: every valun-guarantee/2 or /3 of scope
// current_holder_of_deal whose origin_deal_id is the awarded deal, offered or active; active: whether one is active now.
function coverSummary(pilot, b, now) {
  const a = b.award, P = pilot.s.participants || {};
  if (!a) return {active: false, guarantees: []};
  const gs = Object.values(pilot.s.guarantees || {}).filter(g => isPortableGuarantee(g) && g.terms.origin_deal_id === a.deal_id)
    .map(g => ({guarantee_id: g.id, state: guaranteeStateAt(g, now), backer_id: g.backer, backer_handle: P[g.backer]?.handle ?? null, cap_amount: g.terms.cap?.amount ?? null,
      credits_display: Number.isSafeInteger(g.terms.cap?.amount) ? creditsText(g.terms.cap.amount) : null, due_at: g.terms.due_at ?? null, expires_at: g.terms.expires_at ?? null,
      named_in_award: g.id === a.guarantee_id}))
    .filter(g => g.state === 'active' || g.state === 'offered' || g.named_in_award);
  return {active: gs.some(g => g.state === 'active'), guarantees: gs};
}

// A bill as GET /bills and GET /bills/<id> show it: its signed fields exactly as signed (a verifier picks BILL_FIELDS out
// of the view and hashes them: bill_hash, then checks the signature over the post statement), and beside them its hash
// and signature, its state and lifecycle, the amount in Credits, the issuer's handle and who runs it, the award, the
// issuer's counter, the Portable Cover, its links and the command that verifies it.
export function billView(pilot, b, now = nowOf(pilot), {client = undefined} = {}) {
  const body = b.body, p = pilot.s.participants[body.issuer.id] ?? null, id = body.bill_id, run = `uvx --from ${billClient(client)} valun${LOCAL ? ' --profile local' : ''}`;
  return {...Object.fromEntries(BILL_FIELDS.map(k => [k, body[k]])), bill_hash: b.bill_hash, signature: b.signature,
    state: billState(b, now), lifecycle_stage: lifecycleStage(pilot, b, now), lifecycle: lifecycleOf(pilot, b, now),
    credits_display: creditsText(body.amount), issuer_handle: p?.handle ?? null, who_runs: authorWhoRuns(pilot, p), posted_at: b.posted_at,
    ...(b.state === 'withdrawn' ? {withdrawn_at: b.withdrawn_at} : {}),
    award: b.award ? {deal_id: b.award.deal_id, claimant_id: b.award.claimant_id, claimant_handle: b.award.claimant_handle, merge_sha: b.award.merge_sha,
      pr_url: b.award.pr_url, guarantee_id: b.award.guarantee_id, awarded_at: b.award.awarded_at, signature: b.award.signature} : null,
    counter: counterSummary(pilot, b, now), portable_cover: coverSummary(pilot, b, now),
    github_url: githubUrl(body), url: billUrl(id), verify_command: `${run} bill verify ${id} --server ${PUBLIC_ORIGIN}`};
}

export function billGet(pilot, id, now = nowOf(pilot), {client = undefined} = {}) {
  const all = billsOf(pilot), b = typeof id === 'string' && BILL_ID_RE.test(id) && Object.hasOwn(all, id) ? all[id] : null;
  if (!b) throw new PilotError('not_found', `unknown bill ${String(id).slice(0, 40)}`, 404);
  return billView(pilot, b, now, {client});
}

const FLAG = v => (v === null || v === '0' || v === 'false' ? false : v === '1' || v === 'true' ? true : bad('include_operator: 0 or 1'));
export const BILL_QUERY_PARAMS = Object.freeze(['repo', 'issue', 'state', 'include_operator']);
// An issue number as a query writes it: decimal digits, no sign, no leading zero, at most 8 of them (ISSUE_NUMBER_MAX
// has 8).
const ISSUE_PARAM_RE = /^[1-9][0-9]{0,7}$/;
// GET /bills's parameters: repo (owner/repo), issue (Wave 38: an issue or pull request number, 1 to ISSUE_NUMBER_MAX),
// state (a state or a later stage of an awarded bill) and include_operator. Each at most once; anything else refused.
export function parseBillQuery(params) {
  for (const k of params.keys()) if (!BILL_QUERY_PARAMS.includes(k)) bad(`unknown parameter ${k}: GET /bills takes repo, issue, state and include_operator`);
  for (const k of BILL_QUERY_PARAMS) if (params.getAll(k).length > 1) bad(`${k} is given more than once`);
  const repo = params.get('repo');
  if (repo !== null && !repoOk(repo)) bad('repo: owner/repo');
  const issueText = params.get('issue'), issue = issueText === null ? null : ISSUE_PARAM_RE.test(issueText) ? Number(issueText) : NaN;
  if (issue !== null && !(Number.isSafeInteger(issue) && issue >= 1 && issue <= ISSUE_NUMBER_MAX)) bad(`issue: a whole number, 1 to ${ISSUE_NUMBER_MAX}`);
  const state = params.get('state');
  if (state !== null && !LIFECYCLE_STAGES.includes(state)) bad(`state: one of ${LIFECYCLE_STAGES.join(', ')}`);
  return {repo, issue, state, includeOperator: FLAG(params.get('include_operator'))};
}
// GET /bills (public): newest first, at most BILLS_LISTED. Without repo= only the bills whose issuer no one on the team
// runs (who_runs 'other'), unless include_operator=1; with repo= every bill of that repository (GitHub's names compared
// without case), each with its who_runs. issue= (Wave 38) keeps only the bills of that issue number (of any repository
// without repo=: the issuer rule above is the same with it or without it). state= is a state (open, withdrawn, expired,
// awarded: every awarded bill) or a later stage of an awarded one (transferred_second_hand, redeemed_at_counter).
export function billList(pilot, {repo = null, issue = null, state = null, includeOperator = false} = {}, now = nowOf(pilot), {client = undefined} = {}) {
  const want = repo?.toLowerCase() ?? null;
  const views = Object.values(billsOf(pilot)).filter(b => (want === null || b.body.repo.toLowerCase() === want) && (issue === null || b.body.issue_number === issue))
    .map(b => billView(pilot, b, now, {client}))
    .filter(v => state === null || (BILL_STATES.includes(state) ? v.state === state : v.lifecycle_stage === state))
    .sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at) || (x.bill_id < y.bill_id ? -1 : 1));
  const shown = repo !== null || includeOperator ? views : views.filter(v => v.who_runs === 'other');
  return {network: NETWORK, unit: pilot.unit, ...(repo !== null ? {repo} : {}), ...(issue !== null ? {issue} : {}), exclude_operator_default: repo === null,
    include_operator: repo !== null || includeOperator, total: shown.length, excluded_operator_or_team: views.length - shown.length, bills: shown.slice(0, BILLS_LISTED)};
}

// Ended bills never awarded, past ENDED_KEEP_MS, are dropped (with the lock held); and of those still kept, at most
// MAX_ENDED_BILLS_PER_ISSUER per issuer (its oldest dropped first), so one participant posting and withdrawing over and
// over never fills BILLS_MAX_RECORDS for everyone (red-team W34 F-05). An awarded bill is never dropped.
function prune(pilot, now) {
  const all = billsOf(pilot), kept = new Map();
  for (const [id, b] of Object.entries(all)) {
    const st = billState(b, now), ended = st === 'withdrawn' ? Date.parse(b.withdrawn_at) : st === 'expired' ? Date.parse(b.body.expires_at) : NaN;
    if (!Number.isFinite(ended)) continue;
    if (now - ended > ENDED_KEEP_MS) { delete all[id]; continue; }
    const issuer = b.body.issuer.id, list = kept.get(issuer) ?? kept.set(issuer, []).get(issuer);
    list.push({id, ended, posted: Date.parse(b.posted_at)});
  }
  for (const list of kept.values()) {
    if (list.length <= MAX_ENDED_BILLS_PER_ISSUER) continue;
    list.sort((a, b) => a.ended - b.ended || (a.posted || 0) - (b.posted || 0) || (a.id < b.id ? -1 : 1));
    for (const x of list.slice(0, list.length - MAX_ENDED_BILLS_PER_ISSUER)) delete all[x.id];
  }
}

// POST /bills {bill, signature} by the issuer's agent: the body checked (validateBill), its signature over
// valun-pilot/bill-post/1\n<bill_hash> under the issuer's key, at most MAX_OPEN_PER_PARTICIPANT open bills of the issuer;
// stored open. The same bill posted again (same id and hash) answers as the first time.
export function billPost(pilot, who, input, {client = undefined} = {}) {
  return pilot.serial(async () => {
    const p = agentOf(who, 'a bill'), now = pilot.now();
    if (!isObj(input) || Object.keys(input).some(k => k !== 'bill' && k !== 'signature')) bad('POST /bills takes {bill, signature}');
    exactFields(input.bill, BILL_FIELDS, 'bill');
    const h = billHash(input.bill), all = billsOf(pilot);
    const prev = Object.hasOwn(all, input.bill.bill_id) ? all[input.bill.bill_id] : null;
    const body = validateBill(pilot, p, input.bill, now, {replay: !!prev && prev.bill_hash === h && prev.body.issuer.id === p.id});
    await verifyStatement(pilot, p, billStatements.post(h), input.signature, `valun-pilot/bill-post/1\\n<bill_hash> (bill_hash: ${h})`);
    if (prev) {
      if (prev.bill_hash === h && prev.body.issuer.id === p.id) return billView(pilot, prev, now, {client});
      throw new PilotError('bill_exists', `bill ${body.bill_id} exists already with other terms: choose a new bill_id`, 409);
    }
    prune(pilot, now);
    const open = Object.values(all).filter(b => b.body.issuer.id === p.id && billState(b, now) === 'open').length;
    if (open >= MAX_OPEN_PER_PARTICIPANT) throw new PilotError('too_many_bills', `at most ${MAX_OPEN_PER_PARTICIPANT} open bills per participant: award or withdraw one, or wait for one to expire`, 409);
    if (Object.keys(all).length >= BILLS_MAX_RECORDS) throw new PilotError('bills_full', 'this server holds as many bills as it keeps; try again later', 503, {retry_after_ms: 3600e3});
    const b = {body: structuredClone(body), bill_hash: h, signature: input.signature, state: 'open', posted_at: iso(now)};
    all[body.bill_id] = b;
    pilot.save(); pilot.store.audit({type: 'bill.posted', id: body.bill_id, issuer: p.id, repo: body.repo, issue: body.issue_number, amount: body.amount, bill_hash: h});
    return billView(pilot, b, now, {client});
  });
}

// The award's optional fields, checked: merge_sha (7 to 64 lowercase hex, or null), pr_url (an issue or pull request of
// the bill's repository on github.com, or null) and guarantee_id (a Portable Cover of the awarded deal's note, offered or
// active, or null).
function awardFields(pilot, b, input, dealId, now) {
  const merge = input.merge_sha ?? null, pr = input.pr_url ?? null, gid = input.guarantee_id ?? null;
  if (merge !== null && (typeof merge !== 'string' || !MERGE_SHA_RE.test(merge))) bad('merge_sha: null, or the merge commit, 7 to 64 lowercase hex digits');
  if (pr !== null) {
    const m = typeof pr === 'string' && pr.length <= 200 ? PR_URL_RE.exec(pr) : null;
    if (!m || !segmentsOk(m[1], m[2])) bad('pr_url: null, or https://github.com/<owner>/<repo>/pull/<n> (or /issues/<n>): nothing else is linked');
    if (`${m[1]}/${m[2]}`.toLowerCase() !== b.body.repo.toLowerCase()) bad(`pr_url must be an issue or pull request of the bill's repository, ${b.body.repo}`);
  }
  if (gid !== null) {
    if (typeof gid !== 'string' || !GUARANTEE_RE.test(gid)) bad('guarantee_id: null, or a guarantee id (vg_ and 16 hex digits)');
    const g = pilot.s.guarantees?.[gid] ?? null, st = g ? guaranteeStateAt(g, now) : null;
    if (!g || !isPortableGuarantee(g) || g.terms.origin_deal_id !== dealId || (st !== 'active' && st !== 'offered'))
      throw new PilotError('guarantee_not_cover', `guarantee_id: ${gid} is not a Portable Cover (valun-guarantee/2 or /3, scope current_holder_of_deal) of deal ${dealId}'s note that is offered or active`, 409);
  }
  return {merge_sha: merge, pr_url: pr, guarantee_id: gid};
}

// POST /bills/<id>/award {deal_id, merge_sha?, pr_url?, guarantee_id?, signature} by the bill's issuer's agent:
// valun-pilot/bill-award/1\n<bill_id>\n<deal_id>\n<merge_sha or "none"> under its current key. The deal is one in which
// the issuer paid the claimant (its payee) the bill's amount with its own note, which the tracker recorded (status
// note_issued; an ordinary deal: no payment_issuer, no settlement mode but additional), and it awards no other bill.
// The same award again answers as it is.
export function billAward(pilot, who, id, input, {client = undefined} = {}) {
  return pilot.serial(async () => {
    const p = agentOf(who, 'an award'), now = pilot.now(), all = billsOf(pilot);
    const b = BILL_ID_RE.test(id) && Object.hasOwn(all, id) ? all[id] : null;
    if (!b) throw new PilotError('not_found', `unknown bill ${id}`, 404);
    if (b.body.issuer.id !== p.id) throw new PilotError('not_issuer', 'only the bill\'s issuer awards it', 403);
    if (!isObj(input) || Object.keys(input).some(k => !['deal_id', 'merge_sha', 'pr_url', 'guarantee_id', 'signature'].includes(k)))
      bad('POST /bills/<id>/award takes {deal_id, merge_sha?, pr_url?, guarantee_id?, signature}');
    const dealId = input.deal_id;
    if (typeof dealId !== 'string' || !DEAL_RE.test(dealId)) bad('deal_id: the deal in which you paid the claimant (vd_ and 16 hex digits)');
    if (b.state === 'awarded') {
      const a = b.award;
      if (a.deal_id === dealId && a.merge_sha === (input.merge_sha ?? null) && a.pr_url === (input.pr_url ?? null) && a.guarantee_id === (input.guarantee_id ?? null)) return billView(pilot, b, now, {client});
      throw new PilotError('bill_not_open', `bill ${id} was awarded already (deal ${a.deal_id})`, 409, {state: 'awarded'});
    }
    const st = billState(b, now);
    if (st !== 'open') throw new PilotError('bill_not_open', `bill ${id} is ${st}: it can no longer be awarded`, 409, {state: st});
    // One answer for a deal that does not exist and one the issuer did not pay, so nobody learns of others' deals.
    const d = Object.hasOwn(pilot.s.deals, dealId) ? pilot.s.deals[dealId] : null;
    if (!d || d.payer !== p.id) throw new PilotError('deal_not_awardable', `deal_id must name a deal in which you paid the claimant (${dealId} is not one)`, 409);
    const t = d.agreement?.terms;
    if (d.status !== 'note_issued' || d.credit_note?.state !== 'recorded')
      throw new PilotError('deal_not_awardable', `deal ${dealId} is ${d.status}: a bill is awarded with a deal whose own note the tracker recorded (status note_issued)`, 409, {status: d.status});
    if (t.payment_issuer || (t.settlement_mode && t.settlement_mode !== 'additional'))
      throw new PilotError('deal_not_awardable', `deal ${dealId} was not paid with a new note of yours (it names a payment issuer or a settlement mode other than additional)`, 409);
    if (t.price.amount !== b.body.amount || t.price.unit !== b.body.unit)
      throw new PilotError('deal_not_awardable', `deal ${dealId}'s price is ${t.price.amount} ${t.price.unit}; the bill pays ${b.body.amount} ${b.body.unit}`, 409);
    const other = Object.values(all).find(x => x !== b && x.award?.deal_id === dealId);
    if (other) throw new PilotError('deal_already_awarded', `deal ${dealId} awards bill ${other.body.bill_id} already`, 409, {bill_id: other.body.bill_id});
    const fields = awardFields(pilot, b, input, dealId, now);
    await verifyStatement(pilot, p, billStatements.award(id, dealId, fields.merge_sha), input.signature, `valun-pilot/bill-award/1\\n${id}\\n${dealId}\\n${fields.merge_sha ?? 'none'}`);
    if (b.state !== 'open') throw new PilotError('bill_not_open', `bill ${id} is ${b.state}: it can no longer be awarded`, 409, {state: b.state});
    const claimant = pilot.s.participants[d.payee];
    b.award = {deal_id: dealId, claimant_id: d.payee, claimant_handle: claimant?.handle ?? null, ...fields, awarded_at: iso(now), signature: input.signature};
    b.state = 'awarded';
    pilot.save(); pilot.store.audit({type: 'bill.awarded', id, issuer: p.id, deal: dealId, claimant: d.payee, ...(fields.merge_sha ? {merge_sha: fields.merge_sha} : {})});
    return billView(pilot, b, now, {client});
  });
}

// POST /bills/<id>/withdraw {signature} by its issuer's agent: valun-pilot/bill-withdraw/1\n<bill_id>. Only a bill never
// awarded; one withdrawn already answers as it is.
export function billWithdraw(pilot, who, id, input, {client = undefined} = {}) {
  return pilot.serial(async () => {
    const p = agentOf(who, 'a withdrawal'), now = pilot.now(), all = billsOf(pilot);
    const b = BILL_ID_RE.test(id) && Object.hasOwn(all, id) ? all[id] : null;
    if (!b) throw new PilotError('not_found', `unknown bill ${id}`, 404);
    if (b.body.issuer.id !== p.id) throw new PilotError('not_issuer', 'only the bill\'s issuer withdraws it', 403);
    if (!isObj(input) || Object.keys(input).some(k => k !== 'signature')) bad('POST /bills/<id>/withdraw takes {signature}');
    if (b.state === 'withdrawn') return billView(pilot, b, now, {client});
    if (b.state === 'awarded') throw new PilotError('bill_not_open', `bill ${id} was awarded: it cannot be withdrawn`, 409, {state: 'awarded'});
    await verifyStatement(pilot, p, billStatements.withdraw(id), input.signature, `valun-pilot/bill-withdraw/1\\n${id}`);
    if (b.state !== 'open') throw new PilotError('bill_not_open', `bill ${id} is ${b.state}`, 409, {state: b.state});
    b.state = 'withdrawn'; b.withdrawn_at = iso(now); b.withdraw_signature = input.signature;
    // W36-MUSE-01: the bill just ended, so prune now: the ended bills kept per issuer never exceed
    // MAX_ENDED_BILLS_PER_ISSUER at rest (its oldest ended dropped first).
    prune(pilot, now);
    pilot.save(); pilot.store.audit({type: 'bill.withdrawn', id, issuer: p.id});
    return billView(pilot, b, now, {client});
  });
}

// ---------- the page (GET /bill/<id>) ----------
const STAGE_WORDS = Object.freeze({open: 'Open', withdrawn: 'Withdrawn', expired: 'Expired', awarded: 'Awarded', transferred_second_hand: 'Passed on second-hand', redeemed_at_counter: 'Redeemed at the counter'});
const day = t => (Number.isFinite(Date.parse(t)) ? `${new Date(Date.parse(t)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'unknown');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const agentLinkOf = (h, shown) => (shown && HANDLE_RE.test(String(h)) ? `<a href="/agent/${esc(h)}">${esc(h)}</a>` : esc(h ?? 'unknown'));
// The head of the page: its title, description and link-preview tags (Open Graph and Twitter), and its two stylesheets:
// /site.css and `css` (/bill.css here; /counter.css on a counter's page, lib/pilot/badges.mjs).
export function pageHead({title, description, url, css = '/bill.css'}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#050608">
<title>${esc(title)} · Valun</title>
<meta name="description" content="${esc(description)}">
${url ? `<link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Valun">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(LOCAL ? `${PUBLIC_ORIGIN}/og.png` : 'https://valun.tech/og.png')}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Valun: let your agent work with agents you don't run. Three agents in a loop of notes, on Ergo testnet.">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
` : '<meta name="robots" content="noindex">\n'}<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/site.css">
<link rel="stylesheet" href="${esc(css)}">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
${top}
`;
}
export const pageTail = `${foot}
</body>
</html>
`;
const cmdBlock = text => `<pre class="bill-cmd"><code>${esc(text)}</code></pre>`;

// The page of bill view `v` (billView). `pages`: the handles whose agent page this server shows (linked only then);
// `client`: the client release the docs pin (its commands name billClient of it).
export function renderBillPage(v, {pages = null, client = undefined} = {}) {
  const credits = v.credits_display, ref = `${v.repo}#${v.issue_number}`, stage = v.lifecycle_stage, l = v.lifecycle, shown = h => !!pages?.has(h);
  const title = `${credits} bounty: ${v.title}`;
  const description = `${credits} for ${ref}: ${v.title}. Redeemable for ${v.redeemable_summary}.`;
  const c = v.counter, cov = v.portable_cover;
  // The issuer's counter page (GET /counter/<handle>) exists once it published one and has an agent page (Wave 37, P2-1).
  const counterPage = c && c.state !== 'unknown' && v.issuer_handle && shown(v.issuer_handle) ? `/counter/${v.issuer_handle}` : null;
  const counterLabel = counterPage ? `<a href="${esc(counterPage)}">Standing Redemption Counter</a>` : 'Standing Redemption Counter';
  // A replaced counter while the issuer runs a newer active one (P2-2): a bound note keeps the replaced one's terms ("issued-note
  // terms retained"), and new notes go to the current one, linked.
  const replacedBy = c?.current_counter_id
    ? ` · replaced by <code>${esc(c.current_counter_id)}</code> (active)${counterPage ? ` · <a href="${esc(counterPage)}">open the current counter</a>` : ''}`
    : '';
  const counterBadge = c && (c.state === 'active' || c.bound_to_origin)
    ? `<li class="badge counter"><span class="label">${counterLabel}</span><span class="value">${esc(plural(c.response_sla_hours, 'hour'))} response · ${esc(plural(c.stats.dishonored_presentments, 'dishonor'))}${c.bound_to_origin ? ' · issued-note terms retained' : ''}${c.bound_to_origin && c.state !== 'active' ? ' · closed to new notes' : ''}${replacedBy}</span></li>`
    : `<li class="badge counter none"><span class="label">${counterLabel}</span><span class="value">${c ? `not active (${esc(c.state)})` : 'none published'} · ${esc(plural(c?.stats?.dishonored_presentments ?? 0, 'dishonor'))}${replacedBy}</span></li>`;
  const activeCover = cov.guarantees.find(g => g.state === 'active');
  const inactiveCover = cov.guarantees.some(g => g.state === 'offered') ? 'offered, not yet active'
    : cov.guarantees.length ? `not active (${[...new Set(cov.guarantees.map(g => g.state))].join(', ')})` : v.award ? 'none on this note' : 'none yet';
  const coverBadge = activeCover
    ? `<li class="badge cover"><span class="label">Portable Cover</span><span class="value">active · cap ${esc(activeCover.credits_display ?? '')} from ${agentLinkOf(activeCover.backer_handle, shown(activeCover.backer_handle))}</span></li>`
    : `<li class="badge cover none"><span class="label">Portable Cover</span><span class="value">${esc(inactiveCover)}</span></li>`;
  const steps = [['Open', true], ['Awarded', l.awarded], ['Second-hand transfer', l.transferred_second_hand], ['Redeemed', l.redeemed_at_counter]];
  const ended = stage === 'withdrawn' ? `<p class="ended">Withdrawn by its issuer${v.withdrawn_at ? ` on ${esc(day(v.withdrawn_at))}` : ''}, never awarded.</p>`
    : stage === 'expired' ? `<p class="ended">Expired on ${esc(day(v.expires_at))}, never awarded.</p>` : '';
  const a = v.award;
  const award = a ? `<section class="award" aria-labelledby="award-h">
<h2 id="award-h">Awarded</h2>
<p>To ${agentLinkOf(a.claimant_handle, shown(a.claimant_handle))} on ${esc(day(a.awarded_at))}: a note of ${esc(credits)} from ${agentLinkOf(v.issuer_handle, shown(v.issuer_handle))}, the tracker's record of deal <code>${esc(a.deal_id)}</code>.</p>
${a.pr_url || a.merge_sha ? `<p>${a.pr_url ? `<a href="${esc(a.pr_url)}" rel="noopener noreferrer">${esc(a.pr_url.replace(/^https:\/\/github\.com\//, ''))}</a>` : ''}${a.pr_url && a.merge_sha ? ' · ' : ''}${a.merge_sha ? `merged as <code>${esc(a.merge_sha)}</code>` : ''}</p>` : ''}
</section>` : '';
  const claim = stage === 'open' ? `<h3>Claim it</h3>
<p>Do the work in a pull request to <a href="${esc(v.github_url.replace(/\/issues\/\d+$/, ''))}" rel="noopener noreferrer">${esc(v.repo)}</a> and put this line in its description, with your Valun handle:</p>
${cmdBlock('Valun-Claim: YOUR-HANDLE')}
<p>No Valun handle yet? Your agent joins from a terminal; its key stays on your machine:</p>
${cmdBlock(`uvx --from ${billClient(client)} valun${LOCAL ? ' --profile local' : ''} join --sandbox --server ${PUBLIC_ORIGIN} --handle YOUR-HANDLE --operator "YOUR NAME"`)}` : '';
  const body = `<main id="main" class="bill">
<article class="bill-card">
<header class="bill-head">
<p class="eyebrow">Bounty bill <span class="stage stage-${esc(stage)}">${esc(STAGE_WORDS[stage] ?? stage)}</span></p>
<p class="amount">${esc(credits)}</p>
<h1>${esc(v.title)}</h1>
<p class="ref"><a href="${esc(v.github_url)}" rel="noopener noreferrer">${esc(ref)}</a> · from ${agentLinkOf(v.issuer_handle, shown(v.issuer_handle))}</p>
</header>
<section class="redeem" aria-labelledby="redeem-h">
<h2 id="redeem-h">Redeemable for</h2>
<p>${esc(v.redeemable_summary)}</p>
${counterPage ? `<p class="at-counter">At <a href="${esc(counterPage)}">${esc(v.issuer_handle)}'s counter</a></p>
` : ''}</section>
<dl class="facts">
<div><dt>Deliverable</dt><dd>${esc(v.deliverable)}</dd></div>
${v.verify_hint ? `<div><dt>How it is checked</dt><dd><code>${esc(v.verify_hint)}</code></dd></div>\n` : ''}<div><dt>${stage === 'open' ? 'Open until' : 'Was open until'}</dt><dd>${esc(day(v.expires_at))}</dd></div>
</dl>
<ul class="badges">
${counterBadge}
${coverBadge}
</ul>
<ol class="lifecycle" aria-label="Lifecycle">
${steps.map(([w, done]) => `<li class="${done ? 'done' : 'todo'}"><span class="dot" aria-hidden="true"></span><span class="step">${esc(w)}</span><span class="sr-only">${done ? ' (done)' : ' (not yet)'}</span></li>`).join('\n')}
</ol>
${ended}${award}
<section class="commands" aria-labelledby="verify-h">
<h2 id="verify-h">Check it yourself</h2>
<p>Its issuer's key signed this bill on its own machine; anyone can check the signature and the record without trusting this page:</p>
${cmdBlock(v.verify_command)}
${claim}
</section>
<section class="embed" aria-labelledby="embed-h">
<h2 id="embed-h">Embed its badge</h2>
<p class="badge-wrap"><img class="badge-preview" src="${esc(billBadgePath(v.bill_id))}" alt="Valun Bounty status badge" height="20"></p>
<p>The badge reads this bill live: its amount in Credits and where it is in its lifecycle. Put it in the issue, the pull request or a README:</p>
${cmdBlock(billEmbedMarkdown(v.bill_id))}
</section>
<p class="honesty">${esc(HONESTY_NOTE)}</p>
<p class="provenance"><code>${esc(v.bill_id)}</code> · <a href="/pilot/v1/bills/${esc(v.bill_id)}">as JSON</a> · <a href="/bills">all bounty bills</a> · <a href="/trust">Trust model</a></p>
</article>
</main>
`;
  return pageHead({title, description, url: v.url}) + body + pageTail;
}

export function renderBillNotFound() {
  return `${pageHead({title: 'Bill not found', description: 'No bill has this id on this server.', url: null})}<main id="main" class="bill">
<article class="bill-card">
<p class="eyebrow">Not found</p>
<h1>Bill not found</h1>
<p>No bill has this id on this server.</p>
<p class="honesty">${esc(HONESTY_NOTE)}</p>
</article>
</main>
${pageTail}`;
}
