// Wave 33 acceptance and adversarial regressions. Real secp256k1 keys, Schnorr signatures and Basis note/PA
// messages; a clock-controlled in-memory tracker verifies every note, all seven transfer signatures, and both
// signatures on every balanced set-off edge. These are local tests, not independent verification or chain settlement.
// Run: node --test test/wave33-bills-presentment.unit.test.mjs (no tracker or signer binary required).
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';

process.env.PILOT_NETWORK = 'valun-testnet-1';
delete process.env.VALUN_ENVIRONMENT;
delete process.env.VALUN_PUBLIC_ORIGIN;
const {Pilot, PilotStore, DEFAULT_MANDATE, NETWORK, PROTOCOL, PILOT_DENOMINATION, PRICE_CAP,
  termsHash, statements, circulationStatements, guaranteeStatements, canonical, sha256} = await import('../lib/pilot/core.mjs');
const {Clearing} = await import('../lib/pilot/clearing.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {counterStatements, counterHash, presentmentStatements, presentmentHash, holderClaim,
  formatCredits, parseCredits, CREDIT_SCALE} = await import('../lib/pilot/presentment.mjs');
const {billStatements, billHash, HONESTY_NOTE} = await import('../lib/pilot/bills.mjs');
const {cardStatements} = await import('../lib/pilot/card.mjs');
const {COVERS_PORTABLE_DEAL} = await import('../lib/pilot/guarantees.mjs');
const {signMessage, testKey} = await import('./fixtures/verify-world.mjs');
const {schnorrVerify, noteMessage, cardHashOf} = await import('../public/verify.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [], engines = [];
after(() => {
  for (const e of engines) e.stop();
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const hex = n => crypto.randomBytes(n).toString('hex'), iso = n => new Date(n).toISOString();
const textHex = s => Buffer.from(s, 'utf8').toString('hex');
const HOUR = 3600e3, DAY = 24 * HOUR, PRICE = 5_000_000, NFT = 'ed'.repeat(32), PIN = 'cd'.repeat(32);
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720},
  bound_notes: {ms: 997, version: 3, max_age_ms: HOUR, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: HOUR, transfer: {ms: 999, version: 4, prior_ack: 'basis/prior-ack/1',
    signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient']},
  setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null};
// Reuse the repository's signer fixture, independently based on OpenSSL points, and its browser verifier.
// The fixture's signatures are actual Basis Schnorr signatures (not HMACs or a verifier that always succeeds).
const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; };
const real = {
  keygen: async () => { const k = testKey(hex(16)); return {pubkey_hex: k.pubkey, secret_hex: k.secret.toString('hex')}; },
  signHex: async (pubkey, message, secret) => signMessage(Buffer.from(message, 'hex'), {pubkey, secret: Buffer.from(secret, 'hex')}),
  verify: async (key, message, signature) => schnorrVerify(Buffer.from(key, 'hex'), Buffer.from(message, 'hex'), Buffer.from(signature, 'hex')).ok,
  noteMessage: async a => ({message_hex: Buffer.from(noteMessage({...a, nft: NFT, denomination: PILOT_DENOMINATION}).bytes).toString('hex')}),
  priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => {
    const {debtKey} = noteMessage({issuer, recipient, total: 0, timestamp: 0, nft: NFT, denomination: PILOT_DENOMINATION});
    return {message_hex: Buffer.concat([Buffer.from('basis/prior-ack/1'), Buffer.from(debtKey, 'hex'), u64(priorTotal), u64(priorTimestamp),
      u64(timestamp), Buffer.from(NFT, 'hex')]).toString('hex')};
  },
};
const sign = (p, message) => real.signHex(p.pubkey, message, p.secret);
const signText = (p, message) => sign(p, textHex(message));
const party = p => ({id: p.id, pubkey: p.pubkey});
const ok = r => { assert.ok(r.status === 200 || r.status === 201, `${r.status}: ${r.text}`); return r.body; };
const refused = (r, code, status = 409) => { assert.equal(r.status, status, r.text); assert.equal(r.body.error, code, r.text); return r.body; };

async function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave33-')); dirs.push(dir);
  let now = Date.parse('2026-12-01T12:00:05.600Z');
  const edges = new Map(), posts = [], faults = {loseNoteResponse: false, rejectNoteBeforeApply: false};
  const edge = (i, r) => edges.get(`${i}>${r}`);
  const note = (i, r) => { const n = edge(i, r); return n ? {issuer_pubkey: i, recipient_pubkey: r, denomination: PILOT_DENOMINATION,
    amount_collected: n.total, amount_redeemed: n.redeemed, timestamp: n.timestamp, signature: n.signature, confirmation: {status: 'local_only'}} : null; };
  const msg = async (i, r, total, timestamp) => (await real.noteMessage({issuer: i, recipient: r, total, timestamp})).message_hex;
  const pa = async (i, r, n, timestamp) => (await real.priorAckMessage({issuer: i, recipient: r, priorTotal: n?.total ?? 0,
    priorTimestamp: n?.timestamp ?? 0, timestamp})).message_hex;
  const verify = async (key, message, signature) => assert.equal(await real.verify(key, message, signature), true, 'tracker verifies the actual Schnorr signature');
  const put = (i, r, total, timestamp, signature) => edges.set(`${i}>${r}`, {total, redeemed: edge(i, r)?.redeemed ?? 0, timestamp, signature});
  const fresh = (ts, suffix, prior = 0) => { assert.equal(ts % 1000, suffix); assert.ok(ts > prior && ts <= now && now - ts < HOUR, 'fresh, increasing tracker timestamp'); };
  const basis = {nft: NFT, denomination: PILOT_DENOMINATION, capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: (...a) => real.verify(...a), noteMessage: a => real.noteMessage(a), priorAckMessage: a => real.priorAckMessage(a), proof: async () => null,
    trackerState: async () => ({confirmed_box_id: null, confirmed_digest: null, local_digest: '00'.repeat(33)}),
    note: async (i, r) => note(i, r), allNotes: async () => [...edges.keys()].map(k => note(...k.split('>'))),
    api: async (method, route, b) => {
      assert.deepEqual([method, route], ['POST', '/notes']);
      const n = edge(b.issuer_pubkey, b.recipient_pubkey);
      fresh(b.timestamp, 997, n?.timestamp ?? 0);
      assert.ok(b.amount > (n?.total ?? 0));
      assert.equal(b.prior_total, n?.total ?? 0); assert.equal(b.prior_timestamp, n?.timestamp ?? 0);
      await verify(b.issuer_pubkey, await msg(b.issuer_pubkey, b.recipient_pubkey, b.amount, b.timestamp), b.signature);
      await verify(b.issuer_pubkey, await pa(b.issuer_pubkey, b.recipient_pubkey, n, b.timestamp), b.prior_signature);
      if (faults.rejectNoteBeforeApply) { faults.rejectNoteBeforeApply = false; throw new Error('fixture: tracker failed before recording note'); }
      put(b.issuer_pubkey, b.recipient_pubkey, b.amount, b.timestamp, b.signature); posts.push({kind: 'note', body: b});
      if (faults.loseNoteResponse) { faults.loseNoteResponse = false; throw new Error('fixture: tracker recorded note but response was lost'); }
      return {status: 200, json: {success: true}};
    },
    transfer: async b => {
      const I = b.issuer_pubkey, F = b.from_recipient_pubkey, T = b.to_recipient_pubkey;
      const f = edge(I, F), t = edge(I, T), ts = b.timestamp;
      assert.ok(f && f.total - f.redeemed >= b.amount); fresh(ts, 999, Math.max(f.timestamp, t?.timestamp ?? 0));
      assert.deepEqual([b.from_prior_total, b.to_prior_total, b.from_prior_timestamp, b.to_prior_timestamp], [f.total, t?.total ?? 0, f.timestamp, t?.timestamp ?? 0]);
      const fm = await msg(I, F, f.total - b.amount, ts), tm = await msg(I, T, (t?.total ?? 0) + b.amount, ts);
      for (const [k, key, m] of [['issuer_from', I, fm], ['issuer_to', I, tm], ['from_recipient_prior', F, await pa(I, F, f, ts)],
        ['from_recipient', F, fm], ['from_recipient_to', F, tm], ['to_recipient_prior', T, await pa(I, T, t, ts)], ['to_recipient', T, tm]])
        await verify(key, m, b[`${k}_signature`]);
      put(I, F, f.total - b.amount, ts, b.issuer_from_signature); put(I, T, (t?.total ?? 0) + b.amount, ts, b.issuer_to_signature);
      posts.push({kind: 'transfer', body: b}); return {status: 200, success: true, data: null};
    },
    setoff: async b => {
      const net = new Map(), changes = [];
      for (const e of b.edges) {
        const I = e.issuer_pubkey, R = e.recipient_pubkey, n = edge(I, R), ts = e.timestamp ?? b.timestamp;
        assert.ok(n); fresh(ts, 998, n.timestamp); assert.ok(n.total - e.decrease >= n.redeemed);
        const message = await msg(I, R, n.total - e.decrease, ts);
        await verify(I, message, e.issuer_signature); await verify(R, message, e.recipient_signature);
        net.set(I, (net.get(I) ?? 0) - e.decrease); net.set(R, (net.get(R) ?? 0) + e.decrease);
        changes.push([I, R, n.total - e.decrease, ts, e.issuer_signature]);
      }
      assert.ok([...net.values()].every(n => n === 0), 'every participant balances before any tracker mutation');
      for (const change of changes) put(...change);
      posts.push({kind: 'setoff', body: b}); return {status: 200, success: true, data: null};
    }};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => now, circulation: 'on', trackerCaps: CAPS,
    trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  // Enable testnet HTTP routes in this local model; this flag is fixture metadata, not evidence of an anchor.
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT};
  const clearing = new Clearing({pilot, log: () => {}}); pilot.clearing = clearing; engines.push(clearing);
  assert.equal(pilot.mode, 'on');
  const person = async (handle, mandate = {}) => {
    const key = await real.keygen(), token = 'vpa_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: `${handle} independent operator`, about: '', services: '',
      pubkey: key.pubkey_hex, status: 'active', created_at: iso(now), owner_token_hash: sha256(hex(16)), agent_token_hash: sha256(token), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: PRICE_CAP, max_issue_outstanding: PRICE_CAP, max_accept_per_deal: PRICE_CAP,
        max_accept_per_issuer: PRICE_CAP, approve_above: PRICE_CAP, review_deliveries: false, auto_clear: true, novate_own_debt: true,
        accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked', public_card: true, ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(now), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(now)}};
    pilot.s.participants[p.id] = p; pilot.save();
    return Object.assign(p, {token, secret: key.secret_hex});
  };
  let base;
  const req = async (method, route, {who, body, raw = false} = {}) => {
    if (!base) {
      const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'),
        pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, pilotReadLimitPerMinute: 100000, publicCacheMs: 0}})}));
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); servers.push(server); base = `http://127.0.0.1:${server.address().port}`;
    }
    const r = await fetch(`${base}${raw ? '' : '/pilot/v1'}${route}`, {method,
      headers: {...(who ? {authorization: `Bearer ${who.token}`} : {}), ...(body ? {'content-type': 'application/json'} : {})},
      ...(body ? {body: JSON.stringify(body)} : {})});
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return {status: r.status, headers: r.headers, body: json, text};
  };
  const terms = (payer, payee, amount, extra = {}) => ({protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: payer.id, payer: party(payer), payee: party(payee),
    service: {title: 'Code review', description: 'Private review of a patch with reproducible findings.', deliverable: 'Review report'},
    price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(now + 2 * DAY), deliver_by: iso(now + 3 * DAY), ...extra});
  const proposal = async (p, tm) => ({terms: tm, terms_hash: termsHash(tm), signature: await signText(p, statements.propose(termsHash(tm)))});
  const propose = async (payer, payee, amount, extra = {}) => {
    now += 5000; const tm = terms(payer, payee, amount, extra), input = await proposal(payer, tm);
    ok(await req('POST', '/deals', {who: payer, body: input})); return {id: tm.deal_id, hash: input.terms_hash, terms: tm};
  };
  const accept = async (p, d) => ok(await req('POST', `/deals/${d.id}/accept`, {who: p,
    body: {terms_hash: d.hash, signature: await signText(p, statements.accept(d.hash)), ...(d.terms.settlement_mode ? {settlement_mode: d.terms.settlement_mode} : {})}}));
  const deliver = async (p, d) => {
    const content = `Private findings for ${d.id}`, hash = sha256(content); d.deliveryHash = hash;
    return ok(await req('POST', `/deals/${d.id}/deliver`, {who: p, body: {terms_hash: d.hash, title: 'Reviewed', content, sha256: hash,
      signature: await signText(p, statements.deliver(d.hash, hash))}}));
  };
  const completion = async (p, d) => ({terms_hash: d.hash, deliverable_sha256: d.deliveryHash,
    signature: await signText(p, statements.complete(d.hash, d.deliveryHash))});
  const signedNote = async (p, tpl) => ({total: tpl.total, timestamp: tpl.timestamp, signature: await sign(p, tpl.message_hex),
    prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: await sign(p, tpl.prior_message_hex)});
  const payOwn = async (p, d) => {
    now += 5000; const tpl = await pilot.noteTemplate(p, d.id, {bound: true, wait: false});
    return ok(await req('POST', `/deals/${d.id}/complete`, {who: p, body: {...await completion(p, d), credit_note: await signedNote(p, tpl)}}));
  };
  const issue = async (payer, payee, amount = PRICE) => {
    const d = await propose(payer, payee, amount); await accept(payee, d); await deliver(payee, d); await payOwn(payer, d);
    assert.equal(pilot.deal(d.id).status, 'note_issued'); return d;
  };
  const passOn = async (issuer, holder, payee, amount = PRICE) => {
    const d = await propose(holder, payee, amount); await accept(payee, d); await deliver(payee, d); now += 5000;
    const tpl = await pilot.transferTemplate(holder, d.id, issuer.id, {wait: false}), fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const signatures = async (p, keys) => Object.fromEntries(await Promise.all(keys.map(async k => [k, await sign(p, tpl.messages[k])])));
    const done = await completion(holder, d);
    const out = await pilot.payByTransfer(holder, d.id, {issuer_id: issuer.id, ...done, completion_signature: done.signature,
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      pay_signature: await signText(holder, circulationStatements.pay(d.id, tpl.quote_digest)),
      signatures: await signatures(holder, [`${fe}:prior`, `${fe}:new`, `${te}:new`])});
    await pilot.submitConsent(issuer, out.transfer.id, {signatures: await signatures(issuer, [`${fe}:new`, `${te}:new`])});
    await pilot.submitConsent(payee, out.transfer.id, {signatures: await signatures(payee, [`${te}:prior`, `${te}:new`])});
    assert.equal(pilot.transfer(out.transfer.id).state, 'applied'); return pilot.transfer(out.transfer.id);
  };
  const signSetoff = async (p, id) => {
    now += 2000;
    const consent = ok(await req('GET', '/consents', {who: p})).consents.find(c => c.id === id); assert.ok(consent);
    const signatures = {}, revisions = {};
    for (const e of consent.edges) {
      const [i, r] = e.edge.split('>'); revisions[e.edge] = e.revision;
      signatures[`${e.edge}:new`] = await sign(p, await msg(i, r, e.new_total, e.timestamp));
    }
    return ok(await req('POST', `/consents/${id}`, {who: p, body: {signatures, revisions}}));
  };
  const owed = (i, r) => { const n = edge(i.pubkey, r.pubkey); return n ? n.total - n.redeemed : 0; };
  const reload = () => new Pilot({store: new PilotStore(dir), basis, now: () => now, circulation: 'on', trackerCaps: CAPS,
    trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  return {pilot, req, person, terms, proposal, propose, accept, deliver, payOwn, issue, passOn, signSetoff, signedNote, owed, posts, faults, reload,
    advance: ms => { now += ms; }, set: t => { now = t; }, get now() { return now; }};
}

async function publish(w, A, {price = PRICE, capacity = 5, ...extra} = {}) {
  const body = {protocol: 'valun-counter/1', network: NETWORK, counter_id: 'vctr_' + hex(8), issuer: party(A),
    services: [{service: 'code-review', title: 'Code review', deliverable: 'A review report with reproducible findings', price, unit: w.pilot.unit}],
    accepts_own_notes_at_par: true, response_sla_hours: 24, max_concurrent_presentments: capacity,
    created_at: iso(w.now), expires_at: iso(w.now + 30 * DAY), ...extra};
  const input = {counter: body, signature: await signText(A, counterStatements.publish(counterHash(body)))};
  return {body, input, view: ok(await w.req('POST', '/me/counter', {who: A, body: input}))};
}
async function presentInput(w, A, C, counter, origin, extra = {}) {
  const tm = w.terms(C, A, counter.body.services[0].price,
    {settlement_mode: 'bilateral_discharge', supersedes_deal_id: origin.id, ...extra});
  const deal = await w.proposal(C, tm);
  const body = {protocol: 'valun-presentment/1', network: NETWORK, presentment_id: 'vpr_' + hex(8), counter_id: counter.body.counter_id,
    counter_hash: counterHash(counter.body), issuer: party(A), holder: party(C), service: 'code-review', amount: tm.price.amount, unit: w.pilot.unit,
    deal_id: tm.deal_id, deal_terms_hash: deal.terms_hash, created_at: iso(w.now)};
  return {presentment: body, signature: await signText(C, presentmentStatements.open(presentmentHash(body))), deal};
}
async function present(w, A, C, counter, origin) {
  const input = await presentInput(w, A, C, counter, origin);
  const view = ok(await w.req('POST', '/presentments', {who: C, body: input}));
  return {input, view, id: input.presentment.presentment_id, deal: {id: input.deal.terms.deal_id, hash: input.deal.terms_hash, terms: input.deal.terms}};
}
async function protest(w, C, pr, id = 'vpst_' + hex(8)) {
  return w.req('POST', `/presentments/${pr.id}/protest`, {who: C, body: {protest_id: id,
    signature: await signText(C, presentmentStatements.protest(pr.id, id))}});
}
async function postBill(w, A, counter, extra = {}) {
  const body = {protocol: 'valun-bill/1', network: NETWORK, bill_id: 'vb_' + hex(8), issuer: party(A), repo: 'valun-tests/example', issue_number: 33,
    title: 'Review a parser patch', deliverable: 'A reproducible regression test', verify_hint: 'node --test', amount: PRICE, unit: w.pilot.unit,
    counter_id: counter?.body.counter_id ?? null, redeemable_summary: 'One code review within 24 hours', created_at: iso(w.now), expires_at: iso(w.now + 30 * DAY), ...extra};
  const input = {bill: body, signature: await signText(A, billStatements.post(billHash(body)))};
  return {body, input, view: ok(await w.req('POST', '/bills', {who: A, body: input}))};
}
async function award(w, A, bill, origin, extra = {}) {
  return ok(await w.req('POST', `/bills/${bill.body.bill_id}/award`, {who: A, body: {deal_id: origin.id,
    signature: await signText(A, billStatements.award(bill.body.bill_id, origin.id, extra.merge_sha)), ...extra}}));
}

test('Credits use exact decimal arithmetic, preserve wire units, and reject ambiguous or out-of-range inputs', () => {
  assert.equal(CREDIT_SCALE, 1_000_000);
  for (const [n, s] of [[0, '0 Credits'], [1, '0.000001 Credits'], [900000, '0.9 Credits'], [1000000, '1 Credit'],
    [2750000, '2.75 Credits'], [5000000, '5 Credits'], [Number.MAX_SAFE_INTEGER, '9007199254.740991 Credits']]) assert.equal(formatCredits(n), s);
  for (const [s, n] of [[5, 5000000], ['5', 5000000], ['0.9', 900000], ['2.50', 2500000], ['0.000001', 1], ['1000', PRICE_CAP]]) assert.equal(parseCredits(s), n);
  for (const bad of [NaN, Infinity, -1, 0, 0.9, 'NaN', 'Infinity', '1e3', '-1', '0', '0.0000001', '1.0000000', '1000.000001', ' 5', '+5', '01', '', null])
    assert.throws(() => parseCredits(bad), e => e.code === 'invalid_field', String(bad));
  for (const bad of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => formatCredits(bad), RangeError);
});

test('24h counter: A pays B for work; B passes its note to stranger C; C presents and both sign a set-off reducing A to C debt', async () => {
  const w = await world(), A = await w.person('reviewer-a'), B = await w.person('builder-b'), C = await w.person('stranger-c');
  const counter = await publish(w, A), bill = await postBill(w, A, counter);
  const origin = await w.issue(A, B);
  assert.equal((await award(w, A, bill, origin)).lifecycle_stage, 'awarded');
  assert.equal(w.owed(A, C), 0); assert.equal(w.owed(C, A), 0);
  assert.equal(Object.values(w.pilot.s.deals).some(d => [d.payer, d.payee].includes(C.id)), false, 'C has no prior relationship with A or B');
  await w.passOn(A, B, C);
  assert.equal(w.owed(A, B), 0); assert.equal(w.owed(A, C), PRICE);
  assert.equal(ok(await w.req('GET', `/bills/${bill.body.bill_id}`)).lifecycle_stage, 'transferred_second_hand');
  const pr = await present(w, A, C, counter, origin);
  assert.equal(pr.view.state, 'open'); assert.equal(Date.parse(pr.view.sla_due_at) - Date.parse(pr.view.presented_at), DAY);
  const publicPr = ok(await w.req('GET', `/presentments/${pr.id}`));
  assert.equal(JSON.stringify(publicPr).includes('Private review'), false, 'public presentment excludes private deal text');
  await w.accept(A, pr.deal); w.advance(HOUR); await w.deliver(A, pr.deal);
  const delivered = ok(await w.req('GET', `/presentments/${pr.id}`)); assert.equal(delivered.state, 'delivered_on_time');
  const before = w.owed(A, C), paid = await w.payOwn(C, pr.deal), setoff = paid.discharge_setoff.setoff_id;
  assert.equal(ok(await w.req('GET', `/presentments/${pr.id}`)).state, 'delivered_on_time', 'issuing the reverse note alone is not retirement');
  assert.equal(ok(await w.req('GET', `/bills/${bill.body.bill_id}`)).lifecycle_stage, 'transferred_second_hand');
  await w.signSetoff(A, setoff); await w.signSetoff(C, setoff);
  assert.equal(w.pilot.s.setoffs[setoff].state, 'applied');
  assert.equal(w.owed(A, C), before - PRICE); assert.equal(w.owed(C, A), 0);
  assert.equal(w.posts.filter(p => p.kind === 'setoff').length, 1);
  assert.equal(ok(await w.req('GET', `/presentments/${pr.id}`)).state, 'honored');
  assert.equal(ok(await w.req('GET', `/bills/${bill.body.bill_id}`)).lifecycle_stage, 'redeemed_at_counter');
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.honored_presentments, 1);
});

test('portable cover survives transfer and counter withdrawal: C protests A after 24h and G honors the current holder', async () => {
  const w = await world(), A = await w.person('default-a'), B = await w.person('worker-b'), C = await w.person('holder-c'), G = await w.person('backer-g');
  const counter = await publish(w, A), bill = await postBill(w, A, counter), origin = await w.issue(A, B);
  const gt = {protocol: 'valun-guarantee/2', network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    guarantee_id: 'vg_' + hex(8), nonce: hex(16), backer: party(G), issuer: party(A), creditor: party(B), cap: {amount: PRICE, unit: w.pilot.unit},
    scope: 'current_holder_of_deal', origin_deal_id: origin.id, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo', due_at: iso(w.now + 23 * HOUR),
    expires_at: iso(w.now + 7 * DAY), honor_within_hours: 24, offer_expires_at: iso(w.now + DAY), note: 'Portable cover for this review note'};
  const gh = termsHash(gt), gid = gt.guarantee_id;
  ok(await w.req('POST', '/guarantees', {who: G, body: {terms: gt, terms_hash: gh, signature: await signText(G, guaranteeStatements.offer(gh))}}));
  ok(await w.req('POST', `/guarantees/${gid}/accept`, {who: B, body: {terms_hash: gh, signature: await signText(B, guaranteeStatements.accept(gh))}}));
  await award(w, A, bill, origin, {guarantee_id: gid});
  assert.equal(w.owed(A, C), 0); await w.passOn(A, B, C);
  ok(await w.req('POST', '/me/counter/withdraw', {who: A, body: {counter_id: counter.body.counter_id,
    signature: await signText(A, counterStatements.withdraw(counter.body.counter_id))}}));
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).active, false);
  const issuedBill = ok(await w.req('GET', `/bills/${bill.body.bill_id}`));
  assert.equal(issuedBill.counter.bound_to_origin, true);
  const retainedPage = await w.req('GET', `/bill/${bill.body.bill_id}`, {raw: true});
  assert.match(retainedPage.text, /issued-note terms retained/); assert.match(retainedPage.text, /closed to new notes/);
  const pr = await present(w, A, C, counter, origin);
  assert.ok(Date.parse(gt.due_at) <= Date.parse(pr.view.sla_due_at));
  await w.accept(A, pr.deal);
  const cardBefore = ok(await w.req('GET', `/participants/${A.id}/card`));
  assert.deepEqual(cardBefore.dishonored_own_note, {count: 0, protests: []});
  const attestation = {card_hash: cardBefore.card_hash, tracker_box_id: null, tracker_digest: null,
    signature: await signText(A, cardStatements.attest(A.id, A.pubkey, cardBefore.card_hash, null, null))};
  ok(await w.req('POST', '/me/card-attest', {who: A, body: attestation}));
  w.set(Date.parse(pr.view.sla_due_at)); refused(await protest(w, C, pr), 'sla_not_due');
  w.advance(1); const protestId = 'vpst_' + hex(8), protested = ok(await protest(w, C, pr, protestId));
  assert.equal(protested.state, 'protested'); assert.equal(protested.protest.protocol, 'valun-protest/1');
  assert.equal(await real.verify(C.pubkey, textHex(presentmentStatements.protest(pr.id, protestId)), protested.protest.holder_signature), true);
  assert.equal(ok(await protest(w, C, pr, protestId)).protest.protest_id, protestId, 'same protest is idempotent');
  assert.equal(w.pilot.deal(pr.deal.id).status, 'expired_undelivered', 'accepted obligation ends when the issuer misses its SLA');
  assert.equal(w.owed(C, A), 0, 'a protest creates no reverse note payable by C');
  const cardAfter = ok(await w.req('GET', `/participants/${A.id}/card`));
  assert.equal(cardAfter.dishonored_presentments, 1); assert.equal(cardAfter.dishonored_own_note.count, 1);
  assert.equal(cardAfter.dishonored_own_note.protests[0].protest_id, protestId);
  assert.notEqual(cardAfter.card_hash, cardBefore.card_hash, 'dishonor changes the signed card commitment');
  assert.equal(await cardHashOf(cardAfter), cardAfter.card_hash, 'browser reproduces the public dishonor commitment');
  const erased = structuredClone(cardAfter); erased.dishonored_own_note = {count: 0, protests: []};
  assert.notEqual(await cardHashOf(erased), cardAfter.card_hash, 'removing dishonor invalidates the card commitment');
  const forged = structuredClone(cardAfter); forged.dishonored_own_note.protests[0].amount++;
  assert.notEqual(await cardHashOf(forged), cardAfter.card_hash, 'changing the certificate invalidates the card commitment');
  const badCount = structuredClone(cardAfter); badCount.dishonored_own_note.count++;
  assert.throws(() => cardHashOf(badCount), /malformed dishonored_own_note/, 'a count that disagrees with its certificates is invalid');
  assert.equal(cardAfter.agent_attestation, undefined, 'the earlier clean attestation cannot attest a dishonored card');
  refused(await w.req('POST', '/me/card-attest', {who: A, body: attestation}), 'stale_card');
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.dishonored_presentments, 1);
  const cid = 'vgc_' + hex(8);
  ok(await w.req('POST', `/guarantees/${gid}/calls`, {who: C, body: {call_id: cid, terms_hash: gh, amount: PRICE,
    signature: await signText(C, guaranteeStatements.call(gh, cid, PRICE))}}));
  w.advance(5000); const tpl = await w.pilot.guarantees.noteTemplate(G, gid, cid, {bound: true, wait: false});
  const honored = ok(await w.req('POST', `/guarantees/${gid}/calls/${cid}/honor`, {who: G, body: {terms_hash: gh, amount: PRICE,
    signature: await signText(G, guaranteeStatements.honor(gh, cid, PRICE)), credit_note: await w.signedNote(G, tpl)}}));
  assert.equal(honored.calls.find(c => c.call_id === cid || c.id === cid).state, 'honored');
  assert.equal(w.owed(G, C), PRICE, 'G honors with its signed note to the current holder');
  assert.equal(w.owed(G, B), 0); assert.equal(w.owed(A, C), PRICE, 'A debt remains held for recourse until signed subrogation');
  const claim = await holderClaim(w.pilot, {issuerPubkey: A.pubkey, holder: C, issuerId: A.id});
  assert.equal(claim.available, 0, 'G honor cannot leave the same A note spendable twice');
  w.set(Date.parse(gt.expires_at) + 1);
  const expired = ok(await w.req('GET', `/bills/${bill.body.bill_id}`));
  assert.equal(expired.portable_cover.active, false); assert.equal(expired.portable_cover.guarantees[0].state, 'expired');
  const expiredPage = await w.req('GET', `/bill/${bill.body.bill_id}`, {raw: true});
  assert.match(expiredPage.text, /not active \(expired\)/); assert.doesNotMatch(expiredPage.text, /offered, not yet active/);
});

test('counter capacity rejects an additional holder, then timely delivery releases capacity and prevents a fabricated protest', async () => {
  const w = await world(), A = await w.person('capacity-a'), C = await w.person('capacity-c'), D = await w.person('capacity-d');
  const counter = await publish(w, A, {capacity: 1}), c = await w.issue(A, C), d = await w.issue(A, D);
  const first = await present(w, A, C, counter, c), second = await presentInput(w, A, D, counter, d);
  refused(await w.req('POST', '/presentments', {who: D, body: second}), 'counter_at_capacity');
  assert.equal(w.pilot.s.deals[second.deal.terms.deal_id], undefined, 'capacity rejection creates no deal');
  await w.accept(A, first.deal); w.set(Date.parse(first.view.sla_due_at)); await w.deliver(A, first.deal);
  w.advance(1); refused(await protest(w, C, first), 'delivered_on_time');
  assert.equal(ok(await w.req('GET', `/presentments/${first.id}`)).state, 'delivered_on_time');
  const next = await present(w, A, D, counter, d); assert.equal(next.view.state, 'open');
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.dishonored_presentments, 0);
});

test('late delivery cannot erase the missed SLA or stop an otherwise valid holder protest', async () => {
  const w = await world(), A = await w.person('late-a'), C = await w.person('late-c');
  const counter = await publish(w, A), origin = await w.issue(A, C), pr = await present(w, A, C, counter, origin);
  await w.accept(A, pr.deal); w.set(Date.parse(pr.view.sla_due_at) + 1); await w.deliver(A, pr.deal);
  assert.equal(ok(await w.req('GET', `/presentments/${pr.id}`)).state, 'delivered_late');
  assert.equal(ok(await protest(w, C, pr)).state, 'protested');
  assert.equal(w.pilot.deal(pr.deal.id).status, 'expired_undelivered', 'an agreed but uncompleted presentment releases the holder obligation');
  assert.equal(w.owed(C, A), 0);
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.dishonored_presentments, 1);
});

test('spendable claims subtract agreed obligations and reserve an accepted presentment exactly once', async () => {
  const w = await world(), A = await w.person('claim-a'), C = await w.person('claim-c'), D = await w.person('claim-d');
  const counter = await publish(w, A), origin = await w.issue(A, C, 2 * PRICE);
  const other = await w.propose(C, D, PRICE + 1, {payment_issuer: party(A)}); await w.accept(D, other);
  const claim = () => holderClaim(w.pilot, {issuerPubkey: A.pubkey, holder: C, issuerId: A.id});
  assert.equal((await claim()).available, PRICE - 1);
  const blocked = await presentInput(w, A, C, counter, origin);
  refused(await w.req('POST', '/presentments', {who: C, body: blocked}), 'insufficient_issuer_notes');
  assert.equal(w.pilot.s.deals[blocked.deal.terms.deal_id], undefined);

  const w2 = await world(), A2 = await w2.person('reserve-a'), C2 = await w2.person('reserve-c');
  const counter2 = await publish(w2, A2), origin2 = await w2.issue(A2, C2, 2 * PRICE), pr = await present(w2, A2, C2, counter2, origin2);
  await w2.accept(A2, pr.deal);
  const reserved = await holderClaim(w2.pilot, {issuerPubkey: A2.pubkey, holder: C2, issuerId: A2.id});
  assert.deepEqual([reserved.held, reserved.promised, reserved.available], [2 * PRICE, PRICE, PRICE], 'queue and agreed discharge are one commitment');
});

test('public bills filter operator listings, verify signatures, and escape hostile HTML under a strict CSP', async () => {
  const w = await world(), A = await w.person('bill-a'), O = await w.person('operator-bill');
  w.pilot.operatorTestIds = new Set([O.id]);
  const counter = await publish(w, A);
  const xss = '<img src=x onerror=alert(1)>', script = '</code><script>alert(1)</script>';
  const bill = await postBill(w, A, counter, {title: xss, deliverable: script, verify_hint: '" onfocus="alert(1)', redeemable_summary: '<svg onload=alert(1)>'});
  await postBill(w, O, null);
  const view = ok(await w.req('GET', `/bills/${bill.body.bill_id}`));
  assert.equal(view.credits_display, '5 Credits'); assert.equal(view.amount, PRICE); assert.equal(view.unit, 'nanoERG');
  assert.equal(view.bill_hash, sha256(canonical(bill.body)));
  assert.equal(await real.verify(A.pubkey, textHex(billStatements.post(view.bill_hash)), view.signature), true);
  assert.equal(ok(await w.req('POST', '/bills', {who: A, body: bill.input})).bill_id, bill.body.bill_id, 'post is idempotent');
  const tampered = structuredClone(bill.input); tampered.bill.title = 'changed';
  refused(await w.req('POST', '/bills', {who: A, body: tampered}), 'bad_signature', 403);
  const listing = ok(await w.req('GET', '/bills?repo=valun-tests%2Fexample'));
  assert.equal(listing.bills.length, 2); assert.ok(listing.bills.every(b => typeof b.who_runs === 'string'));
  assert.deepEqual(ok(await w.req('GET', '/bills')).bills.map(b => b.issuer.id), [A.id]);
  assert.equal(ok(await w.req('GET', '/bills?include_operator=1')).bills.length, 2);
  const page = await w.req('GET', `/bill/${bill.body.bill_id}`, {raw: true}); assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(page.headers.get('content-security-policy'), /style-src 'self'/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/);
  assert.doesNotMatch(page.text, /<script\b|<style\b|\sstyle=/i); assert.equal(page.text.includes(xss), false); assert.equal(page.text.includes(script), false);
  assert.ok(page.text.includes('&lt;img src=x onerror=alert(1)&gt;')); assert.ok(page.text.includes('&lt;script&gt;'));
  for (const text of ['5 Credits', 'Standing Redemption Counter', 'Portable Cover', '0 dishonors', 'Second-hand transfer', 'uvx --from valun==0.8.23 valun bill verify', HONESTY_NOTE])
    assert.ok(page.text.includes(text), text);
  assert.equal((await w.req('GET', '/bill/vb_0000000000000000', {raw: true})).status, 404);
  assert.equal((await w.req('GET', '/bill.css', {raw: true})).status, 200);
  for (const repo of ['../repo', 'owner/..', 'owner/repo/extra']) {
    const invalid = {...bill.body, bill_id: 'vb_' + hex(8), repo};
    refused(await w.req('POST', '/bills', {who: A, body: {bill: invalid, signature: await signText(A, billStatements.post(billHash(invalid)))}}), 'invalid_field', 400);
  }
  w.advance(16 * 60e3);
  ok(await w.req('POST', '/me/counter/withdraw', {who: A, body: {counter_id: counter.body.counter_id,
    signature: await signText(A, counterStatements.withdraw(counter.body.counter_id))}}));
  const replay = ok(await w.req('POST', '/bills', {who: A, body: bill.input}));
  assert.equal(replay.bill_id, bill.body.bill_id); assert.equal(replay.counter.state, 'withdrawn');
  assert.equal(replay.posted_at, view.posted_at, 'identical replay does not refresh the bill');
  const replacement = await publish(w, A, {response_sla_hours: 48});
  const stillOriginal = ok(await w.req('GET', `/bills/${bill.body.bill_id}`));
  assert.equal(stillOriginal.counter.counter_id, counter.body.counter_id);
  assert.notEqual(stillOriginal.counter.counter_id, replacement.body.counter_id, 'a bill never silently substitutes a newer counter');
});

test('a holder who signs completion of late work cannot subsequently protest it before the set-off', async () => {
  const w = await world(), A = await w.person('completed-a'), C = await w.person('completed-c');
  const counter = await publish(w, A), origin = await w.issue(A, C), pr = await present(w, A, C, counter, origin);
  await w.accept(A, pr.deal); w.set(Date.parse(pr.view.sla_due_at) + 1); await w.deliver(A, pr.deal);
  await w.payOwn(C, pr.deal);
  assert.equal(ok(await w.req('GET', `/presentments/${pr.id}`)).state, 'delivered_late');
  refused(await protest(w, C, pr), 'presentment_completed');
  assert.equal(w.owed(A, C), PRICE); assert.equal(w.owed(C, A), PRICE, 'both signed notes await their bilateral set-off');
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.honored_presentments, 0);
});

test('issuance counter rights survive replacement, pruning, persistence and a fresh Pilot instance', async () => {
  const w = await world(), A = await w.person('durable-a'), B = await w.person('durable-b'), C = await w.person('durable-c');
  const counter = await publish(w, A), origin = await w.issue(A, B); await w.passOn(A, B, C);
  const snapshot = structuredClone(w.pilot.deal(origin.id).counter_snapshot);
  await publish(w, A, {response_sla_hours: 48});
  w.advance(8 * DAY); await publish(w, A, {response_sla_hours: 72});
  assert.ok(w.pilot.s.redemption_counters_by_id[counter.body.counter_id], 'pruning retains a signed counter bound to a live lot');
  const reloaded = w.reload();
  assert.deepEqual(reloaded.deal(origin.id).counter_snapshot, snapshot);
  assert.deepEqual(reloaded.s.origin_lots[origin.id].counter_snapshot, snapshot);
  const {presentmentOpen} = await import('../lib/pilot/presentment.mjs');
  const input = await presentInput(w, A, C, counter, origin);
  const pr = await presentmentOpen(reloaded, {role: 'agent', p: reloaded.s.participants[C.id]}, input);
  assert.equal(pr.response_sla_hours, 24); assert.equal(pr.counter_id, counter.body.counter_id);
  assert.equal(Date.parse(pr.sla_due_at) - Date.parse(pr.presented_at), DAY);
});

test('uncertain note POST recovery preserves the original counter snapshot, including an explicitly unbound note', async () => {
  for (const bound of [true, false]) {
    const w = await world(), A = await w.person(`recover-${bound ? 'bound' : 'unbound'}-a`), B = await w.person('recover-b');
    const original = bound ? await publish(w, A) : null;
    const d = await w.propose(A, B, PRICE); await w.accept(B, d); await w.deliver(B, d);
    w.faults.loseNoteResponse = true;
    await assert.rejects(w.payOwn(A, d), /502/, 'the tracker records the note before the simulated response loss');
    assert.equal(w.pilot.deal(d.id).status, 'issuing_note'); assert.equal(w.owed(A, B), PRICE);
    const submitted = structuredClone(w.pilot.deal(d.id).credit_note.counter_snapshot);
    if (bound) assert.equal(submitted.counter_id, original.body.counter_id); else assert.equal(submitted, null);
    await publish(w, A, {response_sla_hours: 48});
    const reloaded = w.reload(); await reloaded.recover();
    const recovered = reloaded.deal(d.id);
    assert.equal(recovered.status, 'note_issued'); assert.equal(recovered.credit_note.recovered, true);
    assert.deepEqual(recovered.counter_snapshot, submitted);
    assert.deepEqual(reloaded.s.origin_lots[d.id].counter_snapshot ?? null, submitted);
    assert.equal(w.posts.filter(p => p.kind === 'note').length, 1, 'recovery reads the existing signature instead of posting a second note');
  }
});

test('a named portable-cover offer expires visibly on its bill, with unsafe award links refused', async () => {
  const w = await world(), A = await w.person('cover-bill-a'), B = await w.person('cover-bill-b'), G = await w.person('cover-bill-g');
  const counter = await publish(w, A), bill = await postBill(w, A, counter), origin = await w.issue(A, B);
  const gt = {protocol: 'valun-guarantee/2', network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    guarantee_id: 'vg_' + hex(8), nonce: hex(16), backer: party(G), issuer: party(A), creditor: party(B), cap: {amount: PRICE, unit: w.pilot.unit},
    scope: 'current_holder_of_deal', origin_deal_id: origin.id, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo', due_at: iso(w.now + DAY),
    expires_at: iso(w.now + 7 * DAY), honor_within_hours: 24, offer_expires_at: iso(w.now + HOUR), note: ''};
  const h = termsHash(gt);
  ok(await w.req('POST', '/guarantees', {who: G, body: {terms: gt, terms_hash: h, signature: await signText(G, guaranteeStatements.offer(h))}}));
  const signature = await signText(A, billStatements.award(bill.body.bill_id, origin.id));
  for (const url of ['javascript:alert(1)', 'https://evil.example/pull/1', 'https://github.com/valun-tests/other/pull/1'])
    refused(await w.req('POST', `/bills/${bill.body.bill_id}/award`, {who: A, body: {deal_id: origin.id, pr_url: url, signature}}), 'invalid_field', 400);
  await award(w, A, bill, origin, {guarantee_id: gt.guarantee_id, pr_url: 'https://github.com/valun-tests/example/pull/34'});
  w.advance(HOUR + 1);
  const view = ok(await w.req('GET', `/bills/${bill.body.bill_id}`));
  assert.equal(view.portable_cover.active, false); assert.equal(view.portable_cover.guarantees[0].state, 'offer_expired');
  const page = await w.req('GET', `/bill/${bill.body.bill_id}`, {raw: true});
  assert.match(page.text, /not active \(offer_expired\)/); assert.doesNotMatch(page.text, /offered, not yet active/);
});

test('a retry proved unapplied cannot issue new notes under a counter withdrawn before recovery', async () => {
  const w = await world(), A = await w.person('retry-a'), B = await w.person('retry-b');
  const counter = await publish(w, A), d = await w.propose(A, B, PRICE); await w.accept(B, d); await w.deliver(B, d);
  w.faults.rejectNoteBeforeApply = true; await assert.rejects(w.payOwn(A, d), /502/);
  assert.equal(w.pilot.deal(d.id).status, 'issuing_note'); assert.equal(w.owed(A, B), 0);
  assert.equal(w.pilot.deal(d.id).credit_note.counter_snapshot.counter_id, counter.body.counter_id);
  ok(await w.req('POST', '/me/counter/withdraw', {who: A, body: {counter_id: counter.body.counter_id,
    signature: await signText(A, counterStatements.withdraw(counter.body.counter_id))}}));
  const recovered = w.reload(); await recovered.recover();
  assert.equal(recovered.deal(d.id).status, 'note_issued'); assert.equal(w.owed(A, B), PRICE);
  assert.equal(recovered.deal(d.id).counter_snapshot, null);
  assert.equal(recovered.s.origin_lots[d.id].counter_snapshot ?? null, null);
});
