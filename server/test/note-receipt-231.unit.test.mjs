// #231 (valun-note-receipt/1): the per-note receipt, GET /pilot/v1/deals/{origin}/receipt?holder={id}, on a Pilot with
// circulation on over a mock tracker. Signatures are key-bound HMACs, so a wrong key, statement or message fails to
// verify; every receipt is checked as a stranger would (terms hash, the parties' statements, the note message, the
// guarantee statements). Covered:
//   1. a genuine receipt of the original creditor, the uniform 404, and the route's token rules;
//   2. the offer: a payee gets it only while the holder offers it, the note at once and the agreement only once the
//      others opted in, pointers on the deal views and the transfer view;
//   3. the 100 face / 60 cap split to two holders (40 + 20 covered), FIFO lots, portable guarantee proofs;
//   M-115: under every default, a stranger offered the note can check the note and the portable guarantee, and gets
//      nothing of the deal's terms;
//   4. a creditor-bound (non-portable) guarantee, and expiry and release ending cover;
//   5. tampered terms and signatures failing verification, and nothing private in any receipt or pointer;
//   6. unreconciled edges, keys and circulation off.
// Run: node --test test/note-receipt-231.unit.test.mjs
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {
  Pilot, PilotStore, PilotError, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL,
  termsHash, statements, circulationStatements, guaranteeStatements,
} from '../lib/pilot/core.mjs';
import {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_DEALS, COVERS_PORTABLE_DEAL} from '../lib/pilot/guarantees.mjs';
import {RECEIPT_NOT_FOUND, RECEIPT_PROTOCOL, noteReceipt} from '../lib/pilot/receipts.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});

const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), BOX = 'ab'.repeat(32);
const SECRET = 'PRIVATE-DELIVERY-CONTENT-7f3a';
const V3_CAPS = {
  tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {
    max_age_ms: 3600000,
    transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']},
  },
  onchain_edges: 0, novations_disabled_reason: null,
};

const makeSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const verifyMock = (pubkey, msgHex, signature) => typeof signature === 'string' && signature === makeSig(pubkey, msgHex);
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const signStmt = (p, stmt) => makeSig(p.pubkey, textHex(stmt));
const noteHex = (i, r, total, timestamp) => textHex(`NOTE:${i}>${r}:${total}@${timestamp}`);

// What a stranger can check of a receipt offline (the clients do this with Basis signatures).
function stranger(r) {
  const {agreement, issuance} = r.origin, t = agreement.terms, bad = [];
  const h = termsHash(t);
  if (h !== agreement.terms_hash) bad.push('terms_hash');
  const proposer = t.proposer === t.payer.id ? t.payer : t.payee, acceptor = proposer === t.payer ? t.payee : t.payer;
  if (!verifyMock(proposer.pubkey, textHex(statements.propose(h)), agreement.proposer_signature)) bad.push('proposer_signature');
  if (!verifyMock(acceptor.pubkey, textHex(statements.accept(h)), agreement.acceptor_signature)) bad.push('acceptor_signature');
  if (!verifyMock(issuance.issuer_pubkey, noteHex(issuance.issuer_pubkey, issuance.recipient_pubkey, issuance.total, issuance.timestamp), issuance.signature)) bad.push('issuance');
  if (issuance.issuer_pubkey !== t.payer.pubkey || issuance.issuer_pubkey !== r.issuer.pubkey || issuance.recipient_pubkey !== t.payee.pubkey) bad.push('parties');
  if (t.deal_id !== r.slice.origin_deal_id || t.network !== r.network || r.slice.amount > t.price.amount || t.price.unit !== r.slice.unit) bad.push('slice');
  return [...bad, ...coverProblems(r)];
}
// What a stranger can check without the agreement (M-115): the issuer's note under the receipt's issuer key, over the
// tracker and unit it names; and a portable guarantee's hash, scope and both signatures (coverProblems).
function noteProblems(r) {
  const i = r.origin.issuance, bad = [];
  if (!i) return ['issuance withheld'];
  if (i.issuer_pubkey !== r.issuer.pubkey) bad.push('issuer');
  if (i.tracker_nft_id !== NFT || i.denomination !== PILOT_DENOMINATION) bad.push('tracker');
  if (!verifyMock(i.issuer_pubkey, noteHex(i.issuer_pubkey, i.recipient_pubkey, i.total, i.timestamp), i.signature)) bad.push('issuance');
  if (r.slice.amount > i.total) bad.push('slice');
  return [...bad, ...coverProblems(r)];
}
function coverProblems(r) {
  const b = r.backing, bad = [];
  if (b.type !== 'portable_guarantee_v2' || !b.terms) return bad;
  const gh = termsHash(b.terms);
  if (gh !== b.terms_hash) bad.push('guarantee_hash');
  if (b.terms.protocol !== GUARANTEE_PROTOCOL_V2 || b.terms.scope !== 'current_holder_of_deal' || b.terms.origin_deal_id !== r.slice.origin_deal_id || b.terms.issuer.id !== r.issuer.id) bad.push('guarantee_scope');
  if (!verifyMock(b.terms.backer.pubkey, textHex(guaranteeStatements.offer(gh)), b.offer_signature)) bad.push('offer_signature');
  if (!verifyMock(b.terms.creditor.pubkey, textHex(guaranteeStatements.accept(gh)), b.accept_signature)) bad.push('accept_signature');
  if (b.covered_units > Math.min(r.slice.amount, b.terms.cap.amount)) bad.push('covered_units');
  return bad;
}

function makeWorld({circulation = 'on'} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-231-'));
  dirs.push(dir);
  let t = Date.parse('2026-11-28T12:00:05.600Z');
  const edges = new Map(), reads = {ledger: 0};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: PILOT_DENOMINATION, ...n}; };
  const mkNote = (total, timestamp, signature, redeemed = 0) => ({amount_collected: String(total), amount_redeemed: String(redeemed), timestamp, signature, confirmation: {status: 'confirmed'}});
  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => V3_CAPS, refresh: async () => V3_CAPS,
    verify: async (pk, msgHex, signature) => verifyMock(pk, msgHex, signature),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: noteHex(issuer, recipient, total, timestamp)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: textHex(`PA:${issuer}>${recipient}:${priorTotal}@${priorTimestamp}->${timestamp}`)}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: BOX, confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => { reads.ledger += 1; return [...edges].map(([k, n]) => tracked(k, n)); },
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`;
      edges.set(k, mkNote(body.amount, body.timestamp, body.signature, Number(edges.get(k)?.amount_redeemed ?? 0)));
      return {status: 200, json: {success: true}};
    },
    transfer: async body => {
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(edges.get(fk)?.amount_redeemed ?? 0)));
      edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(edges.get(tk)?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation, trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});

  const person = handle => {
    const agentToken = 'vpa_' + hex(16), ownerToken = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: '02' + hex(32),
      status: 'active', created_at: iso(t), owner_token_hash: sha(ownerToken), agent_token_hash: sha(agentToken), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 500, max_issue_outstanding: 1000, max_accept_per_deal: 500, max_accept_per_issuer: 1000,
        approve_above: 1e9, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    pilot.save();
    p.tokens = {agent: agentToken, owner: ownerToken};
    return p;
  };

  // `proposer` (the payer unless given) offers a deal payer -> payee of `amount`.
  const propose = async (payer, payee, amount, {proposer = payer, extra = {}} = {}) => {
    t += 5000;
    const tm = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: 'vd_' + hex(8),
      version: 1, prior_terms_hash: null, nonce: hex(16), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey},
      payee: {id: payee.id, pubkey: payee.pubkey}, service: {title: 'work', description: 'synthetic job', deliverable: 'text'},
      price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY),
      deliver_by: iso(t + 2 * DAY), ...extra};
    const h = termsHash(tm);
    await pilot.propose(proposer, {terms: tm, terms_hash: h, signature: signStmt(proposer, statements.propose(h))});
    return {dealId: tm.deal_id, termsHash: h, terms: tm};
  };
  const accept = (who, d) => pilot.accept(who, d.dealId, {terms_hash: d.termsHash, signature: signStmt(who, statements.accept(d.termsHash))});
  const deliver = async (payee, d) => {
    const content = `${SECRET} for ${d.dealId}`, dSha = sha(content);
    await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: dSha, signature: signStmt(payee, statements.deliver(d.termsHash, dSha))});
    d.deliverableSha = dSha;
  };
  // A pays B `amount` with its own note: an origin lot.
  const issue = async (payer, payee, amount, opts) => {
    const d = await propose(payer, payee, amount, opts);
    await accept(opts?.proposer === payee ? payer : payee, d);
    await deliver(payee, d);
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, d.dealId, {bound: true});
    await pilot.complete(payer, d.dealId, {terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      signature: signStmt(payer, statements.complete(d.termsHash, d.deliverableSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(payer.pubkey, tpl.message_hex), prior_total: tpl.prior_total,
        prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(payer.pubkey, tpl.prior_message_hex)}});
    return d.dealId;
  };
  // The holder signs its part of paying deal `d` (delivered) with `issuer`'s note; the others' consents are left to do.
  const payStart = async (issuer, holder, d) => {
    t += 5000;
    const tpl = await pilot.transferTemplate(holder, d.dealId, issuer.id);
    const fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const res = await pilot.payByTransfer(holder, d.dealId, {issuer_id: issuer.id, terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: signStmt(holder, statements.complete(d.termsHash, d.deliverableSha)),
      pay_signature: signStmt(holder, circulationStatements.pay(d.dealId, tpl.quote_digest)),
      signatures: Object.fromEntries([`${fe}:prior`, `${fe}:new`, `${te}:new`].map(k => [k, makeSig(holder.pubkey, tpl.messages[k])]))});
    return {transferId: res.transfer.id, tpl, fe, te};
  };
  const payFinish = async (issuer, payee, {transferId, tpl, fe, te}) => {
    const signed = (who, keys) => ({signatures: Object.fromEntries(keys.map(k => [k, makeSig(who.pubkey, tpl.messages[k])]))});
    await pilot.submitConsent(issuer, transferId, signed(issuer, [`${fe}:new`, `${te}:new`]));
    await pilot.submitConsent(payee, transferId, signed(payee, [`${te}:prior`, `${te}:new`]));
    assert.equal(pilot.transfer(transferId).state, 'applied');
  };
  // holder pays payee `amount` with `issuer`'s note, all the way.
  const passOn = async (issuer, holder, payee, amount) => {
    const d = await propose(holder, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    await payFinish(issuer, payee, await payStart(issuer, holder, d));
    return d.dealId;
  };

  const guarantee = async (backer, issuer, creditor, cap, more) => {
    const terms = {protocol: GUARANTEE_PROTOCOL_V2, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + hex(8),
      nonce: hex(16), backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey},
      creditor: {id: creditor.id, pubkey: creditor.pubkey}, cap: {amount: cap, unit: pilot.unit}, due_at: iso(t - 60_000),
      expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more};
    const h = termsHash(terms);
    await pilot.guarantees.offer(backer, {terms, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(creditor, terms.guarantee_id, {terms_hash: h, signature: signStmt(creditor, guaranteeStatements.accept(h))});
    return pilot.s.guarantees[terms.guarantee_id];
  };
  const portable = (backer, issuer, creditor, dealId, cap) => guarantee(backer, issuer, creditor, cap,
    {scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});

  const optIn = (level, ...who) => { for (const p of who) pilot.setMandate(p, {receipt_disclosure: level}); };

  // GET over HTTP, with a participant's agent token (or `token`), or none.
  let base = null;
  const listen = async () => {
    if (base) return base;
    const routes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}});
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return (base = `http://127.0.0.1:${server.address().port}/pilot/v1`);
  };
  const get = async (route, {who = null, token = who?.tokens.agent ?? null, method = 'GET'} = {}) => {
    const r = await fetch(`${await listen()}${route}`, {method, headers: token ? {authorization: `Bearer ${token}`} : {}});
    const text = await r.text();
    return {status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers};
  };
  const receipt = (dealId, holder, opts) => get(`/deals/${dealId}/receipt?holder=${holder.id}`, opts);

  return {pilot, edges, reads, person, propose, accept, deliver, issue, payStart, payFinish, passOn, guarantee, portable, optIn, get, receipt,
    mkNote, advance: ms => { t += ms; }, get t() { return t; }};
}

const NOT_FOUND = {error: 'not_found', message: RECEIPT_NOT_FOUND};
const is404 = (r, what) => { assert.equal(r.status, 404, what); assert.deepEqual(r.body, NOT_FOUND, what); };
const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

test('1: the original creditor gets a complete receipt of its own slice; everyone else the same 404 with nothing read', async () => {
  const w = makeWorld();
  const [A, B, C] = ['r-issuer', 'r-holder', 'r-stranger'].map(w.person);
  const D = await w.issue(A, B, 50);

  const r = ok(await w.receipt(D, B, {who: B}));
  assert.equal(r.protocol, RECEIPT_PROTOCOL);
  assert.equal(r.network, NETWORK);
  assert.equal(r.complete, true);
  assert.deepEqual(r.issuer, {id: A.id, handle: A.handle, pubkey: A.pubkey});
  assert.deepEqual(r.holder, {id: B.id, handle: B.handle, pubkey: B.pubkey});
  assert.deepEqual(r.slice, {lot_id: D, origin_deal_id: D, amount: 50, unit: w.pilot.unit});
  assert.deepEqual(Object.keys(r.origin.agreement).sort(), ['acceptor_signature', 'proposer_signature', 'terms', 'terms_hash']);
  assert.deepEqual(r.origin.agreement.terms, w.pilot.deal(D).agreement.terms, 'the whole signed terms, nothing redacted');
  assert.deepEqual(Object.keys(r.origin.issuance).sort(), ['denomination', 'issuer_pubkey', 'recipient_pubkey', 'signature', 'timestamp', 'total', 'tracker_nft_id']);
  assert.equal(r.origin.issuance.total, 50);
  assert.deepEqual([r.origin.issuance.tracker_nft_id, r.origin.issuance.denomination], [NFT, PILOT_DENOMINATION], 'the tracker and unit it is signed for');
  assert.deepEqual(r.transfer_chain, []);
  assert.deepEqual(r.backing, {type: 'none'});
  const a = r.server_attestation;
  assert.equal(a.signed, false);
  assert.match(a.means, /unsigned statement/i);
  assert.equal(a.as_of, iso(w.t));
  assert.equal(a.journal_seq, w.pilot.s.origin_lots_meta.last_seq);
  assert.equal(a.tracker_state, `ergo-box:${BOX}`);
  assert.deepEqual([a.movable_units, a.covered_units, a.guarantee_state, a.access], [50, 0, null, 'holder']);
  assert.deepEqual([a.holder_is_original_creditor, a.holder_key_current, a.issuer_key_current, a.ledger_confirmation], [true, true, true, 'confirmed']);
  assert.deepEqual(a.undisclosed, []);
  assert.deepEqual(stranger(r), []);
  assert.equal(JSON.stringify(r).includes(SECRET), false, 'never delivery content');

  // The owner token gets the same; HEAD with a token is refused (never authenticated), HEAD without one is the 404.
  assert.deepEqual(ok(await w.receipt(D, B, {token: B.tokens.owner})).origin, r.origin);
  assert.equal((await w.receipt(D, B, {who: B, method: 'HEAD'})).status, 405);
  assert.equal((await w.receipt(D, B, {method: 'HEAD'})).status, 404);
  assert.equal((await w.receipt(D, B, {token: 'vpa_' + hex(16)})).status, 401);
  assert.equal((await w.get(`/deals/${D}/receipt`, {who: B})).status, 400);
  assert.equal((await w.get(`/deals/${D}/receipt?holder=${B.handle}`, {who: B})).status, 400);

  // Not offered, not public: the same 404 for a stranger, the issuer (another holder's slice), anyone with no token, an
  // unknown deal, an unknown holder and a holder with no units; none of them reads the tracker.
  const before = w.reads.ledger;
  is404(await w.receipt(D, B), 'anonymous');
  is404(await w.receipt(D, B, {who: C}), 'stranger');
  is404(await w.receipt(D, B, {who: A}), 'the issuer, asking about another holder');
  is404(await w.receipt('vd_' + 'f'.repeat(16), B, {who: B}), 'unknown deal');
  is404(await w.get(`/deals/${D}/receipt?holder=vp_${'0'.repeat(12)}`, {who: B}), 'unknown holder');
  is404(await w.receipt(D, C, {who: C}), 'a holder with no units');
  assert.equal(w.reads.ledger, before, 'a refused request reads no tracker');

  // A public opt-in of the holder alone gives the slice, not the parties' signed proofs; of all of them, the proofs too.
  w.optIn('public', B);
  const pub = ok(await w.receipt(D, B));
  assert.equal(pub.complete, false);
  assert.deepEqual(pub.origin, {agreement: null, issuance: null});
  assert.deepEqual(pub.server_attestation.undisclosed, ['origin.agreement', 'origin.issuance']);
  assert.equal(pub.server_attestation.access, 'public');
  w.optIn('offerees', A);
  assert.equal(ok(await w.receipt(D, B)).complete, false, "'offerees' is not public");
  w.optIn('public', A);
  const all = ok(await w.receipt(D, B));
  assert.equal(all.complete, true);
  assert.deepEqual(stranger(all), []);
  assert.equal(JSON.stringify(all).includes(SECRET), false);
  w.optIn('parties', A, B);
  assert.equal(w.pilot.s.participants[A.id].mandate.receipt_disclosure, undefined, "'parties' is the absent default");
  is404(await w.receipt(D, B), 'opting out ends it');
});

test('2: the payee of the holder\'s offer gets the slice; signed proofs once the issuer opted in; pointers on the views', async () => {
  const w = makeWorld();
  const [A, B, C, X] = ['o-issuer', 'o-holder', 'o-payee', 'o-other'].map(w.person);
  const D = await w.issue(A, B, 20);
  const pi = {payment_issuer: {id: A.id, pubkey: A.pubkey}};

  // C proposes that B pay with A's note: B has offered nothing yet.
  const asked = await w.propose(B, C, 6, {proposer: C, extra: pi});
  is404(await w.receipt(D, B, {who: C}), 'the payer has not signed');
  assert.equal((await w.pilot.dealView(w.pilot.deal(asked.dealId), C)).payment_issuer.note_receipt, undefined);
  await w.pilot.decline(B, asked.dealId, {terms_hash: asked.termsHash, signature: signStmt(B, statements.decline(asked.termsHash, ''))});

  // B offers to pay C with A's note.
  const E = await w.propose(B, C, 6, {extra: pi});
  const seen = await w.pilot.dealView(w.pilot.deal(E.dealId), C);
  const pointer = seen.payment_issuer.note_receipt;
  assert.equal(pointer.protocol, RECEIPT_PROTOCOL);
  assert.deepEqual([pointer.holder.id, pointer.issuer.id, pointer.offered_units, pointer.units_without_receipt], [B.id, A.id, 6, 0]);
  assert.deepEqual(pointer.receipts, [{origin_deal_id: D, units: 6, receipt_url: `/pilot/v1/deals/${D}/receipt?holder=${B.id}`}]);
  assert.deepEqual((await w.pilot.dealView(w.pilot.deal(E.dealId), B)).payment_issuer.note_receipt, pointer, 'the payer sees what it offers');
  const r = ok(await w.get(pointer.receipts[0].receipt_url.slice('/pilot/v1'.length), {who: C}));
  assert.equal(r.server_attestation.access, 'offeree');
  assert.equal(r.complete, false);
  assert.equal(r.origin.agreement, null, 'the issuer has not opted in: A and B signed those terms');
  // M-115: the issuer's note says nothing of their deal, so C gets it as the holder does, and can check it.
  assert.deepEqual(r.origin.issuance, ok(await w.receipt(D, B, {who: B})).origin.issuance);
  assert.deepEqual(noteProblems(r), []);
  assert.deepEqual(r.server_attestation.undisclosed, ['origin.agreement']);
  assert.equal(JSON.stringify(r).includes(SECRET) || JSON.stringify(r).includes('"service"'), false, 'nothing of the deal\'s terms');
  assert.equal(r.slice.amount, 20, 'the whole slice of the lot');
  assert.equal(r.server_attestation.movable_units, 20);
  is404(await w.receipt(D, B, {who: X}), 'not offered to X');
  is404(await w.receipt(D, A, {who: C}), 'only the holder who offers');

  // The holder's own receipt is complete (it signed those terms), and it may hand it to C.
  assert.equal(ok(await w.receipt(D, B, {who: B})).complete, true);

  // A's owner allows offerees: B's offer is B's consent.
  w.optIn('offerees', A);
  const full = ok(await w.receipt(D, B, {who: C}));
  assert.equal(full.complete, true);
  assert.deepEqual(stranger(full), []);
  assert.equal(JSON.stringify(full).includes(SECRET), false);
  is404(await w.receipt(D, B, {who: X}), 'still not X');
  is404(await w.receipt(D, B), 'still not public');

  // The offer ends: so does C's access.
  await w.pilot.withdraw(B, E.dealId, {terms_hash: E.termsHash, signature: signStmt(B, statements.withdraw(E.termsHash))});
  is404(await w.receipt(D, B, {who: C}), 'withdrawn');

  // Terms naming no payment issuer: the offer is the transfer B signs when it pays, shown on GET /transfers/{vt}.
  const F = await w.propose(B, C, 7);
  await w.accept(C, F);
  await w.deliver(C, F);
  is404(await w.receipt(D, B, {who: C}), 'agreed and delivered, nothing offered yet');
  const tr = await w.payStart(A, B, F);
  const tview = ok(await w.get(`/transfers/${tr.transferId}`, {who: C}));
  assert.deepEqual(tview.note_receipt.receipts, [{origin_deal_id: D, units: 7, receipt_url: `/pilot/v1/deals/${D}/receipt?holder=${B.id}`}]);
  assert.equal(ok(await w.get(`/transfers/${tr.transferId}`, {who: A})).note_receipt, undefined, 'the issuer is not offered anything');
  assert.deepEqual((await w.pilot.dealView(w.pilot.deal(F.dealId), C)).payment.note_receipt, tview.note_receipt);
  assert.equal(ok(await w.receipt(D, B, {who: C})).complete, true);
  await w.payFinish(A, C, tr);
  assert.equal(ok(await w.get(`/transfers/${tr.transferId}`, {who: C})).note_receipt, undefined);
  is404(await w.receipt(D, B, {who: C}), 'paid: no offer left');

  // C now holds 7 units of D's lot: its own receipt, with the proofs only while A and B (who signed D) allow holders.
  const mine = ok(await w.receipt(D, C, {who: C}));
  assert.deepEqual([mine.slice.amount, mine.holder.id, mine.server_attestation.holder_is_original_creditor, mine.complete], [7, C.id, false, false]);
  assert.deepEqual([mine.origin.agreement, mine.origin.issuance.recipient_pubkey, noteProblems(mine)], [null, B.pubkey, []], 'the note A wrote to B, not their terms');
  w.optIn('offerees', B);
  const theirs = ok(await w.receipt(D, C, {who: C}));
  assert.equal(theirs.complete, true);
  assert.deepEqual(stranger(theirs), []);
  assert.equal(ok(await w.receipt(D, B, {who: B})).slice.amount, 13);
});

test('3: 100 face with 60 covered, 40 to C and 40 to D: covered 40 + 20 + 0, portable proofs, FIFO lots, conserved', async () => {
  const w = makeWorld();
  const [A, B, C, D2, G] = ['s-issuer', 's-holder', 's-first', 's-second', 's-backer'].map(w.person);
  const D = await w.issue(A, B, 100);
  const g = await w.portable(G, A, B, D, 60);
  const newer = await w.issue(A, B, 30);

  const pi = {payment_issuer: {id: A.id, pubkey: A.pubkey}};
  const E = await w.propose(B, C, 40, {extra: pi});
  // Offered 40 of the older lot: C may read that lot only. The accepted portable guarantee's terms and signatures are C's
  // to read in GET /guarantees/{id} already (M-108), so they are in (M-115); A and B's terms only once A allows (and B,
  // by offering).
  is404(await w.receipt(newer, B, {who: C}), 'FIFO would not move the newer lot');
  const quiet = ok(await w.receipt(D, B, {who: C}));
  const summary = ok(await w.get(`/guarantees/${g.id}`, {who: C}));
  assert.equal(summary.visibility, 'non_party_summary');
  assert.deepEqual(quiet.backing, {type: 'portable_guarantee_v2', terms: summary.terms, terms_hash: summary.terms_hash, offer_signature: summary.offer.signature,
    accept_signature: summary.acceptance.signature, covered_units: 60});
  assert.deepEqual([quiet.origin.agreement, quiet.complete, quiet.server_attestation.undisclosed], [null, false, ['origin.agreement']]);
  assert.deepEqual(noteProblems(quiet), []);
  w.optIn('offerees', A);
  const shown = ok(await w.receipt(D, B, {who: C}));
  assert.equal(shown.complete, true);
  assert.deepEqual(shown.backing.terms, g.terms);
  assert.deepEqual([shown.backing.covered_units, shown.server_attestation.covered_units, shown.server_attestation.guarantee_state], [60, 60, 'active']);
  assert.deepEqual(stranger(shown), []);
  await w.pilot.withdraw(B, E.dealId, {terms_hash: E.termsHash, signature: signStmt(B, statements.withdraw(E.termsHash))});
  w.optIn('parties', A);

  await w.passOn(A, B, C, 40);
  await w.passOn(A, B, D2, 40);
  const [rb, rc, rd] = [ok(await w.receipt(D, B, {who: B})), ok(await w.receipt(D, C, {who: C})), ok(await w.receipt(D, D2, {who: D2}))];
  assert.deepEqual([rc.slice.amount, rd.slice.amount, rb.slice.amount], [40, 40, 20]);
  assert.deepEqual([rc.backing.covered_units, rd.backing.covered_units], [40, 20]);
  assert.deepEqual(rb.backing, {type: 'none'}, "B's last 20 units carry no cover");
  assert.ok(rc.backing.covered_units + rd.backing.covered_units + rb.server_attestation.covered_units <= g.terms.cap.amount);
  // A covered holder sees the guarantee already (its own guarantee view), so its proof is in; so is the note (M-115);
  // the agreement is not.
  assert.deepEqual(rc.backing.terms, g.terms);
  assert.equal(rc.backing.offer_signature, g.offer.signature);
  assert.equal(rc.backing.accept_signature, g.acceptance.signature);
  assert.deepEqual([rc.origin.agreement, rc.origin.issuance.recipient_pubkey, noteProblems(rc)], [null, B.pubkey, []]);
  w.optIn('offerees', A, B);
  const full = ok(await w.receipt(D, D2, {who: D2}));
  assert.deepEqual(stranger(full), []);
  assert.equal(full.backing.covered_units, 20);
  // Nothing about another holder: no call, no other holder's id or units.
  assert.equal(JSON.stringify(full).includes(C.id), false);
  assert.equal(JSON.stringify(full).includes(SECRET), false);

  // An open call reserves C's units: they are neither movable nor counted as cover any more.
  const callId = 'vgc_' + hex(8);
  await w.pilot.guarantees.call(C, g.id, {call_id: callId, amount: 15, terms_hash: g.terms_hash, signature: signStmt(C, guaranteeStatements.call(g.terms_hash, callId, 15))});
  const called = ok(await w.receipt(D, C, {who: C}));
  assert.deepEqual([called.slice.amount, called.server_attestation.movable_units, called.backing.covered_units], [40, 25, 25]);
  assert.equal(JSON.stringify(ok(await w.receipt(D, D2, {who: D2}))).includes(callId), false, "never another holder's call");

  // Expired: no cover at all, for anyone.
  w.advance(6 * DAY);
  assert.deepEqual(ok(await w.receipt(D, D2, {who: D2})).backing, {type: 'none'});
  assert.equal(w.pilot.s.guarantees[g.id].state, 'expired');
});

test('M-115: a stranger offered the note, every default kept, gets the note and the portable proof to check, never the deal\'s terms', async () => {
  const w = makeWorld();
  const [A, B, C, G, X] = ['m-issuer', 'm-holder', 'm-stranger', 'm-backer', 'm-other'].map(w.person);
  const D = await w.issue(A, B, 30);
  const g = await w.portable(G, A, B, D, 20);
  const own = ok(await w.receipt(D, B, {who: B}));
  await w.propose(B, C, 25, {extra: {payment_issuer: {id: A.id, pubkey: A.pubkey}}});
  const r = ok(await w.receipt(D, B, {who: C}));
  assert.deepEqual([r.server_attestation.access, r.complete, r.server_attestation.undisclosed], ['offeree', false, ['origin.agreement']]);
  assert.equal(r.origin.agreement, null);
  assert.deepEqual([r.origin.issuance, r.backing], [own.origin.issuance, own.backing], 'the note and the guarantee proof, as the holder has them');
  assert.deepEqual(noteProblems(r), []);
  const tamper = f => { const x = structuredClone(r); f(x); return noteProblems(x); };
  assert.ok(tamper(x => { x.origin.issuance.total += 1; }).includes('issuance'));
  assert.ok(tamper(x => { x.origin.issuance.tracker_nft_id = 'ff'.repeat(32); }).includes('tracker'));
  assert.ok(tamper(x => { x.issuer.pubkey = B.pubkey; }).includes('issuer'));
  assert.ok(tamper(x => { x.backing.terms.cap.amount = 30; }).includes('guarantee_hash'));
  // Nothing of A and B's deal: its service, its delivery, its signed terms or their hash.
  const said = JSON.stringify(r);
  for (const secret of [SECRET, '"service"', 'synthetic job', w.pilot.deal(D).agreement.terms_hash, 'proposer_signature']) assert.equal(said.includes(secret), false, secret);
  // The proof is what C reads of the guarantee in GET /guarantees/{id}, and the book says so as that route does.
  const summary = ok(await w.get(`/guarantees/${g.id}`, {who: C}));
  assert.deepEqual([summary.visibility, summary.terms, summary.terms_hash, summary.offer.signature, summary.acceptance.signature],
    ['non_party_summary', r.backing.terms, r.backing.terms_hash, r.backing.offer_signature, r.backing.accept_signature]);
  const bound = await w.guarantee(G, A, B, 5, {protocol: GUARANTEE_PROTOCOL, covers: COVERS_DEALS, deals: [D]});
  const book = w.pilot.guarantees;
  assert.deepEqual([book.summaryShowsTerms(g, C), book.summaryShowsTerms(g, X), book.summaryShowsTerms(g, null), book.summaryShowsTerms(bound, C)],
    [true, true, false, false]);
  assert.equal('terms' in ok(await w.get(`/guarantees/${bound.id}`, {who: C})), false, 'a creditor-bound guarantee\'s terms stay with its parties');
  // Who gets a receipt is unchanged, and so is what a public one shows.
  is404(await w.receipt(D, B, {who: X}), 'not offered to X');
  w.optIn('public', B);
  const pub = ok(await w.receipt(D, B));
  assert.deepEqual([pub.origin, pub.backing.terms, pub.server_attestation.undisclosed],
    [{agreement: null, issuance: null}, null, ['origin.agreement', 'origin.issuance', 'backing']]);
});

test('4: a creditor-bound guarantee is named as not portable, never with its terms; release ends the portable kind', async () => {
  const w = makeWorld();
  const [A, B, C, G] = ['n-issuer', 'n-holder', 'n-payee', 'n-backer'].map(w.person);
  const D = await w.issue(A, B, 25);
  const bound = await w.guarantee(G, A, B, 10, {protocol: GUARANTEE_PROTOCOL, covers: COVERS_DEALS, deals: [D]});
  w.optIn('offerees', A, B, G);
  await w.propose(B, C, 5, {extra: {payment_issuer: {id: A.id, pubkey: A.pubkey}}});
  for (const r of [ok(await w.receipt(D, B, {who: B})), ok(await w.receipt(D, B, {who: C}))]) {
    assert.deepEqual(r.backing, {type: 'creditor_bound_not_portable'});
    assert.deepEqual([r.server_attestation.covered_units, r.server_attestation.guarantee_state], [0, null]);
    assert.equal(JSON.stringify(r).includes(bound.id) || JSON.stringify(r).includes(G.id), false, 'neither the guarantee nor its backer');
  }

  // A released portable guarantee covers nothing, and the v1 guarantee that names D does not cover this other deal.
  const D3 = await w.issue(A, B, 8);
  const g = await w.portable(G, A, B, D3, 8);
  assert.equal(ok(await w.receipt(D3, B, {who: B})).backing.covered_units, 8);
  await w.pilot.guarantees.release(B, g.id, {terms_hash: g.terms_hash, signature: signStmt(B, guaranteeStatements.release(g.terms_hash))});
  assert.deepEqual(ok(await w.receipt(D3, B, {who: B})).backing, {type: 'none'});

  // A guarantee of whatever A owes B covers B's slices while B holds them, and says nothing about another holder's.
  await w.guarantee(G, A, B, 6, {protocol: GUARANTEE_PROTOCOL, covers: COVERS});
  assert.deepEqual(ok(await w.receipt(D3, B, {who: B})).backing, {type: 'creditor_bound_not_portable'});
  await w.passOn(A, B, C, 25);                                 // FIFO: D's units move first
  assert.deepEqual(ok(await w.receipt(D, C, {who: C})).backing, {type: 'creditor_bound_not_portable'}, 'D is still named by its deal guarantee');
  await w.passOn(A, B, C, 8);                                  // then D3's
  assert.deepEqual(ok(await w.receipt(D3, C, {who: C})).backing, {type: 'none'}, "B's guarantee is not C's");
});

test('5: any tampered term, signature or party fails a stranger\'s checks', async () => {
  const w = makeWorld();
  const [A, B, G] = ['t-issuer', 't-holder', 't-backer'].map(w.person);
  const D = await w.issue(A, B, 12, {proposer: B});       // the payee proposed: the stranger reads that from the terms
  await w.portable(G, A, B, D, 12);
  const r = ok(await w.receipt(D, B, {who: B}));
  assert.deepEqual(stranger(r), []);
  const tamper = f => { const x = structuredClone(r); f(x); return stranger(x); };
  assert.ok(tamper(x => { x.origin.agreement.terms.price.amount = 120; }).includes('terms_hash'));
  assert.ok(tamper(x => { x.origin.agreement.terms.price.amount = 120; x.origin.agreement.terms_hash = termsHash(x.origin.agreement.terms); }).includes('proposer_signature'));
  assert.ok(tamper(x => { x.origin.agreement.proposer_signature = x.origin.agreement.acceptor_signature; }).includes('proposer_signature'));
  assert.ok(tamper(x => { x.origin.issuance.total += 1; }).includes('issuance'));
  assert.ok(tamper(x => { x.issuer.pubkey = B.pubkey; }).includes('parties'));
  assert.ok(tamper(x => { x.slice.amount = 13; }).includes('slice'));
  assert.ok(tamper(x => { x.backing.terms.cap.amount = 100; }).includes('guarantee_hash'));
  assert.ok(tamper(x => { x.backing.offer_signature = x.backing.accept_signature; }).includes('offer_signature'));
  assert.ok(tamper(x => { x.backing.covered_units = 13; }).includes('covered_units'));
  // The receipt is a copy: changing it changes nothing on the server.
  r.origin.agreement.terms.price.amount = 999;
  assert.equal(w.pilot.deal(D).agreement.terms.price.amount, 12);
});

test('6: nothing private is anywhere; unreconciled edges and rotated keys; the route exists only with circulation on', async () => {
  const w = makeWorld();
  const [A, B, C] = ['p-issuer', 'p-holder', 'p-payee'].map(w.person);
  const D = await w.issue(A, B, 9);
  w.optIn('public', A, B);
  w.pilot.setMandate(B, {objective: 'PRIVATE-OBJECTIVE-91c2', receipt_disclosure: 'public'});
  const E = await w.propose(B, C, 4, {extra: {payment_issuer: {id: A.id, pubkey: A.pubkey}}});
  const pub = ok(await w.receipt(D, B)), offered = ok(await w.receipt(D, B, {who: C}));
  const view = await w.pilot.dealView(w.pilot.deal(E.dealId), C);
  for (const x of [pub, offered, view.payment_issuer.note_receipt]) {
    const s = JSON.stringify(x);
    // Values, then keys (a signed term may say "delivery" in its own words: consideration credit_note_on_delivery_accepted).
    for (const secret of [SECRET, 'PRIVATE-OBJECTIVE', A.tokens.agent, A.tokens.owner, B.tokens.agent, B.tokens.owner, sha(B.tokens.owner),
      '"mandate', '"delivery"', '"content"', '"approval', '"history"', 'max_accept_per_deal', 'client_features']) assert.equal(s.includes(secret), false, `${secret} must not appear`);
  }
  // An anonymous public read is CORS-readable like the other public reads; one with a token is not.
  assert.equal((await w.receipt(D, B)).headers.get('access-control-allow-origin'), '*');
  assert.equal((await w.receipt(D, B, {who: C})).headers.get('access-control-allow-origin'), null);

  // The tracker's row disagrees with the journal: unavailable until it reconciles.
  const [k, n] = [...w.edges][0];
  w.edges.set(k, w.mkNote(Number(n.amount_collected) + 1, n.timestamp + 1, n.signature));
  is404(await w.receipt(D, B, {who: B}), 'unreconciled');
  w.edges.set(k, n);
  assert.equal(ok(await w.receipt(D, B, {who: B})).slice.amount, 9);

  // A redemption retires units before the receipt is made.
  w.edges.set(k, {...n, amount_redeemed: '5'});
  assert.equal(ok(await w.receipt(D, B, {who: B})).slice.amount, 4);
  w.edges.set(k, {...n, amount_redeemed: '9'});
  is404(await w.receipt(D, B, {who: B}), 'nothing left of the slice');

  // A rotated holder key: the slice stays under the old key, frozen.
  const D4 = await w.issue(A, B, 3);
  const q = w.pilot.s.participants[B.id], old = q.pubkey;
  q.past_pubkeys = [{pubkey: old, revoked_at: iso(w.t)}];
  q.pubkey = '02' + hex(32);
  const frozen = ok(await w.receipt(D4, q, {who: B}));
  assert.equal(frozen.holder.pubkey, old);
  assert.deepEqual([frozen.server_attestation.holder_key_current, frozen.server_attestation.movable_units], [false, 0]);

  // The owner field takes the three values only; without circulation the route does not exist and the field is ignored.
  assert.throws(() => w.pilot.setMandate(A, {receipt_disclosure: 'everyone'}), e => e instanceof PilotError && e.code === 'invalid_field');
  const off = makeWorld({circulation: 'off'});
  const [A2, B2] = ['f-issuer', 'f-holder'].map(off.person);
  assert.equal((await off.receipt('vd_' + 'a'.repeat(16), B2, {who: B2})).status, 404);
  assert.equal((await off.receipt('vd_' + 'a'.repeat(16), B2)).status, 401, 'as any unknown route');
  off.pilot.setMandate(A2, {receipt_disclosure: 'public'});
  assert.equal(off.pilot.s.participants[A2.id].mandate.receipt_disclosure, undefined);
});

test('the snapshot is taken under the write lock: a transfer applying cannot tear it', async () => {
  const w = makeWorld();
  const [A, B, C] = ['l-issuer', 'l-holder', 'l-payee'].map(w.person);
  const D = await w.issue(A, B, 30);
  const d = await w.propose(B, C, 10);
  await w.accept(C, d);
  await w.deliver(C, d);
  const tr = await w.payStart(A, B, d);
  const [r] = await Promise.all([noteReceipt(w.pilot, {dealId: D, holderId: B.id, viewer: B}), w.payFinish(A, C, tr)]);
  assert.ok([30, 20].includes(r.slice.amount), `a whole state, before or after: ${r.slice.amount}`);
  assert.equal(r.slice.amount, r.server_attestation.movable_units);
});
