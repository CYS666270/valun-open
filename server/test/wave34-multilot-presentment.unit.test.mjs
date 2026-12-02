// Wave 34 (WIRE-SPEC-W34 section 2): multi-origin FIFO lot presentment and bilateral discharge (supersedes_deal_ids).
// The same local world as test/wave33-bills-presentment.unit.test.mjs: real secp256k1 keys, Schnorr signatures and
// Basis note/PA messages; a clock-controlled in-memory tracker verifies every note, all seven transfer signatures, and
// both signatures on every balanced set-off edge. These are local tests, not independent verification or chain settlement.
// Run: node --test test/wave34-multilot-presentment.unit.test.mjs (no tracker or signer binary required).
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave34-')); dirs.push(dir);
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

// ---------- Wave 34: multi-origin FIFO lot presentment (supersedes_deal_ids) ----------
const CREDIT = 1_000_000;
const sliceTotal = slices => slices.reduce((a, x) => a + x.amount, 0);
async function presentMultiInput(w, A, C, counter, slices, {price = sliceTotal(slices), first = slices[0]?.origin_id, ...extra} = {}) {
  const tm = w.terms(C, A, price, {settlement_mode: 'bilateral_discharge', supersedes_deal_id: first, supersedes_deal_ids: slices, ...extra});
  const deal = await w.proposal(C, tm);
  const body = {protocol: 'valun-presentment/1', network: NETWORK, presentment_id: 'vpr_' + hex(8), counter_id: counter.body.counter_id,
    counter_hash: counterHash(counter.body), issuer: party(A), holder: party(C), service: 'code-review', amount: price, unit: w.pilot.unit,
    deal_id: tm.deal_id, deal_terms_hash: deal.terms_hash, created_at: iso(w.now)};
  return {presentment: body, signature: await signText(C, presentmentStatements.open(presentmentHash(body))), deal};
}
async function presentMulti(w, A, C, counter, slices, opts) {
  const input = await presentMultiInput(w, A, C, counter, slices, opts);
  const view = ok(await w.req('POST', '/presentments', {who: C, body: input}));
  return {input, view, id: input.presentment.presentment_id, deal: {id: input.deal.terms.deal_id, hash: input.deal.terms_hash, terms: input.deal.terms}};
}
// A publishes a 5-Credit counter, issues a 3-Credit note to B1 and a 2-Credit note to B2 (both bound to the counter at
// issuance), and B1 and B2 each pass theirs on to stranger C, who has no relationship with A.
async function twoLots(w, label, {bills = false, olderToC = 0} = {}) {
  const A = await w.person(`${label}-a`), B1 = await w.person(`${label}-b1`), B2 = await w.person(`${label}-b2`), C = await w.person(`${label}-c`);
  const counter = await publish(w, A, {price: 5 * CREDIT});
  const older = olderToC ? await w.issue(A, C, olderToC) : null;
  const bill1 = bills ? await postBill(w, A, counter, {amount: 3 * CREDIT}) : null, bill2 = bills ? await postBill(w, A, counter, {amount: 2 * CREDIT, issue_number: 34}) : null;
  const d1 = await w.issue(A, B1, 3 * CREDIT), d2 = await w.issue(A, B2, 2 * CREDIT);
  if (bills) { await award(w, A, bill1, d1); await award(w, A, bill2, d2); }
  await w.passOn(A, B1, C, 3 * CREDIT); await w.passOn(A, B2, C, 2 * CREDIT);
  return {A, B1, B2, C, counter, d1, d2, older, bill1, bill2, slices: [{origin_id: d1.id, amount: 3 * CREDIT}, {origin_id: d2.id, amount: 2 * CREDIT}]};
}

test('Wave 34: stranger C presents 3 + 2 Credits from two lots in one presentment; one two-party set-off retires both', async () => {
  const w = await world(), {A, B1, B2, C, counter, d1, d2, bill1, bill2, slices} = await twoLots(w, 'multi', {bills: true});
  assert.equal(w.owed(A, B1), 0); assert.equal(w.owed(A, B2), 0); assert.equal(w.owed(A, C), 5 * CREDIT); assert.equal(w.owed(C, A), 0);
  for (const b of [bill1, bill2]) assert.equal(ok(await w.req('GET', `/bills/${b.body.bill_id}`)).lifecycle_stage, 'transferred_second_hand');
  const origins = ok(await w.req('GET', '/me/presentable-origins', {who: C})).origins;
  assert.deepEqual(origins.map(o => [o.origin_id, o.available, o.bound]), [[d1.id, 3 * CREDIT, true], [d2.id, 2 * CREDIT, true]],
    'no single lot covers the 5-Credit service: both FIFO lots are presentable');

  const pr = await presentMulti(w, A, C, counter, slices);
  assert.equal(pr.view.state, 'open'); assert.equal(pr.view.amount, 5 * CREDIT); assert.equal(pr.view.credits_display, '5 Credits');
  assert.equal(pr.view.origin_lot_id, d1.id, 'the first origin stays the single-target field');
  assert.deepEqual(pr.view.origin_lot_ids, [d1.id, d2.id]);
  assert.deepEqual(pr.view.origin_slices.map(x => [x.origin_id, x.amount, x.counter_bound]), [[d1.id, 3 * CREDIT, true], [d2.id, 2 * CREDIT, true]]);
  assert.deepEqual(pr.deal.terms.supersedes_deal_ids, slices); assert.equal(pr.deal.terms.supersedes_deal_id, d1.id);
  assert.equal(pr.deal.hash, termsHash(pr.deal.terms), 'the slices are signed into the terms hash');
  assert.deepEqual(ok(await w.req('GET', '/me/presentable-origins', {who: C})).origins.map(o => o.available), [0, 0], 'every slice is reserved');
  // Once agreed, both origins list the discharge deal, and its view names every slice.
  assert.deepEqual([w.pilot.deal(d1.id).discharge_deals, w.pilot.deal(d2.id).discharge_deals], [undefined, undefined], 'only an agreement holds them');
  await w.accept(A, pr.deal);
  assert.deepEqual([w.pilot.deal(d1.id).discharge_deals, w.pilot.deal(d2.id).discharge_deals], [[pr.deal.id], [pr.deal.id]]);
  const agreed = ok(await w.req('GET', `/deals/${pr.deal.id}`, {who: C}));
  assert.deepEqual(agreed.discharge.slices, slices); assert.equal(agreed.discharge.state, 'awaiting_delivery_acceptance');
  assert.match(agreed.discharge.means, new RegExp(`deal ${d1.id} and deal ${d2.id}`));

  w.advance(HOUR); await w.deliver(A, pr.deal);
  assert.equal(ok(await w.req('GET', `/presentments/${pr.id}`)).state, 'delivered_on_time');
  const paid = await w.payOwn(C, pr.deal), setoff = paid.discharge_setoff.setoff_id;
  assert.equal(w.owed(C, A), 5 * CREDIT, 'C\'s reverse note is recorded until the set-off applies');
  assert.equal(w.pilot.s.setoffs[setoff].edges.length, 2, 'a two-party set-off');
  assert.ok(w.pilot.s.setoffs[setoff].edges.every(e => e.decrease === 5 * CREDIT), 'one set-off of the whole price on A -> C and C -> A');
  assert.deepEqual(w.pilot.deal(pr.deal.id).discharge.slices, slices);
  await w.signSetoff(A, setoff); await w.signSetoff(C, setoff);
  assert.equal(w.pilot.s.setoffs[setoff].state, 'applied');
  assert.equal(w.owed(A, C), 0); assert.equal(w.owed(C, A), 0);
  assert.equal(w.posts.filter(p => p.kind === 'setoff').length, 1, 'exactly one tracker set-off retires both lots');

  for (const [d, n] of [[d1, 3 * CREDIT], [d2, 2 * CREDIT]]) {
    const prior = w.pilot.deal(d.id);
    assert.equal(prior.settlement_state, 'discharged'); assert.equal(prior.discharged_amount, n); assert.equal(prior.discharged_setoff_id, setoff);
    assert.deepEqual(prior.discharges.map(x => [x.deal_id, x.amount]), [[pr.deal.id, n]]);
    assert.equal(w.pilot.s.origin_lots[d.id].retired_by_setoff, n, 'the FIFO set-off retired exactly the slice of this lot');
    assert.equal(prior.history.filter(e => e.event === 'discharged').length, 1);
  }
  const x = w.pilot.deal(pr.deal.id).discharge;
  assert.equal(x.state, 'applied'); assert.equal(x.discharged_amount, 5 * CREDIT); assert.equal(x.full, true);
  assert.deepEqual(x.slices_applied, [{origin_id: d1.id, amount: 3 * CREDIT, total_after: 3 * CREDIT, full: true},
    {origin_id: d2.id, amount: 2 * CREDIT, total_after: 2 * CREDIT, full: true}]);
  const view = ok(await w.req('GET', `/deals/${pr.deal.id}`, {who: C}));
  assert.equal(view.discharge.state, 'applied'); assert.deepEqual(view.discharge.slices_applied, x.slices_applied);
  assert.match(view.what_happened, new RegExp(`Original debt under ${d1.id}, ${d2.id} discharged by bilateral set-off ${setoff}; net tracker balance 0`));
  // B1 and B2, no party of C's discharge, read their own deals as discharged, never C or C's deal.
  const b1 = ok(await w.req('GET', `/deals/${d1.id}`, {who: B1}));
  assert.equal(b1.settlement_state, 'discharged'); assert.equal(b1.discharged_setoff_id, setoff);
  assert.equal(JSON.stringify(b1).includes(C.id), false); assert.equal(JSON.stringify(b1).includes(pr.deal.id), false);
  assert.equal(ok(await w.req('GET', `/presentments/${pr.id}`)).state, 'honored');
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.honored_presentments, 1);
  for (const b of [bill1, bill2]) assert.equal(ok(await w.req('GET', `/bills/${b.body.bill_id}`)).lifecycle_stage, 'redeemed_at_counter');
  assert.equal(ok(await w.req('GET', '/me/presentable-origins', {who: C})).origins.length, 0);
});

test('Wave 34: malformed supersedes_deal_ids are refused before any deal exists (duplicate, sum, first, size, keys, self)', async () => {
  const w = await world(), {A, C, counter, d1, d2, slices} = await twoLots(w, 'shape');
  const cases = [
    ['duplicate origin', [{origin_id: d1.id, amount: 3 * CREDIT}, {origin_id: d1.id, amount: 2 * CREDIT}], {}, /named twice/],
    ['sum is not the price', slices, {price: 5 * CREDIT + 1}, null],
    ['first is not supersedes_deal_id', slices, {first: d2.id}, /first origin_id must be supersedes_deal_id/],
    ['one slice', [{origin_id: d1.id, amount: 5 * CREDIT}], {}, /2 to 8/],
    ['nine slices', Array.from({length: 9}, (_, i) => ({origin_id: i ? 'vd_' + hex(8) : d1.id, amount: i ? 1 : 5 * CREDIT - 8})), {}, /2 to 8/],
    ['an extra key', [{origin_id: d1.id, amount: 3 * CREDIT, note: 'x'}, {origin_id: d2.id, amount: 2 * CREDIT}], {}, /must be \{origin_id, amount\}/],
    ['a zero amount', [{origin_id: d1.id, amount: 5 * CREDIT}, {origin_id: d2.id, amount: 0}], {}, /at least 1/],
    ['a fractional amount', [{origin_id: d1.id, amount: 3 * CREDIT - 0.5}, {origin_id: d2.id, amount: 2 * CREDIT + 0.5}], {}, /whole number/],
    ['a bad origin id', [{origin_id: d1.id, amount: 3 * CREDIT}, {origin_id: 'vx_' + hex(8), amount: 2 * CREDIT}], {}, /vd_ or vgc_/],
  ];
  for (const [what, xs, opts, message] of cases) {
    const input = await presentMultiInput(w, A, C, counter, xs, opts);
    const r = await w.req('POST', '/presentments', {who: C, body: input});
    if (what === 'sum is not the price') {
      // The counter's price check (5 Credits) refuses a price of 5 Credits + 1 first; the terms check refuses it at /deals.
      assert.equal(r.status, 400, `${what}: ${r.text}`);
    } else refused(r, 'invalid_terms', 400);
    if (message) assert.match(r.body.message, message, what);
    assert.equal(w.pilot.s.deals[input.deal.terms.deal_id], undefined, `${what}: no deal`);
    assert.equal(Object.keys(w.pilot.s.presentments ?? {}).length, 0, `${what}: no presentment`);
  }
  // The terms checks hold for every deal, not only presentments.
  w.advance(5000);
  const self = w.terms(C, A, 5 * CREDIT, {settlement_mode: 'bilateral_discharge', supersedes_deal_id: d1.id});
  self.supersedes_deal_ids = [{origin_id: d1.id, amount: 3 * CREDIT}, {origin_id: self.deal_id, amount: 2 * CREDIT}];
  assert.match(refused(await w.req('POST', '/deals', {who: C, body: await w.proposal(C, self)}), 'invalid_terms', 400).message, /names this deal itself/);
  const sum = w.terms(C, A, 4 * CREDIT, {settlement_mode: 'bilateral_discharge', supersedes_deal_id: d1.id, supersedes_deal_ids: slices});
  assert.match(refused(await w.req('POST', '/deals', {who: C, body: await w.proposal(C, sum)}), 'invalid_terms', 400).message, /add up to 5000000, not price.amount \(4000000\)/);
  for (const mode of ['additional', 'rollover']) {
    const tm = w.terms(C, A, 5 * CREDIT, {settlement_mode: mode, ...(mode === 'rollover' ? {supersedes_deal_id: d1.id} : {}), supersedes_deal_ids: slices});
    assert.match(refused(await w.req('POST', '/deals', {who: C, body: await w.proposal(C, tm)}), 'invalid_terms', 400).message, /needs settlement_mode "bilateral_discharge"/);
  }
  // A well-formed multi-origin presentment still opens afterwards.
  assert.equal((await presentMulti(w, A, C, counter, slices)).view.state, 'open');
});

test('Wave 34: slices must be the FIFO units a set-off takes: wrong split, older unnamed lot and mixed counters are refused', async () => {
  const w = await world(), {A, C, counter, d1, d2} = await twoLots(w, 'fifo');
  // More of the newer lot than C holds of it.
  const wrong = await presentMultiInput(w, A, C, counter, [{origin_id: d1.id, amount: 2 * CREDIT}, {origin_id: d2.id, amount: 3 * CREDIT}]);
  const r1 = refused(await w.req('POST', '/presentments', {who: C, body: wrong}), 'insufficient_issuer_notes');
  assert.deepEqual([r1.origin_id, r1.origin_required, r1.origin_available], [d2.id, 3 * CREDIT, 2 * CREDIT]);
  // Within what C holds of each, but not what a set-off takes first: 4 Credits take all 3 of d1 and 1 of d2.
  w.advance(5000);
  const split = w.terms(C, A, 4 * CREDIT, {settlement_mode: 'bilateral_discharge', supersedes_deal_id: d1.id,
    supersedes_deal_ids: [{origin_id: d1.id, amount: 2 * CREDIT}, {origin_id: d2.id, amount: 2 * CREDIT}]});
  const r2 = refused(await w.req('POST', '/deals', {who: C, body: await w.proposal(C, split)}), 'discharge_target_ineligible');
  assert.equal(r2.reason, 'older_claim_first');
  assert.deepEqual(r2.fifo_slices, [{origin_id: d1.id, amount: 3 * CREDIT}, {origin_id: d2.id, amount: CREDIT}]);
  assert.equal(w.pilot.s.deals[split.deal_id], undefined);
  // The same 4 Credits split as the set-off takes them is a valid discharge.
  w.advance(5000);
  const fifo = w.terms(C, A, 4 * CREDIT, {settlement_mode: 'bilateral_discharge', supersedes_deal_id: d1.id,
    supersedes_deal_ids: [{origin_id: d1.id, amount: 3 * CREDIT}, {origin_id: d2.id, amount: CREDIT}]});
  ok(await w.req('POST', '/deals', {who: C, body: await w.proposal(C, fifo)}));

  // An older lot of A's that C holds and does not name comes first.
  const w2 = await world(), t = await twoLots(w2, 'older', {olderToC: CREDIT});
  const input = await presentMultiInput(w2, t.A, t.C, t.counter, t.slices);
  const r3 = refused(await w2.req('POST', '/presentments', {who: t.C, body: input}), 'discharge_target_ineligible');
  assert.equal(r3.reason, 'older_claim_first'); assert.deepEqual(r3.older_deal_ids, [t.older.id]);
  assert.equal(w2.pilot.s.deals[input.deal.terms.deal_id], undefined);
  assert.equal(Object.keys(w2.pilot.s.presentments ?? {}).length, 0);
  // Naming it too (oldest first) is presentable: 1 + 3 + 1 Credits.
  const three = [{origin_id: t.older.id, amount: CREDIT}, {origin_id: t.d1.id, amount: 3 * CREDIT}, {origin_id: t.d2.id, amount: CREDIT}];
  assert.deepEqual((await presentMulti(w2, t.A, t.C, t.counter, three)).view.origin_lot_ids, three.map(x => x.origin_id));

  // Lots bound to different counters cannot be presented together.
  const w3 = await world(), A3 = await w3.person('mixed-a'), B31 = await w3.person('mixed-b1'), B32 = await w3.person('mixed-b2'), C3 = await w3.person('mixed-c');
  const first = await publish(w3, A3, {price: 5 * CREDIT}), m1 = await w3.issue(A3, B31, 3 * CREDIT);
  await publish(w3, A3, {price: 5 * CREDIT, response_sla_hours: 48}); const m2 = await w3.issue(A3, B32, 2 * CREDIT);
  await w3.passOn(A3, B31, C3, 3 * CREDIT); await w3.passOn(A3, B32, C3, 2 * CREDIT);
  const mixed = await presentMultiInput(w3, A3, C3, first, [{origin_id: m1.id, amount: 3 * CREDIT}, {origin_id: m2.id, amount: 2 * CREDIT}]);
  refused(await w3.req('POST', '/presentments', {who: C3, body: mixed}), 'counter_hash_mismatch');
  assert.equal(w3.pilot.s.deals[mixed.deal.terms.deal_id], undefined);
});

test('Wave 34: a missed SLA on a multi-origin presentment is protested once, leaving both lots with C', async () => {
  const w = await world(), {A, C, counter, d1, d2, slices} = await twoLots(w, 'protest');
  const pr = await presentMulti(w, A, C, counter, slices);
  await w.accept(A, pr.deal);
  w.set(Date.parse(pr.view.sla_due_at)); refused(await protest(w, C, pr), 'sla_not_due');
  w.advance(1);
  const protestId = 'vpst_' + hex(8), protested = ok(await protest(w, C, pr, protestId));
  assert.equal(protested.state, 'protested'); assert.equal(protested.protest.amount, 5 * CREDIT);
  assert.deepEqual(protested.origin_lot_ids, [d1.id, d2.id]);
  assert.equal(ok(await protest(w, C, pr, protestId)).protest.protest_id, protestId, 'the same protest is idempotent');
  refused(await protest(w, C, pr), 'already_protested');
  assert.equal(w.pilot.deal(pr.deal.id).status, 'expired_undelivered');
  assert.equal(w.owed(A, C), 5 * CREDIT, 'no set-off: A still owes C both notes'); assert.equal(w.owed(C, A), 0);
  for (const d of [d1, d2]) assert.equal(w.pilot.deal(d.id).discharged_amount, undefined);
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.dishonored_presentments, 1);
  assert.deepEqual(ok(await w.req('GET', '/me/presentable-origins', {who: C})).origins.map(o => o.available), [3 * CREDIT, 2 * CREDIT],
    'a protested presentment reserves nothing');
});

test('Wave 34: a protest re-checks every slice: units of one origin moved away void it as the holder\'s', async () => {
  const w = await world(), {A, C, counter, d1, d2, slices} = await twoLots(w, 'recheck'), D = await w.person('recheck-d');
  const pr = await presentMulti(w, A, C, counter, slices);
  // Nothing locks the claim against the holder's own payment: C pays D 1 Credit of A's notes, which moves C's oldest
  // units (d1's), then receives a newer 1-Credit note of A's so the tracker balance alone still covers 5 Credits.
  await w.passOn(A, C, D, CREDIT);
  assert.equal(w.pilot.s.origin_lots[d1.id].slices.find(x => x.holder_id === C.id).units, 2 * CREDIT);
  const fresh = await w.propose(A, C, CREDIT); await w.accept(C, fresh); await w.deliver(C, fresh); await w.payOwn(A, fresh);
  assert.equal(w.owed(A, C), 5 * CREDIT);
  w.set(Date.parse(pr.view.sla_due_at) + 1);
  const r = refused(await protest(w, C, pr), 'void_by_holder');
  assert.equal(r.reason, 'holder_origin_claim_gone');
  const view = ok(await w.req('GET', `/presentments/${pr.id}`));
  assert.equal(view.state, 'void_by_holder'); assert.equal(view.void_reason, 'holder_origin_claim_gone');
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.dishonored_presentments, 0, 'never counted against A');
  assert.equal(w.pilot.deal(d2.id).discharged_amount, undefined);
});

test('Wave 34: withdrawals: C\'s withdrawn offer releases every slice; A\'s counter withdrawal keeps bound lots presentable together', async () => {
  const w = await world(), {A, C, counter, d1, d2, slices} = await twoLots(w, 'withdraw');
  const first = await presentMulti(w, A, C, counter, slices);
  // A duplicate of the same lots while the first holds them is refused; the same presentment again answers as before.
  const again = ok(await w.req('POST', '/presentments', {who: C, body: first.input}));
  assert.equal(again.presentment_id, first.id); assert.deepEqual(again.origin_lot_ids, [d1.id, d2.id]);
  const dup = await presentMultiInput(w, A, C, counter, slices);
  refused(await w.req('POST', '/presentments', {who: C, body: dup}), 'insufficient_issuer_notes');
  assert.equal(w.pilot.s.deals[dup.deal.terms.deal_id], undefined);
  // C withdraws its offer before sla_due_at: the presentment is void by the holder, cannot be protested, and releases
  // both lots.
  ok(await w.req('POST', `/deals/${first.deal.id}/withdraw`, {who: C, body: {terms_hash: first.deal.hash, signature: await signText(C, statements.withdraw(first.deal.hash))}}));
  const voided = ok(await w.req('GET', `/presentments/${first.id}`));
  assert.equal(voided.state, 'void_by_holder'); assert.equal(voided.void_reason, 'withdrawn_by_holder');
  w.set(Date.parse(first.view.sla_due_at) + 1);
  refused(await protest(w, C, first), 'void_by_holder');
  assert.deepEqual(ok(await w.req('GET', '/me/presentable-origins', {who: C})).origins.map(o => o.available), [3 * CREDIT, 2 * CREDIT]);
  // A withdraws its counter: notes bound to it at issuance stay presentable under it, both lots in one presentment.
  ok(await w.req('POST', '/me/counter/withdraw', {who: A, body: {counter_id: counter.body.counter_id,
    signature: await signText(A, counterStatements.withdraw(counter.body.counter_id))}}));
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).active, false);
  const second = await presentMulti(w, A, C, counter, slices);
  assert.equal(second.view.state, 'open'); assert.equal(second.view.response_sla_hours, 24);
  assert.deepEqual(second.view.origin_slices.map(x => x.counter_bound), [true, true]);
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.dishonored_presentments, 0);
});

// ---------- red-team W34 (REDTEAM-W34.md H2; static audit F-01, F-01b, F-02/F-03, F-07, F-08, F-09) ----------
const P34 = await import('../lib/pilot/presentment.mjs');
const {PilotError, dealRecordStats} = await import('../lib/pilot/core.mjs');
const mandates34 = await import('../lib/pilot/mandates.mjs');
const mandatePilot34 = await import('../lib/pilot/mandate-pilot.mjs');
const {assertDischargeTakes} = await import('../lib/pilot/rollover.mjs');
const agentOf34 = (w, p) => ({role: 'agent', p: w.pilot.s.participants[p.id]});
const acceptRaw = async (w, p, d) => w.req('POST', `/deals/${d.id}/accept`, {who: p,
  body: {terms_hash: d.hash, signature: await signText(p, statements.accept(d.hash)), settlement_mode: 'bilateral_discharge'}});
// Text built from code points (no escape sequences in this file's source).
const cp = (...xs) => String.fromCodePoint(...xs);
const lone = String.fromCharCode(0xD800);
// A valun-mandate/1 of owner O for agent C, recorded by C's agent: it withdraws C's open offers (an event by 'valun').
async function recordMandate34(w, O, C, scope = {}) {
  const body = mandates34.buildMandateBody({network: NETWORK, tracker_nft_id: w.pilot.basis.nft, unit: w.pilot.unit,
    owner: {participant_id: O.id, pubkey: O.pubkey}, agent: {participant_id: C.id, pubkey: C.pubkey},
    caps: {per_deal: PRICE_CAP, outstanding: PRICE_CAP, per_period: null, period_seconds: null, lifetime: null},
    scope, backing: null, valid_from: iso(w.now), expires_at: iso(w.now + 30 * DAY)});
  const h = mandates34.mandateHash(body), id = `vm_${h}`;
  const r = await mandatePilot34.recordMandate(w.pilot, agentOf34(w, C), {mandate_id: id, body,
    signatures: {grant: await signText(O, mandates34.mandateStatements.grant(h)), ack: await signText(C, mandates34.mandateStatements.ack(h))}});
  return {id, h, withdrawn: r.withdrawn_offers};
}

test('F-01 / F-01b: an offer withdrawn by the server because the holder recorded or revoked a mandate is the holder withdrawing', async () => {
  for (const how of ['record', 'revoke']) {
    const w = await world(), A = await w.person(`f01${how}-a`), C = await w.person(`f01${how}-c`), O = await w.person(`f01${how}-o`);
    const counter = await publish(w, A), origin = await w.issue(A, C);
    let pr;
    if (how === 'record') {
      pr = await present(w, A, C, counter, origin);
      const m = await recordMandate34(w, O, C);
      assert.deepEqual(m.withdrawn, [pr.deal.id], 'recording the mandate withdrew the presentment offer');
    } else {
      const m = await recordMandate34(w, O, C, {max_offer_ttl_seconds: 7 * 86400}); // the offer must stay open until sla_due_at
      const input = await presentInput(w, A, C, counter, origin, {mandate: {mandate_id: m.id, category: null}});
      const view = ok(await w.req('POST', '/presentments', {who: C, body: input}));
      pr = {id: input.presentment.presentment_id, view, deal: {id: input.deal.terms.deal_id, hash: input.deal.terms_hash}};
      w.advance(1000); const at = iso(w.now);
      const r = await mandatePilot34.revokeMandate(w.pilot, agentOf34(w, C), m.id, {revoked_at: at, signature: await signText(O, mandates34.mandateStatements.revoke(m.h, at))});
      assert.deepEqual(r.withdrawn_offers, [pr.deal.id], 'revoking the mandate withdrew the presentment offer');
    }
    const ev = w.pilot.deal(pr.deal.id).history.at(-1);
    assert.deepEqual([ev.event, ev.by], ['withdrawn', 'valun']);
    const view = ok(await w.req('GET', `/presentments/${pr.id}`));
    assert.deepEqual([view.state, view.void_reason], ['void_by_holder', 'withdrawn_by_holder'], how);
    refused(await acceptRaw(w, A, pr.deal), 'not_open');
    w.set(Date.parse(pr.view.sla_due_at) + 1);
    assert.equal(refused(await protest(w, C, pr), 'void_by_holder').reason, 'withdrawn_by_holder');
    assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.dishonored_presentments, 0, `${how}: never counted against A`);
  }
});

// `payer` pays `payee` with A's notes (a delivered 1-unit deal) and signs its own three slots; nobody else consents, so
// the transfer stays live on both of its A -> x pairs.
async function stuckTransfer34(w, A, payer, payee) {
  const d = await w.propose(payer, payee, 1); await w.accept(payee, d); await w.deliver(payee, d); w.advance(5000);
  const tpl = await w.pilot.transferTemplate(payer, d.id, A.id, {wait: false}), fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
  const sigs = async keys => Object.fromEntries(await Promise.all(keys.map(async k => [k, await sign(payer, tpl.messages[k])])));
  const done = {terms_hash: d.hash, deliverable_sha256: d.deliveryHash, signature: await signText(payer, statements.complete(d.hash, d.deliveryHash))};
  const out = await w.pilot.payByTransfer(payer, d.id, {issuer_id: A.id, ...done, completion_signature: done.signature,
    timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
    to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
    pay_signature: await signText(payer, circulationStatements.pay(d.id, tpl.quote_digest)), signatures: await sigs([`${fe}:prior`, `${fe}:new`, `${te}:new`])});
  return out.transfer;
}

test('F-08: an acceptance blocked by the holder paying with the same notes is the holder side; F-07: transient refusals never evict it', async () => {
  const w = await world(), A = await w.person('f08-a'), C = await w.person('f08-c'), D = await w.person('f08-d');
  const counter = await publish(w, A), origin = await w.issue(A, C, PRICE + 1), pr = await present(w, A, C, counter, origin);
  const t = await stuckTransfer34(w, A, C, D);
  assert.equal(w.pilot.transfer(t.id).state, 'collecting');
  const r = refused(await acceptRaw(w, A, pr.deal), 'discharge_target_ineligible');
  assert.equal(r.reason, 'transfer_in_progress');
  const kept = () => w.pilot.s.presentments[pr.id].accept_refusals;
  assert.deepEqual(kept().map(x => [x.reason, x.side]), [['transfer_in_progress', 'holder']]);
  const now = P34.presentmentGet(w.pilot, pr.id);
  assert.deepEqual([now.state, now.void_reason], ['void_by_holder', 'acceptance_blocked_by_holder']);
  // F-07: many later transient refusals (the pair not reconciled, say) never push the holder-side one out.
  const d = w.pilot.s.deals[pr.deal.id], Ap = w.pilot.s.participants[A.id];
  for (let i = 0; i < 3 * P34.ACCEPT_REFUSALS_KEPT; i++) {
    w.advance(1000);
    P34.noteAcceptRefusal(w.pilot, d, Ap, new PilotError('discharge_target_ineligible', 'not reconciled', 409, {reason: 'not_reconciled'}));
  }
  assert.equal(kept().length, P34.ACCEPT_REFUSALS_KEPT, 'bounded');
  assert.deepEqual(kept().filter(x => x.side === 'holder').map(x => x.reason), ['transfer_in_progress'], 'the holder-side refusal stays');
  assert.equal(kept().filter(x => x.side === 'transient').length, P34.ACCEPT_REFUSALS_KEPT - 1, 'the latest transient ones are kept');
  // Many holder-side ones too: the earliest is always kept, and the list stays bounded.
  for (let i = 0; i < 2 * P34.ACCEPT_REFUSALS_KEPT; i++) {
    w.advance(1000);
    P34.noteAcceptRefusal(w.pilot, d, Ap, new PilotError('discharge_target_ineligible', 'claim promised', 409, {reason: 'claim_promised'}));
  }
  assert.equal(kept().length, P34.ACCEPT_REFUSALS_KEPT);
  assert.equal(kept().find(x => x.side === 'holder').reason, 'transfer_in_progress', 'the earliest holder-side refusal is kept');
  w.set(Date.parse(pr.view.sla_due_at) + 1);
  assert.equal(refused(await protest(w, C, pr), 'void_by_holder').reason, 'acceptance_blocked_by_holder');
  assert.equal(ok(await w.req('GET', `/participants/${A.id}/counter`)).stats.dishonored_presentments, 0);
});

test('F-08 control: a transfer on the pair that a third party pays (the holder its payee) stays transient', async () => {
  const w = await world(), A = await w.person('f08c-a'), C = await w.person('f08c-c'), E = await w.person('f08c-e');
  const counter = await publish(w, A), origin = await w.issue(A, C), pr = await present(w, A, C, counter, origin);
  await w.issue(A, E, CREDIT);
  const t = await stuckTransfer34(w, A, E, C);
  assert.equal(t.payer.id, E.id);
  const r = refused(await acceptRaw(w, A, pr.deal), 'discharge_target_ineligible');
  assert.equal(r.reason, 'transfer_in_progress');
  assert.deepEqual(w.pilot.s.presentments[pr.id].accept_refusals.map(x => x.side), ['transient']);
  assert.equal(P34.presentmentGet(w.pilot, pr.id).state, 'open');
});

test('F-09: a protest never rewrites a deal the holder already disputed', async () => {
  const w = await world(), A = await w.person('f09-a'), C = await w.person('f09-c');
  const counter = await publish(w, A), origin = await w.issue(A, C), pr = await present(w, A, C, counter, origin);
  await w.accept(A, pr.deal); w.set(Date.parse(pr.view.sla_due_at) + 1); await w.deliver(A, pr.deal);
  const reason = 'The delivered report is empty';
  await w.pilot.dispute(w.pilot.s.participants[C.id], pr.deal.id, {terms_hash: pr.deal.hash, deliverable_sha256: pr.deal.deliveryHash, reason,
    signature: await signText(C, statements.dispute(pr.deal.hash, pr.deal.deliveryHash, reason))});
  const stats = () => [C, A].map(p => dealRecordStats(w.pilot.s.participants[p.id], Object.values(w.pilot.s.deals), w.now));
  const before = stats(), events = w.pilot.deal(pr.deal.id).history.length;
  assert.equal(w.pilot.deal(pr.deal.id).status, 'disputed');
  assert.equal(ok(await protest(w, C, pr)).state, 'protested', 'a late delivery is still protested');
  const d = w.pilot.deal(pr.deal.id);
  assert.equal(d.status, 'disputed', 'the dispute stands'); assert.ok(d.delivery && d.dispute);
  assert.equal(d.history.length, events, 'no expired_undelivered event: the payee did deliver');
  assert.deepEqual(stats(), before, 'both parties dispute counts unchanged');
});

test('H2: a presentment whose origin is not the FIFO units a set-off takes is refused at open, before any deal or work', async () => {
  // A's first counter K1 binds a 3-Credit lot to B1; its replacement K2 binds a 10-Credit lot to B2; both pass to C.
  const w = await world(), A = await w.person('h2-a'), B1 = await w.person('h2-b1'), B2 = await w.person('h2-b2'), C = await w.person('h2-c');
  const k1 = await publish(w, A, {price: 3 * CREDIT}), l1 = await w.issue(A, B1, 3 * CREDIT);
  const k2 = await publish(w, A, {price: 5 * CREDIT}), l2 = await w.issue(A, B2, 10 * CREDIT);
  await w.passOn(A, B1, C, 3 * CREDIT); await w.passOn(A, B2, C, 10 * CREDIT);
  const proposeLocked = w.pilot.proposeLocked; let proposals = 0;
  w.pilot.proposeLocked = function (...a) { proposals += 1; return proposeLocked.apply(this, a); };
  // 5 Credits at K2 from l2 alone: the set-off would take l1's 3 first, so A could never be discharged.
  const input = await presentInput(w, A, C, k2, l2);
  const r = refused(await w.req('POST', '/presentments', {who: C, body: input}), 'discharge_target_ineligible');
  assert.equal(r.reason, 'older_claim_first');
  assert.deepEqual(r.fifo_slices, [{origin_id: l1.id, amount: 3 * CREDIT}, {origin_id: l2.id, amount: 2 * CREDIT}]);
  assert.equal(proposals, 0, 'refused before the deal is proposed');
  assert.equal(w.pilot.s.deals[input.deal.terms.deal_id], undefined);
  assert.equal(Object.keys(w.pilot.s.presentments ?? {}).length, 0);
  // The same function checks it at acceptance (assertDischargeTarget).
  assert.throws(() => assertDischargeTakes(w.pilot, input.deal.terms), e => e.code === 'discharge_target_ineligible' && e.extra.reason === 'older_claim_first');
  // The oldest lot, at the counter it is bound to, is presentable.
  w.pilot.proposeLocked = proposeLocked;
  assert.equal((await present(w, A, C, k1, l1)).view.state, 'open');
});

test('F-02 / F-03: text and times the published verifiers refuse are refused before anything is signed into the record', async () => {
  // Every case the static audit found stored (201) and then refused by valun-open's verifiers, and a few more.
  const badText = [`Fix the parser ${cp(0x2764, 0xFE0F)}`, `Pair with ${cp(0x1F469, 0x200D, 0x1F4BB)} on it`, `Review ${cp(0x645, 0x6CC, 0x200C, 0x62E)}`,
    `Version 2${cp(0x200E)} of it`, `Step 1${cp(0xFE0F, 0x20E3)} of it`, `Patch for ${cp(0x1F3F4, 0xE0067, 0xE0062, 0xE0065, 0xE006E, 0xE0067, 0xE007F)} users`,
    `Patch ${cp(0xE000)} review`, `Patch ${cp(0xFDD0)} review`, `Patch ${cp(0xFFFF)} review`, `Patch${cp(0x2028)}review`, `Patch${cp(0x2029)}review`,
    `Patch ${lone} review`, `Patch ${cp(0x10FFFE)} review`, `x${cp(0x85)}y`, `x${cp(0x34F)}y`, `x${cp(0xE0100)}y`, `x${cp(0x202E)}y`];
  for (const v of badText) assert.throws(() => P34.safeText(v, 'title', 140), e => e.code === 'invalid_field', JSON.stringify(v));
  for (const v of [' ', '   ', cp(0xA0), cp(0x3000), cp(9)]) {
    assert.throws(() => P34.safeText(v, 'verify_hint', 300, {empty: true}), e => e.code === 'invalid_field', `blank ${JSON.stringify(v)}`);
    assert.throws(() => P34.safeText(v, 'title', 140), e => e.code === 'invalid_field');
  }
  assert.equal(P34.safeText('', 'verify_hint', 300, {empty: true}), '', 'an optional field may be empty');
  for (const v of [`Fix the parser ${cp(0x2764)}`, `caf${cp(0xE9)} ${cp(0x4E2D, 0x6587)} ${cp(0x1F600)} ${cp(0x645, 0x6CC)}`, ' leading and trailing '])
    assert.equal(P34.safeText(v, 'title', 140), v, 'ordinary text is kept as signed');
  for (const v of ['2026-12-31T24:00:00.000Z', '2027-02-30T00:00:00.000Z', '2027-02-29T00:00:00.000Z', '2026-13-01T00:00:00Z', '2026-12-00T00:00:00Z',
    '2026-12-01T12:60:00Z', '2026-12-01T12:00:60Z', '1969-12-31T23:59:59Z', '0000-01-01T00:00:00Z', '2026-12-01T12:00:00.0000Z', '2026-12-01 12:00:00Z'])
    assert.throws(() => P34.isoField(v, 'expires_at'), e => e.code === 'invalid_field', v);
  for (const [v, t] of [['2028-02-29T00:00:00.000Z', Date.UTC(2028, 1, 29)], ['2026-12-31T23:59:59.5Z', Date.UTC(2026, 11, 31, 23, 59, 59, 500)], ['1970-01-01T00:00:00Z', 0]])
    assert.equal(P34.isoField(v, 'expires_at'), t, v);

  // Over HTTP: POST /bills, /me/counter and /presentments answer 400 invalid_field and record nothing.
  const w = await world(), A = await w.person('f02-a'), C = await w.person('f02-c'), counter = await publish(w, A), origin = await w.issue(A, C);
  const billInput = async extra => {
    const body = {protocol: 'valun-bill/1', network: NETWORK, bill_id: 'vb_' + hex(8), issuer: party(A), repo: 'valun-tests/example', issue_number: 33,
      title: 'Review a parser patch', deliverable: 'A reproducible regression test', verify_hint: 'node --test', amount: PRICE, unit: w.pilot.unit,
      counter_id: counter.body.counter_id, redeemable_summary: 'One code review within 24 hours', created_at: iso(w.now), expires_at: iso(w.now + 30 * DAY), ...extra};
    return {bill: body, signature: await signText(A, billStatements.post(billHash(body)))};
  };
  for (const extra of [{title: `Fix the parser ${cp(0x2764, 0xFE0F)}`}, {verify_hint: '   '}, {redeemable_summary: `One review${cp(0x2028)}now`},
    {expires_at: '2026-12-31T24:00:00.000Z'}, {expires_at: '2027-02-30T00:00:00.000Z'}])
    refused(await w.req('POST', '/bills', {who: A, body: await billInput(extra)}), 'invalid_field', 400);
  assert.equal(Object.keys(w.pilot.s.bills ?? {}).length, 0, 'no bill stored');
  ok(await w.req('POST', '/bills', {who: A, body: await billInput({verify_hint: ''})}));
  const B = await w.person('f02-b');
  for (const extra of [{services: [{service: 'code-review', title: `Code review ${cp(0x2764, 0xFE0F)}`, deliverable: 'A review report', price: PRICE, unit: w.pilot.unit}]},
    {expires_at: '2026-12-31T24:00:00.000Z'}]) {
    const body = {protocol: 'valun-counter/1', network: NETWORK, counter_id: 'vctr_' + hex(8), issuer: party(B),
      services: [{service: 'code-review', title: 'Code review', deliverable: 'A review report', price: PRICE, unit: w.pilot.unit}],
      accepts_own_notes_at_par: true, response_sla_hours: 24, max_concurrent_presentments: 5, created_at: iso(w.now), expires_at: iso(w.now + 30 * DAY), ...extra};
    refused(await w.req('POST', '/me/counter', {who: B, body: {counter: body, signature: await signText(B, counterStatements.publish(counterHash(body)))}}), 'invalid_field', 400);
  }
  assert.equal(w.pilot.s.redemption_counters?.[B.id], undefined, 'no counter stored');
  // A presentment signed a minute before midnight as "T24:00:00" (inside the clock skew): refused.
  w.set(Date.parse('2026-12-01T23:59:00.000Z'));
  const input = await presentInput(w, A, C, counter, origin);
  input.presentment.created_at = '2026-12-01T24:00:00.000Z';
  input.signature = await signText(C, presentmentStatements.open(presentmentHash(input.presentment)));
  refused(await w.req('POST', '/presentments', {who: C, body: input}), 'invalid_field', 400);
  assert.equal(Object.keys(w.pilot.s.presentments ?? {}).length, 0);
});
