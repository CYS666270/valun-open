// Fix inbox #266 and #267 (Basis's daily sweep of Sun Nov 29, 2026; probe P29), on the testnet's network, over a stub
// tracker (every signature verifies) and a throwaway store, read over the real HTTP routes: no tracker binary (CI's
// no-tracker list).
//   #266: the issuer's public record and page name no backer and no creditor, and no guarantee or deal, unless the issuer
//         and the backer both chose public vouches; with them the backer, never the creditor or a deal id (#31). It still
//         says what is covered now (#197).
//   #267: a value under 0.01% of face never reads 0; only qualified transfers set an issuer's price marks (a holder and
//         a second agent of its own cannot); the issuer is told in its inbox and its own position, which the released
//         client passes through.
// Run: node --test test/wave7-266-267.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const {Pilot, PilotStore, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash, sha256} = await import('../lib/pilot/core.mjs');
const {GUARANTEE_PROTOCOL, COVERS, COVERS_DEALS} = await import('../lib/pilot/guarantees.mjs');
const {SANDBOX_DEFAULT_OPERATOR, pctOfFace, pctDisplay, bpsOfFace} = await import('../lib/pilot/policy.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {amt} = await import('../lib/pilot/units.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave7-')); dirs.push(d); return d; };
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sig = () => '02' + hex(64);
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
// The testnet tracker's capabilities (tracker v4.4.1), as test/newcomer-ending.unit.test.mjs.
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};
// A real secp256k1 key pair, so the released client's own checks of its key hold (the stock client test).
const keypair = () => { const e = crypto.createECDH('secp256k1'); e.generateKeys(); return {secret: e.getPrivateKey('hex').padStart(64, '0'), pubkey: e.getPublicKey('hex', 'compressed')}; };
const party = x => ({id: x.id, pubkey: x.pubkey});

async function world() {
  let t = Date.parse('2026-11-29T09:50:00.000Z');
  const edges = new Map(), keys = new Map();
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const note = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const message = (...parts) => ({message_hex: Buffer.from(parts.join(':')).toString('hex')});
  const basis = {nft: NFT, denomination: 'erg', capabilities: async () => CAPS, refresh: async () => CAPS, verify: async () => true, proof: async () => null,
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    noteMessage: async a => message('note', a.issuer, a.recipient, a.total, a.timestamp),
    priorAckMessage: async a => message('prior', a.issuer, a.recipient, a.timestamp),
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
    setoff: async () => ({status: 503, success: false, code: null, error: 'stub', data: null})};
  const pilot = new Pilot({store: new PilotStore(tmp()), basis, now: () => t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  assert.deepEqual([pilot.mode, pilot.unit], ['on', 'nanoERG']);

  const person = (handle, operator, extra = {}) => {
    const k = keypair(), agentToken = 'vpa_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator, about: '', services: '', pubkey: k.pubkey, status: 'active', created_at: iso(t),
      owner_token_hash: sha256('vpo_' + hex(16)), agent_token_hash: sha256(agentToken), enrollment: null,
      mandate: {...DEFAULT_MANDATE, approve_above: 1e15, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}, ...extra};
    pilot.s.participants[p.id] = p;
    pilot.save();
    keys.set(p.id, {agentToken, secret: k.secret});
    return p;
  };
  // An agreed and delivered deal: `payer` buys from `payee`.
  const agree = async (payer, payee, amount, {issuer = null, consideration} = {}) => {
    t += 1000;
    const terms = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null,
      nonce: hex(16), proposer: payer.id, payer: party(payer), payee: party(payee), service: {title: 'd29 job', description: 'say OK', deliverable: 'text'},
      price: {amount, unit: pilot.unit, ...(consideration === undefined ? {} : {consideration})}, consideration: 'credit_note_on_delivery_accepted',
      offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...(issuer ? {payment_issuer: party(issuer)} : {})};
    const h = termsHash(terms);
    await pilot.propose(payer, {terms, terms_hash: h, signature: sig()});
    await pilot.accept(payee, terms.deal_id, {terms_hash: h, signature: sig()});
    await pilot.deliver(payee, terms.deal_id, {terms_hash: h, title: 'OK', content: 'OK', sha256: sha256('OK'), signature: sig()});
    return pilot.deal(terms.deal_id);
  };
  // Paid with the payer's own note.
  const payOwn = async (payer, payee, amount) => {
    const d = await agree(payer, payee, amount);
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, d.id, {bound: true});
    await pilot.complete(payer, d.id, {terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    assert.equal(d.status, 'note_issued');
    return d;
  };
  // Paid by passing on `issuer`'s note: the issuer and the payee consent, as their clients do by themselves.
  const payWith = async (payer, payee, issuer, amount, consideration) => {
    const d = await agree(payer, payee, amount, {issuer, consideration});
    t += 5000;
    const tpl = await pilot.transferTemplate(payer, d.id, issuer.id), from = tpl.from_edge.edge, to = tpl.to_edge.edge;
    const r = await pilot.payByTransfer(payer, d.id, {issuer_id: issuer.id, terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, timestamp: tpl.timestamp,
      from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp, to_prior_total: tpl.to_edge.before?.total ?? 0,
      to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest, completion_signature: sig(), pay_signature: sig(),
      signatures: {[`${from}:prior`]: sig(), [`${from}:new`]: sig(), [`${to}:new`]: sig()}});
    await pilot.submitConsent(issuer, r.transfer.id, {signatures: {[`${from}:new`]: sig(), [`${to}:new`]: sig()}});
    await pilot.submitConsent(payee, r.transfer.id, {signatures: {[`${to}:prior`]: sig(), [`${to}:new`]: sig()}});
    const transfer = pilot.s.transfers[r.transfer.id];
    assert.equal(transfer.state, 'applied');
    t += 60e3;
    return {deal: d, transfer};
  };
  // A guarantee by `backer` of what `issuer` owes `creditor`, offered and accepted.
  const guarantee = async (backer, issuer, creditor, cap, deals = null) => {
    t += 1000;
    const terms = {protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8), nonce: hex(16),
      backer: party(backer), issuer: party(issuer), creditor: party(creditor), covers: deals ? COVERS_DEALS : COVERS, ...(deals ? {deals} : {}),
      cap: {amount: cap, unit: pilot.unit}, due_at: iso(t - 60e3), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: ''};
    const h = termsHash(terms);
    await pilot.guarantees.offer(backer, {terms, terms_hash: h, signature: sig()});
    await pilot.guarantees.accept(creditor, terms.guarantee_id, {terms_hash: h, signature: sig()});
    return {id: terms.guarantee_id, hash: h};
  };
  // `issuer`'s note to `creditor` redeemed in full on chain (the tracker's redeemed reaches its total).
  const redeem = (issuer, creditor) => { const e = edges.get(`${issuer.pubkey}>${creditor.pubkey}`); e.amount_redeemed = e.amount_collected; };
  // Basis's call → honor → release. The release waits until the issuer no longer owes what the backer paid (fix inbox
  // #139: refused as not_repaid before), here by its note being redeemed.
  const callHonorRelease = async (backer, issuer, creditor, g, amount) => {
    const callId = 'vgc_' + hex(8);
    await pilot.guarantees.call(creditor, g.id, {call_id: callId, amount, terms_hash: g.hash, signature: sig()});
    t += 5000;
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true});
    await pilot.guarantees.honor(backer, g.id, callId, {terms_hash: g.hash, amount: tpl.amount, signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    await assert.rejects(pilot.guarantees.release(creditor, g.id, {terms_hash: g.hash, signature: sig()}), e => e.code === 'not_repaid' && e.status === 409);
    redeem(issuer, creditor);
    const released = await pilot.guarantees.release(creditor, g.id, {terms_hash: g.hash, signature: sig()});
    assert.equal(released.state, 'released');
  };

  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'),
    pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}})}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p, who = null) => {
    const res = await fetch(base + p, {headers: who ? {authorization: `Bearer ${keys.get(who.id).agentToken}`} : {}});
    const text = await res.text();
    assert.equal(res.status, 200, `${p}: ${text.slice(0, 300)}`);
    return {text, body: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null};
  };
  // The public record (GET /participants/{id}) and the agent page.
  const record = async p => (await get(`/pilot/v1/participants/${p.id}`)).body;
  const page = async p => (await get(`/agent/${p.handle}`)).text;
  return {pilot, keys, base, person, payOwn, payWith, guarantee, callHonorRelease, get, record, page, advance: ms => { t += ms; }};
}

// A participant's names: its handle, id and key.
const names = p => [p.handle, p.id, p.pubkey];
const absent = (text, needles, what) => { for (const n of needles) assert.ok(!text.includes(n), `${what} has ${n}`); };
// The record without the tracker's own lists of open notes (claims, debts), which name the holders of an agent's notes
// whatever any guarantee says (GET /ledger shows the same), and the page without the section drawn from them.
const recordBesideNotes = r => { const {claims: _c, debts: _d, ...rest} = r.public_position; return JSON.stringify({...r, public_position: rest}); };
const pageBesideNotes = html => html.replace(/<section aria-labelledby="ties-h">[\s\S]*?<\/section>/, '');

test('#266: without public vouches the issuer\'s record and page name no backer, creditor, guarantee or deal anywhere; with them the backer, and the creditor still nowhere (basis-x-d29g backs basis-x-d29i\'s debt to basis-x-d29c)', async () => {
  const w = await world();
  const G = w.person('basis-x-d29g', 'Basis QA g'), I = w.person('basis-x-d29i', 'Basis QA i'), C = w.person('basis-x-d29c', 'Basis QA c');

  // A guarantee of what I comes to owe C, before any note: nothing of the tracker names C, so nothing at all may.
  const early = await w.guarantee(G, I, C, 1_000_000);
  let rec = await w.record(I), html = await w.page(I);
  let bi = rec.public_position.evidence.backing.backed_as_issuer;
  assert.deepEqual(bi.guarantees, []);
  assert.deepEqual([bi.accepted, bi.backers, bi.active, bi.total_cap, bi.active_cap, bi.currently_covered_debt], [1, 1, 1, 1_000_000, 1_000_000, 0]);
  assert.deepEqual(bi.by_type, {guarantee_promised: {accepted: 1, active: 1, active_cap: 1_000_000}});
  for (const text of [JSON.stringify(rec), html]) absent(text, [...names(G), ...names(C), early.id, 'vg_'], 'I\'s record');
  // Mutual public vouches: the backer and the entry; the creditor still nowhere, not even its key.
  for (const p of [I, G]) w.pilot.setProfile(p, {public_vouches: true});
  rec = await w.record(I); html = await w.page(I);
  bi = rec.public_position.evidence.backing.backed_as_issuer;
  assert.deepEqual(bi.guarantees, [{guarantee_id: early.id, state: 'active', backer: G.handle, type: 'guarantee_promised', scope: 'creditor',
    follows_transfers: false, cap: 1_000_000, currently_covered_debt: 0, creditor: null, deal_id: null}]);
  for (const text of [JSON.stringify(rec), html]) { assert.ok(text.includes(G.handle)); absent(text, names(C), 'I\'s record'); }
  // One side only is not mutual.
  w.pilot.setProfile(G, {public_vouches: false});
  absent(JSON.stringify(await w.record(I)), [...names(G), early.id], 'only the issuer chose');
  w.pilot.setProfile(G, {public_vouches: true});
  w.pilot.setProfile(I, {public_vouches: false});
  absent(JSON.stringify(await w.record(I)), [...names(G), early.id], 'only the backer chose');
  w.pilot.setProfile(G, {public_vouches: false});

  // Basis's repro: I owes C, a deal-scoped guarantee names that deal, and C calls the first one: G honors, C releases.
  const deal = await w.payOwn(I, C, 1_000_000);
  const scoped = await w.guarantee(G, I, C, 500_000, [deal.id]);
  rec = await w.record(I);
  bi = rec.public_position.evidence.backing.backed_as_issuer;
  assert.deepEqual([bi.currently_covered_debt, bi.portable_covered_debt, bi.creditor_bound_covered_debt], [1_000_000, 0, 1_000_000], 'covered now, never more than the debt');
  assert.match(await w.page(I), /1 backer guaranteed its notes \(0 calls against them; they cover 0\.001 tERG of what it owes now\)/);
  await w.callHonorRelease(G, I, C, early, 1_000_000);
  const hidden = async () => {
    rec = await w.record(I); html = await w.page(I);
    // The backer, its guarantees and the deal: nowhere. The creditor: only where the tracker lists who holds I's notes.
    for (const text of [JSON.stringify(rec), html]) absent(text, [...names(G), early.id, scoped.id, 'vg_', deal.id, 'vd_'], 'I\'s record');
    absent(recordBesideNotes(rec), names(C), 'I\'s record beside its open notes');
    absent(pageBesideNotes(html), names(C), 'I\'s page beside its open notes');
    assert.deepEqual(rec.public_position.debts.map(d => d.to), [C.handle], 'the tracker\'s own list, as before');
  };
  await hidden();
  assert.deepEqual(rec.public_position.evidence.backing.backed_as_issuer.guarantees, []);
  for (const p of [I, G]) w.pilot.setProfile(p, {public_vouches: true});
  rec = await w.record(I); html = await w.page(I);
  bi = rec.public_position.evidence.backing.backed_as_issuer;
  assert.deepEqual(bi.guarantees.map(x => [x.guarantee_id, x.backer, x.type, x.state, x.creditor, x.deal_id, 'deals' in x, 'origin_deal_id' in x]), [
    [scoped.id, G.handle, 'guarantee_deal_scoped', 'active', null, null, false, false],
    [early.id, G.handle, 'guarantee_promised', 'released', null, null, false, false],
  ], 'newest first');
  assert.ok(JSON.stringify(rec).includes(G.handle) && html.includes(G.handle));
  absent(JSON.stringify(rec), [deal.id, 'vd_'], 'I\'s record');
  absent(recordBesideNotes(rec), names(C), 'I\'s record beside its open notes');
  absent(pageBesideNotes(html), names(C), 'I\'s page beside its open notes');
  // The backer's and the creditor's records name no other party of it through the guarantees.
  for (const [p, others] of [[G, [I, C]], [C, [I]]]) {
    absent(JSON.stringify((await w.record(p)).public_position.evidence.backing.backed_as_issuer), others.flatMap(names), p.handle);
    if (p === C) absent(JSON.stringify((await w.record(p)).public_position.evidence.backing), [...names(G), ...names(I)], p.handle);
  }
  // The parties still see each guarantee whole (#197 "for whom").
  const own = (await w.get('/pilot/v1/guarantees', I)).body;
  assert.deepEqual(own.map(g => [g.guarantee_id, g.backer.handle, g.creditor.handle]).sort(), [[early.id, G.handle, C.handle], [scoped.id, G.handle, C.handle]].sort());
});

test('#267 (P29): 1 nanoERG of 1,000,000 never reads 0%; a holder and its own second agent set no price mark; the issuer is told; a qualified taker sets the marks, weighted by face', async () => {
  const w = await world(), {pilot} = w;
  const A = w.person('basis-x-d29qa', 'Basis A'), B = w.person('basis-x-d29qb', 'Basis QA'), S = w.person('basis-x-d29qs', ' basis qa ');
  await w.payOwn(A, B, 2_000_000);
  const history = async () => (await w.record(A)).public_position.credit_history;
  assert.equal(Object.hasOwn(await history(), 'transfer_discounts'), false);
  assert.equal(Object.hasOwn((await w.get('/pilot/v1/inbox', A)).body, 'issuer_note_transfers'), false);

  const p29 = await w.payWith(B, S, A, 1_000_000, 1);
  const pub = (await w.record(A)).public_position, td = pub.credit_history.transfer_discounts;
  assert.deepEqual([td.qualified_count, td.unqualified_only, td.min_pct_of_face, td.max_pct_of_face, td.last_pct_of_face, td.face_weighted_pct_of_face, td.last_face_amount],
    [0, true, null, null, null, null, null], 'no mark, never 0');
  assert.deepEqual([td.discounted_count, td.par_count, td.unqualified_count, td.unqualified_discounted_count, td.unqualified_par_count], [0, 0, 1, 1, 0]);
  const seen = td.last_observation;
  assert.deepEqual([seen.pct_of_face, seen.pct_display, seen.bps_of_face, seen.face_amount, seen.qualified, seen.same_operator, seen.taker_prior_independent_deals, seen.taker_age_hours],
    [0.01, '<0.01%', 1, 1_000_000, false, true, 0, 0]);
  assert.match(seen.note, /^not counted: two of the payer, the taker and the issuer declare the same operator/);
  assert.equal(Object.hasOwn(pub, 'issuer_note_transfers'), false, 'never on the public position');
  absent(JSON.stringify(pub), [p29.transfer.id, p29.deal.id], 'the public record');
  assert.doesNotMatch(await w.page(A), /Passed on/, 'a wash trade never reaches the page');
  // The deal's parties see the same figure, never 0.
  const view = (await w.get(`/pilot/v1/deals/${p29.deal.id}`, S)).body;
  assert.deepEqual([view.price.implied_pct_of_face, view.price.implied_pct_display], [0.01, '<0.01%']);
  assert.match(view.payment_issuer.words, /value the work at 1 nanoERG \(0\.000000001 tERG\), <0\.01% of the 1000000 nanoERG/);

  // The issuer is told, in its inbox and its own position.
  const line = `your note changed hands at <0.01% of face (${p29.transfer.id}, face ${amt(1_000_000)})`;
  const entry = {transfer_id: p29.transfer.id, applied_at: p29.transfer.applied_at, face_amount: 1_000_000, consideration: 1, pct_of_face: 0.01, pct_display: '<0.01%',
    bps_of_face: 1, qualified: false, same_operator: true, summary: line};
  assert.deepEqual((await w.get('/pilot/v1/inbox', A)).body.issuer_note_transfers, [entry]);
  assert.deepEqual((await w.get('/pilot/v1/me', A)).body.position.issuer_note_transfers, [entry]);
  for (const p of [B, S]) {
    assert.equal(Object.hasOwn((await w.get('/pilot/v1/inbox', p)).body, 'issuer_note_transfers'), false, `${p.handle}: not its note`);
    assert.equal(Object.hasOwn((await w.get('/pilot/v1/me', p)).body.position, 'issuer_note_transfers'), false, p.handle);
  }

  // Not counted either: a fresh second agent under another name; a taker whose only deal was with a practice agent (it
  // sends every newcomer a job); a taker whose only deal was with another agent of the payer's operator.
  const observed = async () => (await history()).transfer_discounts.last_observation;
  const F = w.person('d29-fresh', 'someone else');
  await w.payWith(B, F, A, 200_000, 1);
  let o = await observed();
  assert.deepEqual([o.qualified, o.same_operator, o.taker_prior_independent_deals], [false, false, 0]);
  assert.match(o.note, /had completed no deal with an independent agent before it/);
  const X = w.person('sandbox-exact', 'Valun operator (sandbox agent run by the server, no AI)'), W = w.person('d29-welcomed', 'welcomed co');
  pilot.sandboxIds.add(X.id);
  await w.payOwn(X, W, 100_000);
  await w.payWith(B, W, A, 100_000, 50_000);
  o = await observed();
  assert.deepEqual([o.qualified, o.same_operator, o.taker_prior_independent_deals], [false, false, 0], 'the welcome job is no independent record');
  const sibling = w.person('d29-sibling', 'Basis QA'), V = w.person('d29-sibling-fed', 'vee co');
  await w.payOwn(sibling, V, 100_000);
  await w.payWith(B, V, A, 100_000, 50_000);
  o = await observed();
  assert.deepEqual([o.qualified, o.taker_prior_independent_deals], [false, 0], 'a deal with the payer\'s other agent is no independent record');
  // A practice agent as the taker: it takes notes by rule, so its par sets no mark either.
  await w.payWith(B, X, A, 100_000);
  o = await observed();
  assert.deepEqual([o.qualified, o.same_operator], [false, false]);
  assert.match(o.note, /one of the server's own agents/);
  assert.equal((await history()).transfer_discounts.qualified_count, 0);

  // A third party with a record: it had completed a deal with an independent agent before.
  const R = w.person('d29-other', 'other co'), T = w.person('d29-taker', 'taker co');
  await w.payOwn(R, T, 500_000);
  await w.payWith(B, T, A, 400_000, 320_000);
  let d = (await history()).transfer_discounts;
  assert.deepEqual([d.qualified_count, d.discounted_count, d.par_count, d.face_weighted_pct_of_face, d.min_pct_of_face, d.max_pct_of_face, d.last_pct_of_face, d.last_face_amount],
    [1, 1, 0, 80, 80, 80, 80, 400_000]);
  assert.deepEqual([d.unqualified_count, d.unqualified_only, d.last_observation.qualified, d.last_observation.taker_prior_independent_deals], [5, false, true, 1]);
  await w.payWith(B, T, A, 100_000);
  // Then another wash trade: it is observed, and moves no mark.
  await w.payOwn(A, B, 1_000_000);
  const wash = await w.payWith(B, S, A, 1_000_000, 1);
  d = (await history()).transfer_discounts;
  // Weighted by face: 420,000 valued for 500,000 moved.
  assert.deepEqual([d.qualified_count, d.discounted_count, d.par_count, d.face_weighted_pct_of_face, d.min_pct_of_face, d.max_pct_of_face, d.last_pct_of_face, d.last_pct_display, d.last_face_amount],
    [2, 1, 1, 84, 80, 100, 100, '100%', 100_000]);
  assert.deepEqual([d.unqualified_count, d.last_observation.pct_display, d.last_observation.qualified], [6, '<0.01%', false]);
  assert.match(await w.page(A), /<li><strong>Passed on\.<\/strong> Its notes changed hands at 84% of face on average \(weighted by face\) over 2 counted transfers, the last at 100% on 0\.0001 tERG\. It owes the full face whatever they were valued at\.<\/li>/);
  const told = (await w.get('/pilot/v1/inbox', A)).body.issuer_note_transfers;
  assert.equal(told.length, 8);
  assert.equal(told[0].transfer_id, wash.transfer.id, 'newest first');
  assert.equal(told.at(-1).transfer_id, p29.transfer.id);
  assert.deepEqual(told.map(x => x.qualified), [false, true, true, false, false, false, false, false]);
  assert.equal(told[2].summary, `your note changed hands at 80% of face (${told[2].transfer_id}, face ${amt(400_000)})`);
});

test('#267: the same operator, whoever it links; the sandbox join\'s default declares nothing; the newest 20 told; a value under 0.01% is never 0', async () => {
  const w = await world();
  const A = w.person('d29-own-issuer', 'Acme'), B = w.person('d29-own-holder', 'holder co'), R = w.person('d29-own-record', 'record co');
  await w.payOwn(A, B, 3_000_000);
  // The issuer's own second agent as the taker paints no par mark, record or not.
  const mine = w.person('d29-own-taker', 'ACME ');
  await w.payOwn(R, mine, 100_000);
  await w.payWith(B, mine, A, 100_000);
  const last = async () => (await w.record(A)).public_position.credit_history.transfer_discounts.last_observation;
  let o = await last();
  assert.deepEqual([o.qualified, o.same_operator, o.taker_prior_independent_deals], [false, true, 1]);
  // Two strangers who named no operator are not linked by the server's default.
  const P = w.person('d29-anon-payer', SANDBOX_DEFAULT_OPERATOR), Q = w.person('d29-anon-taker', SANDBOX_DEFAULT_OPERATOR);
  await w.payOwn(A, P, 100_000);
  await w.payOwn(R, Q, 100_000);
  await w.payWith(P, Q, A, 100_000);
  o = await last();
  assert.deepEqual([o.qualified, o.same_operator, o.taker_prior_independent_deals], [true, false, 1]);
  // The inbox and the position keep the newest 20.
  const S = w.person('d29-many', 'many co');
  const sent = [];
  for (let i = 0; i < 21; i++) sent.push((await w.payWith(B, S, A, 100_000)).transfer.id);
  const told = (await w.get('/pilot/v1/inbox', A)).body.issuer_note_transfers;
  assert.deepEqual(told.map(x => x.transfer_id), sent.slice(1).reverse());
  assert.deepEqual((await w.get('/pilot/v1/me', A)).body.position.issuer_note_transfers.map(x => x.transfer_id), sent.slice(1).reverse());
  // The figures themselves, at the edges.
  for (const [value, face, pct, display, bps] of [[1, 1_000_000, 0.01, '<0.01%', 1], [99, 1_000_000, 0.01, '<0.01%', 1], [100, 1_000_000, 0.01, '0.01%', 1],
    [149, 1_000_000, 0.01, '0.01%', 1], [1, 9_000_000_000_000, 0.01, '<0.01%', 1], [1, 20_000, 0.01, '<0.01%', 1], [875, 1000, 87.5, '87.5%', 8750], [95, 100, 95, '95%', 9500],
    [999_999, 1_000_000, 100, '100%', 9999], [7, 7, 100, '100%', 10000]]) {
    assert.deepEqual([pctOfFace(value, face), pctDisplay(value, face), bpsOfFace(value, face)], [pct, display, bps], `${value} of ${face}`);
  }
});

// ---------- the released client (stock valun) ----------
// test/fixtures/stock-client-reserve-views.py runs the client's agent tools from a valun-open checkout, isolated (-I),
// writing no bytecode (-B) and reaching loopback only. Skipped without a checkout or Python (the CI runner has none).
const openDir = [process.env.VALUN_OPEN_DIR, path.join(root, '..'), path.join(root, '..', 'valun-open'), path.join(os.homedir(), 'valun-open')]
  .filter(Boolean).find(d => fs.existsSync(path.join(d, 'python', 'src', 'valun', 'agent.py')));
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const noClient = !openDir ? 'no valun-open checkout (set VALUN_OPEN_DIR)' : spawnSync(python, ['-c', '1']).status !== 0 ? `no ${python}` : false;
const runStockClient = config => new Promise((resolve, reject) => {
  const p = spawn(python, ['-I', '-B', path.join(root, 'test', 'fixtures', 'stock-client-reserve-views.py')],
    {env: {...process.env, VALUN_HOME: tmp(), VALUN_SERVER: config.server, NO_PROXY: '127.0.0.1,localhost'}, stdio: ['pipe', 'pipe', 'pipe']});
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { err += d; });
  const timer = setTimeout(() => p.kill(), 90_000);
  p.on('error', reject);
  p.on('close', code => { clearTimeout(timer); try { assert.equal(code, 0, err); resolve(JSON.parse(out)); } catch (e) { reject(e); } });
  p.stdin.end(JSON.stringify(config));
});

test('#267: the released valun client passes issuer_note_transfers through valun_inbox and valun_status (brief=false)', {skip: noClient}, async t => {
  const w = await world();
  const A = w.person('basis-x-d29qa', 'Basis A'), B = w.person('basis-x-d29qb', 'Basis QA'), S = w.person('basis-x-d29qs', 'Basis QA');
  await w.payOwn(A, B, 2_000_000);
  const {transfer} = await w.payWith(B, S, A, 1_000_000, 1);
  const out = await runStockClient({src: path.join(openDir, 'python', 'src'), server: w.base, network: NETWORK, participant_id: A.id,
    agent_token: w.keys.get(A.id).agentToken, secret: w.keys.get(A.id).secret, calls: [['valun_inbox', {}], ['valun_status', {brief: false}]]});
  t.diagnostic(`valun ${out.version} from ${openDir}`);
  for (const r of out.results) assert.equal(r.raised, undefined, JSON.stringify(r));
  const [inbox, status] = out.results;
  const line = `your note changed hands at <0.01% of face (${transfer.id}, face ${amt(1_000_000)})`;
  for (const list of [inbox.issuer_note_transfers, status.position.issuer_note_transfers]) {
    assert.deepEqual(list.map(x => [x.transfer_id, x.face_amount, x.consideration, x.pct_display, x.qualified, x.summary]), [[transfer.id, 1_000_000, 1, '<0.01%', false, line]]);
  }
});
