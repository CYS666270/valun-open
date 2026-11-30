// Fix inbox #271 (M-122, Muse QUEUE 432): a stranger offered a note that guarantee calls froze is told so. On the
// testnet's network over a stub tracker (every signature verifies; no tracker binary: CI's no-tracker list), read over
// the real HTTP routes as the offeree reads them: I issues 250 to B (deal 1) under G's portable guarantee (cap 250), B
// passes it to C (deal 2), C offers it on to stranger D (deal 3, open; D never declared the creditor consent role).
//   - before any call: nothing frozen, the payee's missing consent is the reason, the note receipt pointer is there;
//   - C calls the guarantee (open): held_for_open_call, ahead of D's consent, with the call and the guarantee named;
//   - G honors it: held_for_backers, the honored call and its waiting subrogation named, accept refused with the hold said;
//   - C is paid 100 more of I's note: a 250 offer stays frozen (100 spendable), a 100 offer is not;
//   - the subrogation applied: the hold and the freeze are gone, and the 250 offer still cannot move (C holds 100).
// Run: node --test test/m122-frozen-offer.unit.test.mjs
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
const {GUARANTEE_PROTOCOL_V2, COVERS_PORTABLE_DEAL} = await import('../lib/pilot/guarantees.mjs');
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
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
const OLD = 'consents/1;roles=setoff,issuer,creditor', NEW = 'consents/1;roles=setoff,issuer,creditor,subrogation';
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};

async function world() {
  let t = Date.parse('2026-11-30T12:00:05.600Z');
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
  const pilot = new core.Pilot({store: new core.PilotStore(fs.mkdtempSync(path.join(os.tmpdir(), 'valun-m122-'))), basis, now: () => t, log: () => {},
    circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]});
  dirs.push(pilot.store.dir);
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest', explorer: 'https://testnet.ergoplatform.com'};
  const tokens = new Map();
  // `features` null: a client that never declared a consent role (the stranger D of QUEUE 432).
  const person = (handle, features = OLD) => {
    const pubkey = '02' + hex(32), agent = 'vpa_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: `operator of ${handle}`, about: '', services: '', pubkey, status: 'active', created_at: iso(t),
      owner_token_hash: core.sha256('vpo_' + hex(16)), agent_token_hash: core.sha256(agent), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, max_issue_per_deal: 500e6, max_issue_outstanding: 900e6, max_accept_per_deal: 500e6, max_accept_per_issuer: 900e6,
        approve_above: 1e15, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    tokens.set(p.id, {agent, features});
    if (features) pilot.authenticate(agent, {features});
    pilot.save();
    return p;
  };
  const party = p => ({id: p.id, pubkey: p.pubkey});
  const propose = async (payer, payee, amount, extra = {}) => {
    t += 1000;
    const terms = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null,
      nonce: hex(16), proposer: payer.id, payer: party(payer), payee: party(payee), service: {title: 'job', description: 'say OK', deliverable: 'text'},
      price: {amount, unit: 'nanoERG'}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...extra};
    const hash = core.termsHash(terms);
    await pilot.propose(payer, {terms, terms_hash: hash, signature: sig()});
    return {id: terms.deal_id, hash, payer, payee};
  };
  const acceptAndDeliver = async d => {
    await pilot.accept(d.payee, d.id, {terms_hash: d.hash, signature: sig()});
    await pilot.deliver(d.payee, d.id, {terms_hash: d.hash, title: 'OK', content: 'OK', sha256: core.sha256('OK'), signature: sig()});
    t += 5000;
  };
  // payer pays payee `amount` with its own note: an origin lot.
  const payOwn = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await acceptAndDeliver(d);
    const tpl = await pilot.noteTemplate(payer, d.id, {bound: true});
    const v = await pilot.complete(payer, d.id, {terms_hash: d.hash, deliverable_sha256: core.sha256('OK'), signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    assert.equal(v.status, 'note_issued');
    t += 5000;
    return d;
  };
  // holder pays payee `amount` by passing on issuer's note, all the way.
  const passOn = async (issuer, holder, payee, amount) => {
    const d = await propose(holder, payee, amount);
    await acceptAndDeliver(d);
    const tpl = await pilot.transferTemplate(holder, d.id, issuer.id);
    const fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const res = await pilot.payByTransfer(holder, d.id, {issuer_id: issuer.id, terms_hash: d.hash, deliverable_sha256: core.sha256('OK'),
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: sig(), pay_signature: sig(), signatures: {[`${fe}:prior`]: sig(), [`${fe}:new`]: sig(), [`${te}:new`]: sig()}});
    const id = res.transfer.id;
    await pilot.submitConsent(issuer, id, {signatures: {[`${fe}:new`]: sig(), [`${te}:new`]: sig()}});
    await pilot.submitConsent(payee, id, {signatures: {[`${te}:prior`]: sig(), [`${te}:new`]: sig()}});
    assert.equal(pilot.transfer(id).state, 'applied');
    assert.equal(pilot.deal(d.id).status, 'paid_by_transfer');
    t += 5000;
    return d;
  };
  const portable = async (backer, issuer, creditor, originDealId, cap) => {
    t += 1000;
    const terms = {protocol: GUARANTEE_PROTOCOL_V2, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8),
      nonce: hex(16), backer: party(backer), issuer: party(issuer), creditor: party(creditor), cap: {amount: cap, unit: 'nanoERG'},
      scope: 'current_holder_of_deal', origin_deal_id: originDealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo',
      due_at: iso(t - 60e3), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: 'PRIVATE-MEMO-271'};
    await pilot.guarantees.offer(backer, {terms, terms_hash: core.termsHash(terms), signature: sig()});
    const g = pilot.s.guarantees[terms.guarantee_id];
    await pilot.guarantees.accept(creditor, g.id, {terms_hash: g.terms_hash, signature: sig()});
    return g;
  };
  const call = async (holder, g, amount) => {
    const callId = 'vgc_' + hex(8);
    await pilot.guarantees.call(holder, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: sig()});
    t += 5000;
    return callId;
  };
  const honor = async (backer, g, callId, amount) => {
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true});
    await pilot.guarantees.honor(backer, g.id, callId, {terms_hash: g.terms_hash, amount, signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    assert.equal(g.calls.find(c => c.id === callId).state, 'honored');
    t += 5000;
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
  const req = async (method, route, who = null) => {
    const tk = who ? tokens.get(who.id) : null;
    const r = await fetch(`${await listen()}/pilot/v1${route}`, {method,
      headers: tk ? {authorization: `Bearer ${tk.agent}`, ...(tk.features ? {'x-valun-features': tk.features} : {})} : {}});
    return {status: r.status, body: await r.json()};
  };
  const get = async (route, who = null) => { const r = await req('GET', route, who); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
  const declare = async (p, features) => { tokens.get(p.id).features = features; await get('/me', p); };
  const signAll = async (p, item) => {
    const signatures = {};
    for (const e of item.edges) for (const s of e.slots) if (!e.signed_by_you.includes(s)) signatures[`${e.edge}:${s}`] = sig();
    return pilot.submitConsent(p, item.id, {signatures});
  };
  const edge = (i, r) => Number(edges.get(`${i.pubkey}>${r.pubkey}`)?.amount_collected ?? 0);
  return {pilot, person, propose, payOwn, passOn, portable, call, honor, get, declare, signAll, edge, advance: ms => { t += ms; }};
}

const consents = (w, p) => w.get('/consents', p).then(r => r.consents);
const words = v => JSON.stringify(v);

test('#271 (QUEUE 432): the stranger offered a note its holder called and its backer honored is told the freeze, the call and the honor', async () => {
  const w = await world();
  const I = w.person('q432-i', NEW), B = w.person('q432-b', NEW), C = w.person('q432-c', OLD), G = w.person('q432-g', NEW);
  const D = w.person('q432-d', null);
  const d1 = await w.payOwn(I, B, 250);
  const g = await w.portable(G, I, B, d1.id, 250);
  await w.passOn(I, B, C, 250);
  const pi = {payment_issuer: {id: I.id, pubkey: I.pubkey}};
  const d3 = await w.propose(C, D, 250, pi);

  // 0. Nothing is frozen: D's own missing consent is the reason, and the offered units have their receipt.
  let v = await w.get(`/deals/${d3.id}`, D);
  assert.deepEqual([v.your_role, v.status, v.movability.movable, v.movability.why_not, v.movability.payee_consents], ['payee', 'open', false, 'payment_not_accepted:creditor_consent', 'unavailable']);
  assert.equal('note_freeze' in v.movability, false);
  assert.equal('note_freeze' in v.payment_issuer, false);
  assert.deepEqual(v.payment_issuer.payer_holds_enough, {enough: true, spendable: 250, committed_elsewhere: 0, as_of: v.payment_issuer.payer_holds_enough.as_of});
  assert.deepEqual(v.payment_issuer.note_receipt.receipts.map(r => [r.origin_deal_id, r.units]), [[d1.id, 250]]);
  assert.ok(v.next_actions.includes('accept'));
  assert.doesNotMatch(words(v), /frozen|held_for_open_call|held_for_backers/);

  // 1. C calls the portable guarantee for 250: the call is open, its units held for it. The freeze comes before D's consent.
  const cid = await w.call(C, g, 250);
  v = await w.get(`/deals/${d3.id}`, D);
  assert.deepEqual([v.movability.movable, v.movability.why_not, v.movability.payer_holds, v.movability.spendable_by_payer, v.movability.enough],
    [false, 'held_for_open_call', 250, 0, false]);
  const open = v.movability.note_freeze;
  assert.deepEqual({...open, means: undefined}, {reason: 'held_for_open_call', unit: 'nanoERG', price: 250, payer_holds: 250, spendable_by_payer: 0,
    frozen_units: 250, held_for_backers: 0, held_for_open_call: 250,
    calls: [{guarantee_id: g.id, scope: 'current_holder_of_deal', origin_deal_id: d1.id, backer: {id: G.id, handle: G.handle}, call_id: cid,
      call_state: 'open', amount: 250, frozen_as: 'held_for_open_call', frozen_units: 250}], means: undefined});
  assert.match(open.means, /^250 nanoERG \(\S+ tERG\) of q432-i's note held by q432-c is frozen \(held_for_open_call\)\./);
  assert.ok(open.means.includes(`250 nanoERG (0.00000025 tERG) of it is frozen by an open call: call ${cid} (open) on portable guarantee ${g.id} (backer q432-g) `
    + 'claims it, and called units stay with q432-c until the backer honors the call or it lapses.'), open.means);
  assert.match(open.means, /q432-c can spend 0 nanoERG .* less than the 250 nanoERG .* this payment cannot move, whatever the payee consents to/);
  assert.deepEqual(v.payment_issuer.note_freeze, open, 'the same on payment_issuer, which released clients pass on');
  assert.deepEqual({...v.payment_issuer.payer_holds_enough, as_of: null}, {enough: false, spendable: 0, committed_elsewhere: 0, held_for_open_call: 250, as_of: null});
  assert.ok(v.warnings.includes(open.means), 'in warnings, which released clients\' valun_evaluate_offer passes on');
  assert.equal(v.next_actions.includes('accept'), false);
  assert.equal(v.payment_issuer.note_receipt, undefined, 'no unit of the offer can move, so none has a receipt');
  assert.equal(v.movability.payee_consents, 'unavailable', 'D\'s own consent is still said');
  // The payer reads the same of its own offer.
  assert.deepEqual((await w.get(`/deals/${d3.id}`, C)).payment_issuer.note_freeze, open);

  // 2. G honors the call. The units are held for the backer until a subrogation moves them (C's client cannot sign one yet).
  await w.honor(G, g, cid, 250);
  v = await w.get(`/deals/${d3.id}`, D);
  assert.deepEqual([v.movability.movable, v.movability.why_not], [false, 'held_for_backers']);
  const held = v.movability.note_freeze;
  assert.deepEqual({...held, means: undefined}, {reason: 'held_for_backers', unit: 'nanoERG', price: 250, payer_holds: 250, spendable_by_payer: 0,
    frozen_units: 250, held_for_backers: 250, held_for_open_call: 0,
    calls: [{guarantee_id: g.id, scope: 'current_holder_of_deal', origin_deal_id: d1.id, backer: {id: G.id, handle: G.handle}, call_id: cid,
      call_state: 'honored', amount: 250, frozen_as: 'held_for_backers', frozen_units: 250, subrogation_state: 'waiting'}], means: undefined});
  assert.match(held.means, /is frozen \(held_for_backers\)\. 250 nanoERG \(\S+ tERG\) of it is held: /);
  assert.ok(held.means.includes(`call ${cid} (honored) on portable guarantee ${g.id} (backer q432-g) already paid q432-c for that much of what q432-i owes it`), held.means);
  assert.match(held.means, /until a subrogation moves it to the backer/);
  assert.deepEqual(v.payment_issuer.note_freeze, held);
  assert.deepEqual({...v.payment_issuer.payer_holds_enough, as_of: null}, {enough: false, spendable: 0, committed_elsewhere: 0, held_for_backers: 250, as_of: null});
  assert.ok(v.warnings.includes(held.means));
  assert.equal(v.warnings.includes(open.means), false, 'what is said is the freeze as it is now');
  assert.equal(v.next_actions.includes('accept'), false);
  for (const word of ['frozen', 'held_for_backers', g.id, cid]) assert.ok(words(v).includes(word), word);
  // Nothing private of the guarantee or of other deals: its memo, signatures and terms stay where they were.
  const said = words(held);
  for (const secret of ['PRIVATE-MEMO-271', 'signature', 'terms_hash', '"terms"', '"say OK"']) assert.equal(said.includes(secret), false, secret);
  // Accepting anyway is refused, and the refusal says the hold.
  await assert.rejects(w.pilot.accept(D, d3.id, {terms_hash: d3.hash, signature: sig()}),
    e => e.code === 'insufficient_claim' && /250 nanoERG \(\S+ tERG\) of it held because backers paid guarantee calls on it/.test(e.message) && e.extra.held_for_backers === 250);

  // 3. I pays C 100 more with a new note: 100 of I's note spends. The 250 offer stays frozen, a 100 offer is not.
  await w.payOwn(I, C, 100);
  v = await w.get(`/deals/${d3.id}`, D);
  assert.deepEqual([v.movability.why_not, v.movability.note_freeze.payer_holds, v.movability.note_freeze.spendable_by_payer, v.movability.note_freeze.frozen_units],
    ['held_for_backers', 350, 100, 250]);
  assert.match(v.movability.note_freeze.means, /q432-c can spend 100 nanoERG \(\S+ tERG\) of q432-i's note now, less than the 250 nanoERG/);
  const d4 = await w.propose(C, D, 100, pi);
  const v4 = await w.get(`/deals/${d4.id}`, D);
  assert.deepEqual([v4.movability.why_not, 'note_freeze' in v4.movability, 'note_freeze' in v4.payment_issuer], ['payment_not_accepted:creditor_consent', false, false]);
  assert.deepEqual({...v4.payment_issuer.payer_holds_enough, as_of: null}, {enough: true, spendable: 100, committed_elsewhere: 0, held_for_backers: 250, as_of: null});
  assert.ok(v4.next_actions.includes('accept'));

  // 4. C's client can sign subrogations now: one is opened, signed by all three and applied. The hold and the freeze end.
  await w.declare(C, NEW);
  w.pilot.subrogationTried?.clear();
  const [gi] = await consents(w, G);
  assert.equal(gi.context.subrogation.call_id, cid);
  v = await w.get(`/deals/${d3.id}`, D);
  assert.equal(v.movability.note_freeze.calls[0].subrogation_state, 'signing', 'still held while it collects signatures');
  await w.signAll(G, gi);
  for (const p of [I, C]) { const [it] = await consents(w, p); await w.signAll(p, it); }
  assert.deepEqual([w.edge(I, C), w.edge(I, G)], [100, 250]);
  v = await w.get(`/deals/${d3.id}`, D);
  assert.equal('note_freeze' in v.movability, false);
  assert.equal('note_freeze' in v.payment_issuer, false);
  assert.deepEqual([v.movability.movable, v.movability.payer_holds, v.movability.spendable_by_payer, v.movability.enough], [false, 100, 100, false]);
  assert.deepEqual({...v.payment_issuer.payer_holds_enough, as_of: null}, {enough: false, spendable: 100, committed_elsewhere: 0, as_of: null});
  assert.equal(v.next_actions.includes('accept'), false, 'C holds 100 of I\'s note now: the 250 offer still cannot be paid');
  assert.doesNotMatch(words(v), /frozen|held_for_backers|held_for_open_call/);
  // D declares the creditor role: the 100 offer can move, and the 250 one says C cannot pay it.
  await w.declare(D, OLD);
  assert.deepEqual([(await w.get(`/deals/${d4.id}`, D)).movability.movable, (await w.get(`/deals/${d3.id}`, D)).movability.why_not], [true, 'insufficient_claim']);
});

test('#271: a creditor-bound guarantee\'s hold is named only by kind; the freeze is said to its payer and payee only', async () => {
  const w = await world();
  const I = w.person('cb-i', NEW), C = w.person('cb-c', OLD), G = w.person('cb-g', OLD), D = w.person('cb-d', null), X = w.person('cb-x', null);
  await w.payOwn(I, C, 300);
  // A creditor-bound guarantee of what I owes C (valun-guarantee/1, issuer_debt_to_creditor).
  w.advance(1000);
  const {GUARANTEE_PROTOCOL, COVERS} = await import('../lib/pilot/guarantees.mjs');
  const now = w.pilot.now();
  const terms = {protocol: GUARANTEE_PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8), nonce: hex(16),
    backer: {id: G.id, pubkey: G.pubkey}, issuer: {id: I.id, pubkey: I.pubkey}, creditor: {id: C.id, pubkey: C.pubkey}, covers: COVERS,
    cap: {amount: 200, unit: 'nanoERG'}, due_at: iso(now - 60e3), expires_at: iso(now + 5 * DAY), honor_within_hours: 24,
    offer_expires_at: iso(now + DAY), note: 'PRIVATE-MEMO-CB'};
  await w.pilot.guarantees.offer(G, {terms, terms_hash: core.termsHash(terms), signature: sig()});
  const g = w.pilot.s.guarantees[terms.guarantee_id];
  await w.pilot.guarantees.accept(C, g.id, {terms_hash: g.terms_hash, signature: sig()});
  const d3 = await w.propose(C, D, 250, {payment_issuer: {id: I.id, pubkey: I.pubkey}});
  const cid = await w.call(C, g, 200);
  await w.honor(G, g, cid, 200);
  const v = await w.get(`/deals/${d3.id}`, D);
  assert.deepEqual([v.movability.why_not, v.movability.note_freeze.reason, v.movability.note_freeze.frozen_units, v.movability.note_freeze.spendable_by_payer],
    ['held_for_backers', 'held_for_backers', 200, 100]);
  assert.deepEqual(v.movability.note_freeze.calls, [{scope: 'creditor', call_state: 'honored', amount: 200, frozen_as: 'held_for_backers', frozen_units: 200, subrogation_state: 'waiting'}]);
  assert.ok(v.movability.note_freeze.means.includes("a creditor-bound guarantee's honored call already paid cb-c"), v.movability.note_freeze.means);
  for (const secret of [g.id, cid, G.id, G.handle, 'PRIVATE-MEMO-CB']) assert.equal(words(v.movability.note_freeze).includes(secret), false, secret);
  assert.deepEqual(v.payment_issuer.note_freeze, v.movability.note_freeze);
  // Anyone else gets the 404 of an unknown deal, as before: nothing of the freeze.
  await assert.rejects(w.pilot.dealFor(X, d3.id), e => e.code === 'not_found');
});
