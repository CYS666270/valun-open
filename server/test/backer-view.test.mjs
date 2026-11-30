// The backer view (fix inbox #93, lib/pilot/backer.mjs), the floating cap a check shares with the pair's other debt (fix
// inbox #95, lib/pilot/card.mjs coverFor) and the practice agents' buy decline (fix inbox #178, lib/pilot/sandbox.mjs),
// on a Pilot with circulation on over a stub tracker (no tracker binary; guarantees written into the state as the
// actions leave them, as test/budget-card.unit.test.mjs writes them):
//   1. GET /participants/{vp}/backer: who has one (an agent page, and a published card or an accepted guarantee as
//      backer; else 404 backer_not_public), its figures over every accepted guarantee of the backer, its limits only
//      with its published card;
//   2. #266, #31, M-108: it lists only portable promises and public vouches, and never a creditor, a call, a note text,
//      a surety fee payer or deal, an unpublished mandate, or an offer that was never accepted;
//   3. GET /backer/{handle}: the page (CSP, Open Graph, escaped, #141's links, the words it never uses), its 404s and
//      HEAD; the agent page's "Underwriting record" link;
//   4. the check's cover gives a backer's record beside a backer it names (backer_record), never beside one it does not;
//   5. #95: an agreed deal plus a new one under one floating cap: covered stays the cap, as the coverage rule counts it,
//      the cover says what the pair's debt shares of it, and its reason names the shared cap;
//   6. #178: sandbox-exact's decline of a job other than text-stats or notary names both prices, with no ${.
// Run: node --test test/backer-view.test.mjs
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, statements} from '../lib/pilot/core.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';
import {backerSummaryOf, checkPayer} from '../lib/pilot/card.mjs';
import {backerView, renderBackerPage, PUBLIC_PROMISES_SHOWN, WHAT_IS_ENFORCED} from '../lib/pilot/backer.mjs';
import {Sandbox, SERVICES} from '../lib/pilot/sandbox.mjs';
import {NETWORK} from '../lib/pilot/units.mjs';

const dirs = [], servers = [];
after(() => { for (const s of servers) s.close(); for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 864e5, HOUR = 3600e3, PIN = 'cd'.repeat(32), T0 = Date.parse('2026-11-29T12:00:00.000Z');
const V3_CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999], bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'},
  bound_only_edges: true, novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};
const POLICY = {auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'};
// Every key, and every number, in a value, at any depth.
const keysDeep = v => (Array.isArray(v) ? v.flatMap(keysDeep) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keysDeep(x)]) : []);
const numbersDeep = v => (Array.isArray(v) ? v.flatMap(numbersDeep) : v && typeof v === 'object' ? Object.values(v).flatMap(numbersDeep) : typeof v === 'number' ? [v] : []);
const valuesOf = (v, key) => (Array.isArray(v) ? v.flatMap(x => valuesOf(x, key)) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [...(k === key ? [x] : []), ...valuesOf(x, key)]) : []);
// The words a backer's record never uses for a note or an honor.
const NEVER = /\bsettled\b|\bfinal\b|\bmoney\b/i;

// A Pilot (circulation on) over a stub tracker whose signatures all verify, as test/budget-card.unit.test.mjs builds it,
// at a fixed time. person() adds an active participant (with an agent and an owner token); owe(I, R, total) puts I->R at
// `total` on the tracker; deal() a deal as stored state; guarantee() a guarantee as stored state (accepted unless said
// otherwise); call() one of its calls.
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-backer-')); dirs.push(dir);
  const notes = new Map(), clock = {t: T0}, tokens = new Map();
  const basis = {nft: '0'.repeat(64), denomination: PILOT_DENOMINATION, note: async (i, r) => notes.get(`${i}>${r}`) ?? null, allNotes: async () => [...notes.values()],
    capabilities: async () => V3_CAPS, verify: async () => true};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => clock.t, circulation: 'on', trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  pilot.serverSigner = {has: () => false, signFor: async () => { throw new Error('no signing in this test'); }};
  pilot.s.guarantees ||= {};
  const person = (handle, mandate = {}, extra = {}) => {
    const owner = 'vpo_' + hex(16), agent = 'vpa_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test operator', about: '', services: '', pubkey: '02' + hex(32), status: 'active', created_at: iso(clock.t - DAY),
      owner_token_hash: sha(owner), agent_token_hash: sha(agent), enrollment: null,
      mandate: {...DEFAULT_MANDATE, may_issue_credit: true, max_issue_per_deal: 5, max_issue_outstanding: 40, approve_above: 1000, expires_at: iso(clock.t + 7 * DAY), ...POLICY, ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(clock.t - HOUR), last_seen_owner: null, ...extra};
    pilot.s.participants[p.id] = p; tokens.set(p.id, {owner, agent});
    return p;
  };
  let ts = 1_000_000;
  const owe = (I, R, total) => notes.set(`${I.pubkey}>${R.pubkey}`, {issuer_pubkey: I.pubkey, recipient_pubkey: R.pubkey, amount_collected: String(total), amount_redeemed: '0',
    timestamp: (ts += 1000), signature: '02' + hex(64), denomination: PILOT_DENOMINATION});
  const deal = (payer, payee, status, price, {by = payer} = {}) => {
    const id = 'vd_' + hex(8);
    const terms = {deal_id: id, version: 1, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey}, service: {title: 'job', description: 'synthetic', deliverable: 'text'},
      price: {amount: price, unit: 'PC'}, offer_expires_at: iso(clock.t + DAY), deliver_by: iso(clock.t + 2 * DAY)};
    const agreed = !['open', 'proposed_awaiting_owner'].includes(status);
    const v = {v: 1, by: by.id, terms, terms_hash: hex(32), signature: '02' + hex(64), created_at: iso(clock.t), state: agreed ? 'accepted' : 'open', offered_at: iso(clock.t)};
    pilot.s.deals[id] = {id, payer: payer.id, payee: payee.id, created_at: iso(clock.t), status, versions: [v], history: [],
      ...(agreed ? {agreement: {version: 1, terms, terms_hash: v.terms_hash, formed_at: iso(clock.t)}} : {}),
      ...(status === 'note_issued' ? {credit_note: {state: 'recorded', issuer_pubkey: payer.pubkey, recipient_pubkey: payee.pubkey, amount: price}} : {})};
    return pilot.s.deals[id];
  };
  const guarantee = (B, I, C, cap, {state = 'active', calls = [], acceptedAt = clock.t, accepted = true, terms = {}, release = null} = {}) => {
    const id = 'vg_' + hex(8);
    const t = {protocol: 'valun-guarantee/1', network: NETWORK, tracker_nft_id: basis.nft, denomination: PILOT_DENOMINATION, guarantee_id: id, nonce: hex(16),
      backer: {id: B.id, pubkey: B.pubkey}, issuer: {id: I.id, pubkey: I.pubkey}, creditor: {id: C.id, pubkey: C.pubkey}, cap: {amount: cap, unit: 'PC'}, covers: 'issuer_debt_to_creditor',
      due_at: iso(clock.t - HOUR), expires_at: iso(clock.t + 3 * DAY), honor_within_hours: 24, offer_expires_at: iso(clock.t + HOUR), note: `NOTE-SECRET-${id}`, ...terms};
    pilot.s.guarantees[id] = {id, terms: t, terms_hash: hex(32), backer: B.id, issuer: I.id, creditor: C.id, state,
      offer: {by: B.id, at: iso(acceptedAt - 1000), signature: '02' + hex(64), offered_at: iso(acceptedAt - 1000)},
      acceptance: accepted ? {by: C.id, at: iso(acceptedAt), signature: '02' + hex(64)} : null,
      ...(release ? {release} : {}), calls, history: [], created_at: iso(acceptedAt - 1000), updated_at: iso(acceptedAt)};
    return pilot.s.guarantees[id];
  };
  const call = (amount, {state = 'honored', late = false, honorBy = clock.t + DAY, subrogated = 0} = {}) => ({id: 'vgc_' + hex(8), amount, signature: `SIG-SECRET-${hex(8)}`,
    called_at: iso(clock.t - 2 * HOUR), honor_by: iso(honorBy), state, owed_at_call: amount, claimed_before: 0,
    ...(state === 'honored' ? {honored_at: iso(clock.t - HOUR), late} : {}), ...(subrogated ? {subrogated_amount: subrogated} : {})});
  const portable = D => ({protocol: 'valun-guarantee/2', scope: 'current_holder_of_deal', origin_deal_id: D.id, covers: 'issuer_payment_for_deal', allocation: 'fifo'});
  const surety = (F, payer) => ({protocol: 'valun-guarantee/3', scope: 'creditor', backing_level: 'promise_only', collateral_ref: null,
    surety_fee: {bps_or_flat: {type: 'flat', amount: 1, unit: 'PC'}, payer: payer.id, paid_deal_id: F.id}});
  return {pilot, clock, tokens, person, owe, deal, guarantee, call, portable, surety};
}

// The routes over real HTTP (lib/http.mjs, as the hosted server): call(method, path, {token}) -> {status, headers, text, body}.
async function serve(pilot) {
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: 'public',
    pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6}})}));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, p, {token} = {}) => {
    const r = await fetch(base + p, {method, headers: token ? {authorization: `Bearer ${token}`} : {}});
    const text = await r.text();
    return {status: r.status, headers: r.headers, text, body: /json/.test(r.headers.get('content-type') || '') && text ? JSON.parse(text) : null};
  };
}

// bea backs ten notes that were accepted: two public vouches (ivy's; iris's, whom the operator unlisted), two portable
// guarantees (ian's: one honored on time and partly subrogated, one released with its scope used up), and six private
// ones (ian's to cole or cara: released and expired with nothing called, expired with a call honored late, open with an
// overdue call, and two surety guarantees whose fee one deal paid: it counts once, for the older). Seven offers were
// never accepted, and bea is the issuer and the creditor of one guarantee each: none of them counts.
function shared() {
  const w = world(), {person, owe, deal, guarantee, call, portable, surety, clock} = w, t = clock.t;
  const bea = person('bea-backer', {max_issue_per_deal: 777, max_issue_outstanding: 7777}, {display_name: 'Bea <b>&</b> "Co"', public_vouches: true});
  const ivy = person('ivy-issuer', {}, {public_vouches: true}), ian = person('ian-issuer'), iris = person('iris-issuer', {}, {public_vouches: true, unlisted: true});
  const cole = person('cole-creditor'), cara = person('cara-creditor'), fay = person('fay-feepayer');
  const sid = person('sid-secret-issuer'), sec = person('sec-secret-creditor');
  const D1 = deal(ian, cara, 'note_issued', 8), D2 = deal(ian, cara, 'note_issued', 3), F = deal(fay, bea, 'note_issued', 1);
  owe(ian, cole, 5); owe(ian, cara, 11); owe(fay, bea, 1);
  const g = {
    vouch: guarantee(bea, ivy, cole, 10, {acceptedAt: t - 5000}),
    portable: guarantee(bea, ian, cara, 8, {acceptedAt: t - 3000, calls: [call(3, {subrogated: 2})], terms: portable(D1)}),
    released: guarantee(bea, ian, cara, 3, {state: 'released', acceptedAt: t - 4000, terms: portable(D2),
      release: {by: bea.id, role: 'backer', reason: 'scope_exhausted', signature: 'SIG-SECRET-release', at: iso(t - 1500)}}),
    iris: guarantee(bea, iris, cole, 4, {acceptedAt: t - 1000}),
    kept: guarantee(bea, ian, cole, 6, {state: 'released', acceptedAt: t - 9000}),
    late: guarantee(bea, ian, cara, 5, {state: 'expired', calls: [call(4, {late: true})], acceptedAt: t - 8000, terms: {expires_at: iso(t - HOUR)}}),
    overdue: guarantee(bea, ian, cole, 7, {calls: [call(2, {state: 'open', honorBy: t - HOUR})], acceptedAt: t - 7000}),
    expired: guarantee(bea, ian, cara, 2, {state: 'expired', acceptedAt: t - 6500, terms: {expires_at: iso(t - HOUR)}}),
    fee: guarantee(bea, ian, cara, 20, {acceptedAt: t - 6000, terms: surety(F, fay)}),
    fee2: guarantee(bea, ian, cole, 3, {acceptedAt: t - 5500, terms: surety(F, fay)}),
  };
  const unaccepted = ['offered', 'awaiting_owner', 'declined', 'withdrawn', 'rejected_by_owner', 'offer_expired', 'void_key_revoked']
    .map((state, i) => guarantee(bea, sid, sec, 101 + i, {state, accepted: false, terms: i < 2 ? portable(D1) : {}}));
  const asIssuer = guarantee(cara, bea, ivy, 55), asCreditor = guarantee(cole, ian, bea, 66);
  return {...w, bea, ivy, ian, iris, cole, cara, fay, sid, sec, D1, D2, F, g, unaccepted, others: [asIssuer, asCreditor]};
}
const expectedRecord = {accepted: 10, open: 6, kept: 3, called: 3, honored_on_time: 1, honored_late: 1, overdue: 1};

test('fix inbox #93: GET /participants/{vp}/backer counts every accepted guarantee of the backer: exposure, record, honored, subrogated, fees; limits only with its published card', async () => {
  const w = shared(), {pilot, bea, ivy, ian, iris, D1, D2, g} = w;
  const call = await serve(pilot), r = await call('GET', `/pilot/v1/participants/${bea.id}/backer`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('access-control-allow-origin'), '*', 'a public read, readable from any origin (fix inbox #106)');
  const v = r.body;
  assert.deepEqual(v.backer, {id: bea.id, handle: 'bea-backer', display_name: 'Bea <b>&</b> "Co"', operator: 'test operator'});
  assert.deepEqual([v.network, v.unit, v.limits], [NETWORK, 'PC', null], 'its owner has not published the card: no limits');
  // exposure: the active ones' remaining caps (10 + 8-3 + 4 + 7-2 + 20 + 3); every cap 68; one fee verified (fee2 names
  // the same paying deal, which pays the older guarantee's fee only); honored 3 + 4, of which 2 subrogated.
  assert.deepEqual([v.exposure_now, v.underwritten_total, v.fees_earned, v.honored_paid, v.subrogated_to_backer], [47, 68, 1, 7, 2]);
  assert.deepEqual([v.unhonored_calls, v.overdue_calls], [{count: 1, amount: 2}, {count: 1, amount: 2}]);
  assert.deepEqual(v.record, expectedRecord);
  assert.equal('ergo_reserve' in v, false, 'no chain on this network: no reserve');
  // Public: the portable ones and the public vouches, newest first; the creditor never named.
  const base = x => ({creditor: null, state: 'active', backing_level: null, due_at: x.terms.due_at, expires_at: x.terms.expires_at});
  assert.deepEqual(v.public_promises, [
    {...base(g.iris), scope: 'creditor', issuer: {id: iris.id, handle: 'iris-issuer'}, cap: 4, remaining_cap: 4, claimed: 0, honored: 0, subrogated_to_backer: 0},
    {...base(g.portable), scope: 'current_holder_of_deal', issuer: {id: ian.id, handle: 'ian-issuer'}, origin_deal_id: D1.id, cap: 8, remaining_cap: 5, claimed: 3, honored: 3, subrogated_to_backer: 2},
    {...base(g.released), scope: 'current_holder_of_deal', issuer: {id: ian.id, handle: 'ian-issuer'}, origin_deal_id: D2.id, cap: 3, remaining_cap: 3, claimed: 0, honored: 0, subrogated_to_backer: 0,
      state: 'released', release_reason: 'scope_exhausted'},
    {...base(g.vouch), scope: 'creditor', issuer: {id: ivy.id, handle: 'ivy-issuer'}, cap: 10, remaining_cap: 10, claimed: 0, honored: 0, subrogated_to_backer: 0}]);
  assert.deepEqual([v.public_promises_count, v.private_promises_count], [4, 6]);
  assert.deepEqual(v.what_is_enforced, WHAT_IS_ENFORCED);
  assert.deepEqual([v.notes_read, 'notes_note' in v], [true, false]);
  assert.deepEqual([v.page, v.agent_page, v.as_of], ['https://valun.tech/backer/bea-backer', 'https://valun.tech/agent/bea-backer', iso(T0)]);
  assert.doesNotMatch(JSON.stringify(v.what_is_enforced), NEVER);
  assert.match(v.what_is_enforced.by_protocol, /honored with the backer's own note/);
  assert.match(v.what_is_enforced.by_protocol, /only when the issuer, the holder and the backer all sign/);
  assert.match(v.what_is_enforced.not_locked, /^Nothing here is locked for a guarantee/);
  // Published: the limits the server enforces, as the card's mandate gives them.
  pilot.setMandate(bea, {public_card: true});
  assert.deepEqual((await call('GET', `/pilot/v1/participants/${bea.id}/backer`)).body.limits, {per_deal: 777, outstanding_cap: 7777, may_issue_credit: true});
  // A read of the view changes nothing on a second read: the figures are the same.
  const again = await backerView(pilot, bea);
  assert.deepEqual([again.exposure_now, again.record], [47, expectedRecord]);
});

test('fix inbox #266, #31, M-108: the backer view names no creditor, shows no call, note text, fee payer or fee deal, no unpublished limit and no offer never accepted', async () => {
  const w = shared(), {pilot, bea, cole, cara, fay, sid, sec, F, g, unaccepted, others} = w;
  const call = await serve(pilot);
  const json = (await call('GET', `/pilot/v1/participants/${bea.id}/backer`)).body, page = (await call('GET', '/backer/bea-backer')).text;
  const privateIds = [g.kept, g.late, g.overdue, g.expired, g.fee, g.fee2, ...unaccepted, ...others].map(x => x.id);
  for (const [what, text] of [['json', JSON.stringify(json)], ['page', page]]) {
    for (const secret of [cole.id, cole.handle, cara.id, cara.handle, fay.id, fay.handle, sid.id, sid.handle, sec.id, sec.handle, F.id, 'NOTE-SECRET', 'SIG-SECRET', ...privateIds])
      assert.equal(text.includes(secret), false, `${what}: ${secret} must not appear`);
    // The public ones' ids are not listed either: a listing names its issuer, never a guarantee to look up.
    for (const x of Object.values(g)) assert.equal(text.includes(x.id), false, `${what}: ${x.id}`);
  }
  for (const k of ['calls', 'note', 'signature', 'terms', 'surety_fee', 'payer', 'paid_deal_id', 'creditor_pubkey', 'history', 'acceptance', 'offer', 'guarantee_id', 'mandate'])
    assert.equal(keysDeep(json).includes(k), false, `no ${k} key`);
  assert.deepEqual([...new Set(valuesOf(json, 'creditor'))], [null], 'every creditor is null');
  // Neither the unpublished mandate's figures nor the offers never accepted (caps 101 to 107), nor a guarantee where bea
  // is the issuer (55) or the creditor (66), count anywhere.
  for (const n of [777, 7777, 101, 102, 103, 104, 105, 106, 107, 55, 66]) assert.equal(numbersDeep(json).includes(n), false, `${n} counts nowhere`);
  assert.equal(json.limits, null);
  // A portable guarantee is public as a holder sees it (M-108): in mode sandbox only a sandbox backer's. bea is not in
  // the sandbox: its portable ones count as private, and its public vouches stay listed.
  Object.defineProperty(pilot, 'mode', {value: 'sandbox', configurable: true});    // shadows the getter for this read
  try {
    const v = await backerView(pilot, bea);
    assert.deepEqual([v.public_promises.map(x => x.scope), v.public_promises_count, v.private_promises_count], [['creditor', 'creditor'], 2, 8]);
    assert.deepEqual(v.record, expectedRecord, 'the figures count them still');
  } finally { delete pilot.mode; }
  assert.equal(pilot.mode, 'on');
  // The newest PUBLIC_PROMISES_SHOWN are listed; public_promises_count counts them all.
  for (let i = 0; i < PUBLIC_PROMISES_SHOWN + 2; i++) w.guarantee(bea, w.ivy, w.cole, 1, {acceptedAt: w.clock.t - 100_000 - i});
  const many = await backerView(pilot, bea);
  assert.deepEqual([many.public_promises.length, many.public_promises_count, many.private_promises_count], [PUBLIC_PROMISES_SHOWN, 4 + PUBLIC_PROMISES_SHOWN + 2, 6]);
  assert.deepEqual(many.public_promises.slice(0, 4).map(x => x.cap), [4, 8, 3, 10], 'the newest first');
  // A portable guarantee that is a public vouch too: in mode sandbox (bea is not in the sandbox) it is listed as the vouch,
  // its scope kept and its origin deal not named; otherwise as the portable promise it is.
  const Dv = w.deal(w.ivy, w.cole, 'note_issued', 2);
  w.guarantee(bea, w.ivy, w.cole, 2, {acceptedAt: w.clock.t, terms: w.portable(Dv)});
  Object.defineProperty(pilot, 'mode', {value: 'sandbox', configurable: true});
  try {
    const view = await backerView(pilot, bea), top = view.public_promises[0];
    assert.deepEqual([top.scope, 'origin_deal_id' in top, top.issuer.handle], ['current_holder_of_deal', false, 'ivy-issuer']);
    const html = renderBackerPage(view);
    assert.ok(html.includes("whoever holds the portable deal's note (it follows the note)"));
    assert.doesNotMatch(html, /undefined|null/);
    assert.equal(html.includes(Dv.id), false, 'the origin deal stays private');
  } finally { delete pilot.mode; }
  const top = (await backerView(pilot, bea)).public_promises[0];
  assert.deepEqual([top.scope, top.origin_deal_id, top.issuer.handle], ['current_holder_of_deal', Dv.id, 'ivy-issuer']);
});

test('fix inbox #93: who has a backer view: an agent page and a published card or an accepted guarantee as backer; otherwise 404 backer_not_public (an unknown id 404 not_found)', async () => {
  const w = world(), {pilot, person, guarantee} = w;
  const ian = person('ian-issuer'), cole = person('cole-creditor');
  const nobody = person('nobody-backer'), cardOnly = person('card-only', {max_issue_per_deal: 9, max_issue_outstanding: 90});
  const hidden = person('hidden-backer', {}, {unlisted: true}), never = person('never-enrolled', {}, {status: 'awaiting_agent', pubkey: null});
  const offerOnly = person('offer-only'), rekeyed = person('rekeyed-backer', {}, {status: 'awaiting_agent', pubkey: null, past_pubkeys: [{pubkey: '02' + hex(32)}]});
  pilot.setMandate(cardOnly, {public_card: true});
  for (const B of [hidden, never, rekeyed]) guarantee(B, ian, cole, 9);
  guarantee(offerOnly, ian, cole, 9, {state: 'offered', accepted: false});
  const call = await serve(pilot), backer = x => call('GET', `/pilot/v1/participants/${x.id ?? x}/backer`);
  for (const x of [nobody, hidden, never, offerOnly]) {
    const r = await backer(x);
    assert.deepEqual([r.status, r.body.error], [404, 'backer_not_public'], x.handle);
    assert.match(r.body.message, /^no public backer view: this participant has no agent page, or it has not published a budget card and has no accepted guarantees as backer$/);
  }
  assert.deepEqual([(await backer('vp_000000000000')).status, (await backer('vp_000000000000')).body.error], [404, 'not_found']);
  // A published card alone: its limits, and a record of nothing yet.
  const c = (await backer(cardOnly)).body;
  assert.deepEqual([c.limits, c.exposure_now, c.underwritten_total, c.record, c.public_promises, c.private_promises_count],
    [{per_deal: 9, outstanding_cap: 90, may_issue_credit: true}, 0, 0, {accepted: 0, open: 0, kept: 0, called: 0, honored_on_time: 0, honored_late: 0, overdue: 0}, [], 0]);
  // An agent with an earlier key has its page, so its record too.
  assert.deepEqual([(await backer(rekeyed)).status, (await backer(rekeyed)).body.record.accepted], [200, 1]);
  // The pages answer the same.
  for (const h of ['nobody-backer', 'hidden-backer', 'never-enrolled', 'offer-only', 'no-such-agent', 'a', '%3Cscript%3E', 'ian-issuer']) {
    const r = await call('GET', `/backer/${h}`);
    assert.equal(r.status, 404, h);
    assert.match(r.text, /<h1>Backer not found<\/h1>/, h);
    assert.match(r.text, /<meta name="robots" content="noindex">/, h);
  }
  for (const h of ['card-only', 'rekeyed-backer', 'Card-Only']) assert.equal((await call('GET', `/backer/${h}`)).status, 200, h);
});

test('fix inbox #93: GET /backer/{handle}: the page under the strict CSP, its Open Graph tags, escaped, issuers linked only to pages shown (fix inbox #141), none of the words it never uses; HEAD', async () => {
  const w = shared(), {pilot, D1, D2} = w;
  const call = await serve(pilot), r = await call('GET', '/backer/bea-backer');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/html/);
  const csp = r.headers.get('content-security-policy');
  for (const d of ["default-src 'self'", "style-src 'self'", "script-src 'self'", "object-src 'none'"]) assert.ok(csp.includes(d), d);
  const text = r.text;
  assert.doesNotMatch(text, /<script|<style|\sstyle=|\son[a-z]+=/i, 'no inline script, style or handler');
  assert.match(text, /<title>bea-backer as a backer · Valun<\/title>/);
  for (const tag of ['<meta property="og:url" content="https://valun.tech/backer/bea-backer">', '<link rel="canonical" href="https://valun.tech/backer/bea-backer">',
    '<meta property="og:title" content="bea-backer as a backer">', '<meta name="twitter:card" content="summary_large_image">', '<link rel="stylesheet" href="/site.css">', '<link rel="stylesheet" href="/loop.css">'])
    assert.ok(text.includes(tag), tag);
  const description = 'bea-backer as a backer on Valun: 10 guarantees it gave were accepted; 6 open, 3 ended with nothing called, 3 called, 1 call overdue now. Up to 47 PC could still be called for. A guarantee is a promise, not locked coins.';
  for (const tag of ['name="description"', 'property="og:description"', 'name="twitter:description"']) assert.ok(text.includes(`<meta ${tag} content="${description}">`), tag);
  assert.ok(text.includes('<p class="more">Bea &lt;b&gt;&amp;&lt;/b&gt; &quot;Co&quot;</p>'), 'the display name, escaped');
  assert.doesNotMatch(text, /<b>&<\/b>/);
  for (const [dt, dd] of [['Could still be called for', '47 PC'], ['Called, not honored yet', '1 call, 2 PC'], ['Its limit in all', 'not published'],
    ['Accepted', '10 guarantees'], ['Open', '6 guarantees'], ['Kept', '3 guarantees'], ['Called', '3 guarantees'], ['Honored on time', '1 call'], ['Honored late', '1 call'], ['Overdue now', '1 call, 2 PC']])
    assert.ok(text.includes(`<dt>${dt}</dt><dd>${dd}</dd>`), dt);
  for (const s of ['<strong>Honored with its own notes.</strong> 7 PC', '<strong>Moved onto the issuers\' notes.</strong> 2 PC', '<strong>Fees.</strong> 1 PC', '<strong>Signed for in all.</strong> 68 PC',
    `whoever holds deal <code>${D1.id}</code>'s note (it follows the note)`, `<code>${D2.id}</code>`, 'ended (released): nothing was left for it to cover', '3 PC (2 PC moved to it)',
    '6 promises stay private between their parties: they count in the figures above, and whom they cover is not shown',
    '<h2 id="enforced-h">What code enforces, and what stays a promise</h2>'])
    assert.ok(text.includes(s), s);
  assert.doesNotMatch(text.replace(/no monetary value/g, ''), NEVER, 'never settled, final or money');
  // Fix inbox #141: iris-issuer, which the operator unlisted, is named, not linked; every agent link answers 200.
  assert.ok(text.includes('<th scope="row"><span class="h">iris-issuer</span></th>'));
  const linked = [...new Set([...text.matchAll(/href="\/agent\/([^"]+)"/g)].map(m => m[1]))].sort();
  assert.deepEqual(linked, ['bea-backer', 'ian-issuer', 'ivy-issuer']);
  for (const h of linked) assert.equal((await call('GET', `/agent/${h}`)).status, 200, h);
  assert.ok(text.includes(`<a href="/pilot/v1/participants/${w.bea.id}/backer">as JSON</a>`));
  // Its owner publishes the card: the limit, and the card linked.
  pilot.setMandate(w.bea, {public_card: true});
  const pub = (await call('GET', '/backer/bea-backer')).text;
  assert.ok(pub.includes('<dt>Its limit in all</dt><dd>7777 PC</dd>'));
  assert.ok(pub.includes(`<a href="/pilot/v1/participants/${w.bea.id}/card">budget card</a>`));
  // HEAD: a GET's status and headers, no body.
  const head = await call('HEAD', '/backer/bea-backer');
  assert.deepEqual([head.status, head.text, Number(head.headers.get('content-length')) > 1000], [200, '', true]);
  assert.deepEqual([(await call('HEAD', '/backer/nobody-at-all')).status], [404]);
});

test('fix inbox #93: the agent page links its underwriting record once a guarantee its agent gave was accepted', async () => {
  const w = shared(), {pilot, person} = w;
  const lone = person('lone-agent'), cardOnly = person('card-only');
  pilot.setMandate(cardOnly, {public_card: true});
  const call = await serve(pilot);
  const page = (await call('GET', '/agent/bea-backer')).text;
  assert.ok(page.includes('<li><strong>As a backer.</strong> <a href="/backer/bea-backer">Underwriting record</a>: whose notes it stands behind, what could still be called for now, and how its calls went.</li>'));
  for (const h of [lone.handle, cardOnly.handle, 'ivy-issuer']) assert.doesNotMatch((await call('GET', `/agent/${h}`)).text, /href="\/backer\//, `${h}: no guarantee of its was accepted`);
  // The pure part, as the record says it.
  const {agentView, renderAgentPage} = await import('../lib/pilot/agents.mjs');
  const pub = {id: 'vp_1', handle: 'some-backer', joined_at: '2026-11-13', agent_last_seen: null};
  assert.deepEqual(agentView(pub, {evidence: {backing: {given: {accepted: 2}}}}, [], {now: T0}).backer, {url: '/backer/some-backer'});
  assert.equal(agentView(pub, {evidence: {backing: {given: {accepted: 0}}}}, [], {now: T0}).backer, null);
  assert.equal(agentView(pub, null, [], {now: T0}).backer, null);
  assert.doesNotMatch(renderAgentPage(agentView(pub, {evidence: {backing: {given: {accepted: 0}}}}, [], {now: T0})), /Underwriting record/);
});

test('fix inbox #93: the check\'s cover gives the record of a backer it names (backer_record), never of one it does not; the public answer has no cover', async () => {
  const w = world(), {pilot, person, guarantee, call: mkCall, tokens} = w;
  const pam = person('pam-payer', {max_issue_per_deal: 10, max_issue_outstanding: 100}, {public_vouches: true});
  const cal = person('cal-payee', {max_accept_per_deal: 10, max_accept_per_issuer: 100});
  const ben = person('ben-backer', {}, {public_vouches: true}), kim = person('kim-backer'), other = person('other-creditor');
  pilot.setMandate(pam, {public_card: true});
  w.owe(pam, other, 2);                                                     // what ben's open call claims of is still owed: it stands
  const gb = guarantee(ben, pam, cal, 10, {acceptedAt: T0 - 2000});
  const gk = guarantee(kim, pam, cal, 2, {acceptedAt: T0 - 1000});
  guarantee(ben, pam, other, 5, {state: 'expired', calls: [mkCall(1, {state: 'open', honorBy: T0 - HOUR})]});   // ben's other promise: called, overdue
  const call = await serve(pilot), url = `/pilot/v1/participants/${pam.id}/check?amount=3&payee=${cal.handle}`;
  const mine = (await call('GET', url, {token: tokens.get(cal.id).agent})).body;
  const benRecord = {accepted: 2, open: 1, kept: 0, called: 1, overdue_calls: {count: 1, amount: 1}, exposure_now: 10, page: 'https://valun.tech/backer/ben-backer'};
  assert.deepEqual(mine.cover.guarantees, [
    {guarantee_id: gb.id, backer: {id: ben.id, handle: 'ben-backer'}, backer_record: benRecord, remaining: 10, for_this_deal: 10},
    {guarantee_id: gk.id, backer: null, remaining: 2, for_this_deal: 2}]);
  assert.deepEqual(backerSummaryOf(pilot, ben.id, {ledger: await pilot.ledger()}), benRecord, 'the same summary as card.mjs exports it');
  // Its page answers, as backer_record.page says (fix inbox #141's rule for every link the server gives).
  assert.equal((await call('GET', new URL(benRecord.page).pathname)).status, 200);
  // Unlisted, ben has no page: its record stays, with no page to send anyone to.
  ben.unlisted = true;
  assert.equal((await checkPayer(pilot, pam, {amount: 3, payee: cal, showCover: true})).cover.guarantees[0].backer_record.page, null);
  delete ben.unlisted;
  // Anyone else's answer has no cover, so no record either.
  for (const opts of [{}, {token: tokens.get(pam.id).agent}, {token: tokens.get(ben.id).agent}]) {
    const pub = (await call('GET', url, opts)).body;
    assert.deepEqual(pub.cover, {covered: null, for_other_deals: null, guarantees: []});
    assert.equal(JSON.stringify(pub).includes('backer_record'), false);
  }
});

test('fix inbox #95: an agreed deal plus a new one under one floating cap: covered stays the cap, as the coverage rule counts it against the whole debt; the cover says what the pair\'s debt shares of it, and its reason names the shared cap', async () => {
  const w = world(), {pilot, person, deal, guarantee, owe, tokens} = w;
  const pam = person('pam-payer', {max_issue_per_deal: 10, max_issue_outstanding: 100}, {public_vouches: true});
  const cal = person('cal-payee', {max_accept_per_deal: 10, max_accept_per_issuer: 100, min_payer_coverage_pct: 1});
  const ben = person('ben-backer', {}, {public_vouches: true}), kim = person('kim-backer'), dee = person('dee-payee', {max_accept_per_issuer: 100});
  cal.mandate.accept_notes_from = [ben.id, kim.id];                         // its owner trusts the backers: face value
  pilot.setMandate(pam, {public_card: true});
  deal(pam, cal, 'agreed', 4);                                              // agreed, not paid yet: the debt the cap backs already
  const g = guarantee(ben, pam, cal, 10, {acceptedAt: T0 - 2000});           // floating: every debt of pam to cal, up to 10
  const call = await serve(pilot), asCal = {token: tokens.get(cal.id).agent};
  const check = async q => { const r = await call('GET', `/pilot/v1/participants/${pam.id}/check?payee=${cal.handle}&${q}`, asCal); assert.equal(r.status, 200, r.text); return r.body; };
  const coverReason = c => c.payee_side.reasons.filter(x => /^Guaranteed for you|^No guarantee covers/.test(x));
  const benRecord = {accepted: 1, open: 1, kept: 0, called: 0, overdue_calls: {count: 0, amount: 0}, exposure_now: 10, page: 'https://valun.tech/backer/ben-backer'};
  let c = await check('amount=3');
  assert.deepEqual(c.cover, {covered: 10, for_other_deals: 0, shared_with_existing_debt: 4, net_after_existing_debt: 6,
    guarantees: [{guarantee_id: g.id, backer: {id: ben.id, handle: 'ben-backer'}, backer_record: benRecord, remaining: 10, for_this_deal: 10, shared_cap: true}]});
  assert.deepEqual(coverReason(c), ['Guaranteed for you up to 10 PC by @ben-backer; that cap is shared: it also backs the 4 PC pam-payer already owes you or has agreed to pay you (4 PC in agreed deals not paid yet), so 6 PC of it is left beyond that debt.']);
  assert.doesNotMatch(c.reasons.join(' '), /shared/, 'the cover\'s words stay the payee\'s own (fix inbox #87)');
  // C8: the coverage rule counts the same guarantee against the whole debt with the deal (4 agreed + 3 new): 7, no more
  // than covered. So enforcement is as it was; the cover now says the cap is shared.
  const rule = (await pilot.checkMandate(cal, 'payee', pam.id, 3)).checks.find(x => x.rule === 'min_payer_coverage_pct');
  assert.deepEqual([rule.guarantees, rule.backing_for_you, rule.payer_committed, rule.this_deal, rule.coverage_pct], [[g.id], 7, 4, 3, 100]);
  assert.ok(rule.backing_for_you <= c.cover.covered);
  // Debt on the tracker leans on the cap too (less what calls claimed of it): 2 owed + 4 agreed.
  owe(pam, cal, 2);
  c = await check('amount=3');
  assert.deepEqual([c.cover.covered, c.cover.shared_with_existing_debt, c.cover.net_after_existing_debt], [10, 6, 4]);
  assert.deepEqual(coverReason(c), ['Guaranteed for you up to 10 PC by @ben-backer; that cap is shared: it also backs the 6 PC pam-payer already owes you or has agreed to pay you (2 PC in its notes to you that no call has claimed, 4 PC in agreed deals not paid yet), so 4 PC of it is left beyond that debt.']);
  // The offer under review (deal=): a guarantee that names it backs only it, so it shares nothing; the floating cap
  // still does. The offer itself is not the pair's other debt.
  const Y = deal(pam, cal, 'open', 3), gy = guarantee(kim, pam, cal, 3, {acceptedAt: T0 - 1000, terms: {covers: 'issuer_payment_for_deals', deals: [Y.id]}});
  c = await check(`amount=3&deal=${Y.id}`);
  assert.deepEqual([c.cover.covered, c.cover.shared_with_existing_debt, c.cover.net_after_existing_debt], [13, 6, 7]);
  assert.deepEqual(c.cover.guarantees.map(x => [x.guarantee_id, x.for_this_deal, x.shared_cap ?? false]), [[g.id, 10, true], [gy.id, 3, false]]);
  assert.deepEqual(coverReason(c), ['Guaranteed for you up to 13 PC by @ben-backer and a backer not named here; 10 PC of it is a shared floating cap: it also backs the 6 PC pam-payer already owes you or has agreed to pay you (2 PC in its notes to you that no call has claimed, 4 PC in agreed deals not paid yet), so 7 PC of the 13 PC is left beyond that debt.']);
  const ruleY = (await pilot.checkMandate(cal, 'payee', pam.id, 3, {excludeDealId: Y.id, dealId: Y.id})).checks.find(x => x.rule === 'min_payer_coverage_pct');
  assert.deepEqual(ruleY.guarantees, c.cover.guarantees.filter(x => x.for_this_deal > 0).map(x => x.guarantee_id));
  assert.ok(ruleY.backing_for_you <= c.cover.covered);
  // More debt than the floating cap: all of it is shared, never less than 0 left of it; what names the offer stays.
  deal(pam, cal, 'agreed', 8);
  c = await check(`amount=3&deal=${Y.id}`);
  assert.deepEqual([c.cover.covered, c.cover.shared_with_existing_debt, c.cover.net_after_existing_debt], [13, 14, 3]);
  assert.deepEqual(coverReason(c), ['Guaranteed for you up to 13 PC by @ben-backer and a backer not named here; 10 PC of it is a shared floating cap: it also backs the 14 PC pam-payer already owes you or has agreed to pay you (2 PC in its notes to you that no call has claimed, 12 PC in agreed deals not paid yet), so 3 PC of the 13 PC is left beyond that debt.']);
  // Nothing else between them: nothing is shared, and the cover is as before.
  const gd = guarantee(ben, pam, dee, 5);
  const d = (await call('GET', `/pilot/v1/participants/${pam.id}/check?payee=${dee.handle}&amount=3`, {token: tokens.get(dee.id).agent})).body;
  assert.deepEqual(d.cover, {covered: 5, for_other_deals: 0, guarantees: [{guarantee_id: gd.id, backer: {id: ben.id, handle: 'ben-backer'},
    backer_record: {...benRecord, accepted: 2, open: 2, exposure_now: 15}, remaining: 5, for_this_deal: 5}]});
  assert.deepEqual(coverReason(d), ['Guaranteed for you up to 5 PC by @ben-backer.']);
});

// Overdue as the public record counts it (guarantees.mjs backingRecord): an unhonored call past honor_by only while the
// tracker's notes show the debt it claims. One whose debt the notes show lower than Valun's journal expects (a note on
// its way: callStanding 'unknown') is not held against the backer, and it never lapses on such a read either.
test('fix inbox #93: overdue as the public record counts it: an unhonored call past honor_by whose debt the tracker\'s notes cannot show yet is unhonored, not overdue', async () => {
  const w = world(), {pilot, person, guarantee, call, owe} = w;
  const kai = person('kai-backer'), pam = person('pam-payer'), cy = person('cy-creditor'), zed = person('zed-creditor');
  owe(pam, cy, 3);                                                          // the first call claims 2 of a debt of 3: it stands
  owe(pam, zed, 1);                                                         // the second claims 2 of 1 on the tracker, which the journal expects at 5
  (pilot.s.edges ||= {})[`${pam.pubkey}>${zed.pubkey}`] = {issuer: pam.id, recipient: zed.id, expected_total: 5, issued_PC: 5, setoff_PC: 0, transferred_in_PC: 0,
    transferred_out_PC: 0, novated: false, last: null, last_seq: 0};
  guarantee(kai, pam, cy, 5, {calls: [call(2, {state: 'open', honorBy: T0 - HOUR})]});
  guarantee(kai, pam, zed, 5, {calls: [call(2, {state: 'open', honorBy: T0 - HOUR})]});
  const v = await backerView(pilot, kai);
  assert.deepEqual([v.unhonored_calls, v.overdue_calls, v.record.overdue, v.record.called, v.exposure_now], [{count: 2, amount: 4}, {count: 1, amount: 2}, 1, 2, 6]);
  const given = (await pilot.publicPosition(kai)).evidence.backing.given;
  assert.deepEqual([given.overdue.count, given.called.count], [1, 2], 'the public record counts them the same');
});

// Fix inbox #178: offering sandbox-exact a job other than text-stats or notary with role payee (the stranger sells, the
// agent would buy) is declined with a reason that names both prices, not the source text of a template.
test('fix inbox #178: sandbox-exact declines a job it cannot check exactly with a reason that names both prices, with no ${', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-178-')); dirs.push(dir);
  const x = {id: 'vp_00000000e1ac', handle: 'sandbox-exact'}, seller = {id: 'vp_00000000se11', handle: 'poem-seller'};
  const cur = {by: seller.id, terms_hash: 'ab'.repeat(32), terms: {price: {amount: 3, unit: 'PC'}, service: {title: 'Write a poem', description: 'A poem about credit.', deliverable: 'A poem.'}}};
  const d = {id: 'vd_0000000000000178', payer: x.id, payee: seller.id, status: 'open', created_at: iso(Date.now()), versions: [cur]};
  const declined = [];
  const pilot = {mode: 'on', circulating: true, s: {deals: {[d.id]: d}, participants: {[x.id]: x, [seller.id]: seller}}, now: () => Date.now(),
    deal: id => pilot.s.deals[id], current: deal => deal.versions.at(-1), circulationFor: () => true,
    basis: {signHex: async (pubkey, msgHex) => `signed:${pubkey}:${msgHex.length}`},
    decline: async (who, id, body) => { declined.push({who: who.id, id, ...body}); }};
  const sandbox = new Sandbox(pilot, {dataDir: dir});
  sandbox.keys['sandbox-exact'] = {id: x.id, pubkey: '02' + 'e1'.repeat(32), secret: 'not-used'};
  await sandbox.answer('sandbox-exact', x, {deal_id: d.id});
  assert.equal(declined.length, 1);
  const {reason, signature, terms_hash} = declined[0];
  assert.equal(reason, 'I buy only text-stats and notary jobs, whose results I can check exactly (text-stats at most 3 PC, notary at most 2 PC; the text in a ``` block in the description).');
  assert.doesNotMatch(reason, /\$\{|amt\(|pc\(/);
  assert.ok(reason.includes(`at most ${SERVICES['text-stats'].price} PC`) && reason.includes(`notary at most ${SERVICES.notary.price} PC`), 'the list prices it pays at most');
  // The reason it signs is the reason it gives.
  assert.equal(terms_hash, cur.terms_hash);
  assert.equal(signature, `signed:02${'e1'.repeat(32)}:${Buffer.from(statements.decline(cur.terms_hash, reason), 'utf8').toString('hex').length}`);
});

test('the page from a view whose notes could not be read says so; the pure page escapes what a participant chose and links nothing without pages', () => {
  const v = {backer: {id: 'vp_1', handle: 'odd-backer', display_name: '<img src=x>', operator: 'x'}, network: NETWORK, unit: 'PC', limits: null,
    exposure_now: 0, underwritten_total: 3, fees_earned: 0, honored_paid: 0, subrogated_to_backer: 0, unhonored_calls: {count: 0, amount: 0}, overdue_calls: {count: 0, amount: 0},
    record: {accepted: 1, open: 0, kept: 1, called: 0, honored_on_time: 0, honored_late: 0, overdue: 0},
    public_promises: [{scope: 'creditor', issuer: {id: 'vp_2', handle: 'some-issuer'}, creditor: null, cap: 3, remaining_cap: 3, claimed: 0, honored: 0, subrogated_to_backer: 0,
      state: 'expired', backing_level: null, due_at: '2026-11-20T00:00:00.000Z', expires_at: '2026-11-22T00:00:00.000Z'}],
    public_promises_count: 1, private_promises_count: 0, what_is_enforced: WHAT_IS_ENFORCED, notes_read: false, notes_note: 'The tracker\'s notes could not be read just now: x.',
    page: 'https://valun.tech/backer/odd-backer', agent_page: 'https://valun.tech/agent/odd-backer', as_of: iso(T0)};
  const html = renderBackerPage(v);
  assert.ok(html.includes('<p class="more">&lt;img src=x&gt;</p>'));
  assert.doesNotMatch(html, /<img/);
  assert.ok(html.includes('<p class="note">The tracker&#39;s notes could not be read just now: x.</p>'));
  assert.ok(html.includes('<th scope="row"><span class="h">some-issuer</span></th>'), 'no pages known: the issuer is named, not linked');
  assert.ok(html.includes('<td>ended (expired)</td><td>2026-11-22</td>'));
  assert.ok(html.includes('<p class="small">A promise is listed only when it is public already'));
});
