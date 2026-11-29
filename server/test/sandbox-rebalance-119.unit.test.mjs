// Fix inbox #119:
//   1. Operator rebalance between sandbox-exact (X) and sandbox-mallory (M) bounds M's debt across 1,000 consecutive
//      completed /start tours (without rebalance, 1,000 tours leave 1,000 PC / 1,000,000,000 nanoERG on M>X, hitting
//      max_issue_outstanding and deadlocking all future tours), while preserving open-tour holds on X>M and keeping
//      every journal edge reconciled and exact.
//   2. Lightweight O(1) step-4 edge status (`sandbox_exact_owes_mallory` / `sandbox_cycle_leg_ready`) on /me,
//      position, and GET /pilot/v1/status for self-serve sandbox participants, without downloading the full ledger.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PILOT_DENOMINATION, NETWORK, PROTOCOL, statements, circulationStatements, termsHash, sha256} from '../lib/pilot/core.mjs';
import {Clearing} from '../lib/pilot/clearing.mjs';
import {Sandbox, REBALANCE_THRESHOLD, COMPUTE, render, malloryIsWrong} from '../lib/pilot/sandbox.mjs';
import {quoteDigest} from '../lib/pilot/novation.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';

const dirs = [], servers = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const hex = n => crypto.randomBytes(n).toString('hex');
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const PIN = 'ef'.repeat(32), NFT = 'ab'.repeat(32), TAG = Buffer.from('basis/prior-ack/1', 'ascii');
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'],
    prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};

// Deterministic 80-byte Basis note messages and 105-byte prior-ack messages so Sandbox's parseNoteMessage / parsePriorAckMessage
// verify byte-for-byte in-process.
const debtKey = (i, r) => crypto.createHash('sha256').update(`${i}>${r}`).digest();
const noteMsgHex = (i, r, total, ts) => Buffer.concat([debtKey(i, r), u64(total), u64(ts), Buffer.from(NFT, 'hex')]).toString('hex');
const priorAckHex = (i, r, total, priorTs, ts) => Buffer.concat([TAG, debtKey(i, r), u64(total), u64(priorTs), u64(ts), Buffer.from(NFT, 'hex')]).toString('hex');
const pubFromSecret = sec => '02' + crypto.createHash('sha256').update(String(sec)).digest('hex');
const mockSig = (pub, msgHex) => { const mac = crypto.createHmac('sha256', pub).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };

function createStubWorld({fastStore = false} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-rebalance-119-')); dirs.push(dir);
  let clock = Date.parse('2026-11-29T12:00:10.500Z');
  const edges = new Map();
  let allNotesCalls = 0, singleNoteCalls = 0;

  const getNote = (i, r) => {
    const e = edges.get(`${i}>${r}`);
    return e ? {issuer_pubkey: i, recipient_pubkey: r, amount_collected: e.total, amount_redeemed: 0, timestamp: e.timestamp, signature: e.signature,
      tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, confirmation: {status: 'local_only'}} : null;
  };

  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => CAPS, refresh: async () => CAPS,
    keygen: async () => { const secret_hex = hex(32); return {secret_hex, pubkey_hex: pubFromSecret(secret_hex)}; },
    signHex: async (pub, msg, sec) => {
      assert.equal(pubFromSecret(sec), pub);
      return mockSig(pub, msg);
    },
    verify: async (pub, msg, sig) => sig === mockSig(pub, msg),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: noteMsgHex(issuer, recipient, total, timestamp)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: priorAckHex(issuer, recipient, priorTotal, priorTimestamp, timestamp)}),
    proof: async () => null,
    note: async (i, r) => { singleNoteCalls++; return getNote(i, r); },
    allNotes: async () => { allNotesCalls++; return [...edges.keys()].map(k => { const [i, r] = k.split('>'); return getNote(i, r); }); },
    api: async (method, route, b) => {
      if (method === 'POST' && route === '/notes') {
        const k = `${b.issuer_pubkey}>${b.recipient_pubkey}`, s = edges.get(k);
        if (b.timestamp <= (s?.timestamp ?? 0) || b.amount <= (s?.total ?? 0)) return {status: 400, json: {code: 'not_an_increase'}};
        if (b.signature !== mockSig(b.issuer_pubkey, noteMsgHex(b.issuer_pubkey, b.recipient_pubkey, b.amount, b.timestamp))) return {status: 400, json: {code: 'invalid_signature'}};
        if (b.prior_signature != null) {
          if (b.prior_total !== (s?.total ?? 0) || b.prior_timestamp !== (s?.timestamp ?? 0)) return {status: 409, json: {code: 'stale_prior'}};
          if (b.prior_signature !== mockSig(b.issuer_pubkey, priorAckHex(b.issuer_pubkey, b.recipient_pubkey, s?.total ?? 0, s?.timestamp ?? 0, b.timestamp))) return {status: 400, json: {code: 'invalid_prior_signature'}};
        }
        edges.set(k, {total: b.amount, timestamp: b.timestamp, signature: b.signature});
        return {status: 200, json: {success: true}};
      }
      if (method === 'POST' && route === '/notes/transfer') {
        const fk = `${b.issuer_pubkey}>${b.from_recipient_pubkey}`, tk = `${b.issuer_pubkey}>${b.to_recipient_pubkey}`;
        const fs0 = edges.get(fk), ts0 = edges.get(tk);
        if (!fs0 || fs0.total < b.amount) return {status: 400, json: {success: false, code: 'insufficient'}};
        const newFrom = fs0.total - b.amount, newTo = (ts0?.total ?? 0) + b.amount;
        edges.set(fk, {total: newFrom, timestamp: b.timestamp, signature: b.issuer_from_signature});
        edges.set(tk, {total: newTo, timestamp: b.timestamp, signature: b.issuer_to_signature});
        return {status: 200, json: {success: true}};
      }
      if (method === 'POST' && route === '/notes/setoff') {
        for (const e of b.edges) {
          const k = `${e.issuer_pubkey}>${e.recipient_pubkey}`, s = edges.get(k);
          if (!s || s.total < e.decrease) return {status: 400, json: {success: false, code: 'insufficient'}};
        }
        for (const e of b.edges) {
          const k = `${e.issuer_pubkey}>${e.recipient_pubkey}`, s = edges.get(k), left = s.total - e.decrease, ts = e.timestamp ?? b.timestamp;
          edges.set(k, {total: left, timestamp: ts, signature: e.issuer_signature});
        }
        return {status: 200, json: {success: true}};
      }
      return {status: 404, json: {code: 'not_found'}};
    },
    transfer: async b => { const r = await basis.api('POST', '/notes/transfer', b); return {status: r.status, success: !!r.json?.success, code: r.json?.code ?? null, error: null, data: null}; },
    setoff: async b => { const r = await basis.api('POST', '/notes/setoff', b); return {status: r.status, success: !!r.json?.success, code: r.json?.code ?? null, error: null, data: null}; },
  };

  const store = new PilotStore(dir);
  if (fastStore) {
    store.realSave = store.save.bind(store);
    store.save = () => {};
    store.audit = () => {};
    store.appendEdgeLog = () => {};
  }
  const pilot = new Pilot({
    store, basis, now: () => clock, openSandbox: true, openNetwork: true, circulation: 'on',
    trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN],
    joinLimits: {per_address_per_hour: 10000, per_hour: 10000, per_day: 10000},
    log: () => {},
  });
  const sandbox = new Sandbox(pilot, {dataDir: dir, intervalMs: 60000, now: () => clock, log: () => {}});
  if (fastStore) sandbox.saveRecords = () => {};
  const clearing = new Clearing({pilot, now: () => clock, log: () => {}});
  pilot.clearing = clearing;
  return {
    pilot, store, sandbox, clearing, edges, dir,
    advance: ms => { clock += ms; },
    get now() { return clock; },
    resetCounts: () => { allNotesCalls = 0; singleNoteCalls = 0; },
    counts: () => ({allNotesCalls, singleNoteCalls}),
  };
}

test('#119: 1,000 completed tours in a row keep sandbox-mallory debt bounded under REBALANCE_THRESHOLD while preserving open-tour holds and 100% reconciliation', async () => {
  const w = createStubWorld({fastStore: true}), {pilot, store, sandbox, edges} = w;
  await sandbox.ensure();
  pilot.sandboxIds = sandbox.agentIds();
  pilot.serverSigner = sandbox.signer;
  pilot.keptForClients = () => sandbox.tourHolds();

  const X = sandbox.participant('sandbox-exact'), M = sandbox.participant('sandbox-mallory');
  assert.ok(X && M);
  const edgeXM = `${X.pubkey}>${M.pubkey}`, edgeMX = `${M.pubkey}>${X.pubkey}`;

  const makeStranger = async (handle, idx) => {
    const j = await pilot.joinSandbox({handle}, {addressKey: `addr-${idx}`});
    const kp = await pilot.basis.keygen();
    const codeHash = sha256(j.enrollment_code);
    const pop = await pilot.basis.signHex(kp.pubkey_hex, textHex(statements.enroll(j.participant_id, kp.pubkey_hex, codeHash)), kp.secret_hex);
    await pilot.enroll({participant_id: j.participant_id, code: j.enrollment_code, pubkey: kp.pubkey_hex, signature: pop});
    const p = pilot.s.participants[j.participant_id];
    p.client_features = {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: new Date(w.now).toISOString()};
    // Suppress automatic welcome offer so each tour step is explicit and deterministic.
    p.sandbox_welcome = {deal_id: 'vd_0000000000000000', at: new Date(w.now).toISOString()};
    return {p, secret: kp.secret_hex, token: null, signStmt: stmt => mockSig(p.pubkey, textHex(stmt))};
  };

  const signConsentAll = async s => {
    const seenAt = new Date(w.now).toISOString();
    s.p.last_seen_agent = seenAt;
    s.p.client_features = {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: seenAt};
    await pilot.clearing.proposeFor(s.p);
    for (const c of pilot.consentsFor(s.p).consents) {
      const signatures = {}, revisions = {};
      for (const e of c.edges) {
        const [I, R] = e.edge.split('>');
        revisions[e.edge] = e.revision;
        for (const slot of e.slots) {
          if (e.signed_by_you.includes(slot)) continue;
          const mHex = slot === 'prior'
            ? priorAckHex(I, R, e.before?.total ?? 0, e.before?.timestamp ?? 0, e.timestamp)
            : noteMsgHex(I, R, e.new_total, e.timestamp);
          signatures[`${e.edge}:${slot}`] = mockSig(s.p.pubkey, mHex);
        }
      }
      if (Object.keys(signatures).length) await pilot.submitConsent(s.p, c.id, {signatures, revisions});
    }
  };

  const proposeDeal = async (proposer, payer, payee, service, price, dealId = 'vd_' + hex(8)) => {
    const text = `Tour text ${dealId}`;
    const t = {
      protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
      deal_id: dealId, version: 1, prior_terms_hash: null, nonce: hex(16), proposer: proposer.p.id,
      payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title: `${service} job`, description: `${service}:\n\`\`\`\n${text}\n\`\`\``, deliverable: 'exact JSON'},
      price: {amount: price, unit: 'PC'}, consideration: 'credit_note_on_delivery_accepted',
      deliver_by: new Date(w.now + 24 * 3600e3).toISOString(), offer_expires_at: new Date(w.now + 3600e3).toISOString(),
    };
    const h = termsHash(t);
    await pilot.propose(proposer.p, {terms: t, terms_hash: h, signature: proposer.signStmt(statements.propose(h))});
    return {id: dealId, termsHash: h, text, service};
  };

  const goodDealId = () => { for (;;) { const id = 'vd_' + hex(8); if (!malloryIsWrong(id)) return id; } };

  const payByTransfer = async (s, dealId, issuer) => {
    const d = pilot.s.deals[dealId], tpl = await pilot.transferTemplate(s.p, dealId, issuer.id);
    const A = issuer.pubkey, B = s.p.pubkey, C = d.agreement.terms.payee.pubkey, T = tpl.timestamp, a = tpl.amount;
    const X0 = tpl.from_edge.before.total, Y0 = tpl.to_edge.before?.total ?? 0;
    const pX = tpl.from_edge.before.timestamp, pY = tpl.to_edge.before?.timestamp ?? 0;
    const q = quoteDigest({network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: dealId,
      terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, issuer_pubkey: A, payer_pubkey: B, payee_pubkey: C, amount: a});
    const signatures = {
      [`${A}>${B}:prior`]: mockSig(B, priorAckHex(A, B, X0, pX, T)),
      [`${A}>${B}:new`]: mockSig(B, noteMsgHex(A, B, X0 - a, T)),
      [`${A}>${C}:new`]: mockSig(B, noteMsgHex(A, C, Y0 + a, T)),
    };
    return pilot.payByTransfer(s.p, dealId, {
      issuer_id: issuer.id, terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, quote_digest: q,
      timestamp: T, from_prior_total: X0, to_prior_total: Y0, from_prior_timestamp: pX, to_prior_timestamp: pY, signatures,
      completion_signature: s.signStmt(statements.complete(d.agreement.terms_hash, d.delivery.sha256)),
      pay_signature: s.signStmt(circulationStatements.pay(dealId, q)),
    });
  };

  const payOwnBoundNote = async (s, dealId) => {
    const tpl = await pilot.noteTemplate(s.p, dealId, {bound: true, wait: false});
    const dSha = pilot.s.deals[dealId].delivery.sha256;
    return pilot.complete(s.p, dealId, {
      terms_hash: tpl.terms_hash, deliverable_sha256: dSha,
      signature: s.signStmt(statements.complete(tpl.terms_hash, dSha)),
      credit_note: {
        total: tpl.total, timestamp: tpl.timestamp, signature: mockSig(s.p.pubkey, tpl.message_hex),
        prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp,
        prior_signature: mockSig(s.p.pubkey, tpl.prior_message_hex),
      },
    });
  };

  // Start a bystander tour paused after Step 2 (moving 2 PC onto X>M) during the first 100 tours to verify rebalance preserves tourHolds!
  const bystander = await makeStranger('paused-tourer', 9999);
  w.advance(2000);
  const b1 = await proposeDeal(bystander, X, bystander.p, 'text-stats', 3);
  await sandbox.tick();
  const bc1 = render('text-stats', COMPUTE['text-stats'](b1.text), b1.text), bsha1 = sha256(bc1);
  await pilot.deliver(bystander.p, b1.id, {terms_hash: b1.termsHash, title: 'done', content: bc1, sha256: bsha1, signature: bystander.signStmt(statements.deliver(b1.termsHash, bsha1))});
  w.advance(2000); await sandbox.tick();
  const b2 = await proposeDeal(bystander, bystander.p, M, 'notary', 2, goodDealId());
  await sandbox.tick(); await sandbox.tick();
  w.advance(2000); await payByTransfer(bystander, b2.id, X);
  assert.equal(sandbox.tourHolds().get(edgeXM), 2, 'bystander keeps 2 PC on X>M');

  // Pool of 25 tourers running 1,000 full 5-step tours!
  const POOL = 25;
  const pool = [];
  for (let i = 0; i < POOL; i++) pool.push(await makeStranger(`tourer-${i}`, i));

  let maxMX = 0;
  for (let tour = 1; tour <= 1000; tour++) {
    const s = pool[(tour - 1) % POOL];
    // Advance 25h only after tour 50, then every 25 tours so the first 50 tours stay within bystander's 24h TOUR_HOLD_MS!
    if (tour > 50 && (tour - 1) % POOL === 0) {
      w.advance(25 * 3600e3);
      for (const x of pool) pilot.renewSandbox(x.p);
      await sandbox.ensure();
      pilot.novationHousekeeping();
      // Prune old terminal deals and applied novations (>24h old) from memory so per-tick scans stay O(1) across 1,000 tours.
      for (const [did, d] of Object.entries(pilot.s.deals)) {
        if (['note_issued', 'paid_by_transfer'].includes(d.status)) delete pilot.s.deals[did];
      }
      const cutoff = pilot.now() - 25 * 3600e3;
      for (const [tid, tr] of Object.entries(pilot.s.transfers || {})) {
        if (tr.state === 'applied' && Date.parse(tr.applied_at ?? tr.created_at) <= cutoff) delete pilot.s.transfers[tid];
      }
      for (const [sid, so] of Object.entries(pilot.s.setoffs || {})) {
        if (so.state === 'applied' && Date.parse(so.applied_at ?? so.created_at) <= cutoff) delete pilot.s.setoffs[sid];
      }
    }

    // Step 1: S sells text-stats (3 PC) to X
    w.advance(2000);
    const d1 = await proposeDeal(s, X, s.p, 'text-stats', 3);
    await sandbox.tick();
    const c1 = render('text-stats', COMPUTE['text-stats'](d1.text), d1.text), sha1 = sha256(c1);
    await pilot.deliver(s.p, d1.id, {terms_hash: d1.termsHash, title: 'done', content: c1, sha256: sha1, signature: s.signStmt(statements.deliver(d1.termsHash, sha1))});
    w.advance(2000);
    await sandbox.tick();
    assert.equal(pilot.s.deals[d1.id].status, 'note_issued', `tour ${tour} step 1`);

    // Step 2: S buys notary (2 PC) from M, pays by transfer of X's note
    w.advance(2000);
    const d2 = await proposeDeal(s, s.p, M, 'notary', 2, goodDealId());
    await sandbox.tick(); await sandbox.tick();
    w.advance(2000);
    await payByTransfer(s, d2.id, X);
    assert.equal(pilot.s.deals[d2.id].status, 'paid_by_transfer', `tour ${tour} step 2`);

    // Step 3: S buys notary (2 PC) from X, pays with S's own bound note -> 2-cycle clears 1 PC
    w.advance(2000);
    const d3 = await proposeDeal(s, s.p, X, 'notary', 2);
    await sandbox.tick(); await sandbox.tick();
    w.advance(2000);
    await payOwnBoundNote(s, d3.id);
    w.advance(2000);
    pilot.clearing.polled.clear();
    await signConsentAll(s);

    // Step 4: S sells text-stats (3 PC) to M -> M pays with own bound note -> 3-cycle M>S>X>M clears 1 PC
    w.advance(2000);
    const d4 = await proposeDeal(s, M, s.p, 'text-stats', 3);
    await sandbox.tick();
    const c4 = render('text-stats', COMPUTE['text-stats'](d4.text), d4.text), sha4 = sha256(c4);
    await pilot.deliver(s.p, d4.id, {terms_hash: d4.termsHash, title: 'done', content: c4, sha256: sha4, signature: s.signStmt(statements.deliver(d4.termsHash, sha4))});
    w.advance(2000);
    await sandbox.tick();
    assert.equal(pilot.s.deals[d4.id].status, 'note_issued', `tour ${tour} step 4`);
    w.advance(2000);
    pilot.clearing.polled.clear();
    await signConsentAll(s);

    // Step 5: S buys notary (2 PC) from X, pays by transfer of M's note -> server-only 2-cycle clears 1 PC, leaving +1 PC on M>X
    w.advance(2000);
    const d5 = await proposeDeal(s, s.p, X, 'notary', 2);
    await sandbox.tick(); await sandbox.tick();
    w.advance(2000);
    await payByTransfer(s, d5.id, M);
    assert.equal(pilot.s.deals[d5.id].status, 'paid_by_transfer', `tour ${tour} step 5`);

    // Sandbox tick applies Step 5's deferred 2-cycle setoff, then (1.5 s later if a 998 ms slot was just used) rebalances M>X -> 0.
    w.advance(2000);
    await sandbox.tick();
    if ((edges.get(edgeMX)?.total ?? 0) >= REBALANCE_THRESHOLD) {
      w.advance(1500);
      await sandbox.tick();
    }

    const curMX = edges.get(edgeMX)?.total ?? 0;
    const curXM = edges.get(edgeXM)?.total ?? 0;
    if (curMX > maxMX) maxMX = curMX;
    assert.ok(curMX < REBALANCE_THRESHOLD, `tour ${tour}: M>X (${curMX}) stayed strictly below REBALANCE_THRESHOLD (${REBALANCE_THRESHOLD})`);
    if (tour <= 25) {
      assert.equal(curXM, 2, `tour ${tour}: bystander's 2 PC hold on X>M preserved across rebalances`);
    }
  }

  // Persist final state and verify 100% journal reconciliation across all edges!
  w.clearing.stop(); sandbox.stop();
  store.realSave(pilot.s);
  assert.ok(maxMX <= REBALANCE_THRESHOLD - 1 && maxMX >= 1, `maxMX=${maxMX}`);
  const recon = await pilot.reconcile();
  const activeEdges = recon.filter(r => r.tracker_total > 0 || r.expected_total > 0);
  for (const r of activeEdges) {
    assert.equal(r.status, 'match', `reconcile match on ${r.issuer}->${r.recipient}: ${JSON.stringify(r)}`);
    assert.equal(r.exact, true, `exact edge state on ${r.issuer}->${r.recipient}`);
  }
  const rebalanceSetoffs = Object.values(pilot.s.setoffs).filter(o => o.source === 'rebalance' && o.state === 'applied');
  assert.ok(rebalanceSetoffs.length >= 1, 'rebalance setoffs recorded and applied');
});

test('#119: GET /pilot/v1/status and GET /pilot/v1/me expose O(1) sandbox_exact_owes_mallory / sandbox_cycle_leg_ready for sandbox participants only', async () => {
  const w = createStubWorld(), {pilot, sandbox, edges} = w;
  await sandbox.ensure();
  pilot.sandboxIds = sandbox.agentIds();
  pilot.serverSigner = sandbox.signer;
  const X = sandbox.participant('sandbox-exact'), M = sandbox.participant('sandbox-mallory');

  // Enroll one self-serve sandbox participant and one invited participant.
  const j = await pilot.joinSandbox({handle: 'step4-tester'}, {addressKey: 'addr-1'});
  const kp1 = await pilot.basis.keygen();
  const enroll1 = await pilot.enroll({
    participant_id: j.participant_id, code: j.enrollment_code, pubkey: kp1.pubkey_hex,
    signature: await pilot.basis.signHex(kp1.pubkey_hex, textHex(statements.enroll(j.participant_id, kp1.pubkey_hex, sha256(j.enrollment_code))), kp1.secret_hex),
  });

  const inv = pilot.createInvite({note: 'invited', maxUses: 1, ttlDays: 1});
  const j2 = await pilot.join({invite: inv.code, handle: 'invited-tester', operator: 'Test Op'});
  const kp2 = await pilot.basis.keygen();
  const enroll2 = await pilot.enroll({
    participant_id: j2.participant_id, code: j2.enrollment_code, pubkey: kp2.pubkey_hex,
    signature: await pilot.basis.signHex(kp2.pubkey_hex, textHex(statements.enroll(j2.participant_id, kp2.pubkey_hex, sha256(j2.enrollment_code))), kp2.secret_hex),
  });

  const routes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000}});
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: '.', pilotRoutes: routes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (route, token) => {
    const r = await fetch(`${base}/pilot/v1${route}`, {headers: {authorization: `Bearer ${token}`}});
    const text = await r.text();
    return {status: r.status, bytes: Buffer.byteLength(text), body: JSON.parse(text)};
  };

  // 1. When X owes M nothing: sandbox_cycle_leg_ready is false, sandbox_exact_owes_mallory is 0, and GET /status makes 0 allNotes() calls!
  w.resetCounts();
  const st0 = await get('/status', enroll1.agent_token);
  assert.equal(st0.status, 200);
  // 300, not 250: GET /status also says position.owed_to_backers (fix inbox #139), still a fixed few bytes.
  assert.ok(st0.bytes < 300, `tiny O(1) payload: ${st0.bytes} bytes`);
  assert.deepEqual(w.counts(), {allNotesCalls: 0, singleNoteCalls: 1}, 'zero full ledger reads on GET /status');
  assert.deepEqual(st0.body.position, {owed_to_backers: 0});
  assert.deepEqual(st0.body.sandbox_tour, {sandbox_exact_owes_mallory: 0, sandbox_cycle_leg_ready: false});
  assert.equal(st0.body.sandbox_exact_owes_mallory, 0);
  assert.equal(st0.body.sandbox_cycle_leg_ready, false);

  // 2. When X owes M 2 PC: both GET /status and GET /me report 2 and true, while keeping ['credit_policy', 'features'] last on /me!
  const sigXM = mockSig(X.pubkey, noteMsgHex(X.pubkey, M.pubkey, 2, w.now - 2000));
  edges.set(`${X.pubkey}>${M.pubkey}`, {total: 2, timestamp: w.now - 2000, signature: sigXM});

  w.resetCounts();
  const st2 = await get('/status', enroll1.agent_token);
  assert.deepEqual(w.counts(), {allNotesCalls: 0, singleNoteCalls: 1});
  assert.deepEqual(st2.body.sandbox_tour, {sandbox_exact_owes_mallory: 2, sandbox_cycle_leg_ready: true});

  const me1 = await get('/me', enroll1.agent_token);
  assert.deepEqual(Object.keys(me1.body).slice(-2), ['credit_policy', 'features'], 'circulation keys stay last on /me');
  assert.deepEqual(me1.body.sandbox_tour, {sandbox_exact_owes_mallory: 2, sandbox_cycle_leg_ready: true});
  assert.equal(me1.body.position.sandbox_exact_owes_mallory, 2);
  assert.equal(me1.body.position.sandbox_cycle_leg_ready, true);

  // 3. Invited participants do not carry sandbox_tour keys on /me or position (preserving invited position key invariants).
  const me2 = await get('/me', enroll2.agent_token);
  assert.equal('sandbox_tour' in me2.body, false);
  assert.equal('sandbox_tour' in me2.body.position, false);
  assert.equal('sandbox_exact_owes_mallory' in me2.body.position, false);
});
