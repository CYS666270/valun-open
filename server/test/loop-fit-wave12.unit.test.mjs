// Loop fit (wave 12A, lib/pilot/loop-fit.mjs), on the testnet network (its own process) over a stub tracker; no tracker
// binary.
//   - the pure finder: a direct loop and a 3-debt loop, what a note clears and what is left owed, the bounds of a
//     cycle (2 to 6 debts), only debts the clearing engine could set off, and unknown without a snapshot;
//   - the payee is told on its deal view (payment_issuer, and a payment by transfer under way) and on its own check of
//     the payer; the payer, and anyone without the payee's token, is not;
//   - the payer's payment options and GET /pay-fit rank the notes it holds, naming no member of any loop;
//   - an unlisted member is never named;
//   - a tracker that cannot be read gives unknown, never "no loop".
// Run: node --test test/loop-fit-wave12.unit.test.mjs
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
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {GUARANTEE_PROTOCOL_V2, COVERS_PORTABLE_DEAL} = await import('../lib/pilot/guarantees.mjs');
const {BasisError} = await import('../lib/basis.mjs');
const {computeLoopFit, loopFinder, rankTenders, tenderClass, payeeLoopFit, TENDER_CLASSES, UNLISTED_HANDLE, LOOP_FIT_CAVEAT} = await import('../lib/pilot/loop-fit.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), BOX = 'ab'.repeat(32);
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};

// ---------- the pure finder ----------
const keyFor = h => '02' + sha(h);
// A clearing snapshot (Pilot.clearingSnapshot's shape) over handles: debts [issuer, creditor, outstanding, more], each
// participant a clearing member unless `outside` names it.
function snapshot(debts, {outside = [], mode = 'on'} = {}) {
  const handles = new Set(['cy', 'ana', 'bo', 'dee', 'eli', 'fay', ...debts.flatMap(([i, r]) => [i, r])]);
  const participants = Object.fromEntries([...handles].map(h => [h, {id: h, pubkey: keyFor(h), member: !outside.includes(h), sandbox: false, server_run: false, present: true}]));
  const edges = debts.map(([i, r, outstanding, more = {}]) => ({edge: `${keyFor(i)}>${keyFor(r)}`, issuer_pubkey: keyFor(i), recipient_pubkey: keyFor(r),
    total: outstanding, outstanding, timestamp: 1, signature: null, reconciled: true, reserved: 0, exclusive: false, busy: false, kept: 0, ...more}));
  return {mode, participants, edges};
}
const fit = (snap, amount = 250, {payee = 'cy', issuer = 'ana'} = {}) => computeLoopFit({snapshot: snap, payee, issuer, amount});
const loop = (hops, clears, amount, cycle) => ({closes_loop: true, hop_count: hops, clears_your_debt_up_to: clears, net_new_exposure_after_loop: amount - clears,
  cycle_handles: cycle, caveat: LOOP_FIT_CAVEAT});
const none = amount => ({closes_loop: false, clears_your_debt_up_to: 0, net_new_exposure_after_loop: amount});

test('2-debt loop: Cy owes Ana 200 and is offered 250 of Ana\'s note: it clears 200 and leaves 50 owed to Cy', () => {
  assert.deepEqual(fit(snapshot([['cy', 'ana', 200]])), loop(2, 200, 250, ['cy', 'ana', 'cy']));
  assert.equal(LOOP_FIT_CAVEAT, 'Applies only once all cycle members sign the set-off while tracker boxes stay fresh.');
  // Less than what Cy owes: all of it is cleared.
  assert.deepEqual(fit(snapshot([['cy', 'ana', 200]]), 80), loop(2, 80, 80, ['cy', 'ana', 'cy']));
  // What Ana owes Cy already competes for the same debt: only what the new note adds counts.
  assert.deepEqual(fit(snapshot([['cy', 'ana', 200], ['ana', 'cy', 150]])), loop(2, 50, 250, ['cy', 'ana', 'cy']));
  assert.deepEqual(fit(snapshot([['cy', 'ana', 200], ['ana', 'cy', 300]])), none(250));
  // A debt the other way round is no loop: Ana owes Cy, Cy owes nothing.
  assert.deepEqual(fit(snapshot([['ana', 'cy', 200]])), none(250));
  // The engine's clearable amount: what is reserved (live set-offs, held for backers...) is not counted.
  assert.deepEqual(fit(snapshot([['cy', 'ana', 200, {reserved: 120}]])), loop(2, 80, 250, ['cy', 'ana', 'cy']));
});

test('3-debt loop: Cy owes Dee, Dee owes Ana; the narrowest debt (150) bounds what the note clears', () => {
  assert.deepEqual(fit(snapshot([['cy', 'dee', 150], ['dee', 'ana', 400]])), loop(3, 150, 250, ['cy', 'dee', 'ana', 'cy']));
  assert.deepEqual(fit(snapshot([['cy', 'dee', 400], ['dee', 'ana', 150]])), loop(3, 150, 250, ['cy', 'dee', 'ana', 'cy']));
  // The widest of two longer loops; a direct loop before any longer one, since only two members sign it.
  const two = [['cy', 'dee', 100], ['dee', 'ana', 100], ['cy', 'eli', 200], ['eli', 'fay', 200], ['fay', 'ana', 200]];
  assert.deepEqual(fit(snapshot(two)), loop(4, 200, 250, ['cy', 'eli', 'fay', 'ana', 'cy']));
  assert.deepEqual(fit(snapshot([...two, ['cy', 'ana', 10]])), loop(2, 10, 250, ['cy', 'ana', 'cy']));
  // A direct debt the issuer's own debt already uses up leaves the longer loop.
  assert.deepEqual(fit(snapshot([['cy', 'dee', 150], ['dee', 'ana', 150], ['cy', 'ana', 40], ['ana', 'cy', 40]])), loop(3, 110, 250, ['cy', 'dee', 'ana', 'cy']));
});

test('a loop has at most 6 debts, as the clearing engine\'s cycles', () => {
  const chain = names => names.slice(1).map((n, i) => [names[i], n, 300]);
  assert.deepEqual(fit(snapshot(chain(['cy', 'm1', 'm2', 'm3', 'm4', 'ana']))), loop(6, 250, 250, ['cy', 'm1', 'm2', 'm3', 'm4', 'ana', 'cy']));
  assert.deepEqual(fit(snapshot(chain(['cy', 'm1', 'm2', 'm3', 'm4', 'm5', 'ana']))), none(250));
});

test('only debts the engine could set off now: current keys, clearing members, reconciled, not held, reserved or busy', () => {
  const debts = [['cy', 'dee', 300], ['dee', 'ana', 300]];
  assert.equal(fit(snapshot(debts)).closes_loop, true);
  for (const outside of ['cy', 'dee', 'ana']) assert.deepEqual(fit(snapshot(debts, {outside: [outside]})), none(250), outside);
  for (const more of [{reconciled: false}, {busy: true}, {exclusive: true}, {reserved: 300}])
    assert.deepEqual(fit(snapshot([['cy', 'dee', 300], ['dee', 'ana', 300, more]])), none(250), JSON.stringify(more));
  // The pair the new note goes onto must reconcile too.
  assert.deepEqual(fit(snapshot([['cy', 'ana', 300], ['ana', 'cy', 5, {reconciled: false}]])), none(250));
  // Mode sandbox: only between sandbox participants.
  assert.deepEqual(fit(snapshot([['cy', 'ana', 300]], {mode: 'sandbox'})), none(250));
  // No one's own note, and no unknown participant.
  assert.deepEqual(fit(snapshot([['cy', 'ana', 300]]), 250, {payee: 'cy', issuer: 'cy'}), none(250));
  assert.deepEqual(fit(snapshot([['cy', 'ana', 300]]), 250, {issuer: 'nobody'}), none(250));
  assert.equal(loopFinder(snapshot(debts))('cy', 'ana', 250).clears, 250);
});

test('without a snapshot (the tracker cannot be read) the answer is unknown, never "no loop"', () => {
  assert.deepEqual(computeLoopFit({snapshot: null, payee: 'cy', issuer: 'ana', amount: 250}), {closes_loop: null, status: 'unknown'});
});

test('tender classes rank direct loop, longer loop, portable cover with a reserve, portable cover, issuer reserve, nothing; usable notes first', () => {
  assert.deepEqual(TENDER_CLASSES, ['direct_2_loop', 'multi_hop_loop', 'portable_cover_with_reserve', 'portable_cover', 'issuer_reserve', 'unbacked']);
  const f = (closes_loop, hop_count = null, clears_payee_debt_up_to = 0) => ({closes_loop, hop_count, clears_payee_debt_up_to});
  const t = (handle, extra) => {
    const row = {issuer: {handle}, why_not: null, enough: true, payee_loop_fit: f(false), portable_cover_available: false, issuer_has_reserve: false, ...extra};
    return {...row, tender_class: tenderClass(row)};
  };
  const rows = [t('bare', {}), t('reserve', {issuer_has_reserve: true}), t('cover', {portable_cover_available: true, cover_backer_has_reserve: false}),
    t('cover-backed', {portable_cover_available: true, cover_backer_has_reserve: true}), t('cover-own-reserve', {portable_cover_available: true, issuer_has_reserve: true}),
    t('long', {payee_loop_fit: f(true, 3, 900)}), t('direct-small', {payee_loop_fit: f(true, 2, 5)}), t('direct-big', {payee_loop_fit: f(true, 2, 50)}),
    t('blocked', {payee_loop_fit: f(true, 2, 999), why_not: 'frozen_key'}), t('short', {payee_loop_fit: f(true, 2, 999), enough: false, why_not: 'insufficient_claim'}),
    t('unknown', {payee_loop_fit: {closes_loop: null, status: 'unknown'}, issuer_has_reserve: null})];
  assert.deepEqual(rankTenders(rows).map(r => [r.issuer.handle, r.tender_class]), [['direct-big', 'direct_2_loop'], ['direct-small', 'direct_2_loop'], ['long', 'multi_hop_loop'],
    ['cover-backed', 'portable_cover_with_reserve'], ['cover-own-reserve', 'portable_cover_with_reserve'], ['cover', 'portable_cover'], ['reserve', 'issuer_reserve'],
    ['bare', 'unbacked'], ['unknown', 'unbacked'], ['blocked', 'direct_2_loop'], ['short', 'direct_2_loop']]);
});

// ---------- the server ----------
// Key-bound HMAC "signatures": a wrong key or message fails to verify.
const mockSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };

// A testnet Pilot (circulation `circulation`) over a stub tracker; stub.down: every tracker read fails. Every agent's
// client signs every consent role, and owners approve nothing.
function makeWorld({circulation = 'on'} = {}) {
  let t = Date.parse('2026-11-29T12:00:05.600Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-loop-fit-')); dirs.push(dir);
  const edges = new Map(), stub = {reserves: [], reservesDown: false, down: false};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const mkNote = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const up = () => { if (stub.down) throw new BasisError('tracker down'); };
  const noteHex = (i, r, total, timestamp) => textHex(`NOTE:${i}>${r}:${total}@${timestamp}`);
  const basis = {
    nft: NFT, denomination: 'erg',
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pubkey, msgHex, signature) => signature === mockSig(pubkey, msgHex),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: noteHex(issuer, recipient, total, timestamp)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: textHex(`PA:${issuer}>${recipient}:${priorTotal}@${priorTimestamp}->${timestamp}`)}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: BOX, confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => { up(); const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => { up(); return [...edges].map(([k, n]) => tracked(k, n)); },
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      edges.set(`${body.issuer_pubkey}>${body.recipient_pubkey}`, mkNote(body.amount, body.timestamp, body.signature));
      return {status: 200, json: {success: true}};
    },
    reserves: async () => { if (stub.reservesDown) throw new BasisError('tracker down'); return structuredClone(stub.reserves); },
  };
  const pilot = new core.Pilot({store: new core.PilotStore(dir), basis, now: () => t, log: () => {},
    ...(circulation === 'off' ? {} : {circulation, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]})});
  assert.equal(pilot.mode, circulation);

  const person = handle => {
    const agent = 'vpa_' + hex(16), owner = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: '02' + hex(32), status: 'active',
      created_at: iso(t), owner_token_hash: sha(owner), agent_token_hash: sha(agent), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, max_issue_per_deal: 500e6, max_issue_outstanding: 900e6, max_accept_per_deal: 500e6, max_accept_per_issuer: 900e6,
        approve_above: 1e12, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked', public_card: true},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    pilot.save();
    p.tokens = {agent, owner};
    return p;
  };
  const sign = (p, msgHex) => mockSig(p.pubkey, msgHex);
  const signStmt = (p, statement) => sign(p, textHex(statement));
  const terms = id => pilot.current(pilot.deal(id)).terms_hash;
  // payer's offer to pay payee `amount`; `issuer`: the payment issuer its terms name.
  const propose = async (payer, payee, amount, {issuer = null} = {}) => {
    t += 5000;
    const body = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1,
      prior_terms_hash: null, nonce: hex(16), proposer: payer.id, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title: 'word stats', description: 'a private description', deliverable: 'plain text'}, price: {amount, unit: 'nanoERG'},
      consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY),
      ...(issuer ? {payment_issuer: {id: issuer.id, pubkey: issuer.pubkey}} : {})};
    const h = core.termsHash(body);
    await pilot.propose(payer, {terms: body, terms_hash: h, signature: signStmt(payer, core.statements.propose(h))});
    return body.deal_id;
  };
  // The payee accepts and delivers.
  const deliver = async (dealId, payee) => {
    const h = terms(dealId), content = `the work for ${dealId}`, dSha = sha(content);
    await pilot.accept(payee, dealId, {terms_hash: h, signature: signStmt(payee, core.statements.accept(h))});
    await pilot.deliver(payee, dealId, {terms_hash: h, title: 'done', content, sha256: dSha, signature: signStmt(payee, core.statements.deliver(h, dSha))});
  };
  // `debtor` owes `creditor` `amount`: a deal paid with the debtor's own note. Returns the deal id.
  const owe = async (debtor, creditor, amount) => {
    const dealId = await propose(debtor, creditor, amount);
    await deliver(dealId, creditor);
    const h = terms(dealId), dSha = pilot.deal(dealId).delivery.sha256;
    t += 5000;
    const tpl = await pilot.noteTemplate(debtor, dealId, {bound: true});
    await pilot.complete(debtor, dealId, {terms_hash: h, deliverable_sha256: dSha, signature: signStmt(debtor, core.statements.complete(h, dSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sign(debtor, tpl.message_hex),
        prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sign(debtor, tpl.prior_message_hex)}});
    assert.equal(pilot.deal(dealId).status, 'note_issued');
    return dealId;
  };
  // The payer pays deal `dealId` by passing on `issuer`'s note: it stays collecting (the others' clients sign later).
  const payWith = async (dealId, payer, issuer) => {
    t += 5000;
    const tpl = await pilot.transferTemplate(payer, dealId, issuer.id), d = pilot.deal(dealId), q = tpl.quote_digest;
    const keys = [`${tpl.from_edge.edge}:prior`, `${tpl.from_edge.edge}:new`, `${tpl.to_edge.edge}:new`];
    await pilot.payByTransfer(payer, dealId, {issuer_id: issuer.id, terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, quote_digest: q, timestamp: tpl.timestamp,
      from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp,
      completion_signature: signStmt(payer, core.statements.complete(d.agreement.terms_hash, d.delivery.sha256)),
      pay_signature: signStmt(payer, core.circulationStatements.pay(dealId, q)), signatures: Object.fromEntries(keys.map(k => [k, sign(payer, tpl.messages[k])]))});
  };
  // `backer` covers what `issuer` owes whoever holds the note of deal `dealId` (its creditor now: `holder`), up to cap.
  const portable = async (backer, issuer, holder, dealId, cap) => {
    const g = {protocol: GUARANTEE_PROTOCOL_V2, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8), nonce: hex(16),
      backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: holder.id, pubkey: holder.pubkey},
      cap: {amount: cap, unit: 'nanoERG'}, due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '',
      scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'};
    const h = core.termsHash(g);
    await pilot.guarantees.offer(backer, {terms: g, terms_hash: h, signature: signStmt(backer, core.guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(holder, g.guarantee_id, {terms_hash: h, signature: signStmt(holder, core.guaranteeStatements.accept(h))});
  };
  const onChain = () => { pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest', explorer: 'https://testnet.ergoplatform.com'}; };
  const box = (owner, amount) => ({box_id: hex(32), owner_pubkey: owner.pubkey, collateral_amount: amount, last_updated_height: 650000, refund_initiation_height: null, reserve_token_id: null});

  let base = null;
  // GET /pilot/v1<route> over real HTTP, with the participant's agent or owner token (or none).
  const get = async (route, {who = null, token = who?.tokens.agent ?? null} = {}) => {
    if (!base) {
      const routes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6}});
      const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      servers.push(server);
      base = `http://127.0.0.1:${server.address().port}`;
    }
    const r = await fetch(`${base}/pilot/v1${route}`, {headers: token ? {authorization: `Bearer ${token}`} : {}});
    return {status: r.status, body: await r.json()};
  };
  const ok = async (route, opts) => { const r = await get(route, opts); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`); return r.body; };
  return {pilot, stub, person, propose, deliver, owe, payWith, portable, onChain, box, get, ok};
}

test('the payee is told the loop: on the offer (payment_issuer), on its own check of the payer, and while the transfer collects signatures', async () => {
  const w = makeWorld();
  const [ana, bo, cy, eve] = ['ana-issuer', 'bo-payer', 'cy-payee', 'eve-other'].map(w.person);
  await w.owe(cy, ana, 200);                                 // Cy owes Ana 200
  await w.owe(ana, bo, 300);                                 // Bo holds Ana's note
  const offer = await w.propose(bo, cy, 250, {issuer: ana});
  const expected = loop(2, 200, 250, ['cy-payee', 'ana-issuer', 'cy-payee']);

  const seen = await w.ok(`/deals/${offer}`, {who: cy});
  assert.deepEqual(seen.payment_issuer.loop_fit, expected);
  assert.equal((await w.ok(`/deals/${offer}`, {who: bo})).payment_issuer.loop_fit, undefined, 'not the payer');
  assert.deepEqual((await w.ok('/deals', {who: cy})).find(d => d.id === offer).payment_issuer.loop_fit, expected);
  assert.deepEqual((await w.ok(`/deals/${offer}`, {token: cy.tokens.owner})).payment_issuer.loop_fit, expected, "the payee's owner too");

  // The payee's own check of the payer: of the named issuer's note for the offer under review, else of the payer's own.
  const reviewing = await w.ok(`/participants/${bo.id}/check?amount=250&payee=cy-payee&deal=${offer}`, {who: cy});
  assert.deepEqual(reviewing.loop_fit, expected);
  // Bo's own note would close a loop of three: Cy owes Ana, Ana owes Bo, and Bo would owe Cy.
  assert.deepEqual((await w.ok(`/participants/${bo.id}/check?amount=250&payee=cy-payee`, {who: cy})).loop_fit, loop(3, 200, 250, ['cy-payee', 'ana-issuer', 'bo-payer', 'cy-payee']));
  assert.deepEqual((await w.ok(`/participants/${eve.id}/check?amount=250&payee=cy-payee`, {who: cy})).loop_fit, none(250), 'no debts lead to Eve');
  assert.deepEqual((await w.ok(`/participants/${ana.id}/check?amount=250&payee=cy-payee`, {who: cy})).loop_fit, expected, "Ana's own note");
  assert.equal((await w.ok(`/participants/${ana.id}/check?amount=250&payee=cy-payee`)).loop_fit, undefined, 'the public answer');
  assert.equal((await w.ok(`/participants/${ana.id}/check?amount=250&payee=cy-payee`, {who: bo})).loop_fit, undefined, "another participant's");

  // The payer's options for the delivered deal: the same loop, naming no one.
  await w.deliver(offer, cy);
  const options = await w.ok(`/deals/${offer}/payment-options`, {who: bo});
  assert.deepEqual(options.held_notes.map(h => [h.issuer.handle, h.payee_loop_fit, h.portable_cover_available, h.issuer_has_reserve, h.tender_class, h.why_not]),
    [['ana-issuer', {closes_loop: true, hop_count: 2, clears_payee_debt_up_to: 200, caveat: LOOP_FIT_CAVEAT}, false, false, 'direct_2_loop', null]]);

  // A payment by transfer under way: the incoming payment says it too (released clients pass `payment` on).
  await w.payWith(offer, bo, ana);
  const paying = await w.ok(`/deals/${offer}`, {who: cy});
  assert.equal(paying.status, 'paying_by_transfer');
  assert.equal(paying.payment.state, 'collecting');
  assert.deepEqual(paying.payment.loop_fit, expected);
  assert.deepEqual(paying.payment_issuer.loop_fit, expected);
  assert.equal((await w.ok(`/deals/${offer}`, {who: bo})).payment.loop_fit, undefined);

  // A key the terms or the transfer no longer match cannot move: no loop.
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250, {pubkey: '02' + hex(32)}), none(250));
  // An owner that lets its agent clear nothing: no loop, and no reason given.
  cy.mandate.auto_clear = false;
  assert.deepEqual((await w.ok(`/deals/${offer}`, {who: cy})).payment.loop_fit, none(250));
});

test('a 3-debt loop on the deal view: Cy owes Dee, Dee owes Ana', async () => {
  const w = makeWorld();
  const [ana, bo, cy, dee] = ['ana-issuer', 'bo-payer', 'cy-payee', 'dee-middle'].map(w.person);
  await w.owe(cy, dee, 150);
  await w.owe(dee, ana, 400);
  await w.owe(ana, bo, 300);
  const offer = await w.propose(bo, cy, 250, {issuer: ana});
  assert.deepEqual((await w.ok(`/deals/${offer}`, {who: cy})).payment_issuer.loop_fit, loop(3, 150, 250, ['cy-payee', 'dee-middle', 'ana-issuer', 'cy-payee']));
});

test('an unlisted member is never named: (unlisted) in the payee\'s cycle, and no name, id or key of it in any view of the payer\'s', async () => {
  const w = makeWorld();
  const [ana, bo, cy, dee] = ['ana-issuer', 'bo-payer', 'cy-payee', 'dee-hidden'].map(w.person);
  await w.owe(cy, dee, 300);
  await w.owe(dee, ana, 300);
  await w.owe(ana, bo, 500);
  w.pilot.setListed(dee, false);
  const offer = await w.propose(bo, cy, 250, {issuer: ana});
  const views = [(await w.ok(`/deals/${offer}`, {who: cy})).payment_issuer.loop_fit,
    (await w.ok(`/participants/${bo.id}/check?amount=250&payee=cy-payee&deal=${offer}`, {who: cy})).loop_fit];
  for (const v of views) assert.deepEqual(v, loop(3, 250, 250, ['cy-payee', UNLISTED_HANDLE, 'ana-issuer', 'cy-payee']));
  await w.deliver(offer, cy);
  const mine = [await w.ok(`/deals/${offer}/payment-options`, {who: bo}), await w.ok('/pay-fit?payee=cy-payee&amount=250', {who: bo})];
  for (const m of mine) assert.equal(m.held_notes[0].payee_loop_fit.hop_count, 3);
  for (const v of [...views, ...mine]) {
    const text = JSON.stringify(v);
    for (const secret of ['dee-hidden', dee.id, dee.pubkey, 'a private description']) assert.ok(!text.includes(secret), `${secret}: ${text}`);
  }
  // An unlisted agent's own views name it (to itself); another's never do, also as the issuer of a direct loop.
  const toDee = await w.propose(bo, dee, 100, {issuer: ana});
  assert.deepEqual((await w.ok(`/deals/${toDee}`, {who: dee})).payment_issuer.loop_fit.cycle_handles, ['dee-hidden', 'ana-issuer', 'dee-hidden']);
  assert.deepEqual((await payeeLoopFit(w.pilot, cy.id, dee.id, 100)).cycle_handles, ['cy-payee', UNLISTED_HANDLE, 'cy-payee']);
  w.pilot.setListed(cy, false);
  assert.deepEqual((await w.ok(`/deals/${offer}`, {who: cy})).payment_issuer.loop_fit.cycle_handles, ['cy-payee', UNLISTED_HANDLE, 'ana-issuer', 'cy-payee']);
});

test('GET /pay-fit ranks the 4 notes Bo holds for Cy: direct loop, longer loop, portable cover with a reserve, unbacked', async () => {
  const w = makeWorld();
  const [bo, cy, ana, dee, fay, gus, hal, backer] = ['bo-payer', 'cy-payee', 'ana-issuer', 'dee-middle', 'fay-issuer', 'gus-issuer', 'hal-issuer', 'kim-backer'].map(w.person);
  await w.owe(cy, ana, 200);                                 // Cy owes Ana: a direct loop
  await w.owe(cy, dee, 150);                                 // Cy owes Dee, Dee owes Fay: a 3-debt loop
  await w.owe(dee, fay, 400);
  // Bo's 4 notes, issued in an order that is not the ranking's.
  await w.owe(hal, bo, 300);
  const gusNote = await w.owe(gus, bo, 300);
  await w.owe(fay, bo, 300);
  await w.owe(ana, bo, 300);
  await w.portable(backer, gus, bo, gusNote, 300);
  w.onChain();
  w.stub.reserves = [w.box(backer, 1_000_000)];

  const fits = await w.ok('/pay-fit?payee=cy-payee&amount=250', {who: bo});
  assert.deepEqual([fits.status, fits.payee, fits.amount, fits.unit], ['ok', {id: cy.id, handle: 'cy-payee'}, 250, 'nanoERG']);
  assert.deepEqual(fits.tender_classes, TENDER_CLASSES);
  const row = h => [h.issuer.handle, h.tender_class, h.payee_loop_fit.closes_loop, h.payee_loop_fit.hop_count, h.payee_loop_fit.clears_payee_debt_up_to,
    h.portable_cover_available, h.issuer_has_reserve, h.spendable, h.enough, h.why_not];
  assert.deepEqual(fits.held_notes.map(row), [
    ['ana-issuer', 'direct_2_loop', true, 2, 200, false, false, 300, true, null],
    ['fay-issuer', 'multi_hop_loop', true, 3, 150, false, false, 300, true, null],
    ['gus-issuer', 'portable_cover_with_reserve', false, null, 0, true, false, 300, true, null],
    ['hal-issuer', 'unbacked', false, null, 0, false, false, 300, true, null],
  ]);
  assert.equal(fits.held_notes[2].cover_backer_has_reserve, true);
  assert.equal(Object.hasOwn(fits.held_notes[3], 'cover_backer_has_reserve'), false);
  // No member of a loop is named, and nothing of Cy's acceptance policy is checked or said before there are terms.
  assert.ok(!JSON.stringify(fits).includes('dee-middle'));
  assert.ok(fits.held_notes.every(h => !Object.hasOwn(h, 'payee_accepts') && !Object.hasOwn(h, 'cycle_handles')));
  cy.mandate.refuse_notes_from = [ana.id];
  assert.equal((await w.ok('/pay-fit?payee=cy-payee&amount=250', {who: bo})).held_notes[0].why_not, null);
  cy.mandate.refuse_notes_from = [];

  // More than a note holds: it cannot pay, so it comes after those that can.
  await w.owe(ana, cy, 200);                                 // ...and what Ana owes Cy now uses up Cy's debt to Ana
  const big = await w.ok(`/pay-fit?payee=${cy.id}&amount=301`, {who: bo});
  assert.deepEqual(big.held_notes.map(h => [h.issuer.handle, h.tender_class, h.enough, h.why_not]),
    [['fay-issuer', 'multi_hop_loop', false, 'insufficient_claim'], ['gus-issuer', 'portable_cover_with_reserve', false, 'insufficient_claim'],
      ['ana-issuer', 'unbacked', false, 'insufficient_claim'], ['hal-issuer', 'unbacked', false, 'insufficient_claim']]);

  // The reserves: an issuer's own counts; a cover without one is plain cover; unreadable is unknown, not none.
  w.stub.reserves = [w.box(hal, 5)];
  assert.deepEqual((await w.ok('/pay-fit?payee=cy-payee&amount=250', {who: bo})).held_notes.map(h => [h.issuer.handle, h.tender_class, h.issuer_has_reserve]),
    [['fay-issuer', 'multi_hop_loop', false], ['gus-issuer', 'portable_cover', false], ['hal-issuer', 'issuer_reserve', true], ['ana-issuer', 'unbacked', false]]);
  w.stub.reservesDown = true;
  const down = await w.ok('/pay-fit?payee=cy-payee&amount=250', {who: bo});
  assert.deepEqual(down.held_notes.map(h => [h.tender_class, h.issuer_has_reserve]), [['multi_hop_loop', null], ['portable_cover', null], ['unbacked', null], ['unbacked', null]]);
  assert.equal(down.held_notes[1].cover_backer_has_reserve, null);

  // The route: the payer's agent only; the payee and the amount checked as the card's check reads them.
  assert.equal((await w.get('/pay-fit?payee=cy-payee&amount=250', {token: bo.tokens.owner})).status, 403);
  assert.equal((await w.get('/pay-fit?payee=cy-payee&amount=250')).status, 401);
  for (const [q, status, error] of [['payee=cy-payee&amount=0', 400, 'invalid_field'], ['payee=cy-payee', 400, 'invalid_field'], ['amount=5', 400, 'invalid_field'],
    ['payee=bo-payer&amount=5', 400, 'invalid_field'], ['payee=no-such-agent&amount=5', 404, 'not_found']]) {
    const r = await w.get(`/pay-fit?${q}`, {who: bo});
    assert.deepEqual([r.status, r.body.error], [status, error], q);
  }
  // A payer whose owner never lets it pay with held notes: said for each note.
  bo.mandate.pay_with_held_notes = 'never';
  assert.ok((await w.ok('/pay-fit?payee=cy-payee&amount=5', {who: bo})).held_notes.every(h => h.why_not === 'payment_not_accepted:pay_with_held_notes'));
});

test('a tracker that cannot be read: unknown on the deal view and on /pay-fit, never "no loop"', async () => {
  const w = makeWorld();
  const [ana, bo, cy] = ['ana-issuer', 'bo-payer', 'cy-payee'].map(w.person);
  await w.owe(cy, ana, 200);
  await w.owe(ana, bo, 300);
  const offer = await w.propose(bo, cy, 250, {issuer: ana});
  w.stub.down = true;
  const v = await w.ok(`/deals/${offer}`, {who: cy});
  assert.deepEqual(v.payment_issuer.loop_fit, {closes_loop: null, status: 'unknown'});
  assert.equal(v.movability.why_not, 'tracker_unavailable');
  assert.deepEqual(await w.ok('/pay-fit?payee=cy-payee&amount=250', {who: bo}),
    {payee: {id: cy.id, handle: 'cy-payee'}, amount: 250, unit: 'nanoERG', status: 'unknown', closes_loop: null, why_not: 'tracker_unavailable', held_notes: null});
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250), {closes_loop: null, status: 'unknown'});
});

test('with circulating credit off nothing says anything of loops', async () => {
  const w = makeWorld({circulation: 'off'});
  const [bo, cy] = ['bo-payer', 'cy-payee'].map(w.person);
  const own = await w.ok(`/participants/${bo.id}/check?amount=250&payee=cy-payee`, {who: cy});
  assert.equal(Object.hasOwn(own, 'loop_fit'), false);
  assert.equal((await w.get('/pay-fit?payee=cy-payee&amount=250', {who: bo})).status, 404);
});
