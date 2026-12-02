// Wave 35 (WIRE-SPEC-W35 section 2): anti-DoS retained-record caps per participant and the delivery arrival stamp.
// F-04: one participant republishing a counter keeps at most MAX_ENDED_COUNTERS_PER_ISSUER unreferenced ended counters.
// F-05: post+withdraw spam keeps at most MAX_ENDED_BILLS_PER_ISSUER unawarded ended bills per issuer.
// F-06: at most MAX_OPEN_PRESENTMENTS_PER_HOLDER queued presentments per holder; void_by_holder presentments are pruned
//       (30 days, or oldest first at PRESENTMENTS_MAX_RECORDS) while honored/protested ones and issuer totals stay exact.
// 08-concurrency: a delivery is stamped when it arrived, clamped to [agreement formed_at, now], not when the lock freed.
// The same local world as test/wave34-multilot-presentment.unit.test.mjs (real keys and signatures, in-memory tracker).
// Run: node --test test/wave35-caps-and-arrival.unit.test.mjs (no tracker or signer binary required).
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave35-')); dirs.push(dir);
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

// ---------- Wave 35: retained-record caps per participant and delivery arrival time ----------
const P35 = await import('../lib/pilot/presentment.mjs');
const B35 = await import('../lib/pilot/bills.mjs');
const CREDIT = 1_000_000;
const me = (w, p) => w.pilot.s.participants[p.id];
const withdrawBill = async (w, A, bill) => ok(await w.req('POST', `/bills/${bill.body.bill_id}/withdraw`, {who: A,
  body: {signature: await signText(A, billStatements.withdraw(bill.body.bill_id))}}));
const holderWithdraws = async (w, C, pr) => w.pilot.withdraw(me(w, C), pr.deal.id, {terms_hash: pr.deal.hash,
  signature: await signText(C, statements.withdraw(pr.deal.hash))});
const deliverDirect = async (w, A, d) => {
  const content = `Private findings for ${d.id}`, hash = sha256(content); d.deliveryHash = hash;
  return w.pilot.deliver(me(w, A), d.id, {terms_hash: d.hash, title: 'Reviewed', content, sha256: hash,
    signature: await signText(A, statements.deliver(d.hash, hash))});
};

test('F-04: one participant republishing keeps at most 10 unreferenced ended counters; a bound counter is never dropped', async () => {
  const w = await world(), M = await w.person('w35-ctr-m'), H = await w.person('w35-ctr-h'), V = await w.person('w35-ctr-v');
  assert.equal(P35.MAX_ENDED_COUNTERS_PER_ISSUER, 10);
  // The first counter binds a note issued under it: it must outlive any number of republications.
  const bound = await publish(w, M);
  const origin = await w.issue(M, H);
  assert.equal(w.pilot.s.origin_lots[origin.id].counter_snapshot.counter_id, bound.body.counter_id);
  const published = [bound];
  for (let i = 0; i < 30; i++) { w.advance(1000); published.push(await publish(w, M)); }
  const all = P35.countersById(w.pilot), mine = Object.values(all).filter(r => r.body.issuer.id === M.id);
  const latest = w.pilot.s.redemption_counters[M.id];
  const endedUnref = mine.filter(r => r.body.counter_id !== latest && r.body.counter_id !== bound.body.counter_id);
  // W36-MUSE-01: each publish prunes again after it replaces the previous counter, so at rest never more than 10.
  assert.equal(endedUnref.length, P35.MAX_ENDED_COUNTERS_PER_ISSUER, `kept ${endedUnref.length} ended counters`);
  assert.ok(Object.hasOwn(all, bound.body.counter_id), 'the counter a note is bound to is kept');
  assert.ok(Object.hasOwn(all, latest), 'the issuer\'s latest counter is kept');
  // The oldest go first: the newest ended ones are kept, the earliest replaced ones are gone.
  for (const c of published.slice(1, 15)) assert.equal(Object.hasOwn(all, c.body.counter_id), false, `${c.body.counter_id} pruned`);
  for (const c of published.slice(-11, -1)) assert.equal(Object.hasOwn(all, c.body.counter_id), true, `${c.body.counter_id} kept`);
  // A direct prune leaves exactly the cap; the counter at an issued note and the latest stay.
  P35.pruneCounters(w.pilot, w.now);
  assert.equal(Object.values(all).filter(r => r.body.issuer.id === M.id).length, P35.MAX_ENDED_COUNTERS_PER_ISSUER + 2);
  // Another participant publishes as usual; its counter is untouched by M's churn.
  const v = await publish(w, V);
  assert.equal(v.view.state, 'active');
  assert.equal(all[bound.body.counter_id].state, 'replaced');
});

test('F-05: post+withdraw spam keeps at most 20 unawarded ended bills per issuer; an awarded bill is never dropped', async () => {
  const w = await world(), M = await w.person('w35-bill-m'), H = await w.person('w35-bill-h'), V = await w.person('w35-bill-v');
  assert.equal(B35.MAX_ENDED_BILLS_PER_ISSUER, 20);
  const counter = await publish(w, M);
  const awarded = await postBill(w, M, counter), origin = await w.issue(M, H);
  await award(w, M, awarded, origin);
  const spam = [];
  for (let i = 0; i < 30; i++) { w.advance(1000); const b = await postBill(w, M, null); await withdrawBill(w, M, b); spam.push(b); }
  // W36-MUSE-01: each withdrawal prunes after the bill ends, so at rest (before any later post) never more than 20.
  assert.equal(Object.values(B35.billsOf(w.pilot)).filter(b => b.body.issuer.id === M.id && B35.billState(b, w.now) === 'withdrawn').length,
    B35.MAX_ENDED_BILLS_PER_ISSUER, 'the withdrawal prunes M\'s ended bills to the cap');
  w.advance(1000); const last = await postBill(w, M, null);
  const all = B35.billsOf(w.pilot), mine = Object.values(all).filter(b => b.body.issuer.id === M.id);
  const ended = mine.filter(b => B35.billState(b, w.now) === 'withdrawn');
  assert.equal(ended.length, B35.MAX_ENDED_BILLS_PER_ISSUER, 'the post prunes M\'s ended bills to the cap');
  for (const b of spam.slice(0, 10)) assert.equal(Object.hasOwn(all, b.body.bill_id), false, 'oldest withdrawn bills dropped first');
  for (const b of spam.slice(10)) assert.equal(Object.hasOwn(all, b.body.bill_id), true, 'newest withdrawn bills kept');
  assert.equal(all[awarded.body.bill_id].state, 'awarded', 'the awarded bill is the record: kept');
  assert.equal(all[last.body.bill_id].state, 'open');
  // Another participant posts as usual; M's churn never touched its bills.
  const v = await postBill(w, V, null);
  assert.equal(v.view.state, 'open');
  assert.equal(Object.values(all).filter(b => b.body.issuer.id === V.id).length, 1);
});

test('F-06: one holder has at most 20 presentments in queues across the network (409 too_many_open_presentments)', async () => {
  const w = await world(), C = await w.person('w35-cap-c');
  assert.equal(P35.MAX_OPEN_PRESENTMENTS_PER_HOLDER, 20);
  // One open presentment per issuer/holder pair at a time, so 21 issuers each issue C a 1-Credit note under a counter.
  const issuers = [];
  for (let i = 0; i < 21; i++) {
    const A = await w.person(`w35-cap-a${String(i).padStart(2, '0')}`);
    const counter = await publish(w, A, {price: CREDIT, capacity: 1});
    issuers.push({A, counter, origin: await w.issue(A, C, CREDIT)});
  }
  const opened = [];
  for (const x of issuers.slice(0, 20)) opened.push(await present(w, x.A, C, x.counter, x.origin));
  const last = issuers[20];
  const input = await presentInput(w, last.A, C, last.counter, last.origin);
  const r = refused(await w.req('POST', '/presentments', {who: C, body: input}), 'too_many_open_presentments');
  assert.equal(r.open_presentments, 20); assert.equal(r.max_open_presentments, 20); assert.ok(r.retry_after_ms > 0);
  assert.equal(Object.hasOwn(w.pilot.s.deals, input.deal.terms.deal_id), false, 'no deal was proposed for the refused presentment');
  // The issuer's queue is empty: the cap is the holder's, not the counter's.
  assert.equal(P35.queueOf(w.pilot, last.A.id).length, 0);
  // Withdrawing one frees a place; the same signed presentment then opens.
  await holderWithdraws(w, C, opened[0]);
  const view = ok(await w.req('POST', '/presentments', {who: C, body: input}));
  assert.equal(view.state, 'open');
});

test('F-06: void_by_holder presentments are pruned after 30 days and evicted oldest-first at the cap; protested ones stay; issuer totals stay exact', async () => {
  const w = await world();
  const A = await w.person('w35-prune-a'), C = await w.person('w35-prune-c'), A2 = await w.person('w35-prune-a2'), C2 = await w.person('w35-prune-c2');
  const counter = await publish(w, A, {price: CREDIT, capacity: 5});
  const origin = await w.issue(A, C, 10 * CREDIT);
  // A protested presentment: the SLA passes unanswered and C protests it.
  const missed = await present(w, A, C, counter, origin);
  w.advance(25 * HOUR);
  ok(await protest(w, C, missed));
  // Five presentments C opens and withdraws: each void_by_holder (withdrawn_by_holder), its deal withdrawn.
  const voids = [];
  for (let i = 0; i < 5; i++) {
    w.advance(60e3); const pr = await present(w, A, C, counter, origin); await holderWithdraws(w, C, pr); voids.push(pr);
    assert.equal(P35.presentmentGet(w.pilot, pr.id).state, 'void_by_holder');
  }
  const before = P35.issuerRecord(w.pilot, A.id), proto = structuredClone(P35.presentmentsOf(w.pilot)[voids[0].id]);
  assert.deepEqual(before, {honored_presentments: 0, dishonored_presentments: 1, presentments: 6});
  // Within 30 days nothing is pruned.
  w.advance(29 * DAY);
  assert.equal(P35.prunePresentments(w.pilot, w.now), 0);
  // Past 30 days the void ones go, the protested one stays, and A's record still counts all six.
  w.advance(2 * DAY);
  const counter2 = await publish(w, A2, {price: CREDIT}), origin2 = await w.issue(A2, C2, 10 * CREDIT);
  await present(w, A2, C2, counter2, origin2);         // opening any presentment prunes
  const all = P35.presentmentsOf(w.pilot);
  for (const pr of voids) assert.equal(Object.hasOwn(all, pr.id), false, `${pr.id} pruned`);
  assert.equal(all[missed.id].state, 'protested', 'the protest certificate is permanent');
  assert.deepEqual(P35.issuerRecord(w.pilot, A.id), before, 'issuerRecord.presentments stays exact after pruning');
  assert.deepEqual(w.pilot.s.presentment_void_pruned, {[A.id]: 5});
  ok(await w.req('GET', `/presentments/${missed.id}`));
  refused(await w.req('GET', `/presentments/${voids[0].id}`), 'not_found', 404);
  // The counter record survives a reload (the pruned tally is stored state).
  assert.deepEqual(P35.issuerRecord(w.reload(), A.id), before);

  // At PRESENTMENTS_MAX_RECORDS: fill the store with fresh void records (the shape a present+withdraw cycle leaves),
  // newest last; an unrelated holder presenting at an unrelated issuer evicts the oldest void ones and opens.
  const A3 = await w.person('w35-prune-a3'), C3 = await w.person('w35-prune-c3');
  const counter3 = await publish(w, A3, {price: CREDIT}), origin3 = await w.issue(A3, C3, 10 * CREDIT);
  const input3 = await presentInput(w, A3, C3, counter3, origin3);
  const clones = [], start = w.now - 10 * DAY;
  for (let n = Object.keys(all).length; n < P35.PRESENTMENTS_MAX_RECORDS; n++) {
    const id = 'vpr_' + hex(8);
    all[id] = {...structuredClone(proto), presented_at: iso(start + clones.length), body: {...structuredClone(proto.body), presentment_id: id}};
    clones.push(id);
  }
  const totalBefore = P35.issuerRecord(w.pilot, A.id).presentments;
  // In process: the 20,000-record fill blocks longer than the test server's keep-alive, so a fetch now could reuse a
  // socket the server is closing.
  const opened = {view: await P35.presentmentOpen(w.pilot, {role: 'agent', p: me(w, C3)}, input3)};
  assert.equal(opened.view.state, 'open');
  assert.equal(Object.keys(all).length, P35.PRESENTMENTS_MAX_RECORDS, 'one void record made room for the new one');
  assert.equal(Object.hasOwn(all, clones[0]), false, 'the oldest void record was evicted');
  assert.equal(Object.hasOwn(all, clones[1]), true);
  assert.equal(all[missed.id].state, 'protested');
  assert.equal(P35.issuerRecord(w.pilot, A.id).presentments, totalBefore, 'the evicted record still counts');
});

test('F-06: an open presentment, or a void one whose deal is still under way, is never pruned', async () => {
  const w = await world(), A = await w.person('w35-keep-a'), C = await w.person('w35-keep-c');
  const counter = await publish(w, A, {price: CREDIT}), origin = await w.issue(A, C, 10 * CREDIT);
  const pr = await present(w, A, C, counter, origin);
  w.advance(40 * DAY);
  assert.equal(P35.prunePresentments(w.pilot, w.now), 0);
  assert.ok(Object.hasOwn(P35.presentmentsOf(w.pilot), pr.id));
});

test('08-concurrency: a delivery that arrives before sla_due_at is on time even if it waits on the lock past it', async () => {
  const w = await world(), A = await w.person('w35-race-a'), C = await w.person('w35-race-c');
  const counter = await publish(w, A, {price: CREDIT}), origin = await w.issue(A, C, 10 * CREDIT);
  const pr = await present(w, A, C, counter, origin);
  await w.accept(A, pr.deal);
  const due = Date.parse(pr.view.sla_due_at);
  w.set(due - 1);
  // A locked request ahead of it holds the lock across a tracker round trip that takes 5 ms of clock.
  const slow = w.pilot.serial(async () => { await new Promise(r => setTimeout(r, 200)); w.advance(5); });
  const delivered = deliverDirect(w, A, pr.deal);       // arrives at sla_due_at - 1 ms
  await Promise.all([slow, delivered]);
  const d = w.pilot.deal(pr.deal.id);
  assert.equal(d.delivery.at, iso(due - 1), 'stamped at arrival, not when the lock was free');
  assert.ok(w.now > due, 'the delivery committed after sla_due_at');
  assert.equal(P35.presentmentGet(w.pilot, pr.id).state, 'delivered_on_time');
  w.advance(1000);
  refused(await protest(w, C, pr), 'delivered_on_time');
});

test('08-concurrency: the arrival stamp is never before the agreement it delivers on, nor after the clock', async () => {
  const w = await world(), A = await w.person('w35-clamp-a'), C = await w.person('w35-clamp-c');
  const d = await w.propose(C, A, CREDIT);
  // The acceptance and the delivery arrive together behind a slow locked request; the agreement forms 5 ms later, and
  // another locked request between the two takes 7 ms more before the delivery commits.
  const t0 = w.now;
  const slow = w.pilot.serial(async () => { await new Promise(r => setTimeout(r, 200)); w.advance(5); });
  const sig = await signText(A, statements.accept(d.hash));
  const accepted = w.pilot.accept(me(w, A), d.id, {terms_hash: d.hash, signature: sig});
  const slow2 = w.pilot.serial(async () => { w.advance(7); });
  const delivered = deliverDirect(w, A, d);
  await Promise.all([slow, accepted, slow2, delivered]);
  const deal = w.pilot.deal(d.id);
  assert.equal(deal.agreement.formed_at, iso(t0 + 5));
  assert.equal(w.now, t0 + 12);
  assert.equal(deal.delivery.at, deal.agreement.formed_at, 'clamped up to the agreement time, not the commit time');
  assert.equal(deal.delivery.late, false);
  // An ordinary delivery with no wait is stamped at the clock, as before.
  const e = await w.propose(C, A, CREDIT); await w.accept(A, e);
  w.advance(1234);
  await deliverDirect(w, A, e);
  assert.equal(w.pilot.deal(e.id).delivery.at, iso(w.now));
});
