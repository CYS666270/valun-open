// Wave 13, on the testnet's network over a stub tracker (every signature verifies; no tracker binary: CI's no-tracker
// list), read over the real HTTP routes where a client reads:
//   #139 (the safe server half): a release that would cut the backer's tie to what it paid is refused (409 not_repaid)
//        until that is recovered or nothing is owed; positions and GET /status say owed_to_backers and name nobody;
//        nothing about a release changes held_for_backers.
//   QUEUE 400 (M-048): a view showing an amount below the 1,000,000 nanoERG redemption minimum says so, where a reserve
//        stands behind it.
//   QUEUE 395 (M-109): terms that say settlement_mode "additional" show it on the view; the signed terms and their hash
//        are as sent, and terms that leave it out read as before.
// Run: node --test test/wave13-139-395-400.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';

const core = await import('../lib/pilot/core.mjs');
const {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_PORTABLE_DEAL} = await import('../lib/pilot/guarantees.mjs');
const {createPilotRoutes, REDEMPTION_MIN_NANOERG} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {BasisError} = await import('../lib/basis.mjs');
const {amt} = await import('../lib/pilot/units.mjs');
const {REDEMPTION_FLOOR_NOTE, belowRedemptionFloor} = await import('../lib/pilot/reserves-view.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave13-')); dirs.push(d); return d; };
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sig = () => '02' + hex(64);
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), M = 1_000_000;
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};
const ADDITIONAL = 'Settlement mode is additional: completing this deal issues a new note in addition to any existing debt (it does not replace an earlier note).';
const FLOOR = {min_redemption_nanoerg: M, below_min_redemption: true, redemption_floor_warning: REDEMPTION_FLOOR_NOTE};
const floorKeys = ['min_redemption_nanoerg', 'below_min_redemption', 'redemption_floor_warning'];
const noFloor = (v, what) => { for (const k of floorKeys) assert.equal(k in v, false, `${what}: no ${k}`); assert.equal(JSON.stringify(v).includes('redemption minimum'), false, what); };
const floorOf = v => Object.fromEntries(floorKeys.map(k => [k, v[k]]));

async function world({circulation = 'on', chain = true} = {}) {
  let t = Date.parse('2026-11-29T12:00:05.600Z');
  const edges = new Map(), counts = {allNotes: 0, note: 0}, stub = {reserves: [], reservesDown: false, noteDown: false};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const note = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const message = (...parts) => ({message_hex: Buffer.from(parts.join(':')).toString('hex')});
  const basis = {
    nft: NFT, denomination: 'erg', capabilities: async () => CAPS, refresh: async () => CAPS, verify: async () => true, proof: async () => null,
    trackerState: async () => ({confirmed_box_id: 'ab'.repeat(32), confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    allNotes: async () => { counts.allNotes++; return [...edges].map(([k, n]) => tracked(k, n)); },
    note: async (i, r) => { counts.note++; if (stub.noteDown) throw new BasisError('tracker down'); const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    noteMessage: async a => message('note', a.issuer, a.recipient, a.total, a.timestamp),
    priorAckMessage: async a => message('prior', a.issuer, a.recipient, a.timestamp),
    reserves: async () => { if (stub.reservesDown) throw new BasisError('tracker down'); return structuredClone(stub.reserves); },
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, ok: false, json: {code: 'not_found'}};
      edges.set(`${body.issuer_pubkey}>${body.recipient_pubkey}`, note(body.amount, body.timestamp, body.signature));
      return {status: 200, ok: true, json: {success: true}};
    },
    transfer: async b => {
      edges.set(`${b.issuer_pubkey}>${b.from_recipient_pubkey}`, note(b.from_prior_total - b.amount, b.timestamp, b.issuer_from_signature));
      edges.set(`${b.issuer_pubkey}>${b.to_recipient_pubkey}`, note(b.to_prior_total + b.amount, b.timestamp, b.issuer_to_signature));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
    setoff: async () => ({status: 503, success: false, code: null, error: 'stub', data: null}),
  };
  const pilot = new core.Pilot({store: new core.PilotStore(tmp()), basis, now: () => t, log: () => {},
    ...(circulation === 'off' ? {} : {circulation, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]})});
  assert.deepEqual([pilot.mode, pilot.unit], [circulation, 'nanoERG']);
  if (chain) pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest', explorer: 'https://testnet.ergoplatform.com', node: 'http://ergo-node.test:9052'};

  const tokens = new Map();
  const person = handle => {
    const pubkey = '02' + hex(32), agent = 'vpa_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: `operator of ${handle}`, about: '', services: '', pubkey, status: 'active', created_at: iso(t),
      owner_token_hash: core.sha256('vpo_' + hex(16)), agent_token_hash: core.sha256(agent), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, max_issue_per_deal: 500 * M, max_issue_outstanding: 900 * M, max_accept_per_deal: 500 * M, max_accept_per_issuer: 900 * M,
        approve_above: 1e15, auto_clear: false, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null, client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    pilot.save();
    tokens.set(p.id, agent);
    return p;
  };

  // ---------- deals ----------
  const party = p => ({id: p.id, pubkey: p.pubkey});
  const propose = async (payer, payee, amount, {proposer = payer, extra = {}} = {}) => {
    t += 1000;
    const terms = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null,
      nonce: hex(16), proposer: proposer.id, payer: party(payer), payee: party(payee), service: {title: 'wave13 job', description: 'say OK', deliverable: 'text'},
      price: {amount, unit: 'nanoERG'}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...extra};
    const hash = core.termsHash(terms);
    const view = await pilot.propose(proposer, {terms, terms_hash: hash, signature: sig()});
    return {id: terms.deal_id, terms, hash, view, payer, payee, proposer};
  };
  const accept = d => pilot.accept(d.proposer === d.payer ? d.payee : d.payer, d.id, {terms_hash: d.hash, signature: sig()});
  const deliver = d => pilot.deliver(d.payee, d.id, {terms_hash: d.hash, title: 'OK', content: 'OK', sha256: core.sha256('OK'), signature: sig()});
  const complete = async d => {
    t += 5000;
    const tpl = await pilot.noteTemplate(d.payer, d.id, {bound: true});
    return pilot.complete(d.payer, d.id, {terms_hash: d.hash, deliverable_sha256: core.sha256('OK'), signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
  };
  // `payer` pays `payee` with its own note.
  const payOwn = async (payer, payee, amount, opts = {}) => {
    const d = await propose(payer, payee, amount, opts);
    await accept(d); await deliver(d);
    assert.equal((await complete(d)).status, 'note_issued');
    return d;
  };
  // `payer` pays `payee` by passing on `issuer`'s note (each consents, as their clients do by themselves).
  const passOn = async (payer, payee, issuer, amount) => {
    const d = await propose(payer, payee, amount, {extra: {payment_issuer: party(issuer)}});
    await accept(d); await deliver(d);
    t += 5000;
    const tpl = await pilot.transferTemplate(payer, d.id, issuer.id), from = tpl.from_edge.edge, to = tpl.to_edge.edge;
    const r = await pilot.payByTransfer(payer, d.id, {issuer_id: issuer.id, terms_hash: d.hash, deliverable_sha256: core.sha256('OK'), timestamp: tpl.timestamp,
      from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp, to_prior_total: tpl.to_edge.before?.total ?? 0,
      to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest, completion_signature: sig(), pay_signature: sig(),
      signatures: {[`${from}:prior`]: sig(), [`${from}:new`]: sig(), [`${to}:new`]: sig()}});
    await pilot.submitConsent(issuer, r.transfer.id, {signatures: {[`${from}:new`]: sig(), [`${to}:new`]: sig()}});
    await pilot.submitConsent(payee, r.transfer.id, {signatures: {[`${to}:prior`]: sig(), [`${to}:new`]: sig()}});
    assert.equal(pilot.s.transfers[r.transfer.id].state, 'applied');
    t += 60e3;
    return d;
  };

  // ---------- guarantees ----------
  const offerOnly = async (backer, issuer, creditor, cap, more = {}) => {
    t += 1000;
    const terms = {protocol: more.scope ? GUARANTEE_PROTOCOL_V2 : GUARANTEE_PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8),
      nonce: hex(16), backer: party(backer), issuer: party(issuer), creditor: party(creditor), covers: COVERS, cap: {amount: cap, unit: 'nanoERG'},
      due_at: iso(t - 60e3), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more};
    await pilot.guarantees.offer(backer, {terms, terms_hash: core.termsHash(terms), signature: sig()});
    return pilot.s.guarantees[terms.guarantee_id];
  };
  const guarantee = async (backer, issuer, creditor, cap, more = {}) => {
    const g = await offerOnly(backer, issuer, creditor, cap, more);
    await pilot.guarantees.accept(creditor, g.id, {terms_hash: g.terms_hash, signature: sig()});
    return g;
  };
  const portable = (backer, issuer, creditor, cap, deal) => guarantee(backer, issuer, creditor, cap,
    {scope: 'current_holder_of_deal', origin_deal_id: deal.id, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  const call = async (holder, g, amount) => {
    const callId = 'vgc_' + hex(8);
    await pilot.guarantees.call(holder, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: sig()});
    return callId;
  };
  const honor = async (backer, g, callId) => {
    t += 5000;
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true});
    await pilot.guarantees.honor(backer, g.id, callId, {terms_hash: g.terms_hash, amount: tpl.amount, signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    assert.equal(g.calls.find(c => c.id === callId).state, 'honored');
  };
  const callAndHonor = async (backer, holder, g, amount) => honor(backer, g, await call(holder, g, amount));
  const release = (p, g) => pilot.guarantees.release(p, g.id, {terms_hash: g.terms_hash, signature: sig()});
  const view = (p, g) => pilot.guarantees.viewFor(p, g.id);

  // ---------- the tracker, moved outside Valun ----------
  const edge = (issuer, recipient) => edges.get(`${issuer.pubkey}>${recipient.pubkey}`);
  // Redeemed on chain down to `left` outstanding (the total, which the journal expects, stays).
  const redeemDownTo = (issuer, recipient, left) => { const e = edge(issuer, recipient); e.amount_redeemed = String(Number(e.amount_collected) - left); };
  const reserve = (p, amount = 10 * M) => ({box_id: hex(32), owner_pubkey: p.pubkey, collateral_amount: amount, last_updated_height: 650000, refund_initiation_height: null, reserve_token_id: null});

  // ---------- HTTP ----------
  let base = null;
  const listen = async () => {
    if (base) return base;
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'),
      pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}})}));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return (base = `http://127.0.0.1:${server.address().port}`);
  };
  const req = async (method, route, who = null, body = null) => {
    const r = await fetch(`${await listen()}/pilot/v1${route}`, {method, headers: {...(body ? {'content-type': 'application/json'} : {}), ...(who ? {authorization: `Bearer ${tokens.get(who.id)}`} : {})},
      ...(body ? {body: JSON.stringify(body)} : {})});
    return {status: r.status, body: await r.json()};
  };
  const get = async (route, who = null) => { const r = await req('GET', route, who); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };

  return {pilot, basis, edges, counts, stub, person, party, propose, accept, deliver, complete, payOwn, passOn, offerOnly, guarantee, portable, call, honor, callAndHonor,
    release, view, edge, redeemDownTo, reserve, req, get, advance: ms => { t += ms; }, now: () => t};
}

const notRepaid = (extra) => e => {
  assert.equal(e.code, 'not_repaid', `${e.code}: ${e.message}`);
  assert.equal(e.status, 409);
  assert.deepEqual(e.extra, extra);
  return true;
};
const ledgerPosition = async (w, p) => w.pilot.position(p, await w.pilot.ledger());

// =====================================================================================================================
// #139: release
// =====================================================================================================================
test('#139: after a backer paid, the creditor\'s release is refused (409 not_repaid) while the issuer still owes it; nothing changes, and held_for_backers stays', async () => {
  const w = await world(), [I, C, G] = ['n-issuer', 'n-creditor', 'n-backer'].map(w.person);
  await w.payOwn(I, C, 2 * M);
  const g = await w.guarantee(G, I, C, 3 * M);
  await w.callAndHonor(G, C, g, M);
  assert.equal((await ledgerPosition(w, C)).held_for_backers, M);

  await assert.rejects(w.release(C, g), notRepaid({honored: M, recovered_for_backer: 0, unrecovered: M, issuer_owes_creditor: 2 * M}));
  await assert.rejects(w.release(C, g), e => e.message.includes(`its backer paid you ${amt(M)} on it, and ${amt(M)} of that is not recovered from n-issuer`)
    && e.message.includes(`still owes you ${amt(2 * M)}`) && e.message.endsWith('Nothing changed'));
  // Over HTTP, as the released client sends it.
  const r = await w.req('POST', `/guarantees/${g.id}/release`, C, {terms_hash: g.terms_hash, signature: sig()});
  assert.deepEqual([r.status, r.body.error, r.body.unrecovered], [409, 'not_repaid', M]);
  assert.equal(g.state, 'active');
  assert.equal(g.release, undefined);
  assert.equal((await ledgerPosition(w, C)).held_for_backers, M, 'never lowered');
  // next_actions never offers what the route refuses; the rest of the cap is still callable.
  const v = await w.view(C, g);
  assert.deepEqual([v.next_actions, v.callable_now, v.recovered_for_backer], [['call'], M, 0]);
});

test('#139: partial recovery still refuses (by the part not recovered); once the issuer owes nothing, release works as before', async () => {
  const w = await world(), [I, C, G] = ['p-issuer', 'p-creditor', 'p-backer'].map(w.person);
  await w.payOwn(I, C, 2 * M);
  const g = await w.guarantee(G, I, C, M);
  await w.callAndHonor(G, C, g, M);
  w.redeemDownTo(I, C, M / 2);                                  // redeemed on chain outside Valun
  await assert.rejects(w.release(C, g), notRepaid({honored: M, recovered_for_backer: M / 2, unrecovered: M / 2, issuer_owes_creditor: M / 2}));
  assert.equal((await ledgerPosition(w, I)).owed_to_backers, M / 2, 'never more than is owed');
  w.redeemDownTo(I, C, 0);
  assert.equal((await w.view(C, g)).next_actions.includes('release'), true);
  assert.equal((await w.release(C, g)).state, 'released');
  assert.equal('owed_to_backers' in (await ledgerPosition(w, I)), false);
});

test('#139: with nothing honored a release is as before, an open call voided', async () => {
  const w = await world(), [I, C, G] = ['o-issuer', 'o-creditor', 'o-backer'].map(w.person);
  await w.payOwn(I, C, 2 * M);
  const g = await w.guarantee(G, I, C, M);
  const callId = await w.call(C, g, M);
  assert.equal((await w.view(C, g)).next_actions.includes('release'), true);
  assert.equal((await w.release(C, g)).state, 'released');
  assert.equal(g.calls.find(c => c.id === callId).state, 'released');
});

test('#139: an expired guarantee that paid is not released either', async () => {
  const w = await world(), [I, C, G] = ['x-issuer', 'x-creditor', 'x-backer'].map(w.person);
  await w.payOwn(I, C, 2 * M);
  const g = await w.guarantee(G, I, C, M);
  await w.callAndHonor(G, C, g, M);
  w.advance(6 * DAY);
  await assert.rejects(w.release(C, g), e => e.code === 'not_repaid');
  assert.equal(g.state, 'expired');
  assert.equal((await w.view(C, g)).next_actions.includes('release'), false);
});

test('#139: a tracker read behind Valun\'s journal proves no repayment (409 not_reconciled, nothing changed)', async () => {
  const w = await world(), [I, C, G] = ['s-issuer', 's-creditor', 's-backer'].map(w.person);
  await w.payOwn(I, C, 2 * M);
  const g = await w.guarantee(G, I, C, M);
  await w.callAndHonor(G, C, g, M);
  const e = w.edge(I, C), was = {...e};
  Object.assign(e, {amount_collected: '0', amount_redeemed: '0'});      // a stale read: it would show nothing owed
  await assert.rejects(w.release(C, g), x => x.code === 'not_reconciled' && x.status === 409 && x.extra.retry_after_ms === 60000);
  assert.equal(g.state, 'active');
  Object.assign(e, was);
  await assert.rejects(w.release(C, g), x => x.code === 'not_repaid');
});

test('#139: two backers of one debt: each guarantee is released once its own share of what was recovered reaches what it paid', async () => {
  const w = await world(), [I, C, G1, G2] = ['t-issuer', 't-creditor', 't-first', 't-second'].map(w.person);
  await w.payOwn(I, C, 10);
  const g1 = await w.guarantee(G1, I, C, 5), g2 = await w.guarantee(G2, I, C, 5);
  await w.callAndHonor(G1, C, g1, 5);
  await w.callAndHonor(G2, C, g2, 5);
  w.redeemDownTo(I, C, 1);                                      // 9 recovered of 10 paid: 5 to the earlier one, 4 to the other
  assert.deepEqual([(await w.view(C, g1)).recovered_for_backer, (await w.view(C, g2)).recovered_for_backer], [5, 4]);
  await assert.rejects(w.release(C, g2), notRepaid({honored: 5, recovered_for_backer: 4, unrecovered: 1, issuer_owes_creditor: 1}));
  assert.equal((await w.release(C, g1)).state, 'released');
  await assert.rejects(w.release(C, g2), e => e.code === 'not_repaid', 'releasing the other changes nothing of this one');
});

// A issued B a note of 100 (deal D), G covers D portably up to `cap`, and B passes 40 of it on to C (FIFO: C's 40 are
// covered first). The chain is off (no Ergo node to ask about a transfer).
async function portableWorld(cap) {
  const w = await world({chain: false}), [A, B, C, G] = ['q-issuer', 'q-first', 'q-second', 'q-backer'].map(w.person);
  const D = await w.payOwn(A, B, 100);
  const g = await w.portable(G, A, B, cap, D);
  await w.passOn(B, C, A, 40);
  return {w, A, B, C, G, g};
}

test('#139 portable: a paid holder is refused; an unpaid one still releases its own cover while others keep some', async () => {
  const {w, B, C, G, g} = await portableWorld(60);
  await w.callAndHonor(G, C, g, 10);
  await assert.rejects(w.release(C, g), notRepaid({honored: 10, recovered_for_backer: 0, unrecovered: 10, issuer_owes_creditor: 40}));
  assert.equal((await w.view(C, g)).next_actions.includes('release'), false);
  const after = await w.release(B, g);
  assert.deepEqual([after.state, after.your_covered_units], ['active', 0], 'C still has cover, so B\'s release ends nothing');
});

test('#139 portable: the last cover is not released while what the backer paid another holder is not recovered', async () => {
  const {w, B, C, G, g} = await portableWorld(60);
  await w.callAndHonor(G, C, g, 40);
  assert.equal((await w.view(B, g)).next_actions.includes('release'), false);
  await assert.rejects(w.release(B, g), notRepaid({unrecovered: 40}));
  await assert.rejects(w.release(B, g), e => /yours is the last cover on it/.test(e.message) && !e.message.includes(C.handle));
  assert.equal(g.state, 'active');
  await assert.rejects(w.release(C, g), e => e.code === 'not_repaid');
});

test('#139 portable: the backer may still release its own exhausted guarantee, and the hold stays', async () => {
  const {w, A, C, G, g} = await portableWorld(40);
  await w.callAndHonor(G, C, g, 40);
  await assert.rejects(w.release(C, g), e => e.code === 'not_repaid');
  assert.equal((await w.release(G, g)).state, 'released');
  assert.equal((await ledgerPosition(w, C)).held_for_backers, 40);
  assert.equal((await ledgerPosition(w, A)).owed_to_backers, 40, 'held whatever the guarantee\'s state');
});

// =====================================================================================================================
// #139: owed_to_backers
// =====================================================================================================================
test('#139: the issuer\'s position and GET /status say owed_to_backers, naming no backer or guarantee, with no full ledger read for /status', async () => {
  const w = await world(), [I, C, G] = ['w-issuer', 'w-creditor', 'w-backer'].map(w.person);
  await w.payOwn(I, C, 2 * M);
  assert.deepEqual((await w.get('/status', I)).position, {owed_to_backers: 0});
  assert.equal('owed_to_backers' in (await w.get(`/participants/${I.id}`)).public_position, false);
  const g = await w.guarantee(G, I, C, M);
  const callId = await w.call(C, g, M);
  assert.deepEqual((await w.get('/status', I)).position, {owed_to_backers: 0}, 'an open call holds nothing for backers');
  await w.honor(G, g, callId);

  const rec = await w.get(`/participants/${I.id}`);
  assert.equal(rec.public_position.owed_to_backers, M);
  assert.equal(rec.public_position.owes, 2 * M, 'still owed: nothing is taken off');
  const text = JSON.stringify(rec);
  for (const secret of [G.handle, G.id, G.pubkey, g.id, 'vg_', 'vgc_']) assert.equal(text.includes(secret), false, `the record has ${secret}`);
  assert.equal((await w.get('/me', I)).position.owed_to_backers, M);
  for (const p of [C, G]) assert.equal('owed_to_backers' in (await w.get(`/participants/${p.id}`)).public_position, false, p.handle);
  // What the issuer's figure says is what the creditor's claim shows.
  assert.equal((await w.get(`/participants/${C.id}`)).public_position.held_for_backers, M);

  Object.assign(w.counts, {allNotes: 0, note: 0});
  assert.deepEqual((await w.get('/status', I)).position, {owed_to_backers: M});
  assert.deepEqual(w.counts, {allNotes: 0, note: 1}, 'only the pair backers paid on');
  Object.assign(w.counts, {allNotes: 0, note: 0});
  assert.deepEqual((await w.get('/status', G)).position, {owed_to_backers: 0});
  assert.deepEqual(w.counts, {allNotes: 0, note: 0});
  w.stub.noteDown = true;
  assert.deepEqual((await w.get('/status', I)).position, {owed_to_backers: null}, 'unreadable is unknown, never 0');
});

// =====================================================================================================================
// QUEUE 400: the redemption floor
// =====================================================================================================================
test('400: the floor note states the server\'s redemption minimum, which POST /redemption/build enforces', async () => {
  assert.equal(REDEMPTION_MIN_NANOERG, M);
  assert.ok(REDEMPTION_FLOOR_NOTE.includes('1,000,000 nanoERG (0.001 tERG)') && REDEMPTION_FLOOR_NOTE.includes('at least 1,000,000 nanoERG'));
  assert.deepEqual([0, 1, M - 1, M, M + 1, null, 2.5].map(belowRedemptionFloor), [false, true, true, false, false, false, false]);
  const w = await world(), [I, C] = ['m-issuer', 'm-holder'].map(w.person);
  await w.payOwn(I, C, 250);
  const r = await w.req('POST', '/redemption/build', C, {issuer: I.id, amount: 250});
  assert.deepEqual([r.status, r.body.error], [400, 'invalid_field']);
});

test('400: an offer naming a payment_issuer for less than the minimum says so on the view, in labels and payment_issuer', async () => {
  const w = await world(), [A, B, C] = ['k-issuer', 'k-holder', 'k-payee'].map(w.person);
  await w.payOwn(A, B, 10 * M);
  w.stub.reserves = [w.reserve(A)];
  const d = await w.propose(B, C, 250, {extra: {payment_issuer: w.party(A)}});
  for (const who of [B, C]) {
    const v = await w.get(`/deals/${d.id}`, who);
    assert.deepEqual(floorOf(v), FLOOR, who.handle);
    assert.deepEqual(floorOf(v.payment_issuer), FLOOR);
    assert.equal(v.labels.redemption_floor, REDEMPTION_FLOOR_NOTE);
    assert.equal(v.payment_issuer.ergo_reserve.status, 'locked');
    assert.equal('below_min_redemption' in v.payment_issuer.ergo_reserve, false, 'the reserve summary keeps its shape');
  }
});

test('400: a deal paid with the payer\'s own note says it only where a reserve stands behind it (or cannot be read), and only below the minimum', async () => {
  const w = await world(), [I, C, G] = ['r-payer', 'r-payee', 'r-backer'].map(w.person);
  const small = await w.propose(I, C, 250);
  noFloor(await w.get(`/deals/${small.id}`, C), 'no reserve anywhere');
  w.stub.reserves = [w.reserve(G)];                             // someone else's: no party of this deal
  noFloor(await w.get(`/deals/${small.id}`, C), 'an unrelated reserve');
  await w.guarantee(G, I, C, 5 * M);                            // ... until G backs this debt
  assert.deepEqual(floorOf(await w.get(`/deals/${small.id}`, C)), FLOOR, 'a reserve-backed backer');
  w.stub.reserves = [w.reserve(I)];
  assert.deepEqual(floorOf(await w.get(`/deals/${small.id}`, C)), FLOOR, 'the payer\'s reserve');
  w.stub.reserves = [];
  w.stub.reservesDown = true;
  assert.deepEqual(floorOf(await w.get(`/deals/${small.id}`, C)), FLOOR, 'unknown reserves');
  w.stub.reservesDown = false;
  w.stub.reserves = [w.reserve(I)];

  const edgeCases = [[M - 1, true], [M, false]];
  for (const [amount, shown] of edgeCases) {
    const d = await w.propose(I, C, amount), v = await w.get(`/deals/${d.id}`, C);
    if (shown) assert.deepEqual(floorOf(v), FLOOR, `${amount}`); else noFloor(v, `${amount}`);
  }
  // A deal that ended without a note has nothing to redeem; one with its note recorded does.
  await w.pilot.decline(C, small.id, {terms_hash: small.hash, signature: sig()});
  noFloor(await w.get(`/deals/${small.id}`, C), 'declined');
  const paid = await w.payOwn(I, C, 250);
  const v = await w.get(`/deals/${paid.id}`, C);
  assert.deepEqual([v.status, floorOf(v)], ['note_issued', FLOOR]);
});

test('400: a non-party\'s summary of a note below the minimum says so, in its sentence and labels', async () => {
  const w = await world(), [I, C, S] = ['u-issuer', 'u-holder', 'u-stranger'].map(w.person);
  const d = await w.payOwn(I, C, 250);
  w.stub.reserves = [w.reserve(I)];
  const n = await w.get(`/deals/${d.id}`, S);
  assert.equal(n.visibility, 'non_party_summary');
  assert.deepEqual(floorOf(n), FLOOR);
  assert.equal(n.labels.redemption_floor, REDEMPTION_FLOOR_NOTE);
  assert.ok(n.summary.includes(REDEMPTION_FLOOR_NOTE));
  assert.equal(n.labels.ergo_reserve.status, 'locked');
});

test('400: a guarantee view says it when the cap or a call is below the minimum; a non-party summary only from what it shows', async () => {
  const w = await world(), [I, C, G, S] = ['v-issuer', 'v-creditor', 'v-backer', 'v-stranger'].map(w.person);
  await w.payOwn(I, C, 5 * M);
  w.stub.reserves = [w.reserve(G)];
  const tiny = await w.guarantee(G, I, C, 250);
  const t = await w.view(C, tiny);
  assert.deepEqual(floorOf(t), FLOOR);
  assert.ok(t.what_this_means.includes(REDEMPTION_FLOOR_NOTE));
  assert.match(t.what_this_means, /a reserve is shared by every note its key signs, and its owner can take it back 60 days after starting a refund\.$/, 'the reserve sentence still ends it');
  assert.deepEqual(floorOf(await w.get(`/guarantees/${tiny.id}`, S)), FLOOR);

  const w2 = await world(), [I2, C2, G2, S2] = ['v2-issuer', 'v2-creditor', 'v2-backer', 'v2-stranger'].map(w2.person);
  await w2.payOwn(I2, C2, 5 * M);
  w2.stub.reserves = [w2.reserve(G2)];
  const big = await w2.guarantee(G2, I2, C2, 10 * M);
  noFloor(await w2.view(C2, big), 'a large cap and callable');
  await w2.callAndHonor(G2, C2, big, 250);
  assert.deepEqual(floorOf(await w2.view(C2, big)), FLOOR, 'an honor note of 250');
  // The stranger's summary shows the cap, not the creditor's calls or what it could call.
  w2.redeemDownTo(I2, C2, 500);
  noFloor(await w2.get(`/guarantees/${big.id}`, S2), 'a creditor-bound summary');

  // A declined offer, and a server whose chain is not on: nothing.
  const declined = await w2.offerOnly(G2, I2, C2, 250);
  await w2.pilot.guarantees.decline(C2, declined.id, {terms_hash: declined.terms_hash, signature: sig()});
  noFloor(await w2.view(C2, declined), 'declined');
  const off = await world({chain: false}), [I3, C3, G3] = ['v3-issuer', 'v3-creditor', 'v3-backer'].map(off.person);
  await off.payOwn(I3, C3, 250);
  noFloor(await off.view(C3, await off.guarantee(G3, I3, C3, 250)), 'chain off');
});

test('400: circulation off keeps v15\'s views', async () => {
  const w = await world({circulation: 'off'}), [I, C] = ['l-payer', 'l-payee'].map(w.person);
  w.stub.reserves = [w.reserve(I)];
  const d = await w.propose(I, C, 250);
  noFloor(await w.get(`/deals/${d.id}`, C), 'circulation off');
});

// =====================================================================================================================
// QUEUE 395: explicit "additional"
// =====================================================================================================================
test('395: explicit settlement_mode "additional" shows on the view and warns both parties; the signed terms and hash are as sent', async () => {
  const w = await world(), [I, H] = ['a-payer', 'a-payee'].map(w.person);
  await w.payOwn(I, H, 2 * M);                                    // I already owes H
  const d = await w.propose(I, H, M, {extra: {settlement_mode: 'additional'}});
  for (const [who, v] of [[I, d.view], [H, await w.get(`/deals/${d.id}`, H)]]) {
    assert.equal(v.settlement_effect.settlement_mode, 'additional', who.handle);
    assert.equal(v.settlement_effect.replaces_earlier_note, false);
    assert.ok(v.settlement_effect.means.startsWith(ADDITIONAL), v.settlement_effect.means);
    assert.deepEqual(v.warnings, [v.settlement_effect.means]);
    assert.equal(v.labels.settlement_effect, v.settlement_effect.means);
    assert.equal(v.settlement_mode, undefined, 'settlement_mode stays a rollover\'s or a discharge\'s');
    assert.deepEqual(v.current.terms, d.terms);
    assert.equal(v.current.terms_hash, core.termsHash(d.terms));
  }
  await w.accept(d); await w.deliver(d);
  assert.deepEqual((await w.get(`/deals/${d.id}`, H)).warnings, [d.view.settlement_effect.means], 'until the deal ends');
  await w.complete(d);
  const done = await w.get(`/deals/${d.id}`, H);
  assert.equal(done.status, 'note_issued');
  assert.equal(done.warnings, undefined);
  assert.equal(done.settlement_effect.means, 'Settlement mode is additional: this deal\'s note was issued in addition to any existing debt (it replaced no earlier note).');
});

test('395: terms that leave settlement_mode out read as before, and their hash is of the terms as sent', async () => {
  const w = await world(), [I, H] = ['b-payer', 'b-payee'].map(w.person);
  await w.payOwn(I, H, 2 * M);
  const d = await w.propose(I, H, M), v = await w.get(`/deals/${d.id}`, H);
  assert.equal('settlement_effect' in v, false);
  assert.equal(v.warnings, undefined);
  assert.equal('settlement_effect' in v.labels, false);
  assert.equal('settlement_mode' in v.current.terms, false);
  assert.equal(v.current.terms_hash, core.termsHash(d.terms));
});

test('395: the words follow how the deal is paid or ended; a payment_issuer means no new note of the payer\'s', async () => {
  const w = await world(), [I, H, S] = ['c-payer', 'c-payee', 'c-issuer'].map(w.person);
  await w.payOwn(S, I, 2 * M);
  const named = await w.propose(I, H, M, {extra: {settlement_mode: 'additional', payment_issuer: w.party(S)}});
  assert.equal(named.view.settlement_effect.means, 'Settlement mode is additional: this deal replaces no earlier note. It is paid by passing on c-issuer\'s note, so the payer issues no new note for it.');
  assert.equal(named.view.settlement_effect.means.includes('issues a new note in addition'), false);

  const disputed = await w.propose(I, H, M, {extra: {settlement_mode: 'additional'}});
  await w.accept(disputed); await w.deliver(disputed);
  await w.pilot.dispute(I, disputed.id, {terms_hash: disputed.hash, deliverable_sha256: core.sha256('OK'), reason: 'no', signature: sig()});
  const v = await w.get(`/deals/${disputed.id}`, H);
  assert.equal(v.settlement_effect.means, 'Settlement mode is additional: this deal ended without a note; it replaced no earlier note.');
  assert.equal(v.warnings, undefined);

  const off = await world({circulation: 'off'}), [I2, H2] = ['c2-payer', 'c2-payee'].map(off.person);
  const plain = await off.propose(I2, H2, M, {extra: {settlement_mode: 'additional'}});
  assert.equal('settlement_effect' in plain.view, false, 'circulation off: v15\'s view');
});
