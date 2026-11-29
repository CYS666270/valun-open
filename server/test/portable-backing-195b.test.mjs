// #195(b): valun-guarantee/2 opt-in portable deal-note backing (`scope: "current_holder_of_deal"`).
// Verifies all cases from Codex's approved specification:
//   1. Explicit opt-in, /pilot/v1/info advertisement, and signed-term tampering / invalid-combination refusal
//      (including paid_by_transfer, dead deals, payment_issuer deals, and pre-issuance activation vs exhaustion);
//   2. Legacy valun-guarantee/1 and valun-guarantee/2 `scope: "creditor"` never following transfers;
//   3. Full A -> B -> C and multi-hop A -> B -> C -> D transfers over HTTP, holder/non-party views, open-call unit
//      freezing (transfer, set-off, redemption), and calling + honoring directly to C/D with held_for_backers on C/D;
//   4. Partial split 100 face / 60 cap -> 40 to C (40 covered) + 40 to D (20 covered) + 20 with B (0 covered),
//      competing holders racing calls, overlapping guarantees, multi-lot FIFO, and backer obligation counted once;
//   5. Set-off & redemption retiring FIFO units and extinguishing cover without refilling;
//   6. Holder-specific `release` relinquishing only C's 40 without touching D's 20, transitioning to `released` when 0 left;
//   7. Post-issuance partial-transfer acceptance, reconciliation fail-closed (`outcome_unknown` / edge mismatch),
//      restart persistence (`new Pilot(...)` over saved state), and strict conservation `unclaimed + claimed <= cap` after every step.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {
  Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL,
  termsHash, statements, circulationStatements, guaranteeStatements,
} from '../lib/pilot/core.mjs';
import {
  GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_DEALS, COVERS_PORTABLE_DEAL,
} from '../lib/pilot/guarantees.mjs';
import {
  assertPortableConservation, isPortableGuarantee, totalUnclaimedCovered,
  holderLotUnits, holderUnclaimedCovered, restoreLapsedPortableCall, reconciledPair,
} from '../lib/pilot/lots.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';
import {roomOf} from '../lib/pilot/card.mjs';
import * as J from '../lib/pilot/journal.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });

const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 864e5;
const PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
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

// Deterministic key-bound mock signatures so wrong-signer / tampered-message attempts fail `basis.verify`!
function makeSig(pubkey, msgHex) {
  const mac = crypto.createHmac('sha256', Buffer.from(pubkey, 'utf8')).update(String(msgHex)).digest('hex');
  return '02' + mac + mac; // 02 + 128 hex chars
}
function verifySig(pubkey, msgHex, signature) {
  return typeof signature === 'string' && signature === makeSig(pubkey, msgHex);
}
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const signStmt = (p, stmt) => makeSig(p.pubkey, textHex(stmt));

function assertConservationEverywhere(pilot) {
  assertPortableConservation(pilot);
  for (const g of Object.values(pilot.s.guarantees || {})) {
    if (!isPortableGuarantee(g)) continue;
    const unclaimed = totalUnclaimedCovered(pilot, g);
    const claimed = g.calls
      .filter(c => ['open', 'issuing', 'failed', 'honored'].includes(c.state))
      .reduce((a, c) => a + c.amount, 0);
    assert.ok(
      unclaimed + claimed <= g.terms.cap.amount,
      `conservation invariant on ${g.id}: unclaimed(${unclaimed}) + claimed(${claimed}) <= cap(${g.terms.cap.amount})`,
    );
  }
}

function makeWorld({dir = null, startTime = Date.parse('2026-11-28T12:00:05.600Z'), edgesInit = null} = {}) {
  const storeDir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'valun-195b-'));
  if (!dir) dirs.push(storeDir);
  let t = startTime;
  const edges = edgesInit ?? new Map();
  const tracked = (k, n) => {
    const [i, r] = k.split('>');
    return {issuer_pubkey: i, recipient_pubkey: r, denomination: PILOT_DENOMINATION, ...n};
  };
  const mkNote = (total, timestamp, signature, redeemed = 0) => ({
    amount_collected: String(total),
    amount_redeemed: String(redeemed),
    timestamp,
    signature,
    confirmation: {status: 'confirmed'},
  });
  let transferMode = 'ok';
  const basis = {
    nft: NFT,
    denomination: PILOT_DENOMINATION,
    capabilities: async () => V3_CAPS,
    refresh: async () => V3_CAPS,
    verify: async (pk, msgHex, signature) => verifySig(pk, msgHex, signature),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({
      message_hex: Buffer.from(`NOTE:${issuer}>${recipient}:${total}@${timestamp}`, 'utf8').toString('hex'),
    }),
    priorAckMessage: async ({issuer, recipient, total, priorTimestamp, timestamp}) => ({
      message_hex: Buffer.from(`PA:${issuer}>${recipient}:${total}@${priorTimestamp}->${timestamp}`, 'utf8').toString('hex'),
    }),
    proof: async () => ({key: '00'.repeat(32), value: '00'.repeat(8), proof: '00', tracker_state_digest: '00'.repeat(33)}),
    note: async (i, r) => {
      const n = edges.get(`${i}>${r}`);
      return n ? tracked(`${i}>${r}`, n) : null;
    },
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    api: async (method, route, body) => {
      if (method === 'POST' && route === '/notes') {
        const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`;
        const prev = edges.get(k);
        edges.set(k, mkNote(body.amount, body.timestamp, body.signature, Number(prev?.amount_redeemed ?? 0)));
        return {status: 200, ok: true, json: {success: true}};
      }
      return {status: 404, ok: false, json: {code: 'not_found'}};
    },
    transfer: async body => {
      if (transferMode === 'corrupt_unknown') {
        // Move `to` edge past T to an unexpected total/sig so classifyEdge yields 'unknown'.
        const toK = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
        edges.set(toK, mkNote(body.to_prior_total + body.amount + 7, body.timestamp + 1000, '02' + hex(64), 0));
        return {status: 500, success: false, code: 'internal', error: 'unknown', data: null};
      }
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`;
      const tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      const prevF = edges.get(fk), prevT = edges.get(tk);
      edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(prevF?.amount_redeemed ?? 0)));
      edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(prevT?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
    setoff: async body => {
      const list = body.edges ?? [];
      for (const e of list) {
        const k = `${e.issuer_pubkey}>${e.recipient_pubkey}`;
        const prev = edges.get(k);
        const newTotal = Number(prev?.amount_collected ?? 0) - Number(e.decrease ?? 0);
        edges.set(k, mkNote(newTotal, e.timestamp ?? body.timestamp, e.issuer_signature, Number(prev?.amount_redeemed ?? 0)));
      }
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };

  const makePilot = () => new Pilot({
    store: new PilotStore(storeDir),
    basis,
    now: () => t,
    circulation: 'on',
    trackerCaps: V3_CAPS,
    trackerSha256: PIN,
    trackerPins: [PIN],
    log: () => {},
  });
  let pilot = makePilot();

  const person = (handle, mandateExtra = {}) => {
    const agentTok = 'vpa_' + hex(16), ownerTok = 'vpo_' + hex(16);
    const p = {
      id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '',
      pubkey: '02' + hex(32), status: 'active', created_at: iso(t),
      owner_token_hash: sha(ownerTok), agent_token_hash: sha(agentTok), enrollment: null,
      mandate: {
        ...DEFAULT_MANDATE,
        max_issue_per_deal: 500, max_issue_outstanding: 1000,
        max_accept_per_deal: 500, max_accept_per_issuer: 1000,
        approve_above: 1e9, review_deliveries: false,
        auto_clear: true, novate_own_debt: true, accept_transfers: true,
        accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked',
        ...mandateExtra,
      },
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)},
    };
    pilot.s.participants[p.id] = p;
    pilot.save();
    return Object.assign(p, {agentToken: agentTok, ownerToken: ownerTok});
  };

  const createAndDeliverDeal = async (payer, payee, amount, extraTerms = {}) => {
    t += 5000;
    const tm = {
      protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
      deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: payer.id,
      payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title: 'work', description: 'desc', deliverable: 'text'},
      price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
      offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY),
      ...extraTerms,
    };
    const h = termsHash(tm);
    await pilot.propose(payer, {terms: tm, terms_hash: h, signature: signStmt(payer, statements.propose(h))});
    await pilot.accept(payee, tm.deal_id, {terms_hash: h, signature: signStmt(payee, statements.accept(h))});
    const content = `deliverable-${tm.deal_id}`, dSha = sha(content);
    await pilot.deliver(payee, tm.deal_id, {terms_hash: h, title: 'done', content, sha256: dSha, signature: signStmt(payee, statements.deliver(h, dSha))});
    return {dealId: tm.deal_id, termsHash: h, deliverableSha: dSha};
  };

  const issueDealNote = async (payer, payee, amount) => {
    const {dealId, termsHash: h, deliverableSha} = await createAndDeliverDeal(payer, payee, amount);
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, dealId, {bound: true});
    await pilot.complete(payer, dealId, {
      terms_hash: h,
      deliverable_sha256: deliverableSha,
      signature: signStmt(payer, statements.complete(h, deliverableSha)),
      credit_note: {
        total: tpl.total,
        timestamp: tpl.timestamp,
        signature: makeSig(payer.pubkey, tpl.message_hex),
        prior_total: tpl.prior_total,
        prior_timestamp: tpl.prior_timestamp,
        prior_signature: makeSig(payer.pubkey, tpl.prior_message_hex),
      },
    });
    assertConservationEverywhere(pilot);
    return dealId;
  };

  const transferNote = async (issuer, fromPayer, toPayee, amount) => {
    const {dealId, termsHash: h, deliverableSha} = await createAndDeliverDeal(fromPayer, toPayee, amount);
    t += 5000;
    const tpl = await pilot.transferTemplate(fromPayer, dealId, issuer.id);
    const fromE = tpl.from_edge.edge, toE = tpl.to_edge.edge;
    const signSlots = (who, slotKeys) => Object.fromEntries(slotKeys.map(k => [k, makeSig(who.pubkey, tpl.messages[k])]));
    const payRes = await pilot.payByTransfer(fromPayer, dealId, {
      issuer_id: issuer.id, terms_hash: h, deliverable_sha256: deliverableSha,
      timestamp: tpl.timestamp,
      from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp,
      quote_digest: tpl.quote_digest,
      completion_signature: signStmt(fromPayer, statements.complete(h, deliverableSha)),
      pay_signature: signStmt(fromPayer, circulationStatements.pay(dealId, tpl.quote_digest)),
      signatures: signSlots(fromPayer, [`${fromE}:prior`, `${fromE}:new`, `${toE}:new`]),
    });
    const trId = payRes.transfer.id;
    const issuerConsent = pilot.consentsFor(issuer).consents.find(x => x.id === trId);
    const payeeConsent = pilot.consentsFor(toPayee).consents.find(x => x.id === trId);
    await pilot.submitConsent(issuer, trId, {signatures: signSlots(issuer, [`${fromE}:new`, `${toE}:new`])});
    const finalRes = await pilot.submitConsent(toPayee, trId, {signatures: signSlots(toPayee, [`${toE}:prior`, `${toE}:new`])});
    assertConservationEverywhere(pilot);
    return {paymentDealId: dealId, transferId: trId, tpl, payRes, issuerConsent, payeeConsent, finalRes};
  };

  const portableTerms = (backer, issuer, creditor, originDealId, cap, overrides = {}) => ({
    protocol: GUARANTEE_PROTOCOL_V2,
    network: NETWORK,
    tracker_nft_id: NFT,
    denomination: PILOT_DENOMINATION,
    guarantee_id: 'vg_' + hex(8),
    nonce: hex(16),
    backer: {id: backer.id, pubkey: backer.pubkey},
    issuer: {id: issuer.id, pubkey: issuer.pubkey},
    creditor: {id: creditor.id, pubkey: creditor.pubkey},
    cap: {amount: cap, unit: pilot.unit},
    scope: 'current_holder_of_deal',
    origin_deal_id: originDealId,
    covers: COVERS_PORTABLE_DEAL,
    allocation: 'fifo',
    due_at: iso(t - 60_000),
    expires_at: iso(t + 5 * DAY),
    honor_within_hours: 24,
    offer_expires_at: iso(t + DAY),
    note: '',
    ...overrides,
  });

  const offerAndAccept = async (backer, creditor, termsObj) => {
    const h = termsHash(termsObj);
    await pilot.guarantees.offer(backer, {terms: termsObj, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
    assertConservationEverywhere(pilot);
    const view = await pilot.guarantees.accept(creditor, termsObj.guarantee_id, {terms_hash: h, signature: signStmt(creditor, guaranteeStatements.accept(h))});
    assertConservationEverywhere(pilot);
    return view;
  };

  const callGuarantee = async (holder, gId, amount) => {
    const g = pilot.s.guarantees[gId];
    const callId = 'vgc_' + hex(8);
    const res = await pilot.guarantees.call(holder, gId, {
      call_id: callId,
      amount,
      terms_hash: g.terms_hash,
      signature: signStmt(holder, guaranteeStatements.call(g.terms_hash, callId, amount)),
    });
    assertConservationEverywhere(pilot);
    return {callId, view: res};
  };

  const honorCall = async (backer, gId, callId) => {
    t += 5000;
    const g = pilot.s.guarantees[gId];
    const tpl = await pilot.guarantees.noteTemplate(backer, gId, callId, {bound: true});
    const res = await pilot.guarantees.honor(backer, gId, callId, {
      terms_hash: g.terms_hash,
      amount: tpl.amount,
      signature: signStmt(backer, guaranteeStatements.honor(g.terms_hash, callId, tpl.amount)),
      credit_note: {
        total: tpl.total,
        timestamp: tpl.timestamp,
        signature: makeSig(backer.pubkey, tpl.message_hex),
        prior_total: tpl.prior_total,
        prior_timestamp: tpl.prior_timestamp,
        prior_signature: makeSig(backer.pubkey, tpl.prior_message_hex),
      },
    });
    assertConservationEverywhere(pilot);
    return {tpl, view: res};
  };

  return {
    get pilot() { return pilot; },
    restart() {
      pilot = makePilot();
      assertConservationEverywhere(pilot);
      return pilot;
    },
    get t() { return t; },
    advance(ms) { t += ms; },
    setTransferMode(m) { transferMode = m; },
    storeDir, edges, mkNote, basis, person,
    createAndDeliverDeal, issueDealNote, transferNote,
    portableTerms, offerAndAccept, callGuarantee, honorCall,
  };
}

test('1 & 2: explicit opt-in, /pilot/v1/info advertisement, signed-term tampering & paid_by_transfer refusal, pre-issuance lifecycle, and v1 / v2 scope:"creditor" never following transfers', async () => {
  const w = makeWorld();
  const [A, B, C, G, X] = ['a-iss', 'b-cred', 'c-recv', 'g-back', 'x-third'].map(h => w.person(h));

  // Verify /pilot/v1/info over real HTTP server.
  const routes = createPilotRoutes({pilot: w.pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}});
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/pilot/v1`;
  try {
    const info = await (await fetch(`${base}/info`)).json();
    assert.equal(info.guarantees.protocol, GUARANTEE_PROTOCOL);
    assert.deepEqual(info.guarantees.supported_protocols, ['valun-guarantee/1', 'valun-guarantee/2', 'valun-guarantee/3']);
    assert.deepEqual(info.guarantees.supported_backing_levels, ['promise_only', 'shared_reserve']);
    assert.deepEqual(info.guarantees.scopes, ['creditor', 'current_holder_of_deal']);
  } finally {
    server.close();
  }

  const originId = await w.issueDealNote(A, B, 50);

  // Reject invalid combinations and extra unknown keys with 400 invalid_terms.
  const rejectTerms = async (mut, code = 'invalid_terms') => {
    const bad = mut(w.portableTerms(G, A, B, originId, 30));
    const h = termsHash(bad);
    await assert.rejects(
      w.pilot.guarantees.offer(G, {terms: bad, terms_hash: h, signature: signStmt(G, guaranteeStatements.offer(h))}),
      e => e.code === code && (code === 'invalid_terms' ? e.status === 400 : true),
      JSON.stringify(bad),
    );
  };
  await rejectTerms(t => ({...t, protocol: 'valun-guarantee/3'})); // /3 also signs backing_level, collateral_ref, surety_fee
  await rejectTerms(t => ({...t, protocol: 'valun-guarantee/4'}));
  await rejectTerms(t => ({...t, protocol: GUARANTEE_PROTOCOL})); // v1 forbids scope/origin_deal_id/allocation
  await rejectTerms(t => { const x = {...t}; delete x.scope; return x; });
  await rejectTerms(t => ({...t, scope: 'bearer'}));
  await rejectTerms(t => ({...t, extra_unknown_key: true}));
  await rejectTerms(t => { const x = {...t}; delete x.origin_deal_id; return x; });
  await rejectTerms(t => { const x = {...t}; delete x.allocation; return x; });
  await rejectTerms(t => ({...t, allocation: 'lifo'}));
  await rejectTerms(t => ({...t, covers: COVERS}));
  await rejectTerms(t => ({...t, covers: COVERS_DEALS, deals: [originId]}));
  await rejectTerms(t => ({...t, scope: 'creditor', covers: COVERS})); // still has origin_deal_id & allocation!
  await rejectTerms(t => ({...t, origin_deal_id: 'vd_' + 'f'.repeat(16)})); // unknown deal
  await rejectTerms(t => ({...t, issuer: {id: X.id, pubkey: X.pubkey}})); // wrong payer

  // Signed-term tampering: backer signs scope:"creditor", payload tampered to scope:"current_holder_of_deal".
  const cleanV2Cred = w.portableTerms(G, A, B, originId, 20, {scope: 'creditor', covers: COVERS});
  delete cleanV2Cred.origin_deal_id;
  delete cleanV2Cred.allocation;
  const credHash = termsHash(cleanV2Cred);
  const backerCredSig = signStmt(G, guaranteeStatements.offer(credHash));
  const tampered = w.portableTerms(G, A, B, originId, 20);
  await assert.rejects(
    w.pilot.guarantees.offer(G, {terms: tampered, terms_hash: credHash, signature: backerCredSig}),
    e => e.code === 'hash_mismatch' && e.status === 400,
  );
  await assert.rejects(
    w.pilot.guarantees.offer(G, {terms: tampered, terms_hash: termsHash(tampered), signature: backerCredSig}),
    e => e.code === 'bad_signature' && e.status === 403,
  );

  // Deal paid_by_transfer NEVER qualifies as an origin_deal_id (neither at offer nor at accept!).
  await w.issueDealNote(X, A, 20); // A holds X's note
  const paidByTr = await w.transferNote(X, A, B, 20); // Deal A->B paid by transferring X's note!
  assert.equal(w.pilot.deal(paidByTr.paymentDealId).status, 'paid_by_transfer');
  await rejectTerms(t => ({...t, origin_deal_id: paidByTr.paymentDealId}));

  // Offered while delivered, then A pays B by transfer BEFORE B accepts guarantee -> accept refused!
  await w.issueDealNote(X, A, 15);
  const preTrDeal = await w.createAndDeliverDeal(A, B, 15);
  const gPreTr = w.portableTerms(G, A, B, preTrDeal.dealId, 15);
  const hPreTr = termsHash(gPreTr);
  await w.pilot.guarantees.offer(G, {terms: gPreTr, terms_hash: hPreTr, signature: signStmt(G, guaranteeStatements.offer(hPreTr))});
  // Now A pays preTrDeal by transferring X's note to B!
  w.advance(5000);
  const tplPre = await w.pilot.transferTemplate(A, preTrDeal.dealId, X.id);
  const fe = tplPre.from_edge.edge, te = tplPre.to_edge.edge;
  const pr = await w.pilot.payByTransfer(A, preTrDeal.dealId, {
    issuer_id: X.id, terms_hash: preTrDeal.termsHash, deliverable_sha256: preTrDeal.deliverableSha,
    timestamp: tplPre.timestamp,
    from_prior_total: tplPre.from_edge.before.total, from_prior_timestamp: tplPre.from_edge.prior_timestamp,
    to_prior_total: tplPre.to_edge.before?.total ?? 0, to_prior_timestamp: tplPre.to_edge.prior_timestamp,
    quote_digest: tplPre.quote_digest,
    completion_signature: signStmt(A, statements.complete(preTrDeal.termsHash, preTrDeal.deliverableSha)),
    pay_signature: signStmt(A, circulationStatements.pay(preTrDeal.dealId, tplPre.quote_digest)),
    signatures: {[`${fe}:prior`]: makeSig(A.pubkey, tplPre.messages[`${fe}:prior`]), [`${fe}:new`]: makeSig(A.pubkey, tplPre.messages[`${fe}:new`]), [`${te}:new`]: makeSig(A.pubkey, tplPre.messages[`${te}:new`])},
  });
  await w.pilot.submitConsent(X, pr.transfer.id, {signatures: {[`${fe}:new`]: makeSig(X.pubkey, tplPre.messages[`${fe}:new`]), [`${te}:new`]: makeSig(X.pubkey, tplPre.messages[`${te}:new`])}});
  await w.pilot.submitConsent(B, pr.transfer.id, {signatures: {[`${te}:prior`]: makeSig(B.pubkey, tplPre.messages[`${te}:prior`]), [`${te}:new`]: makeSig(B.pubkey, tplPre.messages[`${te}:new`])}});
  assert.equal(w.pilot.deal(preTrDeal.dealId).status, 'paid_by_transfer');
  await assert.rejects(
    w.pilot.guarantees.accept(B, gPreTr.guarantee_id, {terms_hash: hPreTr, signature: signStmt(B, guaranteeStatements.accept(hPreTr))}),
    e => e.code === 'invalid_terms',
  );
  await w.pilot.guarantees.withdraw(G, gPreTr.guarantee_id, {terms_hash: hPreTr, signature: signStmt(G, guaranteeStatements.withdraw(hPreTr))});

  // Pre-issuance acceptance: coverage is 0 before note_issued, activates when note_issued; if disputed instead, 0 & scope_exhausted: true!
  const dPreOk = await w.createAndDeliverDeal(A, B, 25);
  const gPreOk = w.portableTerms(G, A, B, dPreOk.dealId, 20);
  const preView0 = await w.offerAndAccept(G, B, gPreOk);
  assert.equal(preView0.your_covered_units, 0);
  assert.equal(preView0.callable_now, 0);
  assert.equal(preView0.scope_exhausted, undefined);
  // Issue dPreOk's credit note -> portable cover activates automatically!
  w.advance(5000);
  const tplNote = await w.pilot.noteTemplate(A, dPreOk.dealId, {bound: true});
  await w.pilot.complete(A, dPreOk.dealId, {
    terms_hash: dPreOk.termsHash, deliverable_sha256: dPreOk.deliverableSha,
    signature: signStmt(A, statements.complete(dPreOk.termsHash, dPreOk.deliverableSha)),
    credit_note: {total: tplNote.total, timestamp: tplNote.timestamp, signature: makeSig(A.pubkey, tplNote.message_hex), prior_total: tplNote.prior_total, prior_timestamp: tplNote.prior_timestamp, prior_signature: makeSig(A.pubkey, tplNote.prior_message_hex)},
  });
  const preView1 = await w.pilot.guarantees.viewFor(B, gPreOk.guarantee_id);
  assert.equal(preView1.your_covered_units, 20);
  assert.equal(preView1.callable_now, 20);
  // Release gPreOk so we keep the rest of test 2 clean.
  await w.pilot.guarantees.release(B, gPreOk.guarantee_id, {terms_hash: termsHash(gPreOk), signature: signStmt(B, guaranteeStatements.release(termsHash(gPreOk)))});

  // Pre-issuance accepted guarantee where deal ends disputed -> coverage 0, scope_exhausted: true, 0 obligation!
  const dDisp = await w.createAndDeliverDeal(A, B, 15);
  const gDisp = w.portableTerms(G, A, B, dDisp.dealId, 15);
  await w.offerAndAccept(G, B, gDisp);
  await w.pilot.dispute(A, dDisp.dealId, {terms_hash: dDisp.termsHash, deliverable_sha256: dDisp.deliverableSha, reason: 'bad', signature: signStmt(A, statements.dispute(dDisp.termsHash, dDisp.deliverableSha, 'bad'))});
  const dispView = await w.pilot.guarantees.viewFor(G, gDisp.guarantee_id);
  assert.equal(dispView.currently_covered_debt, 0);
  assert.equal(dispView.scope_exhausted, true);
  assert.equal(roomOf(w.pilot, G, await w.pilot.ledger()).outstanding, 0);
  await w.pilot.guarantees.withdraw(G, gDisp.guarantee_id, {terms_hash: termsHash(gDisp), signature: signStmt(G, guaranteeStatements.withdraw(termsHash(gDisp)))});

  // Case 2: v1 and v2 `scope: "creditor"` NEVER follow transfers!
  const w2 = makeWorld();
  const [A2, B2, C2, G2] = ['a2-iss', 'b2-cred', 'c2-recv', 'g2-back'].map(h => w2.person(h));
  const d2 = await w2.issueDealNote(A2, B2, 40);
  const gv1 = {
    ...w2.portableTerms(G2, A2, B2, d2, 20),
    protocol: GUARANTEE_PROTOCOL, covers: COVERS_DEALS, deals: [d2],
  };
  delete gv1.scope; delete gv1.origin_deal_id; delete gv1.allocation;
  const gv2Cred = w2.portableTerms(G2, A2, B2, d2, 20, {scope: 'creditor', covers: COVERS});
  delete gv2Cred.origin_deal_id; delete gv2Cred.allocation;
  await w2.offerAndAccept(G2, B2, gv1);
  const v2CredAccepted = await w2.offerAndAccept(G2, B2, gv2Cred);
  assert.equal(v2CredAccepted.scope, 'creditor');
  assert.equal(v2CredAccepted.follows_note_transfers, false);

  const trCred = await w2.transferNote(A2, B2, C2, 40);
  assert.match(trCred.tpl.backing_warning, /does not follow the note/);
  assert.equal(trCred.tpl.portable_backing, undefined);
  assert.match(trCred.payeeConsent.backing_warning, /does not follow the note/);
  assert.equal(trCred.payeeConsent.portable_backing, undefined);

  // After transfer, C2 gets non-party summary with 0 cover on both v1 and v2 scope:'creditor', and A2 has 0 covered debt!
  const cSummaryV1 = await w2.pilot.guarantees.viewFor(C2, gv1.guarantee_id);
  const cSummaryV2 = await w2.pilot.guarantees.viewFor(C2, gv2Cred.guarantee_id);
  assert.equal(cSummaryV1.visibility, 'non_party_summary');
  assert.equal(cSummaryV1.effective_cover_for_you, 0);
  assert.equal(cSummaryV2.visibility, 'non_party_summary');
  assert.equal(cSummaryV2.scope, 'creditor');
  assert.equal(cSummaryV2.follows_note_transfers, false);
  assert.equal(cSummaryV2.effective_cover_for_you, 0);
  // #266: without public vouches the record gives the amounts only; with them on both sides, each entry (no creditor, no deal).
  const posA2 = await w2.pilot.publicPosition(A2);
  assert.equal(posA2.evidence.backing.backed_as_issuer.currently_covered_debt, 0);
  assert.deepEqual(posA2.evidence.backing.backed_as_issuer.guarantees, []);
  w2.pilot.setProfile(A2, {public_vouches: true});
  w2.pilot.setProfile(G2, {public_vouches: true});
  const listed = (await w2.pilot.publicPosition(A2)).evidence.backing.backed_as_issuer.guarantees;
  assert.deepEqual(
    listed.map(x => [x.guarantee_id, x.scope, x.follows_transfers, x.currently_covered_debt, x.creditor, x.deal_id]).sort(),
    [
      [gv1.guarantee_id, 'creditor', false, 0, null, null],
      [gv2Cred.guarantee_id, 'creditor', false, 0, null, null],
    ].sort(),
  );
});

test('3: full A -> B -> C -> D multi-hop over HTTP, portable_backing fields, open-call unit freezing (transfer, set-off, redemption), and calling + honoring directly to D with held_for_backers on D', async () => {
  const w = makeWorld();
  const [A, B, C, D, E, G] = ['mh-a', 'mh-b', 'mh-c', 'mh-d', 'mh-e', 'mh-g'].map(h => w.person(h));

  // Enable testnet-like redemption route testing on an HTTP server too.
  w.pilot.chain = {on_chain: true, node: null, explorer: 'https://testnet.ergoplatform.com', reserve_contract: 'addr'};
  w.basis.trackerState = async () => ({confirmed_box_id: 'f'.repeat(64), confirmed_height: 100});
  w.basis.redemptionBuild = async ({amount}) => ({
    partial_tx: {id: hex(32)}, new_already_redeemed: amount,
  });

  const routes = createPilotRoutes({pilot: w.pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}});
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/pilot/v1`;
  const api = async (method, p, {token = null, body = undefined} = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: {
        ...(token ? {authorization: `Bearer ${token}`} : {}),
        ...(body !== undefined ? {'content-type': 'application/json'} : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return {status: res.status, body: await res.json()};
  };

  try {
    // Issue 50 units on A -> B; G offers portable guarantee of 50 over HTTP, B accepts over HTTP.
    const originId = await w.issueDealNote(A, B, 50);
    const gt = w.portableTerms(G, A, B, originId, 50);
    const gh = termsHash(gt);
    const offered = await api('POST', '/guarantees', {
      token: G.agentToken,
      body: {terms: gt, terms_hash: gh, signature: signStmt(G, guaranteeStatements.offer(gh))},
    });
    assert.equal(offered.status, 201);
    const accepted = await api('POST', `/guarantees/${gt.guarantee_id}/accept`, {
      token: B.agentToken,
      body: {terms_hash: gh, signature: signStmt(B, guaranteeStatements.accept(gh))},
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.scope, 'current_holder_of_deal');
    assert.equal(accepted.body.origin_deal_id, originId);
    assert.equal(accepted.body.your_covered_units, 50);

    // Non-party E gets #245 summary with scope, origin_deal_id, follows_note_transfers: true, effective_cover_for_you: 0.
    const nonPartyE = await api('GET', `/guarantees/${gt.guarantee_id}`, {token: E.agentToken});
    assert.equal(nonPartyE.status, 200);
    assert.deepEqual(
      [nonPartyE.body.visibility, nonPartyE.body.scope, nonPartyE.body.origin_deal_id, nonPartyE.body.follows_note_transfers, nonPartyE.body.effective_cover_for_you],
      ['non_party_summary', 'current_holder_of_deal', originId, true, 0],
    );

    // Hop 1: B -> C (50 units). Check paymentOptions, transferTemplate, consentItem, transferView!
    const dBC = await w.createAndDeliverDeal(B, C, 50);
    const optsBC = await api('GET', `/deals/${dBC.dealId}/payment-options`, {token: B.agentToken});
    const aOpt = optsBC.body.held_notes.find(h => h.issuer.id === A.id);
    assert.equal(aOpt.backing_warning, undefined, 'no #195a warning when only portable cover is held');
    assert.equal(aOpt.portable_backing.follows_transfer, true);
    assert.equal(aOpt.portable_backing.moving_covered_amount, 50);
    assert.equal(aOpt.portable_backing.guarantees[0].guarantee_id, gt.guarantee_id);

    w.advance(5000);
    const tplBC = (await api('GET', `/deals/${dBC.dealId}/transfer-template?issuer=${A.id}`, {token: B.agentToken})).body;
    assert.equal(tplBC.backing_warning, undefined);
    assert.equal(tplBC.portable_backing.moving_covered_amount, 50);

    const fe1 = tplBC.from_edge.edge, te1 = tplBC.to_edge.edge;
    const payBC = await api('POST', `/deals/${dBC.dealId}/pay-by-transfer`, {
      token: B.agentToken,
      body: {
        issuer_id: A.id, terms_hash: dBC.termsHash, deliverable_sha256: dBC.deliverableSha,
        timestamp: tplBC.timestamp,
        from_prior_total: tplBC.from_edge.before.total, from_prior_timestamp: tplBC.from_edge.prior_timestamp,
        to_prior_total: 0, to_prior_timestamp: 0, quote_digest: tplBC.quote_digest,
        completion_signature: signStmt(B, statements.complete(dBC.termsHash, dBC.deliverableSha)),
        pay_signature: signStmt(B, circulationStatements.pay(dBC.dealId, tplBC.quote_digest)),
        signatures: {
          [`${fe1}:prior`]: makeSig(B.pubkey, tplBC.messages[`${fe1}:prior`]),
          [`${fe1}:new`]: makeSig(B.pubkey, tplBC.messages[`${fe1}:new`]),
          [`${te1}:new`]: makeSig(B.pubkey, tplBC.messages[`${te1}:new`]),
        },
      },
    });
    assert.equal(payBC.status, 200);
    assert.equal(payBC.body.transfer.portable_backing.moving_covered_amount, 50);
    const trBC = payBC.body.transfer.id;

    // C sees portable_backing in GET /consents and GET /transfers/:id!
    const cConsents = (await api('GET', '/consents', {token: C.agentToken})).body;
    const cItem = cConsents.consents.find(x => x.id === trBC);
    assert.equal(cItem.backing_warning, undefined);
    assert.equal(cItem.portable_backing.follows_transfer, true);
    assert.equal(cItem.portable_backing.moving_covered_amount, 50);
    const cTrView = (await api('GET', `/transfers/${trBC}`, {token: C.agentToken})).body;
    assert.equal(cTrView.portable_backing.moving_covered_amount, 50);

    await api('POST', `/consents/${trBC}`, {
      token: A.agentToken,
      body: {signatures: {[`${fe1}:new`]: makeSig(A.pubkey, tplBC.messages[`${fe1}:new`]), [`${te1}:new`]: makeSig(A.pubkey, tplBC.messages[`${te1}:new`])}},
    });
    await api('POST', `/consents/${trBC}`, {
      token: C.agentToken,
      body: {signatures: {[`${te1}:prior`]: makeSig(C.pubkey, tplBC.messages[`${te1}:prior`]), [`${te1}:new`]: makeSig(C.pubkey, tplBC.messages[`${te1}:new`])}},
    });

    // After B -> C: C is a recognized holder (`your_role: "holder"`, `your_covered_units: 50`, `callable_now: 50`), B has 0!
    const cList = (await api('GET', '/guarantees', {token: C.agentToken})).body;
    assert.equal(cList.length, 1);
    assert.equal(cList[0].your_role, 'holder');
    assert.equal(cList[0].your_covered_units, 50);
    assert.equal(cList[0].callable_now, 50);
    const bViewAfter1 = (await api('GET', `/guarantees/${gt.guarantee_id}`, {token: B.agentToken})).body;
    assert.equal(bViewAfter1.your_role, 'creditor');
    assert.equal(bViewAfter1.your_covered_units, 0);
    assert.equal(bViewAfter1.callable_now, 0);

    // Hop 2: C -> D (50 units)!
    await w.transferNote(A, C, D, 50);
    // C transferred all 50 without calling/releasing -> C now holds 0 covered units, D holds 50!
    const cAfterHop2 = (await api('GET', `/guarantees/${gt.guarantee_id}`, {token: C.agentToken})).body;
    assert.equal(cAfterHop2.visibility, 'non_party_summary');
    assert.equal(cAfterHop2.effective_cover_for_you, 0);

    const dView = (await api('GET', `/guarantees/${gt.guarantee_id}`, {token: D.agentToken})).body;
    assert.equal(dView.your_role, 'holder');
    assert.equal(dView.your_covered_units, 50);
    assert.equal(dView.callable_now, 50);
    assert.deepEqual(dView.holders_summary, {
      holder_count: 1, total_unclaimed_covered: 50, reserved_in_open_calls: 0,
      honored_total: 0, extinguished_total: 0, relinquished_total: 0,
    });

    // #197 publicParticipant / public_position of A still shows currently_covered_debt: 50 after two hops!
    const backedAsIssuer = async () => (await api('GET', `/participants/${A.id}`)).body.public_position.evidence.backing.backed_as_issuer;
    const biA = await backedAsIssuer();
    assert.equal(biA.currently_covered_debt, 50);
    assert.deepEqual([biA.portable_covered_debt, biA.creditor_bound_covered_debt, biA.by_type.guarantee_portable_deal.active], [50, 0, 1]);
    // #266: no entry, backer, creditor, guarantee or origin deal without public vouches; with them, an entry without creditor or deal.
    assert.deepEqual(biA.guarantees, []);
    for (const x of [G.handle, B.handle, gt.guarantee_id, originId]) assert.ok(!JSON.stringify(biA).includes(x), x);
    for (const p of [A, G]) w.pilot.setProfile(p, {public_vouches: true});
    const [entry] = (await backedAsIssuer()).guarantees;
    assert.deepEqual([entry.backer, entry.scope, entry.follows_transfers, entry.currently_covered_debt, entry.creditor, entry.deal_id, entry.origin_deal_id],
      [G.handle, 'current_holder_of_deal', true, 50, null, null, undefined]);
    for (const p of [A, G]) w.pilot.setProfile(p, {public_vouches: false});

    // #261(a): After two hops (B -> C -> D), D's checkPayer on A shows the portable guarantee in cover.guarantees!
    w.pilot.setMandate(A, {public_card: true});
    const chkD = (await api('GET', `/participants/${A.id}/check?amount=10&payee=${D.handle}`, {token: D.agentToken})).body;
    assert.equal(chkD.cover.for_held_notes, 50);
    assert.equal(chkD.cover.guarantees.length, 1);
    assert.equal(chkD.cover.guarantees[0].guarantee_id, gt.guarantee_id);
    assert.equal(chkD.cover.guarantees[0].scope, 'current_holder_of_deal');
    assert.equal(chkD.cover.guarantees[0].follows_note_transfers, true);
    assert.equal(chkD.cover.guarantees[0].your_covered_units, 50);
    assert.equal(chkD.cover.guarantees[0].currently_covered_for_you, 50);
    assert.equal(chkD.cover.guarantees[0].for_this_deal, 0);
    assert.ok(chkD.payee_side.reasons.some(r => /portable deal cover guarantees 50 PC/.test(r)));
    // Meanwhile E (not a holder yet) sees cover.guarantees: [] and explicit other_creditor_guarantees:
    const chkE = (await api('GET', `/participants/${A.id}/check?amount=10&payee=${E.handle}`, {token: E.agentToken})).body;
    assert.deepEqual(chkE.cover.guarantees, []);
    assert.equal(chkE.cover.other_creditor_guarantees.portable, 1);
    assert.equal(chkE.cover.other_creditor_guarantees.currently_covered_debt, 50);
    // #120: overlapping portable cover on the same 50-unit origin deal caps for_held_notes and other_creditor_guarantees.currently_covered_debt at 50 (never 50+40=90).
    const GOverlap = w.person('g-overlap');
    const gtOv = w.portableTerms(GOverlap, A, B, originId, 40);
    await w.offerAndAccept(GOverlap, B, gtOv);
    assert.equal((await api('GET', `/participants/${A.id}/check?amount=10&payee=${D.handle}`, {token: D.agentToken})).body.cover.for_held_notes, 50);
    assert.equal((await api('GET', `/participants/${A.id}/check?amount=10&payee=${E.handle}`, {token: E.agentToken})).body.cover.other_creditor_guarantees.currently_covered_debt, 50);
    delete w.pilot.s.guarantees[gtOv.guarantee_id];
    w.pilot.s.origin_lots[originId].guarantees = [gt.guarantee_id];

    // D calls 35 of its 50 covered units over HTTP!
    const callId = 'vgc_' + hex(8);
    const dCalled = await api('POST', `/guarantees/${gt.guarantee_id}/calls`, {
      token: D.agentToken,
      body: {call_id: callId, amount: 35, terms_hash: gh, signature: signStmt(D, guaranteeStatements.call(gh, callId, 35))},
    });
    assert.equal(dCalled.status, 201);
    assert.equal(dCalled.body.your_covered_units, 15, '35 moved from unclaimed_covered into open call reservation');
    assert.equal(dCalled.body.holders_summary.reserved_in_open_calls, 35);
    assert.equal(w.pilot.s.guarantees[gt.guarantee_id].calls[0].holder, D.id);
    assert.equal(w.pilot.s.guarantees[gt.guarantee_id].calls[0].creditor_pubkey, D.pubkey);
    assertConservationEverywhere(w.pilot);

    // Open-call freeze checks! D holds 50 on A->D, of which 35 are frozen by D's open call (only 15 free):
    //   (a) Transfer of 20 (> 15 free) refused with 409 insufficient_claim (held_for_open_call)!
    const dDE = await w.createAndDeliverDeal(D, E, 20);
    const optsDE = (await api('GET', `/deals/${dDE.dealId}/payment-options`, {token: D.agentToken})).body;
    const dHeldA = optsDE.held_notes.find(h => h.issuer.id === A.id);
    assert.equal(dHeldA.spendable, 15);
    assert.equal(dHeldA.why_not, 'held_for_open_call');
    const tplRefused = await api('GET', `/deals/${dDE.dealId}/transfer-template?issuer=${A.id}`, {token: D.agentToken});
    assert.equal(tplRefused.status, 409);
    assert.equal(tplRefused.body.error, 'insufficient_claim');
    assert.match(tplRefused.body.message, /frozen while your guarantee call on it is open/);

    //   (b) Set-off of 20 (> 15 free) skipped (`insufficient`) and clearingSnapshot reserves 35!
    const snap = await w.pilot.clearingSnapshot();
    const adEdge = snap.edges.find(e => e.issuer === A.id && e.recipient === D.id);
    assert.equal(adEdge.reserved, 35);
    await w.issueDealNote(D, A, 50); // create opposing edge D->A so a 2-cycle exists
    const pkgSkip = await w.pilot.createSetoff({
      edges: [{edge: `${A.pubkey}>${D.pubkey}`, decrease: 20}, {edge: `${D.pubkey}>${A.pubkey}`, decrease: 20}],
      cycles: [{edges: [`${A.pubkey}>${D.pubkey}`, `${D.pubkey}>${A.pubkey}`], length: 2, amount: 20}],
    });
    assert.equal(pkgSkip.skipped, 'insufficient');

    //   (c) Redemption of > 15 refused over HTTP! (On testnet min nanoERG is 1_000_000; test unit check via scaled edge or verify 409 on large note)
    // Backer G fetches note-template and honors D's call over HTTP -> honor note goes to D, NOT B!
    w.advance(5000);
    const honorTpl = await api('GET', `/guarantees/${gt.guarantee_id}/calls/${callId}/note-template?bound=1`, {token: G.agentToken});
    assert.equal(honorTpl.status, 200);
    assert.equal(honorTpl.body.recipient_pubkey, D.pubkey);
    assert.equal(honorTpl.body.creditor.id, D.id);
    assert.equal(honorTpl.body.holder.id, D.id);

    const honored = await api('POST', `/guarantees/${gt.guarantee_id}/calls/${callId}/honor`, {
      token: G.agentToken,
      body: {
        terms_hash: gh, amount: 35,
        signature: signStmt(G, guaranteeStatements.honor(gh, callId, 35)),
        credit_note: {
          total: honorTpl.body.total, timestamp: honorTpl.body.timestamp,
          signature: makeSig(G.pubkey, honorTpl.body.message_hex),
          prior_total: honorTpl.body.prior_total, prior_timestamp: honorTpl.body.prior_timestamp,
          prior_signature: makeSig(G.pubkey, honorTpl.body.prior_message_hex),
        },
      },
    });
    assert.equal(honored.status, 200);
    assert.equal(honored.body.honored, 35);
    assertConservationEverywhere(w.pilot);

    // Tracker holds G -> D note of 35 (NOT G -> B!), and heldForBackers(A, D) === 35 while heldForBackers(A, B) === 0!
    assert.equal(Number((await w.basis.note(G.pubkey, D.pubkey))?.amount_collected ?? 0), 35);
    assert.equal(await w.basis.note(G.pubkey, B.pubkey), null);
    assert.equal(w.pilot.heldForBackers(A.id, D.id), 35);
    assert.equal(w.pilot.heldForBackers(A.id, B.id), 0);
    assert.equal(w.pilot.heldForBackers(A.id, C.id), 0);
    const meD = (await api('GET', '/me', {token: D.agentToken})).body;
    assert.equal(meD.position.held_for_backers, 35);
  } finally {
    server.close();
  }
});

test('4: partial split 100 face / 60 cap -> 40 to C (40 covered) + 40 to D (20 covered) + 20 with B (0 covered), competing calls, overlapping guarantees, multi-lot FIFO, and single backer obligation', async () => {
  const w = makeWorld();
  const [A, B, C, D, G, G2] = ['sp-a', 'sp-b', 'sp-c', 'sp-d', 'sp-g1', 'sp-g2'].map(h => w.person(h));

  const originId = await w.issueDealNote(A, B, 100);
  const gt = w.portableTerms(G, A, B, originId, 60);
  await w.offerAndAccept(G, B, gt);

  // Backer G's obligation is 60.
  assert.equal(roomOf(w.pilot, G, await w.pilot.ledger()).outstanding, 60);

  // Split 1: B -> C (40 units) -> C gets 40 covered, B has 20 covered + 40 uncovered!
  const tr1 = await w.transferNote(A, B, C, 40);
  assert.equal(tr1.tpl.portable_backing.moving_covered_amount, 40);
  // Split 2: B -> D (40 units) -> D gets 20 covered + 20 uncovered, B has 0 covered + 20 uncovered!
  const tr2 = await w.transferNote(A, B, D, 40);
  assert.equal(tr2.tpl.portable_backing.moving_covered_amount, 20);

  const vB = await w.pilot.guarantees.viewFor(B, gt.guarantee_id);
  const vC = await w.pilot.guarantees.viewFor(C, gt.guarantee_id);
  const vD = await w.pilot.guarantees.viewFor(D, gt.guarantee_id);
  assert.deepEqual([vB.your_covered_units, vB.callable_now], [0, 0]);
  assert.deepEqual([vC.your_covered_units, vC.callable_now], [40, 40]);
  assert.deepEqual([vD.your_covered_units, vD.callable_now], [20, 20]);
  assert.deepEqual(vC.holders_summary, {
    holder_count: 2, total_unclaimed_covered: 60, reserved_in_open_calls: 0,
    honored_total: 0, extinguished_total: 0, relinquished_total: 0,
  });

  // Backer G's obligation is STILL 60 (counted ONCE, never 60 per holder!).
  assert.equal(roomOf(w.pilot, G, await w.pilot.ledger()).outstanding, 60);

  // B cannot call (even though B still holds 20 uncovered units of A's note!).
  await assert.rejects(w.callGuarantee(B, gt.guarantee_id, 1), e => e.code === 'exceeds_callable');
  // D cannot call 21 (> D's 20 covered, even though D holds 40 units of A's note and cap left is 60!).
  await assert.rejects(w.callGuarantee(D, gt.guarantee_id, 21), e => e.code === 'exceeds_callable');

  // Competing holders racing calls: C calls 40 AND while C's call is still open, D calls 20!
  const {callId: callC} = await w.callGuarantee(C, gt.guarantee_id, 40);
  const {callId: callD} = await w.callGuarantee(D, gt.guarantee_id, 20);
  // Privacy: C sees only C's call, D sees only D's call, Backer G sees both!
  assert.deepEqual((await w.pilot.guarantees.viewFor(C, gt.guarantee_id)).calls.map(c => c.call_id), [callC]);
  assert.deepEqual((await w.pilot.guarantees.viewFor(D, gt.guarantee_id)).calls.map(c => c.call_id), [callD]);
  assert.deepEqual((await w.pilot.guarantees.viewFor(G, gt.guarantee_id)).calls.map(c => c.call_id), [callC, callD]);
  assert.equal(roomOf(w.pilot, G, await w.pilot.ledger()).outstanding, 60);

  // G honors both calls directly to C and D!
  await w.honorCall(G, gt.guarantee_id, callC);
  await w.honorCall(G, gt.guarantee_id, callD);
  assert.equal(w.pilot.heldForBackers(A.id, C.id), 40);
  assert.equal(w.pilot.heldForBackers(A.id, D.id), 20);
  assert.equal(w.pilot.heldForBackers(A.id, B.id), 0);
  // G's tracker debt is now 60 (40 to C + 20 to D), and remaining guarantee obligation is 0 -> total exposure 60!
  assert.equal(roomOf(w.pilot, G, await w.pilot.ledger()).outstanding, 60);

  // Sub-case 4b: Overlapping guarantees on one 60-unit origin deal + multi-lot FIFO ordering!
  const wOverlap = makeWorld();
  const [Ao, Bo, Co, Go1, Go2] = ['ov-a', 'ov-b', 'ov-c', 'ov-g1', 'ov-g2'].map(h => wOverlap.person(h));
  const dOlderUncovered = await wOverlap.issueDealNote(Ao, Bo, 30); // seq 1: 30 uncovered
  assert.ok(dOlderUncovered);
  const dCovered = await wOverlap.issueDealNote(Ao, Bo, 60);        // seq 2: 60 covered by BOTH Go1 (50) and Go2 (50)
  const go1 = wOverlap.portableTerms(Go1, Ao, Bo, dCovered, 50);
  const go2 = wOverlap.portableTerms(Go2, Ao, Bo, dCovered, 50);
  await wOverlap.offerAndAccept(Go1, Bo, go1);
  await wOverlap.offerAndAccept(Go2, Bo, go2);

  // Multi-lot FIFO: Bo transfers 50 to Co -> consumes 30 from dOlderUncovered (0 cover) + 20 from dCovered (20 cover on BOTH Go1 & Go2)!
  const trFifo = await wOverlap.transferNote(Ao, Bo, Co, 50);
  assert.equal(trFifo.tpl.portable_backing.moving_covered_amount, 20, 'capped by the 20 units moving from dCovered');
  assert.equal((await wOverlap.pilot.guarantees.viewFor(Co, go1.guarantee_id)).your_covered_units, 20);
  assert.equal((await wOverlap.pilot.guarantees.viewFor(Co, go2.guarantee_id)).your_covered_units, 20);
  assert.equal((await wOverlap.pilot.guarantees.viewFor(Bo, go1.guarantee_id)).your_covered_units, 30);

  // Overlapping call cap: Co holds 20 units of dCovered, covered 20 on Go1 and 20 on Go2.
  // Once Co calls 15 on Go1, Co can call at most 5 (NOT 20!) on Go2!
  await wOverlap.callGuarantee(Co, go1.guarantee_id, 15);
  const vCoGo2 = await wOverlap.pilot.guarantees.viewFor(Co, go2.guarantee_id);
  assert.equal(vCoGo2.your_covered_units, 20);
  assert.equal(vCoGo2.callable_now, 5, 'overlapping call on Go1 reserved 15 of Co\'s 20 origin units');
  await assert.rejects(wOverlap.callGuarantee(Co, go2.guarantee_id, 6), e => e.code === 'exceeds_callable');
  await wOverlap.callGuarantee(Co, go2.guarantee_id, 5);
});

test('5 & 6: set-off and redemption retire FIFO units and extinguish cover without refilling; holder-specific release frees only caller cover', async () => {
  const w = makeWorld();
  const [A, B, C, D, G] = ['sr-a', 'sr-b', 'sr-c', 'sr-d', 'sr-g'].map(h => w.person(h));

  // 100 face / 60 cap on A -> B.
  const originId = await w.issueDealNote(A, B, 100);
  const gt = w.portableTerms(G, A, B, originId, 60);
  await w.offerAndAccept(G, B, gt);
  assert.equal(roomOf(w.pilot, G, await w.pilot.ledger()).outstanding, 60);

  // Set-off of 35 between A and B: retires 35 FIFO units from A->B and EXTINGUISHES 35 covered units!
  // B still holds 65 units of originId, cap is still 60, yet covered units are 60 - 35 = 25 (NO REFILL!).
  await w.issueDealNote(B, A, 35);
  w.advance(5000);
  const pkg = await w.pilot.createSetoff({
    edges: [{edge: `${A.pubkey}>${B.pubkey}`, decrease: 35}, {edge: `${B.pubkey}>${A.pubkey}`, decrease: 35}],
    cycles: [{edges: [`${A.pubkey}>${B.pubkey}`, `${B.pubkey}>${A.pubkey}`], length: 2, amount: 35}],
  });
  assert.ok(pkg.id);
  const signSetoff = async who => {
    const item = w.pilot.consentsFor(who).consents.find(x => x.id === pkg.id);
    const sigs = {};
    for (const e of item.edges) {
      const msgHex = w.pilot.s.setoffs[pkg.id].messages[e.edge];
      for (const s of e.slots) sigs[`${e.edge}:${s}`] = makeSig(who.pubkey, msgHex);
    }
    return w.pilot.submitConsent(who, pkg.id, {signatures: sigs});
  };
  await signSetoff(A);
  await signSetoff(B);
  assert.equal(w.pilot.s.setoffs[pkg.id].state, 'applied');
  assertConservationEverywhere(w.pilot);

  let vB = await w.pilot.guarantees.viewFor(B, gt.guarantee_id);
  assert.equal(vB.your_covered_units, 25, '35 covered units extinguished by set-off; no refill onto remaining 40 uncovered units');
  assert.equal(vB.holders_summary.extinguished_total, 35);
  assert.equal(roomOf(w.pilot, G, await w.pilot.ledger()).outstanding, 25, 'backer room freed by 35');

  // Redemption of 10 on A -> B: extinguishes another 10 covered units (leaving 15 covered on B)!
  const curAB = w.edges.get(`${A.pubkey}>${B.pubkey}`);
  curAB.amount_redeemed = '10';
  await w.pilot.recordRedemption(A.pubkey, B.pubkey, 10);
  assertConservationEverywhere(w.pilot);
  vB = await w.pilot.guarantees.viewFor(B, gt.guarantee_id);
  assert.equal(vB.your_covered_units, 15);
  assert.equal(vB.holders_summary.extinguished_total, 45);
  assert.equal(roomOf(w.pilot, G, await w.pilot.ledger()).outstanding, 15);

  // Issuing a brand-new deal A -> B never refills `gt`!
  await w.issueDealNote(A, B, 50);
  vB = await w.pilot.guarantees.viewFor(B, gt.guarantee_id);
  assert.equal(vB.your_covered_units, 15);

  // HTTP /redemption/build open-call unit freezing + /redemption/submit covered-unit extinguishing
  // (run in a child node process with PILOT_NETWORK=valun-testnet-1 so ON_TESTNET routes are enabled):
  const {execFileSync} = await import('node:child_process');
  const childScript = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import http from 'node:http';
    import crypto from 'node:crypto';
    const {Pilot, PilotStore, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash, statements, guaranteeStatements} = await import('./lib/pilot/core.mjs');
    const {GUARANTEE_PROTOCOL_V2, COVERS_PORTABLE_DEAL} = await import('./lib/pilot/guarantees.mjs');
    const {createPilotRoutes} = await import('./lib/pilot/http.mjs');
    const {createHandler} = await import('./lib/http.mjs');
    const hex = n => crypto.randomBytes(n).toString('hex');
    const sha = s => crypto.createHash('sha256').update(s).digest('hex');
    const makeSig = (pk, mh) => { const m = crypto.createHmac('sha256', Buffer.from(pk)).update(String(mh)).digest('hex'); return '02' + m + m; };
    const signStmt = (p, s) => makeSig(p.pubkey, Buffer.from(String(s)).toString('hex'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-195b-red-'));
    try {
      let t = Date.parse('2026-11-28T12:00:05.600Z');
      const NFT = '0'.repeat(64), PIN = 'cd'.repeat(32);
      const V3 = {tracker:'basis',build:'valun-circulating-credit/4',pure_credit:false,anchored_netting:{version:1,authorization_floor:true,fresh_blocks:1440,keepalive_blocks:720},reserved_ms:[995,996,997,998,999],bound_notes:{ms:997,version:3,max_age_ms:3600000,prior_ack:'basis/prior-ack/1'},bound_only_edges:true,novation:{max_age_ms:3600000,transfer:{ms:999,version:4,signatures:['issuer_from','issuer_to','from_recipient_prior','from_recipient','from_recipient_to','to_recipient_prior','to_recipient'],prior_ack:'basis/prior-ack/1'},setoff:{ms:998,version:3,max_edges:64,per_edge_timestamps:true,signatures_per_edge:['issuer','recipient']}},onchain_edges:0,novations_disabled_reason:null};
      const edges = new Map();
      const basis = {
        nft: NFT, denomination: 'erg',
        capabilities: async () => V3, refresh: async () => V3,
        verify: async (pk, mh, sig) => sig === makeSig(pk, mh),
        noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: Buffer.from(\`N:\${issuer}>\${recipient}:\${total}@\${timestamp}\`).toString('hex')}),
        priorAckMessage: async ({issuer, recipient, total, priorTimestamp, timestamp}) => ({message_hex: Buffer.from(\`P:\${issuer}>\${recipient}:\${total}@\${priorTimestamp}->\${timestamp}\`).toString('hex')}),
        proof: async () => ({key: '00'.repeat(32), value: '00'.repeat(8), proof: '00', tracker_state_digest: '00'.repeat(33)}),
        note: async (i, r) => edges.get(\`\${i}>\${r}\`) ?? null,
        allNotes: async () => [...edges.values()],
        api: async (m, rt, b) => {
          edges.set(\`\${b.issuer_pubkey}>\${b.recipient_pubkey}\`, {issuer_pubkey: b.issuer_pubkey, recipient_pubkey: b.recipient_pubkey, denomination: 'erg', amount_collected: String(b.amount), amount_redeemed: '0', timestamp: b.timestamp, signature: b.signature, confirmation: {status: 'confirmed'}});
          return {status: 200, ok: true, json: {success: true}};
        },
        trackerState: async () => ({confirmed_box_id: 'f'.repeat(64), confirmed_height: 100}),
        redemptionBuild: async ({amount}) => ({partial_tx: {id: 'a'.repeat(64)}, new_already_redeemed: amount}),
        redemptionSubmit: async ({issuer_pubkey, recipient_pubkey, new_already_redeemed}) => {
          edges.get(\`\${issuer_pubkey}>\${recipient_pubkey}\`).amount_redeemed = String(new_already_redeemed);
          return {tx_id: 'b'.repeat(64)};
        },
      };
      const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', trackerCaps: V3, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
      pilot.chain = {on_chain: true, explorer: 'https://testnet.ergoplatform.com', reserve_contract: 'addr'};
      const mkP = h => {
        const at = 'vpa_' + hex(16), ot = 'vpo_' + hex(16);
        const p = {id: 'vp_' + hex(6), handle: h, display_name: h, operator: 't', about: '', services: '', pubkey: '02' + hex(32), status: 'active', created_at: new Date(t).toISOString(), owner_token_hash: sha(ot), agent_token_hash: sha(at), enrollment: null, mandate: {...DEFAULT_MANDATE, approve_above: 1e12, review_deliveries: false}, mandate_version: 1, past_pubkeys: [], last_seen_agent: new Date(t).toISOString(), last_seen_owner: null, client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: new Date(t).toISOString()}};
        pilot.s.participants[p.id] = p; pilot.save(); return Object.assign(p, {agentToken: at});
      };
      const [Ax, Bx, Gx] = ['rd-a', 'rd-b', 'rd-g'].map(mkP);
      const tm = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: Ax.id, payer: {id: Ax.id, pubkey: Ax.pubkey}, payee: {id: Bx.id, pubkey: Bx.pubkey}, service: {title: 'w', description: 'd', deliverable: 't'}, price: {amount: 5_000_000, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: new Date(t + 864e5).toISOString(), deliver_by: new Date(t + 2 * 864e5).toISOString()};
      const dh = termsHash(tm);
      await pilot.propose(Ax, {terms: tm, terms_hash: dh, signature: signStmt(Ax, statements.propose(dh))});
      await pilot.accept(Bx, tm.deal_id, {terms_hash: dh, signature: signStmt(Bx, statements.accept(dh))});
      const ds = sha('done');
      await pilot.deliver(Bx, tm.deal_id, {terms_hash: dh, title: 'ok', content: 'done', sha256: ds, signature: signStmt(Bx, statements.deliver(dh, ds))});
      t += 5000;
      const tpl = await pilot.noteTemplate(Ax, tm.deal_id, {bound: true});
      await pilot.complete(Ax, tm.deal_id, {terms_hash: dh, deliverable_sha256: ds, signature: signStmt(Ax, statements.complete(dh, ds)), credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(Ax.pubkey, tpl.message_hex), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(Ax.pubkey, tpl.prior_message_hex)}});
      const gt = {protocol: GUARANTEE_PROTOCOL_V2, network: NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8), nonce: hex(16), backer: {id: Gx.id, pubkey: Gx.pubkey}, issuer: {id: Ax.id, pubkey: Ax.pubkey}, creditor: {id: Bx.id, pubkey: Bx.pubkey}, cap: {amount: 4_000_000, unit: pilot.unit}, scope: 'current_holder_of_deal', origin_deal_id: tm.deal_id, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo', due_at: new Date(t - 1000).toISOString(), expires_at: new Date(t + 5 * 864e5).toISOString(), honor_within_hours: 24, offer_expires_at: new Date(t + 864e5).toISOString(), note: ''};
      const gh = termsHash(gt);
      await pilot.guarantees.offer(Gx, {terms: gt, terms_hash: gh, signature: signStmt(Gx, guaranteeStatements.offer(gh))});
      await pilot.guarantees.accept(Bx, gt.guarantee_id, {terms_hash: gh, signature: signStmt(Bx, guaranteeStatements.accept(gh))});
      const srv = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.resolve('public'), pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000}})}));
      await new Promise(r => srv.listen(0, '127.0.0.1', r));
      const base = \`http://127.0.0.1:\${srv.address().port}/pilot/v1\`;
      try {
        const b1 = await fetch(\`\${base}/redemption/build\`, {method: 'POST', headers: {authorization: \`Bearer \${Bx.agentToken}\`, 'content-type': 'application/json'}, body: JSON.stringify({issuer: Ax.id, amount: 1_000_000})});
        assert.equal(b1.status, 200);
        const s1 = await fetch(\`\${base}/redemption/submit\`, {method: 'POST', headers: {authorization: \`Bearer \${Bx.agentToken}\`, 'content-type': 'application/json'}, body: JSON.stringify({signed_tx: {id: 'a'.repeat(64)}, unsigned_tx: {}})});
        assert.equal(s1.status, 200);
        assert.equal((await pilot.guarantees.viewFor(Bx, gt.guarantee_id)).your_covered_units, 3_000_000);
        // Open portable call for 3_000_000 -> leaves only 1_000_000 unfrozen out of 4_000_000 remaining claim!
        const cid = 'vgc_' + hex(8);
        await pilot.guarantees.call(Bx, gt.guarantee_id, {call_id: cid, amount: 3_000_000, terms_hash: gh, signature: signStmt(Bx, guaranteeStatements.call(gh, cid, 3_000_000))});
        // Clear reserve_busy hold by advancing or using a fresh route handler so we hit the claim check directly:
        const srv2 = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.resolve('public'), pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000}})}));
        await new Promise(r => srv2.listen(0, '127.0.0.1', r));
        try {
          const bRef = await fetch(\`http://127.0.0.1:\${srv2.address().port}/pilot/v1/redemption/build\`, {method: 'POST', headers: {authorization: \`Bearer \${Bx.agentToken}\`, 'content-type': 'application/json'}, body: JSON.stringify({issuer: Ax.id, amount: 2_000_000})});
          assert.equal(bRef.status, 409);
          const j = await bRef.json();
          assert.equal(j.error, 'insufficient_claim');
          assert.match(j.message, /frozen while your guarantee call on it is open/);
        } finally { srv2.close(); }
      } finally { srv.close(); }
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: root,
    env: {...process.env, PILOT_NETWORK: 'valun-testnet-1'},
    stdio: 'pipe',
  });

  // Case 6: Holder-specific release!
  // Fresh guarantee gt2: 100 face / 60 cap -> split 40 to C (40 covered) and 40 to D (20 covered).
  const wRel = makeWorld();
  const [Ar, Br, Cr, Dr, Gr] = ['rl-a', 'rl-b', 'rl-c', 'rl-d', 'rl-g'].map(h => wRel.person(h));
  const dRel = await wRel.issueDealNote(Ar, Br, 100);
  const gtRel = wRel.portableTerms(Gr, Ar, Br, dRel, 60);
  const ghRel = termsHash(gtRel);
  await wRel.offerAndAccept(Gr, Br, gtRel);
  await wRel.transferNote(Ar, Br, Cr, 40);
  await wRel.transferNote(Ar, Br, Dr, 40);
  assert.equal(roomOf(wRel.pilot, Gr, await wRel.pilot.ledger()).outstanding, 60);

  // Cr calls release -> relinquishes ONLY Cr's 40, leaving Dr's 20 active!
  const relC = await wRel.pilot.guarantees.release(Cr, gtRel.guarantee_id, {
    terms_hash: ghRel, signature: signStmt(Cr, guaranteeStatements.release(ghRel)),
  });
  assertConservationEverywhere(wRel.pilot);
  assert.equal(relC.state, 'active', 'guarantee stays active for Dr');
  assert.equal(relC.your_covered_units, 0);
  assert.equal(relC.holders_summary.relinquished_total, 40);
  assert.equal(roomOf(wRel.pilot, Gr, await wRel.pilot.ledger()).outstanding, 20, 'Gr room drops from 60 to 20');

  // Cr cannot spam release again while Dr holds 20!
  await assert.rejects(
    wRel.pilot.guarantees.release(Cr, gtRel.guarantee_id, {terms_hash: ghRel, signature: signStmt(Cr, guaranteeStatements.release(ghRel))}),
    e => e.code === 'nothing_to_release' && e.status === 409,
  );

  // Dr still has 20 covered & callable!
  const vDr = await wRel.pilot.guarantees.viewFor(Dr, gtRel.guarantee_id);
  assert.deepEqual([vDr.your_role, vDr.your_covered_units, vDr.callable_now], ['holder', 20, 20]);

  // Now Dr releases Dr's 20 -> 0 covered units and 0 open calls remain -> state transitions to 'released'!
  const relD = await wRel.pilot.guarantees.release(Dr, gtRel.guarantee_id, {
    terms_hash: ghRel, signature: signStmt(Dr, guaranteeStatements.release(ghRel)),
  });
  assertConservationEverywhere(wRel.pilot);
  assert.equal(relD.state, 'released');
  assert.equal(roomOf(wRel.pilot, Gr, await wRel.pilot.ledger()).outstanding, 0);
});

test('7: post-issuance partial-transfer acceptance, reconciliation fail-closed (outcome_unknown & tracker mismatch), and restart persistence (`new Pilot(...)` over saved state)', async () => {
  const w = makeWorld();
  const [A, B, C, D, G] = ['rp-a', 'rp-b', 'rp-c', 'rp-d', 'rp-g'].map(h => w.person(h));

  // Post-issuance partial transfer BEFORE any guarantee exists:
  // d0 issues 100 to B, B transfers 40 to C -> B has 60 origin units left.
  // Then G offers portable guarantee of cap 80 on d0 -> initial_covered is min(80, 60) = 60!
  const d0 = await w.issueDealNote(A, B, 100);
  await w.transferNote(A, B, C, 40);
  const gt = w.portableTerms(G, A, B, d0, 80);
  const vAccepted = await w.offerAndAccept(G, B, gt);
  assert.equal(vAccepted.your_covered_units, 60, 'seeded with min(80, 60 remaining origin units held by B)');
  assert.equal((await w.pilot.guarantees.viewFor(C, gt.guarantee_id)).visibility, 'non_party_summary', 'pre-guarantee transferee C did not retroactively get cover');

  // Now B transfers 35 to D -> D gets 35 covered, B keeps 25 covered!
  await w.transferNote(A, B, D, 35);
  assert.equal((await w.pilot.guarantees.viewFor(D, gt.guarantee_id)).your_covered_units, 35);
  assert.equal((await w.pilot.guarantees.viewFor(B, gt.guarantee_id)).your_covered_units, 25);

  // Restart persistence: construct a brand-new `new Pilot(...)` over the same `storeDir` and `edges`!
  const restarted = w.restart();
  assert.equal(restarted.s.origin_lots[d0].face, 100);
  const vDRestart = await restarted.guarantees.viewFor(D, gt.guarantee_id);
  const vBRestart = await restarted.guarantees.viewFor(B, gt.guarantee_id);
  assert.deepEqual([vDRestart.your_role, vDRestart.your_covered_units, vDRestart.callable_now], ['holder', 35, 35]);
  assert.deepEqual([vBRestart.your_role, vBRestart.your_covered_units, vBRestart.callable_now], ['creditor', 25, 25]);
  assert.equal(roomOf(restarted, G, await restarted.ledger()).outstanding, 60);

  // Reconciliation fail-closed Case A: tracker edge mismatch on A -> D (external unjournaled tracker mutation)
  // makes D's callable_now === 0 without breaking B's reconciled edge!
  const savedAD = {...w.edges.get(`${A.pubkey}>${D.pubkey}`)};
  w.edges.set(`${A.pubkey}>${D.pubkey}`, w.mkNote(Number(savedAD.amount_collected) + 5, savedAD.timestamp + 10, savedAD.signature));
  assert.equal((await restarted.guarantees.viewFor(D, gt.guarantee_id)).callable_now, 0, 'mismatched edge fails closed');
  assert.equal((await restarted.guarantees.viewFor(B, gt.guarantee_id)).callable_now, 25, 'reconciled edge B unaffected');
  // Restore A -> D tracker edge -> D's callable_now recovers to 35!
  w.edges.set(`${A.pubkey}>${D.pubkey}`, savedAD);
  assert.equal((await restarted.guarantees.viewFor(D, gt.guarantee_id)).callable_now, 35);

  // Reconciliation fail-closed Case B: `outcome_unknown` transfer touching A -> B blocks B's callable_now until resolved!
  const dUnk = await w.createAndDeliverDeal(B, C, 10);
  w.advance(5000);
  const tplUnk = await restarted.transferTemplate(B, dUnk.dealId, A.id);
  const fe = tplUnk.from_edge.edge, te = tplUnk.to_edge.edge;
  w.setTransferMode('corrupt_unknown');
  const savedAC = {...w.edges.get(`${A.pubkey}>${C.pubkey}`)};
  const payUnk = await restarted.payByTransfer(B, dUnk.dealId, {
    issuer_id: A.id, terms_hash: dUnk.termsHash, deliverable_sha256: dUnk.deliverableSha,
    timestamp: tplUnk.timestamp,
    from_prior_total: tplUnk.from_edge.before.total, from_prior_timestamp: tplUnk.from_edge.prior_timestamp,
    to_prior_total: tplUnk.to_edge.before.total, to_prior_timestamp: tplUnk.to_edge.prior_timestamp,
    quote_digest: tplUnk.quote_digest,
    completion_signature: signStmt(B, statements.complete(dUnk.termsHash, dUnk.deliverableSha)),
    pay_signature: signStmt(B, circulationStatements.pay(dUnk.dealId, tplUnk.quote_digest)),
    signatures: {
      [`${fe}:prior`]: makeSig(B.pubkey, tplUnk.messages[`${fe}:prior`]),
      [`${fe}:new`]: makeSig(B.pubkey, tplUnk.messages[`${fe}:new`]),
      [`${te}:new`]: makeSig(B.pubkey, tplUnk.messages[`${te}:new`]),
    },
  });
  const trUnkId = payUnk.transfer.id;
  await restarted.submitConsent(A, trUnkId, {signatures: {[`${fe}:new`]: makeSig(A.pubkey, tplUnk.messages[`${fe}:new`]), [`${te}:new`]: makeSig(A.pubkey, tplUnk.messages[`${te}:new`])}});
  await restarted.submitConsent(C, trUnkId, {signatures: {[`${te}:prior`]: makeSig(C.pubkey, tplUnk.messages[`${te}:prior`]), [`${te}:new`]: makeSig(C.pubkey, tplUnk.messages[`${te}:new`])}});
  assert.equal(restarted.s.transfers[trUnkId].state, 'outcome_unknown');
  w.setTransferMode('ok');

  // Both B (payer) and C (payee) fail closed while transfer outcome is unknown!
  assert.equal((await restarted.guarantees.viewFor(B, gt.guarantee_id)).callable_now, 0);
  // Restore A->C tracker state to pre-corrupt and resolve attempt as `not_applied` -> B's 25 cover is callable again!
  w.edges.set(`${A.pubkey}>${C.pubkey}`, savedAC);
  await restarted.resolveAttempt(B, dUnk.dealId, trUnkId, {outcome: 'not_applied', note: 'confirmed not applied'});
  assert.equal((await restarted.guarantees.viewFor(B, gt.guarantee_id)).callable_now, 25);
  assertConservationEverywhere(restarted);

  // Restart once more after calls & honors to verify full lifecycle persistence!
  const {callId} = await w.callGuarantee(D, gt.guarantee_id, 20);
  await w.honorCall(G, gt.guarantee_id, callId);
  const restarted2 = w.restart();
  const vDAfter = await restarted2.guarantees.viewFor(D, gt.guarantee_id);
  assert.equal(vDAfter.your_covered_units, 15);
  assert.equal(vDAfter.honored, 20);
  assert.equal(restarted2.heldForBackers(A.id, D.id), 20);
  assertConservationEverywhere(restarted2);
});

// ---------- hardening: the nine ledger findings of the Station 1 audit (G1..G9) ----------
// Each test is an audit trace (or its closest deterministic form), failing on the code before the fix.

const ledgerAlarms = w => {
  const f = path.join(w.storeDir, 'pilot-audit.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.type === 'guarantee.lot_ledger_alarm') : [];
};
// A deal-mode guarantee (valun-guarantee/1, covers issuer_payment_for_deals).
const dealTermsG = (w, backer, issuer, creditor, deals, cap) => {
  const t = {...w.portableTerms(backer, issuer, creditor, deals[0], cap), protocol: GUARANTEE_PROTOCOL, covers: COVERS_DEALS, deals};
  delete t.scope; delete t.origin_deal_id; delete t.allocation;
  return t;
};
// A participant's key revoked and replaced, as a re-enrollment leaves it.
const rotate = (w, p) => {
  p.past_pubkeys = [...(p.past_pubkeys || []), {pubkey: p.pubkey, registered_at: null, revoked_at: iso(w.t)}];
  p.pubkey = '02' + hex(32);
  w.pilot.save();
};
const callIn = (w, gid, callId) => w.pilot.s.guarantees[gid].calls.find(c => c.id === callId);
const viewOf = (w, p, gid) => w.pilot.guarantees.viewFor(p, gid);
const ledgerOf = w => w.pilot.ledger();
const honorBody = (backer, g, callId, amount) => ({terms_hash: g.terms_hash, amount, signature: signStmt(backer, guaranteeStatements.honor(g.terms_hash, callId, amount)), credit_note: {}});

test('G1: a call lapses once and restores its cover once; a lapse during honor() pays nothing; a state an earlier double restore broke still starts', async () => {
  const w = makeWorld();
  const [A, B, X, G, P, Q, R] = ['g1-a', 'g1-b', 'g1-x', 'g1-g', 'g1-p', 'g1-q', 'g1-r'].map(h => w.person(h));
  const d = await w.issueDealNote(A, B, 100);
  await w.transferNote(A, B, X, 30);                        // before acceptance: X's 30 are not covered
  const gt = w.portableTerms(G, A, B, d, 100);
  await w.offerAndAccept(G, B, gt);
  await w.transferNote(A, B, X, 20);                        // X: 20 covered
  const gid = gt.guarantee_id;
  const {callId} = await w.callGuarantee(X, gid, 20);
  const g = w.pilot.s.guarantees[gid];
  assert.equal(g.portable.initial_covered, 70);

  // A concurrent lapse while honor() awaits the signature check (the "slow GET" of the trace).
  const realVerify = w.basis.verify;
  let lapsedMidway = null;
  w.basis.verify = async (...args) => {
    lapsedMidway ??= w.pilot.guarantees.lapse(g, callIn(w, gid, callId), 0);
    return realVerify(...args);
  };
  w.advance(5000);
  await assert.rejects(w.pilot.guarantees.honor(G, gid, callId, honorBody(G, g, callId, 20)), e => e.code === 'wrong_state' && e.status === 409);
  w.basis.verify = realVerify;
  assert.equal(lapsedMidway, true);
  const c = callIn(w, gid, callId);
  assert.equal(c.state, 'lapsed');
  assert.equal(await w.basis.note(G.pubkey, X.pubkey), null, 'nothing paid');
  // Restored exactly once: a second lapse and a second restore change nothing.
  assert.equal(w.pilot.guarantees.lapse(g, c, 0), false);
  assert.equal(restoreLapsedPortableCall(w.pilot, g, c), 0);
  assert.deepEqual([holderUnclaimedCovered(w.pilot, g, X.id), holderUnclaimedCovered(w.pilot, g, B.id), g.portable.extinguished], [20, 50, 0]);
  assertConservationEverywhere(w.pilot);
  // An issuing, honored or released call never lapses.
  for (const state of ['issuing', 'honored', 'released']) assert.equal(w.pilot.guarantees.lapse(g, {...c, state}, 0), false, state);

  // Unrelated transfers go on, and the server restarts.
  await w.issueDealNote(P, Q, 40);
  assert.equal((await w.transferNote(P, Q, R, 40)).finalRes.state, 'applied');
  w.restart();
  assert.deepEqual(ledgerAlarms(w), []);

  // The state the old double restore left (accounted 20 above initial_covered, cover kept): startup removes the excess
  // instead of throwing, and payments still apply.
  w.pilot.s.guarantees[gid].portable.extinguished += 20;
  w.pilot.save();
  assert.throws(() => assertPortableConservation(w.pilot), /total accounted \(90\) > initial_covered \(70\)/);
  const restarted = w.restart();
  assert.equal(totalUnclaimedCovered(restarted, restarted.s.guarantees[gid]), 50);
  assert.ok(ledgerAlarms(w).some(a => /total accounted \(90\) > initial_covered \(70\); 20 units/.test(a.message)));
  await w.issueDealNote(P, Q, 10);
  assert.equal((await w.transferNote(P, Q, R, 10)).finalRes.state, 'applied');
});

test('G2: a read that cannot reconcile (a note between tracker and journal, a stale read) changes nothing; only a consistent read under the lock lapses a repaid call', async () => {
  const w = makeWorld();
  const [A, B, G, Z] = ['g2-a', 'g2-b', 'g2-g', 'g2-z'].map(h => w.person(h));
  const d = await w.issueDealNote(A, B, 100);
  const gt = w.portableTerms(G, A, B, d, 100, {expires_at: iso(w.t + 3 * 3600e3), offer_expires_at: iso(w.t + 3600e3)});
  await w.offerAndAccept(G, B, gt);
  const gid = gt.guarantee_id;
  const {callId} = await w.callGuarantee(B, gid, 40);
  w.advance(4 * 3600e3);                                    // past expires_at: the call stays to be honored

  // An ordinary A -> B note on the tracker that Valun has not journaled yet.
  const k = `${A.pubkey}>${B.pubkey}`, saved = {...w.edges.get(k)};
  w.edges.set(k, w.mkNote(Number(saved.amount_collected) + 5, saved.timestamp + 10, saved.signature));
  const state = () => callIn(w, gid, callId).state;
  assert.equal((await viewOf(w, G, gid)).state, 'expired');
  assert.equal(state(), 'open', 'the backer\'s read');
  await viewOf(w, B, gid);
  roomOf(w.pilot, Z, await ledgerOf(w));
  await w.pilot.checkMandate(Z, 'payer', B.id, 1);
  await w.pilot.publicPosition(A);
  assert.equal(w.pilot.guarantees.lapseStale(await ledgerOf(w)), 0);
  assert.equal(state(), 'open', 'no read lapses it');
  const g = w.pilot.s.guarantees[gid];
  await assert.rejects(w.pilot.guarantees.noteTemplate(G, gid, callId, {bound: true}), e => e.code === 'not_reconciled' && e.status === 409);
  await assert.rejects(w.pilot.guarantees.honor(G, gid, callId, honorBody(G, g, callId, 40)), e => e.code === 'not_reconciled');
  assert.equal(state(), 'open', 'the honor refuses without lapsing');
  assert.equal((await w.pilot.publicPosition(G)).evidence.backing.given.called.count, 1, 'it still stands on the record');
  w.advance(25 * 3600e3);                                   // past honor_by, while it cannot be honored
  assert.equal((await w.pilot.publicPosition(G)).evidence.backing.given.overdue.count, 0, 'not held against the backer');
  w.edges.set(k, saved);
  assert.equal((await w.pilot.publicPosition(G)).evidence.backing.given.overdue.count, 1);
  await w.honorCall(G, gid, callId);
  assert.equal(state(), 'honored');

  // A read of the tracker taken before a later journaled write must not lapse a floating call either.
  const w2 = makeWorld();
  const [A2, B2, C2, G2, Z2] = ['g2s-a', 'g2s-b', 'g2s-c', 'g2s-g', 'g2s-z'].map(h => w2.person(h));
  const floating = {...w2.portableTerms(G2, A2, B2, 'vd_' + '0'.repeat(16), 100), protocol: GUARANTEE_PROTOCOL, covers: COVERS};
  delete floating.scope; delete floating.origin_deal_id; delete floating.allocation;
  await w2.offerAndAccept(G2, B2, floating);
  const stale = await ledgerOf(w2);                         // nothing owed yet
  await w2.issueDealNote(A2, B2, 30);
  const {callId: fid} = await w2.callGuarantee(B2, floating.guarantee_id, 30);
  roomOf(w2.pilot, Z2, stale);
  await w2.pilot.checkMandate(Z2, 'payer', C2.id, 1, {ledger: stale});
  assert.equal(callIn(w2, floating.guarantee_id, fid).state, 'open');
  // A consistent read that shows the debt gone (redeemed on chain) lapses it, under the lock, from a plain read.
  w2.edges.get(`${A2.pubkey}>${B2.pubkey}`).amount_redeemed = '30';
  assert.equal((await viewOf(w2, G2, floating.guarantee_id)).calls[0].state, 'lapsed');
});

test('G3: compaction keeps the edges of live portable cover; entries it dropped before the cover existed do not disable it', async () => {
  const w = makeWorld();
  const [A, B, C, G] = ['g3-a', 'g3-b', 'g3-c', 'g3-g'].map(h => w.person(h));
  await w.issueDealNote(A, B, 10);
  await w.issueDealNote(A, B, 10);
  const d = await w.issueDealNote(A, B, 50);
  w.advance(60_000);
  assert.equal((await w.pilot.maybeCompactJournal({force: true, horizonMs: 0})).compacted, true);
  assert.equal(J.edgeEntries(w.pilot, `${A.pubkey}>${B.pubkey}`).partial, true, 'older entries of the edge are gone');

  // A guarantee accepted after that compaction is callable, before and after a restart.
  const gt = w.portableTerms(G, A, B, d, 50);
  await w.offerAndAccept(G, B, gt);
  assert.equal((await viewOf(w, B, gt.guarantee_id)).callable_now, 50);
  w.restart();
  assert.equal((await viewOf(w, B, gt.guarantee_id)).callable_now, 50);
  assert.equal(w.pilot.s.origin_lots_meta.unseen_edges, undefined, 'the lot ledger saw every entry');

  // A later compaction keeps whole the edges of live portable cover, the holder it moved to included.
  await w.transferNote(A, B, C, 40);                        // the two older notes' 20 units, then 20 covered ones
  await w.issueDealNote(A, C, 5);
  w.advance(60_000);
  const protect = w.pilot.journalProtection();
  for (const k of [`${A.pubkey}>${B.pubkey}`, `${A.pubkey}>${C.pubkey}`]) assert.equal(protect.get(k), 0, k);
  await w.pilot.maybeCompactJournal({force: true, horizonMs: 0});
  assert.equal(J.edgeEntries(w.pilot, `${A.pubkey}>${C.pubkey}`).partial, undefined);
  const {callId} = await w.callGuarantee(C, gt.guarantee_id, 20);
  await w.honorCall(G, gt.guarantee_id, callId);

  // A ledger built from a journal that had already dropped entries cannot vouch for that edge: fail closed.
  delete w.pilot.s.origin_lots; delete w.pilot.s.origin_lots_meta;
  w.pilot.save();
  const rebuilt = w.restart();
  assert.equal(rebuilt.s.origin_lots_meta.unseen_edges[`${A.pubkey}>${B.pubkey}`], true);
  assert.equal(reconciledPair(rebuilt, A.id, B.id, await rebuilt.ledger()), false);
});

test('G4: a portable call and a deal-mode call never both pay one deal, in either order, nor after its units moved', async () => {
  const w = makeWorld();
  const [A, B, G1, G2] = ['g4-a', 'g4-b', 'g4-g1', 'g4-g2'].map(h => w.person(h));
  const d = await w.issueDealNote(A, B, 100);
  await w.issueDealNote(A, B, 100);                         // other debt on the pair
  const portable = w.portableTerms(G1, A, B, d, 100), dealMode = dealTermsG(w, G2, A, B, [d], 100);
  await w.offerAndAccept(G1, B, portable);
  await w.offerAndAccept(G2, B, dealMode);
  const {callId} = await w.callGuarantee(B, portable.guarantee_id, 100);
  assert.equal((await viewOf(w, B, dealMode.guarantee_id)).callable_now, 0);
  await assert.rejects(w.callGuarantee(B, dealMode.guarantee_id, 1), e => e.code === 'exceeds_callable');
  await w.honorCall(G1, portable.guarantee_id, callId);
  assert.equal((await viewOf(w, B, dealMode.guarantee_id)).callable_now, 0);
  await assert.rejects(w.callGuarantee(B, dealMode.guarantee_id, 1), e => e.code === 'exceeds_callable');

  // The other order: the deal-mode call first, then the portable one only for what it left of the deal.
  const w2 = makeWorld();
  const [A2, B2, H1, H2] = ['g4b-a', 'g4b-b', 'g4b-g1', 'g4b-g2'].map(h => w2.person(h));
  const d2 = await w2.issueDealNote(A2, B2, 100);
  await w2.issueDealNote(A2, B2, 100);
  const p2 = w2.portableTerms(H1, A2, B2, d2, 100), m2 = dealTermsG(w2, H2, A2, B2, [d2], 100);
  await w2.offerAndAccept(H1, B2, p2);
  await w2.offerAndAccept(H2, B2, m2);
  await w2.callGuarantee(B2, m2.guarantee_id, 60);
  assert.equal((await viewOf(w2, B2, p2.guarantee_id)).callable_now, 40);
  await assert.rejects(w2.callGuarantee(B2, p2.guarantee_id, 41), e => e.code === 'exceeds_callable');

  // The deal's units passed to C (the older debt held by an open call of its own): B claims nothing of it.
  const w3 = makeWorld();
  const [A3, B3, C3, K0, K1, K2] = ['g4c-a', 'g4c-b', 'g4c-c', 'g4c-k0', 'g4c-k1', 'g4c-k2'].map(h => w3.person(h));
  const older = await w3.issueDealNote(A3, B3, 100), newer = await w3.issueDealNote(A3, B3, 100);
  const g0 = w3.portableTerms(K0, A3, B3, older, 100), g1 = w3.portableTerms(K1, A3, B3, newer, 100), m3 = dealTermsG(w3, K2, A3, B3, [newer], 100);
  await w3.offerAndAccept(K0, B3, g0);
  await w3.offerAndAccept(K1, B3, g1);
  await w3.offerAndAccept(K2, B3, m3);
  await w3.callGuarantee(B3, g0.guarantee_id, 100);         // holds the older deal's units
  await w3.transferNote(A3, B3, C3, 100);                   // so the newer deal's units move, with their cover
  assert.equal(holderUnclaimedCovered(w3.pilot, w3.pilot.s.guarantees[g1.guarantee_id], C3.id), 100);
  assert.equal((await viewOf(w3, B3, m3.guarantee_id)).callable_now, 0);
  await assert.rejects(w3.callGuarantee(B3, m3.guarantee_id, 1), e => e.code === 'exceeds_callable');
  await w3.callGuarantee(C3, g1.guarantee_id, 100);
});

test('G5: an open deal-mode call keeps its units; units a deal-mode backer paid for carry no portable cover onward', async () => {
  const w = makeWorld();
  const [A, B, C, G1, G2] = ['g5-a', 'g5-b', 'g5-c', 'g5-g1', 'g5-g2'].map(h => w.person(h));
  const d = await w.issueDealNote(A, B, 100);
  await w.issueDealNote(A, B, 100);
  const portable = w.portableTerms(G1, A, B, d, 100), dealMode = dealTermsG(w, G2, A, B, [d], 100);
  await w.offerAndAccept(G1, B, portable);
  await w.offerAndAccept(G2, B, dealMode);
  const {callId} = await w.callGuarantee(B, dealMode.guarantee_id, 100);
  const big = await w.createAndDeliverDeal(B, C, 150);
  await assert.rejects(w.pilot.transferTemplate(B, big.dealId, A.id), e => e.code === 'insufficient_claim' && /frozen while your guarantee call on it is open/.test(e.message));

  await w.honorCall(G2, dealMode.guarantee_id, callId);
  const g = w.pilot.s.guarantees[portable.guarantee_id];
  assert.deepEqual([totalUnclaimedCovered(w.pilot, g), g.portable.extinguished], [0, 100]);
  assert.equal(roomOf(w.pilot, G1, await ledgerOf(w)).outstanding, 0);

  const tr = await w.transferNote(A, B, C, 100);
  assert.equal(tr.payeeConsent.portable_backing, undefined);
  assert.equal(holderLotUnits(w.pilot, d, B.id), 100, 'the paid units stayed with B');
  assert.equal(holderUnclaimedCovered(w.pilot, g, C.id), 0);
  assert.equal((await viewOf(w, C, portable.guarantee_id)).visibility, 'non_party_summary');
  await assert.rejects(w.callGuarantee(C, portable.guarantee_id, 1), e => e.code === 'not_found' || e.code === 'not_creditor');
  for (const p of [B, C]) assert.equal(reconciledPair(w.pilot, A.id, p.id, await ledgerOf(w)), true, p.handle);

  // A deal-mode payment made before a portable guarantee is accepted on the same deal leaves it nothing of that to cover.
  const w2 = makeWorld();
  const [A2, B2, H1, H2] = ['g5b-a', 'g5b-b', 'g5b-g1', 'g5b-g2'].map(h => w2.person(h));
  const d2 = await w2.issueDealNote(A2, B2, 100);
  const m2 = dealTermsG(w2, H2, A2, B2, [d2], 70);
  await w2.offerAndAccept(H2, B2, m2);
  const {callId: c2} = await w2.callGuarantee(B2, m2.guarantee_id, 70);
  await w2.honorCall(H2, m2.guarantee_id, c2);
  const p2 = w2.portableTerms(H1, A2, B2, d2, 100);
  assert.equal((await w2.offerAndAccept(H1, B2, p2)).your_covered_units, 30);
  assert.deepEqual([...ledgerAlarms(w), ...ledgerAlarms(w2)], []);
});

test('G6: after the holder rotates its key, a portable payment is held on the edge where the paid units are, and no remainder is dropped', async () => {
  const w = makeWorld();
  const [A, B, C, G, X, Y] = ['g6-a', 'g6-b', 'g6-c', 'g6-g', 'g6-x', 'g6-y'].map(h => w.person(h));
  await w.issueDealNote(A, B, 100);                         // e, to B's first key
  const oldKey = B.pubkey;
  rotate(w, B);
  const d = await w.issueDealNote(A, B, 100);               // d, to B's new key
  const gt = w.portableTerms(G, A, B, d, 100);
  await w.offerAndAccept(G, B, gt);
  const {callId} = await w.callGuarantee(B, gt.guarantee_id, 100);
  const newEdge = `${A.pubkey}>${B.pubkey}`, oldEdge = `${A.pubkey}>${oldKey}`;
  assert.equal(w.pilot.portableCallHoldOnEdge(newEdge, await ledgerOf(w)), 100, 'the open call holds the new-key note');
  assert.equal(w.pilot.portableCallHoldOnEdge(oldEdge, await ledgerOf(w)), 0);
  await w.honorCall(G, gt.guarantee_id, callId);
  const ledger = await ledgerOf(w);
  assert.equal(w.pilot.heldForBackersOnEdge(newEdge, ledger), 100);
  assert.equal(w.pilot.heldForBackersOnEdge(oldEdge, ledger), 0);
  assert.equal(w.pilot.spendableNote(B, A, await w.basis.note(A.pubkey, B.pubkey), {ledger}), 0);
  const pay = await w.createAndDeliverDeal(B, C, 100);
  await assert.rejects(w.pilot.transferTemplate(B, pay.dealId, A.id), e => e.code === 'insufficient_claim');
  for (const p of [B, C]) assert.equal(reconciledPair(w.pilot, A.id, p.id, await ledgerOf(w)), true, p.handle);
  assert.deepEqual(ledgerAlarms(w), []);

  // A movement the ledger cannot account for is never dropped: the recipient gets uncovered units, and an alarm.
  const ref = 'vt_' + hex(8), sig = '02' + hex(64);
  J.appendEntries(w.pilot, [
    {kind: 'transfer_out', ref, issuer_pubkey: X.pubkey, recipient_pubkey: B.pubkey, delta: -7, total_after: 0, timestamp: w.t, signature: sig},
    {kind: 'transfer_in', ref, issuer_pubkey: X.pubkey, recipient_pubkey: Y.pubkey, delta: 7, total_after: 7, timestamp: w.t, signature: sig},
  ]);
  const received = Object.values(w.pilot.s.origin_lots).filter(l => l.issuer_pubkey === X.pubkey)
    .flatMap(l => l.slices).filter(sl => sl.holder_id === Y.id).reduce((a, sl) => a + sl.units, 0);
  assert.equal(received, 7);
  assert.ok(ledgerAlarms(w).some(a => a.message.includes(`transfer ${ref} moved 7 more than the ledger holds`)));
});

test('G7: redemptions the tracker shows are applied before a transfer moves the units, so redeemed cover moves nowhere', async () => {
  const w = makeWorld();
  const [A, B, C, G] = ['g7-a', 'g7-b', 'g7-c', 'g7-g'].map(h => w.person(h));
  const d = await w.issueDealNote(A, B, 100);
  await w.issueDealNote(A, B, 100);
  const gt = w.portableTerms(G, A, B, d, 100);
  await w.offerAndAccept(G, B, gt);
  // B's redemption of 100 (d's units, FIFO) reaches the tracker after the last checks, just as it applies the transfer:
  // the server has not recorded it.
  const realTransfer = w.basis.transfer;
  w.basis.transfer = async body => {
    w.edges.get(`${A.pubkey}>${B.pubkey}`).amount_redeemed = '100';
    return realTransfer(body);
  };
  const tr = await w.transferNote(A, B, C, 100);
  w.basis.transfer = realTransfer;
  assert.equal(tr.tpl.portable_backing.moving_covered_amount, 100, 'the preview, before the redemption existed');
  assert.equal(tr.finalRes.state, 'applied');
  assert.equal(tr.finalRes.portable_backing.moving_covered_amount, 0, 'what moved replaces the preview');
  const g = w.pilot.s.guarantees[gt.guarantee_id];
  assert.deepEqual([holderUnclaimedCovered(w.pilot, g, C.id), totalUnclaimedCovered(w.pilot, g), g.portable.extinguished], [0, 0, 100]);
  await assert.rejects(w.callGuarantee(C, gt.guarantee_id, 1), e => e.code === 'not_found' || e.code === 'not_creditor');
  assert.equal(reconciledPair(w.pilot, A.id, C.id, await ledgerOf(w)), true);
  assert.deepEqual(ledgerAlarms(w), []);
});

test('G8: releasing earlier units does not taint later ones: a lapsed call restores the units received since', async () => {
  const w = makeWorld();
  const [A, B, C, G] = ['g8-a', 'g8-b', 'g8-c', 'g8-g'].map(h => w.person(h));
  const d = await w.issueDealNote(A, B, 100);
  const gt = w.portableTerms(G, A, B, d, 100);
  await w.offerAndAccept(G, B, gt);
  const gid = gt.guarantee_id;
  await w.transferNote(A, B, C, 40);
  await w.pilot.guarantees.release(C, gid, {terms_hash: termsHash(gt), signature: signStmt(C, guaranteeStatements.release(termsHash(gt)))});
  await w.transferNote(A, B, C, 50);                        // more of B's covered units: C holds 50 covered again
  const g = w.pilot.s.guarantees[gid];
  assert.equal(holderUnclaimedCovered(w.pilot, g, C.id), 50);
  const {callId} = await w.callGuarantee(C, gid, 50);
  w.pilot.guarantees.lapse(g, callIn(w, gid, callId), 0);
  assert.equal(callIn(w, gid, callId).state, 'lapsed');
  assert.deepEqual([holderUnclaimedCovered(w.pilot, g, C.id), g.portable.extinguished, g.portable.relinquished[C.id].units], [50, 0, 40]);
  assertConservationEverywhere(w.pilot);
});

test('G9: an issuer key rotation leaves the open call\'s freeze on the old-key note it claims, not on new debt', async () => {
  const w = makeWorld();
  const [A, B, C, G] = ['g9-a', 'g9-b', 'g9-c', 'g9-g'].map(h => w.person(h));
  const d = await w.issueDealNote(A, B, 100);
  const oldKey = A.pubkey;
  rotate(w, A);
  await w.issueDealNote(A, B, 100);                         // unrelated debt under A's new key
  const gt = w.portableTerms(G, A, B, d, 100);
  await w.offerAndAccept(G, B, gt);
  await w.callGuarantee(B, gt.guarantee_id, 100);
  const ledger = await ledgerOf(w);
  assert.equal(w.pilot.portableCallHoldOnEdge(`${oldKey}>${B.pubkey}`, ledger), 100);
  assert.equal(w.pilot.portableCallHoldOnEdge(`${A.pubkey}>${B.pubkey}`, ledger), 0);
  assert.equal(w.pilot.spendableNote(B, A, await w.basis.note(A.pubkey, B.pubkey), {ledger}), 100);
  assert.equal((await w.transferNote(A, B, C, 100)).finalRes.state, 'applied');
  assert.deepEqual(ledgerAlarms(w), []);
});
