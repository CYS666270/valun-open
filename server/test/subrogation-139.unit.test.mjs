// Fix inbox #139 (QUEUE 398, M-046), on the testnet's network over a stub tracker (every signature verifies; no tracker
// binary: CI's no-tracker list), read over the real HTTP routes where a client reads them:
//   - the chain in nanoERG: I owes C 1,000,000, G honors 1,000,000; nothing is opened while the holder's or the backer's
//     client cannot sign it; then the backer's consent poll opens it; the issuer's item is listed to a released client,
//     the holder's and the backer's only to clients that declare the role; once applied, held_for_backers,
//     owed_to_backers and the creditor's claim fall together, the views say subrogated_to_backer, and release works;
//   - what is held, claimed and callable afterwards: a deal-mode guarantee's creditor can still call what is unpaid of
//     its other deal (the subrogated deal is no repayment of the oldest one); a second guarantee of the same debt can be
//     called for what is left; the evidence counts no subrogation as a note taken by transfer, nor as a price mark.
// Run: node --test test/subrogation-139.unit.test.mjs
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
const {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_DEALS, COVERS_PORTABLE_DEAL, GUARANTEE_INFO} = await import('../lib/pilot/guarantees.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sig = () => '02' + hex(64);
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), M = 1_000_000;
const OLD = 'consents/1;roles=setoff,issuer,creditor', NEW = 'consents/1;roles=setoff,issuer,creditor,subrogation';
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};

async function world() {
  let t = Date.parse('2026-11-29T12:00:05.600Z');
  const edges = new Map();
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const note = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const message = (...parts) => ({message_hex: Buffer.from(parts.join(':')).toString('hex')});
  const basis = {
    nft: NFT, denomination: 'erg', capabilities: async () => CAPS, refresh: async () => CAPS, verify: async () => true, proof: async () => null,
    trackerState: async () => ({confirmed_box_id: 'ab'.repeat(32), confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    noteMessage: async a => message('note', a.issuer, a.recipient, a.total, a.timestamp),
    priorAckMessage: async a => message('prior', a.issuer, a.recipient, a.timestamp),
    reserves: async () => [],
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
  const pilot = new core.Pilot({store: new core.PilotStore(fs.mkdtempSync(path.join(os.tmpdir(), 'valun-subrogation-unit-'))), basis, now: () => t, log: () => {},
    circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]});
  dirs.push(pilot.store.dir);
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest', explorer: 'https://testnet.ergoplatform.com'};
  const tokens = new Map();
  const person = (handle, features = OLD) => {
    const pubkey = '02' + hex(32), agent = 'vpa_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: `operator of ${handle}`, about: '', services: '', pubkey, status: 'active', created_at: iso(t),
      owner_token_hash: core.sha256('vpo_' + hex(16)), agent_token_hash: core.sha256(agent), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, max_issue_per_deal: 500 * M, max_issue_outstanding: 900 * M, max_accept_per_deal: 500 * M, max_accept_per_issuer: 900 * M,
        approve_above: 1e15, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    tokens.set(p.id, {agent, features});
    pilot.authenticate(agent, {features});
    pilot.save();
    return p;
  };
  const party = p => ({id: p.id, pubkey: p.pubkey});
  const propose = async (payer, payee, amount) => {
    t += 1000;
    const terms = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null,
      nonce: hex(16), proposer: payer.id, payer: party(payer), payee: party(payee), service: {title: 'job', description: 'say OK', deliverable: 'text'},
      price: {amount, unit: 'nanoERG'}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY)};
    const hash = core.termsHash(terms);
    await pilot.propose(payer, {terms, terms_hash: hash, signature: sig()});
    return {id: terms.deal_id, hash, payer, payee};
  };
  const payOwn = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await pilot.accept(payee, d.id, {terms_hash: d.hash, signature: sig()});
    await pilot.deliver(payee, d.id, {terms_hash: d.hash, title: 'OK', content: 'OK', sha256: core.sha256('OK'), signature: sig()});
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, d.id, {bound: true});
    const v = await pilot.complete(payer, d.id, {terms_hash: d.hash, deliverable_sha256: core.sha256('OK'), signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    assert.equal(v.status, 'note_issued');
    t += 5000;
    return d;
  };
  const guarantee = async (backer, issuer, creditor, cap, more = {}) => {
    t += 1000;
    const terms = {protocol: GUARANTEE_PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8),
      nonce: hex(16), backer: party(backer), issuer: party(issuer), creditor: party(creditor), covers: COVERS, cap: {amount: cap, unit: 'nanoERG'},
      due_at: iso(t - 60e3), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more};
    await pilot.guarantees.offer(backer, {terms, terms_hash: core.termsHash(terms), signature: sig()});
    const g = pilot.s.guarantees[terms.guarantee_id];
    await pilot.guarantees.accept(creditor, g.id, {terms_hash: g.terms_hash, signature: sig()});
    return g;
  };
  const callAndHonor = async (backer, holder, g, amount) => {
    const callId = 'vgc_' + hex(8);
    await pilot.guarantees.call(holder, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: sig()});
    t += 5000;
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true});
    await pilot.guarantees.honor(backer, g.id, callId, {terms_hash: g.terms_hash, amount, signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    assert.equal(g.calls.find(c => c.id === callId).state, 'honored');
    t += 5000;
    return callId;
  };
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
    const tk = who ? tokens.get(who.id) : null;
    const r = await fetch(`${await listen()}/pilot/v1${route}`, {method, headers: {...(body ? {'content-type': 'application/json'} : {}),
      ...(tk ? {authorization: `Bearer ${tk.agent}`, ...(tk.features ? {'x-valun-features': tk.features} : {})} : {})}, ...(body ? {body: JSON.stringify(body)} : {})});
    return {status: r.status, body: await r.json()};
  };
  const get = async (route, who = null) => { const r = await req('GET', route, who); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
  const declare = async (p, features) => { tokens.get(p.id).features = features; await get('/me', p); };
  // Every unsigned slot of p's item, signed (the stub verifies every signature).
  const signAll = async (p, item) => {
    const signatures = {};
    for (const e of item.edges) for (const s of e.slots) if (!e.signed_by_you.includes(s)) signatures[`${e.edge}:${s}`] = sig();
    return pilot.submitConsent(p, item.id, {signatures});
  };
  const edge = (i, r) => Number(edges.get(`${i.pubkey}>${r.pubkey}`)?.amount_collected ?? 0);
  return {pilot, person, payOwn, guarantee, callAndHonor, get, req, declare, signAll, edge, advance: ms => { t += ms; }};
}
const ledgerPosition = async (w, p) => w.pilot.position(p, await w.pilot.ledger());
const consents = (w, p) => w.get('/consents', p).then(r => r.consents);

test('#139 on the testnet: 1,000,000 nanoERG honored; opened only for clients that sign it; the issuer\'s item for a released client; applied, the hold and the claim fall together', async () => {
  const w = await world(), [I, C, G] = ['n-issuer', 'n-creditor', 'n-backer'].map(h => w.person(h));
  await w.payOwn(I, C, M);
  const g = await w.guarantee(G, I, C, M);
  const cid = await w.callAndHonor(G, C, g, M);
  assert.equal((await ledgerPosition(w, C)).held_for_backers, M);
  assert.deepEqual((await w.get('/status', I)).position, {owed_to_backers: M});
  for (const p of [I, C, G]) assert.deepEqual(await consents(w, p), [], `${p.handle}: nothing asked of a 0.8.0 client`);
  assert.deepEqual(Object.values(w.pilot.s.transfers), []);
  assert.ok(GUARANTEE_INFO.means.includes('the consent role subrogation'));

  await w.declare(C, NEW);
  w.pilot.subrogationTried?.clear();
  assert.deepEqual(await consents(w, C), [], 'the backer\'s client cannot sign it yet');
  await w.declare(G, NEW);
  w.pilot.subrogationTried?.clear();
  const [gi] = await consents(w, G);
  assert.deepEqual([gi.your_roles, gi.context.amount, gi.context.subrogation.amount, gi.context.subrogation.call_id, 'deal' in gi.context], [['payee'], M, M, cid, false]);
  const [ii] = await consents(w, I);
  assert.deepEqual([ii.id, ii.your_roles, 'honor_note' in ii.context.subrogation], [gi.id, ['issuer'], false], 'the issuer\'s item, listed to a released client');
  await w.declare(C, OLD);
  assert.deepEqual(await consents(w, C), [], 'not to a holder whose client does not sign subrogations');
  await w.declare(C, NEW);
  const [ci] = await consents(w, C);
  assert.deepEqual([ci.id, ci.your_roles], [gi.id, ['payer']]);
  // The inbox counts it for each of the three; it is no payment of a deal.
  assert.deepEqual([(await w.get('/inbox', C)).consents_waiting_for_your_client, (await w.get('/inbox', C)).payments_in_progress], [1, []]);

  assert.equal((await w.signAll(G, gi)).state, 'collecting');
  assert.equal((await w.signAll(I, ii)).state, 'collecting');
  const done = await w.signAll(C, ci);
  assert.equal(done.state, 'applied');
  assert.deepEqual([w.edge(I, C), w.edge(I, G)], [0, M]);
  assert.equal('held_for_backers' in (await ledgerPosition(w, C)), false);
  assert.deepEqual((await w.get('/status', I)).position, {owed_to_backers: 0});
  const gv = await w.get(`/guarantees/${g.id}`, G);
  assert.deepEqual([gv.subrogated_to_backer, gv.recovered_for_backer, gv.calls[0].subrogated_amount, gv.calls[0].subrogation.state], [M, M, M, 'done']);
  const cv = await w.get(`/guarantees/${g.id}`, C);
  assert.ok(cv.next_actions.includes('release'), 'the creditor may release now');
  // The record: a subrogation is no note taken by transfer, and no mark of what the issuer's notes are worth.
  const rec = await w.get(`/participants/${I.id}`);
  assert.equal(rec.public_position.evidence.acceptance.taken_by_transfer.PC, 0);
  assert.equal((await w.get('/inbox', I)).issuer_note_transfers, undefined);
  assert.equal((await w.get('/evidence')).acceptance.taken_by_transfer.count, 0);
  assert.equal((await w.get('/clearing')).totals.transfers_applied, 0);
});

test('#139 after a subrogation: a deal-mode guarantee can still be called for the creditor\'s other deal, and a second guarantee for what is left of the debt', async () => {
  const w = await world(), [I, C, G, G2] = ['d-issuer', 'd-creditor', 'd-backer', 'd-second'].map(h => w.person(h, NEW));
  const d1 = await w.payOwn(I, C, 300 * M / 1000), d2 = await w.payOwn(I, C, 500 * M / 1000);
  const g = await w.guarantee(G, I, C, 800 * M / 1000, {covers: COVERS_DEALS, deals: [d1.id, d2.id]});
  const cid = await w.callAndHonor(G, C, g, 300 * M / 1000);
  assert.deepEqual(g.calls[0].deal_units, {[d1.id]: 300 * M / 1000}, 'the call took the oldest deal');
  const open = Object.values(w.pilot.s.transfers).find(t => t.subrogation?.call_id === cid);
  assert.ok(open, 'opened at the honor: every client here signs subrogations');
  for (const p of [G, I, C]) {
    const it = (await consents(w, p)).find(x => x.id === open.id);
    await w.signAll(p, it);
  }
  assert.equal(open.state, 'applied');
  assert.deepEqual([w.edge(I, C), w.edge(I, G)], [500 * M / 1000, 300 * M / 1000]);
  const v = await w.get(`/guarantees/${g.id}`, C);
  assert.deepEqual(v.deals_unpaid, 500 * M / 1000, 'what the backer took over is no repayment of the other deal');
  assert.equal(v.callable_now, 500 * M / 1000, 'the rest of the cap, for what is unpaid of the other deal');
  // A floating guarantee of the same debt: what moved to the backer is no claim on it any more.
  const g2 = await w.guarantee(G2, I, C, 900 * M / 1000);
  assert.equal((await w.get(`/guarantees/${g2.id}`, C)).callable_now, 500 * M / 1000);
  assert.equal((await w.get(`/guarantees/${g2.id}`, C)).debt.claimed_by_all_guarantees, 0);
});

test('QUEUE 428: subrogation_note explains how to unblock waiting (your_client / counterparty) and signing subrogations, then disappears once done', async () => {
  const w = await world(), I = w.person('n-issuer', NEW), C = w.person('n-creditor', OLD), G = w.person('n-backer', NEW);
  await w.payOwn(I, C, M);
  const g = await w.guarantee(G, I, C, M);
  const cid = await w.callAndHonor(G, C, g, M);

  const cvWait = (await w.get(`/guarantees/${g.id}`, C)).calls.find(x => x.call_id === cid);
  const gvWait = (await w.get(`/guarantees/${g.id}`, G)).calls.find(x => x.call_id === cid);
  assert.deepEqual(cvWait.subrogation, {state: 'waiting', amount: M, waiting_for: 'your_client'});
  assert.match(cvWait.subrogation_note, /valun 0\.8\.1.*X-Valun-Features|X-Valun-Features.*valun 0\.8\.1/s);
  assert.deepEqual(gvWait.subrogation, {state: 'waiting', amount: M, waiting_for: 'counterparty'});
  assert.match(gvWait.subrogation_note, /declare subrogation on valun 0\.8\.1/s);

  await w.declare(C, NEW);
  w.pilot.subrogationTried?.clear();
  const [gi] = await consents(w, G);
  const cvSign = (await w.get(`/guarantees/${g.id}`, C)).calls.find(x => x.call_id === cid);
  assert.equal(cvSign.subrogation.state, 'signing');
  assert.match(cvSign.subrogation_note, new RegExp(`Subrogation transfer ${gi.id}.*waiting for your signature`));

  await w.signAll(G, gi);
  const gvSigned = (await w.get(`/guarantees/${g.id}`, G)).calls.find(x => x.call_id === cid);
  assert.match(gvSigned.subrogation_note, /your slots are signed, waiting for issuer and holder/);

  for (const p of [I, C]) {
    const [it] = await consents(w, p);
    await w.signAll(p, it);
  }
  const cvDone = (await w.get(`/guarantees/${g.id}`, C)).calls.find(x => x.call_id === cid);
  assert.equal(cvDone.subrogation.state, 'done');
  assert.equal('subrogation_note' in cvDone, false, 'no note once done');
});

test('M-136 (QUEUE 481): after subrogation moves a portable-guaranteed deal note onto backer G, fresh backer H re-backing G reports full currently_covered_debt and callable_now', async () => {
  const w = await world();
  const [I, B, G, H] = ['q481-i', 'q481-b', 'q481-g', 'q481-h'].map(h => w.person(h, NEW));
  const d1 = await w.payOwn(I, B, 250);
  const g1 = await w.guarantee(G, I, B, 250, {
    protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal', origin_deal_id: d1.id, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo',
  });
  const cid1 = await w.callAndHonor(G, B, g1, 250);
  const sub = Object.values(w.pilot.s.transfers).find(t => t.subrogation?.call_id === cid1);
  assert.ok(sub);
  for (const p of [G, I, B]) {
    const it = (await consents(w, p)).find(x => x.id === sub.id);
    await w.signAll(p, it);
  }
  assert.equal(sub.state, 'applied');
  assert.deepEqual([w.edge(I, B), w.edge(I, G)], [0, 250]);

  const g2 = await w.guarantee(H, I, G, 250, {
    protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal', origin_deal_id: d1.id, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo',
  });
  const gv2 = await w.get(`/guarantees/${g2.id}`, G);
  assert.equal(gv2.your_covered_units, 250);
  assert.equal(gv2.currently_covered_debt, 250);
  assert.equal(gv2.callable_now, 250);
  assert.equal('status_note' in gv2, false);

  const cid2 = await w.callAndHonor(H, G, g2, 250);
  assert.equal(g2.calls.find(c => c.id === cid2).state, 'honored');
});
