// The Wave 31 red-team review (2026-12-01): regression tests for the four findings fixed here.
//   RT-H1  Pilot.accept() swept the deal only on entry. An offer that expired while its awaited checks ran (the clock
//          crossing offer_expires_at, or a concurrent read sweeping the deal to expired) was still agreed. accept() now
//          sweeps again after its last await and refuses (409 not_open), the mandate book following the deal at once;
//          Pilot.form() refuses any version that is not an open offer.
//   RT-H2  GuaranteeBook.honorDebtBetween() left out issuing calls. While a first layer's honor note was on the tracker
//          but its call still issuing (the POST applied, the read-back failed), a second guarantee of the first backer's
//          debt to the same creditor could be called for the same root loss.
//   RT-M2  Portable cover was counted per holder, not per key: a transfer of uncovered units under a holder's new key
//          carried the cover that sat on its frozen old-key units. Cover now sits on slices (holder, key); state
//          written before falls back to the slices under keys the holder no longer uses first.
//   RT-I1  clearing.mjs balanced() summed safe-integer decreases as Numbers, so totals past 2^53 could round an
//          imbalance away. It sums BigInts now.
// A Pilot over a stand-in tracker in this process, with key-bound mock signatures (as test/portable-backing-195b).
// Run: node --test test/redteam-wave31.unit.test.mjs
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL,
  termsHash, statements, circulationStatements, guaranteeStatements,
} from '../lib/pilot/core.mjs';
import {GuaranteeBook, GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_PORTABLE_DEAL} from '../lib/pilot/guarantees.mjs';
import {
  assertPortableConservation, isPortableGuarantee, totalUnclaimedCovered, holderUnclaimedCovered, holderKeyUnclaimedCovered,
  seedPortableGuarantee, migrateOriginLots,
} from '../lib/pilot/lots.mjs';
import {appendEntries, ensureJournal} from '../lib/pilot/journal.mjs';
import {balanced} from '../lib/pilot/clearing.mjs';
import {noteReceipt} from '../lib/pilot/receipts.mjs';
import * as M from '../lib/pilot/mandates.mjs';
import {recordMandate} from '../lib/pilot/mandate-pilot.mjs';
import {schnorrVerify} from '../public/verify.js';

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });

const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const DAY = 864e5, HOUR = 3600e3;
const PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
const CAPS = {
  tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {
    max_age_ms: 3600000,
    transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']},
  },
  onchain_edges: 0, novations_disabled_reason: null,
};

// Key-bound mock signatures: a signature verifies only for the key that made it and the message it was made over. The
// server's own record key (valun-mandate/1) signs for real, and is checked so.
const makeSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', Buffer.from(pubkey, 'utf8')).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const signStmt = (p, stmt) => makeSig(p.pubkey, textHex(stmt));
const verifySig = (pubkey, msgHex, signature) => {
  if (typeof signature !== 'string') return false;
  if (signature === makeSig(pubkey, msgHex)) return true;
  try { return schnorrVerify(Buffer.from(pubkey, 'hex'), Buffer.from(msgHex, 'hex'), Buffer.from(signature, 'hex')).ok === true; } catch { return false; }
};

// Every lot's cover parts add up to its holders' totals, none above the units it sits on (RT-M2).
function assertSliceCover(pilot) {
  for (const lot of Object.values(pilot.s.origin_lots || {})) {
    for (const s of lot.slices) for (const [gid, n] of Object.entries(s.cover ?? {})) {
      assert.ok(Number.isSafeInteger(n) && n > 0 && n <= s.units, `lot ${lot.lot_id}: slice ${s.holder_id}/${s.holder_pubkey} carries ${n} of ${gid} on ${s.units} units`);
    }
    const ids = new Set([...Object.keys(lot.cover || {}), ...lot.slices.flatMap(s => Object.keys(s.cover ?? {}))]);
    for (const gid of ids) {
      const holders = new Set([...Object.keys(lot.cover?.[gid] ?? {}), ...lot.slices.filter(s => s.cover?.[gid]).map(s => s.holder_id)]);
      for (const h of holders) {
        const parts = lot.slices.filter(s => s.holder_id === h).reduce((a, s) => a + (s.cover?.[gid] ?? 0), 0);
        assert.equal(parts, lot.cover?.[gid]?.[h] ?? 0, `lot ${lot.lot_id}: ${h}'s parts of ${gid} add up to its total`);
      }
    }
  }
}
function assertConservationEverywhere(pilot) {
  assertPortableConservation(pilot);
  for (const g of Object.values(pilot.s.guarantees || {})) {
    if (!isPortableGuarantee(g)) continue;
    const claimed = g.calls.filter(c => ['open', 'issuing', 'failed', 'honored'].includes(c.state)).reduce((a, c) => a + c.amount, 0);
    assert.ok(totalUnclaimedCovered(pilot, g) + claimed <= g.terms.cap.amount, `conservation on ${g.id}`);
  }
  assertSliceCover(pilot);
}

// ---------- a world: a Pilot over a stand-in tracker ----------
function makeWorld({start = Date.parse('2026-12-01T12:00:05.600Z')} = {}) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-rt-wave31-'));
  dirs.push(storeDir);
  let t = start;
  const edges = new Map();
  // hooks.beforeLedgerRead: run (once) inside the next whole-ledger read, before it answers (RT-H1's awaited checks).
  // hooks.failReadBackAfterPost: the next note the tracker records is recorded, but the read that follows fails (RT-H2).
  const hooks = {beforeLedgerRead: null, failReadBackAfterPost: false, readBackFails: false};
  const tracked = (k, n) => { const [issuer_pubkey, recipient_pubkey] = k.split('>'); return {issuer_pubkey, recipient_pubkey, denomination: PILOT_DENOMINATION, ...n}; };
  const mkNote = (total, timestamp, signature, redeemed = 0) => ({amount_collected: String(total), amount_redeemed: String(redeemed), timestamp, signature, confirmation: {status: 'confirmed'}});
  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pk, msgHex, signature) => verifySig(pk, msgHex, signature),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: textHex(`NOTE:${issuer}>${recipient}:${total}@${timestamp}`)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: textHex(`PA:${issuer}>${recipient}:${priorTotal}@${priorTimestamp}->${timestamp}`)}),
    proof: async () => ({key: '00'.repeat(32), value: '00'.repeat(8), proof: '00', tracker_state_digest: '00'.repeat(33)}),
    note: async (i, r) => {
      if (hooks.readBackFails) { hooks.readBackFails = false; throw new Error('synthetic tracker read-back failure'); }
      const n = edges.get(`${i}>${r}`);
      return n ? tracked(`${i}>${r}`, n) : null;
    },
    allNotes: async () => {
      const h = hooks.beforeLedgerRead;
      if (h) { hooks.beforeLedgerRead = null; await h(); }
      return [...edges].map(([k, n]) => tracked(k, n));
    },
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, ok: false, json: {code: 'not_found'}};
      const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`, prev = edges.get(k);
      edges.set(k, mkNote(body.amount, body.timestamp, body.signature, Number(prev?.amount_redeemed ?? 0)));
      if (hooks.failReadBackAfterPost) { hooks.failReadBackAfterPost = false; hooks.readBackFails = true; }
      return {status: 200, ok: true, json: {success: true}};
    },
    transfer: async body => {
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      const prevF = edges.get(fk), prevT = edges.get(tk);
      edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(prevF?.amount_redeemed ?? 0)));
      edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(prevT?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const pilot = new Pilot({store: new PilotStore(storeDir), basis, now: () => t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}, mandateEnv: {}});

  const person = handle => {
    const p = {
      id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '',
      pubkey: '02' + hex(32), status: 'active', created_at: iso(t), owner_token_hash: sha(hex(16)), agent_token_hash: sha(hex(16)), enrollment: null,
      mandate: {
        ...DEFAULT_MANDATE, max_issue_per_deal: 500, max_issue_outstanding: 1000, max_accept_per_deal: 500, max_accept_per_issuer: 1000,
        approve_above: 1e9, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true,
        accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked',
      },
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)},
    };
    pilot.s.participants[p.id] = p;
    pilot.save();
    return p;
  };
  // The holder's owner replaces its agent key (fix inbox #216: units under the old key can no longer move).
  const rotate = p => {
    p.past_pubkeys = [...(p.past_pubkeys || []), {pubkey: p.pubkey, registered_at: null, revoked_at: iso(t)}];
    p.pubkey = '02' + hex(32);
    pilot.save();
  };

  const dealTerms = (payer, payee, amount, {ttl = DAY, extra = {}} = {}) => ({
    protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: payer.id,
    payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
    service: {title: 'work', description: 'desc', deliverable: 'text'}, price: {amount, unit: pilot.unit},
    consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + ttl), deliver_by: iso(t + Math.max(ttl, 2 * DAY)), ...extra,
  });
  const propose = async (payer, payee, amount, opts = {}) => {
    t += 5000;
    const tm = dealTerms(payer, payee, amount, opts), h = termsHash(tm);
    await pilot.propose(payer, {terms: tm, terms_hash: h, signature: signStmt(payer, statements.propose(h))});
    return {dealId: tm.deal_id, termsHash: h, terms: tm};
  };
  const accept = (payee, o) => pilot.accept(payee, o.dealId, {terms_hash: o.termsHash, signature: signStmt(payee, statements.accept(o.termsHash))});
  const createAndDeliverDeal = async (payer, payee, amount) => {
    const o = await propose(payer, payee, amount);
    await accept(payee, o);
    const content = `deliverable-${o.dealId}`, dSha = sha(content);
    await pilot.deliver(payee, o.dealId, {terms_hash: o.termsHash, title: 'done', content, sha256: dSha, signature: signStmt(payee, statements.deliver(o.termsHash, dSha))});
    return {...o, deliverableSha: dSha};
  };
  const issueDealNote = async (payer, payee, amount) => {
    const {dealId, termsHash: h, deliverableSha} = await createAndDeliverDeal(payer, payee, amount);
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, dealId, {bound: true});
    await pilot.complete(payer, dealId, {
      terms_hash: h, deliverable_sha256: deliverableSha, signature: signStmt(payer, statements.complete(h, deliverableSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(payer.pubkey, tpl.message_hex), prior_total: tpl.prior_total,
        prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(payer.pubkey, tpl.prior_message_hex)},
    });
    assertConservationEverywhere(pilot);
    return dealId;
  };
  // `fromPayer` pays `toPayee` `amount` with `issuer`'s note (a payment by debt transfer), every consent signed.
  const transferNote = async (issuer, fromPayer, toPayee, amount) => {
    const {dealId, termsHash: h, deliverableSha} = await createAndDeliverDeal(fromPayer, toPayee, amount);
    t += 5000;
    const tpl = await pilot.transferTemplate(fromPayer, dealId, issuer.id);
    const fromE = tpl.from_edge.edge, toE = tpl.to_edge.edge;
    const signSlots = (who, slots) => Object.fromEntries(slots.map(k => [k, makeSig(who.pubkey, tpl.messages[k])]));
    const payRes = await pilot.payByTransfer(fromPayer, dealId, {
      issuer_id: issuer.id, terms_hash: h, deliverable_sha256: deliverableSha, timestamp: tpl.timestamp,
      from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: signStmt(fromPayer, statements.complete(h, deliverableSha)),
      pay_signature: signStmt(fromPayer, circulationStatements.pay(dealId, tpl.quote_digest)),
      signatures: signSlots(fromPayer, [`${fromE}:prior`, `${fromE}:new`, `${toE}:new`]),
    });
    const trId = payRes.transfer.id;
    await pilot.submitConsent(issuer, trId, {signatures: signSlots(issuer, [`${fromE}:new`, `${toE}:new`])});
    const finalRes = await pilot.submitConsent(toPayee, trId, {signatures: signSlots(toPayee, [`${toE}:prior`, `${toE}:new`])});
    assert.equal(pilot.transfer(trId).state, 'applied', 'the transfer applied');
    assertConservationEverywhere(pilot);
    return {tpl, finalRes};
  };

  const guaranteeTerms = (backer, issuer, creditor, cap, more = {}) => ({
    protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    guarantee_id: 'vg_' + hex(8), nonce: hex(16), backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey},
    creditor: {id: creditor.id, pubkey: creditor.pubkey}, cap: {amount: cap, unit: pilot.unit}, covers: COVERS,
    due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more,
  });
  const portableTerms = (backer, issuer, creditor, originDealId, cap) => guaranteeTerms(backer, issuer, creditor, cap,
    {protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal', origin_deal_id: originDealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  const offerAndAccept = async (backer, creditor, tm) => {
    const h = termsHash(tm);
    await pilot.guarantees.offer(backer, {terms: tm, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(creditor, tm.guarantee_id, {terms_hash: h, signature: signStmt(creditor, guaranteeStatements.accept(h))});
    assertConservationEverywhere(pilot);
    return pilot.s.guarantees[tm.guarantee_id];
  };
  const callGuarantee = async (holder, g, amount) => {
    const callId = 'vgc_' + hex(8);
    await pilot.guarantees.call(holder, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: signStmt(holder, guaranteeStatements.call(g.terms_hash, callId, amount))});
    assertConservationEverywhere(pilot);
    return callId;
  };
  const honorCall = async (backer, g, callId) => {
    t += 5000;
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true});
    return pilot.guarantees.honor(backer, g.id, callId, {
      terms_hash: g.terms_hash, amount: tpl.amount, signature: signStmt(backer, guaranteeStatements.honor(g.terms_hash, callId, tpl.amount)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(backer.pubkey, tpl.message_hex), prior_total: tpl.prior_total,
        prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(backer.pubkey, tpl.prior_message_hex)},
    });
  };
  const ledgerAlarms = () => {
    const f = path.join(storeDir, 'pilot-audit.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.type === 'guarantee.lot_ledger_alarm') : [];
  };
  return {
    pilot, edges, hooks, person, rotate, propose, accept, createAndDeliverDeal, issueDealNote, transferNote,
    guaranteeTerms, portableTerms, offerAndAccept, callGuarantee, honorCall, ledgerAlarms,
    get t() { return t; }, setClock(ms) { t = ms; },
  };
}

// ================================================================================================= RT-H1
// Q accepts P's offer while accept() is suspended inside its awaited checks (the first whole-ledger read): meanwhile the
// clock may cross the offer's deadline and a lock-free read may sweep the deal. Returns the pending acceptance.
async function acceptAcrossDeadline(w, {cross = true, read = null, setup = null} = {}) {
  const P = w.person('rt-h1-payer'), Q = w.person('rt-h1-payee');
  const o = await w.propose(P, Q, 3, {ttl: HOUR});
  const d = w.pilot.s.deals[o.dealId], v = d.versions[0], deadline = Date.parse(o.terms.offer_expires_at);
  if (setup) await setup({P, Q, o, d, v});
  w.setClock(deadline - 1000);                     // a second before the signed deadline: still open
  let entered, release;
  const inside = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  w.hooks.beforeLedgerRead = async () => { entered(); await gate; };
  const pending = w.accept(Q, o);
  const settled = pending.then(() => 'settled', () => 'settled');
  assert.equal(await Promise.race([inside.then(() => 'inside'), settled]), 'inside', 'accept() reads the tracker while it checks the acceptance');
  // accept() holds the pilot lock and awaits the tracker here.
  if (cross) w.setClock(deadline + 1);
  let readStatus = null;
  if (read === 'inbox') { w.pilot.inbox(P); readStatus = d.status; }
  if (read === 'deal') { w.pilot.view(d, P); readStatus = d.status; }
  release();
  return {P, Q, o, d, v, pending, readStatus};
}
function assertNotAgreed(d, v) {
  assert.deepEqual([d.status, v.state, d.agreement ?? null, d.acceptance ?? null], ['expired', 'expired', null, null]);
  const events = d.history.map(h => h.event);
  assert.ok(events.includes('expired'), events.join());
  assert.ok(!events.includes('accepted') && !events.includes('agreed'), `no acceptance or agreement after the deadline: ${events.join()}`);
}

test('RT-H1: the clock crossing offer_expires_at while accept() awaits its checks refuses the acceptance (409 not_open); nothing is agreed', async () => {
  const w = makeWorld();
  const {Q, o, d, v, pending, readStatus} = await acceptAcrossDeadline(w, {cross: true});
  assert.equal(readStatus, null, 'no concurrent read: only accept() itself can see the deadline pass');
  await assert.rejects(pending, e => e.code === 'not_open' && e.status === 409 && /deal is expired; nothing to accept/.test(e.message));
  assertNotAgreed(d, v);
  // And it stays expired: a second acceptance is refused on entry.
  await assert.rejects(w.accept(Q, o), e => e.code === 'not_open' && e.status === 409);
  assertNotAgreed(d, v);
  assert.deepEqual(Object.values(w.pilot.s.approvals).filter(a => a.deal_id === d.id && a.state === 'pending'), []);
});

test('RT-H1: a concurrent read that records the expiry mid-accept() (inbox, or the deal itself) is never revived into an agreement', async () => {
  for (const read of ['inbox', 'deal']) {
    const w = makeWorld();
    const {d, v, pending, readStatus} = await acceptAcrossDeadline(w, {cross: true, read});
    assert.equal(readStatus, 'expired', `the ${read} read swept the deal to expired while accept() awaited`);
    await assert.rejects(pending, e => e.code === 'not_open' && e.status === 409 && /deal is expired/.test(e.message), read);
    assertNotAgreed(d, v);
    assert.equal(d.history.filter(h => h.event === 'expired').length, 1, `expired once (${read})`);
  }
});

test('RT-H1 control: the same awaited checks with the offer still open (and a concurrent read) agree as before', async () => {
  const w = makeWorld();
  const {d, v, pending, readStatus} = await acceptAcrossDeadline(w, {cross: false, read: 'inbox'});
  assert.equal(readStatus, 'open');
  const view = await pending;
  assert.equal(view.status, 'agreed');
  assert.deepEqual([d.status, v.state, !!d.agreement], ['agreed', 'accepted', true]);
  const events = d.history.map(h => h.event);
  assert.ok(events.includes('accepted') && events.includes('agreed') && !events.includes('expired'), events.join());
});

test('RT-H1: when the deadline passes after the mandate book committed the acceptance, the book follows the deal at once (no agreed deal, no room held)', async () => {
  const w = makeWorld();
  const owner = w.person('rt-h1-owner'), agent = w.person('rt-h1-agent'), seller = w.person('rt-h1-seller');
  const body = M.buildMandateBody({network: NETWORK, tracker_nft_id: NFT, unit: w.pilot.unit,
    owner: {participant_id: owner.id, pubkey: owner.pubkey}, agent: {participant_id: agent.id, pubkey: agent.pubkey},
    caps: {per_deal: 400, outstanding: 1000}, scope: {categories: ['research']}, backing: null, valid_from: iso(w.t - HOUR), expires_at: iso(w.t + 30 * DAY)});
  const h = M.mandateHash(body);
  const env = M.envelopeFor(body, {grant: signStmt(owner, M.mandateStatements.grant(h)), ack: signStmt(agent, M.mandateStatements.ack(h))});
  const mandateId = (await recordMandate(w.pilot, {p: agent, role: 'owner'}, env)).mandate.mandate_id;
  const o = await w.propose(agent, seller, 50, {ttl: HOUR, extra: {mandate: {mandate_id: mandateId, category: 'research'}}});
  const d = w.pilot.s.deals[o.dealId], book = w.pilot.mandates, deadline = Date.parse(o.terms.offer_expires_at);
  assert.equal(book.deals.get(o.dealId).state, 'offered');
  // The book's own checks pass and it records the acceptance; the deadline passes before accept() goes on.
  const committed = [];
  book.accept = async function (...args) {
    const r = await Object.getPrototypeOf(this).accept.apply(this, args);
    committed.push(this.deals.get(o.dealId).state);
    w.setClock(deadline + 1);
    return r;
  };
  try {
    w.setClock(deadline - 1000);
    await assert.rejects(w.accept(seller, o), e => e.code === 'not_open' && e.status === 409);
  } finally { delete book.accept; }
  assert.deepEqual(committed, ['agreed'], 'the book had recorded the acceptance');
  assertNotAgreed(d, d.versions[0]);
  const bd = book.deals.get(o.dealId);
  assert.equal(bd.state, 'ended', 'the book ended the deal with it');
  assert.equal(bd.binding ?? null, null);
  const room = await book.room(mandateId);
  assert.deepEqual(room.outstanding.reserved_by_offers, [], JSON.stringify(room.outstanding));
  assert.equal(room.outstanding.room_left, room.outstanding.limit, JSON.stringify(room.outstanding));
});

// ================================================================================================= RT-H2
test('RT-H2: while a first-layer honor is issuing (tracker POST applied, read-back failed), a second layer backing that backer\'s debt to the creditor cannot be called for the same root loss', async () => {
  const w = makeWorld();
  const [X, C, B1, B2] = ['rt-h2-issuer', 'rt-h2-creditor', 'rt-h2-backer1', 'rt-h2-backer2'].map(w.person);
  await w.issueDealNote(X, C, 100);
  const g1 = await w.offerAndAccept(B1, C, w.guaranteeTerms(B1, X, C, 100));        // B1 backs what X owes C
  const g2 = await w.offerAndAccept(B2, C, w.guaranteeTerms(B2, B1, C, 100));       // B2 backs what B1 owes C
  const call1 = await w.callGuarantee(C, g1, 100);
  w.hooks.failReadBackAfterPost = true;
  await assert.rejects(w.honorCall(B1, g1, call1), /synthetic tracker read-back failure/);
  const c1 = g1.calls.find(c => c.id === call1), book = w.pilot.guarantees;
  assert.equal(c1.state, 'issuing', 'the honor is written ahead and left for recovery');
  assert.equal(Number(w.edges.get(`${B1.pubkey}>${C.pubkey}`).amount_collected), 100, 'the tracker holds B1\'s honor note to C');

  // The two views of the same payment agree: paid on the root pair, and B1's honor debt to C.
  const ledger = await w.pilot.ledger();
  assert.equal(book.paidOnPair(X.id, C.id), 100);
  assert.equal(book.honorDebtBetween(B1.id, C.id), 100);
  assert.equal(book.owed(g2, ledger), 0, 'what B1 owes C on the tracker is its payment as a backer, which g2 does not cover');
  assert.equal(book.callable(g2, book.owed(g2, ledger), null, ledger), 0);
  await assert.rejects(w.callGuarantee(C, g2, 1), e => e.code === 'exceeds_callable' && e.extra.callable === 0 && e.extra.issuer_honor_debt === 100);
  assert.equal(g2.calls.length, 0);

  // Recovery reads the note back: honored. g2 still covers none of it.
  assert.deepEqual(await w.pilot.recover(), [`${call1}:honored`]);
  assert.equal(c1.state, 'honored');
  await assert.rejects(w.callGuarantee(C, g2, 1), e => e.code === 'exceeds_callable' && e.extra.callable === 0);
  assert.equal(g2.calls.length, 0);
});

test('RT-H2: an issuing honor the tracker never recorded holds the second layer only until recovery proves it failed', async () => {
  // GuaranteeBook over a minimal server (as the red-team's reproduction): B1 owes C 100 of its own on the tracker, and
  // B1's honor note for X's debt to C is written ahead (issuing) but the tracker refuses it.
  const now = Date.parse('2026-12-01T00:00:00.000Z');
  const key = n => `02${n.toString(16).padStart(64, '0')}`;
  const person = (id, n) => ({id, handle: id, pubkey: key(n), past_pubkeys: [], status: 'active'});
  const participants = {X: person('X', 1), C: person('C', 2), B1: person('B1', 3), B2: person('B2', 4)};
  const gterms = (id, backer, issuer, creditor) => ({guarantee_id: id, protocol: GUARANTEE_PROTOCOL, backer: {id: backer, pubkey: participants[backer].pubkey},
    issuer: {id: issuer, pubkey: participants[issuer].pubkey}, creditor: {id: creditor, pubkey: participants[creditor].pubkey},
    cap: {amount: 100}, covers: COVERS, due_at: iso(now - 1), expires_at: iso(now + DAY), offer_expires_at: iso(now + HOUR)});
  const note = {total: 200, timestamp: now, signature: `02${'a'.repeat(128)}`, message_hex: '00'};
  const first = {id: 'vg_1111111111111111', backer: 'B1', issuer: 'X', creditor: 'C', state: 'active', history: [],
    terms: gterms('vg_1111111111111111', 'B1', 'X', 'C'), acceptance: {at: iso(now)}, created_at: iso(now),
    calls: [{id: 'vgc_1111111111111111', amount: 100, state: 'issuing', keys: {issuer: participants.B1.pubkey, recipient: participants.C.pubkey}, prior_total: 100, note}]};
  const second = {id: 'vg_2222222222222222', backer: 'B2', issuer: 'B1', creditor: 'C', state: 'active', history: [],
    terms: gterms('vg_2222222222222222', 'B2', 'B1', 'C'), acceptance: {at: iso(now)}, created_at: iso(now + 1), calls: []};
  const pilot = {
    s: {participants, guarantees: {[first.id]: first, [second.id]: second}},
    now: () => now, keysOf: p => new Set([p.pubkey, ...p.past_pubkeys.map(k => k.pubkey)]),
    writeRefusal: () => false, save: () => {}, store: {audit: () => {}},
    // The tracker holds B1's own 100 to C, never the honor note: it refuses it.
    basis: {note: async () => ({amount_collected: '100', amount_redeemed: '0', timestamp: now - 1000, signature: `02${'b'.repeat(128)}`}),
      api: async () => ({status: 409, json: {code: 'stale_note'}})},
  };
  const book = pilot.guarantees = new GuaranteeBook(pilot);
  const ledger = [{issuer: 'B1', recipient: 'C', issuer_pubkey: participants.B1.pubkey, recipient_pubkey: participants.C.pubkey, total: 100, redeemed: 0, outstanding: 100}];
  // Issuing: counted as paid, conservatively, so the second layer holds nothing of it.
  assert.equal(book.honorDebt(second), 100);
  assert.equal(book.callable(second, book.owed(second, ledger), null, ledger), 0);
  // Recovery: the tracker does not hold the note, and refuses it again: failed. The second layer backs B1's own debt again.
  assert.deepEqual(await book.recover(), ['vgc_1111111111111111:failed']);
  assert.equal(first.calls[0].state, 'failed');
  assert.equal(book.honorDebt(second), 0);
  assert.equal(book.owed(second, ledger), 100);
  assert.equal(book.callable(second, book.owed(second, ledger), null, ledger), 100);
});

// ================================================================================================= RT-M2
// The red-team's vector, on the lot ledger itself: B holds 50 covered units under its old key K1 and receives 50
// uncovered units under its new key K2; a transfer from K2 only must carry none of K1's cover.
function lotWorld() {
  const key = n => `02${n.toString(16).padStart(64, '0')}`;
  const [ak, bOld, bNew, ck, dk, gk, ek] = [1, 2, 3, 4, 5, 6, 7].map(key);
  const dealId = 'vd_1111111111111111', now = Date.parse('2026-01-01T00:00:00.000Z');
  const person = (id, pubkey) => ({id, handle: id, pubkey, past_pubkeys: [], status: 'active'});
  const participants = {A: person('A', ak), B: person('B', bOld), C: person('C', ck), D: person('D', dk), G: person('G', gk), E: person('E', ek)};
  const s = {
    participants,
    deals: {[dealId]: {id: dealId, payer: 'A', payee: 'B', status: 'note_issued', journal_seq: 1,
      agreement: {terms: {payer: {pubkey: ak}, payee: {pubkey: bOld}, price: {amount: 100}}},
      credit_note: {state: 'recorded', amount: 100, issuer_pubkey: ak, recipient_pubkey: bOld}}},
    guarantees: {}, transfers: {}, origin_lots: {}, origin_lots_meta: {last_seq: 0, redeemed_by_edge: {}},
  };
  ensureJournal(s);
  const pilot = {
    s, edgeLogQueue: [], now: () => now, store: null, log: () => {},
    byPubkey(pubkey) { return Object.values(this.s.participants).find(p => p.pubkey === pubkey || p.past_pubkeys.some(k => k.pubkey === pubkey)) ?? null; },
    keysOf(p) { return new Set([p.pubkey, ...p.past_pubkeys.map(k => k.pubkey)]); },
  };
  let seq = 0;
  const entry = (kind, ref, recipient_pubkey, delta) => ({seq: ++seq, kind, ref, issuer_pubkey: ak, recipient_pubkey, delta, total_after: null, timestamp: now + seq + 1, signature: `sig-${seq + 1}`});
  const issue = (to, n) => appendEntries(pilot, [entry('issue', dealId, to, n)]);
  const move = (ref, from, to, n) => appendEntries(pilot, [entry('transfer_out', ref, from, -n), entry('transfer_in', ref, to, n)]);
  const guarantee = cap => {
    const g = {id: 'vg_2222222222222222', issuer: 'A', creditor: 'B', backer: 'G', state: 'active', calls: [], acceptance: {at: iso(now)}, created_at: iso(now),
      terms: {protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo', cap: {amount: cap},
        due_at: iso(now - 1), expires_at: iso(now + DAY)}};
    s.guarantees[g.id] = g;
    seedPortableGuarantee(pilot, g);
    return g;
  };
  const rotateB = () => { participants.B.past_pubkeys.push({pubkey: bOld, revoked_at: iso(now)}); participants.B.pubkey = bNew; };
  const ledger = () => Object.entries(s.edges).map(([edge, e]) => {
    const [issuer_pubkey, recipient_pubkey] = edge.split('>');
    return {issuer: pilot.byPubkey(issuer_pubkey)?.id ?? null, recipient: pilot.byPubkey(recipient_pubkey)?.id ?? null, issuer_pubkey, recipient_pubkey,
      total: e.expected_total, redeemed: 0, outstanding: e.expected_total};
  }).filter(r => r.total > 0);
  pilot.guarantees = new GuaranteeBook(pilot);
  const lot = () => s.origin_lots[dealId];
  const slice = (holder, pubkey) => lot().slices.find(x => x.holder_id === holder && x.holder_pubkey === pubkey) ?? null;
  return {pilot, s, keys: {ak, bOld, bNew, ck, dk, ek}, issue, move, guarantee, rotateB, ledger, lot, slice};
}

test('RT-M2: a transfer from the holder\'s new key carries none of the cover on its frozen old-key units (the red-team vector)', () => {
  const L = lotWorld(), {bOld, bNew, ck, dk} = L.keys;
  L.issue(bOld, 100);
  L.move('vt_before', bOld, dk, 50);                // B passes 50 to D before the guarantee exists
  const g = L.guarantee(50);                        // B's 50 under its first key are covered
  assert.deepEqual(L.slice('B', bOld).cover, {[g.id]: 50}, 'the cover sits on the units it was seeded on');
  L.rotateB();
  L.move('vt_return', dk, bNew, 50);                // D's uncovered 50 come back to B's new key
  assert.equal(L.slice('B', bNew).cover, undefined, 'uncovered units arrive uncovered');
  assert.deepEqual([holderKeyUnclaimedCovered(L.pilot, g, 'B', bOld), holderKeyUnclaimedCovered(L.pilot, g, 'B', bNew)], [50, 0]);

  L.move('vt_launder', bNew, ck, 50);               // only the new-key units move
  assert.deepEqual([holderUnclaimedCovered(L.pilot, g, 'B'), holderUnclaimedCovered(L.pilot, g, 'C')], [50, 0]);
  assert.deepEqual(L.slice('B', bOld), {holder_id: 'B', holder_pubkey: bOld, units: 50, cover: {[g.id]: 50}});
  assert.deepEqual(L.slice('C', ck), {holder_id: 'C', holder_pubkey: ck, units: 50});
  assert.equal(L.pilot.guarantees.callableForHolder(g, 'C', L.ledger()), 0, 'C was paid with uncovered units: nothing to call');
  assert.equal(L.pilot.guarantees.callableForHolder(g, 'B', L.ledger()), 50, 'B keeps the cover of its frozen units, and may call it');
  assert.equal(g.portable.extinguished ?? 0, 0, 'nothing was extinguished either');
  assertPortableConservation(L.pilot, g);
  assertSliceCover(L.pilot);
});

test('RT-M2: covered units that arrive under the holder\'s new key move on with their cover (the cover follows its key, not a guess)', () => {
  const L = lotWorld(), {bOld, bNew, ck, ek} = L.keys;
  L.issue(bOld, 100);
  const g = L.guarantee(50);                        // 50 of B's 100 under K1 are covered
  L.move('vt_c', bOld, ck, 50);                     // covered units move first: C holds the 50 covered
  assert.deepEqual([holderUnclaimedCovered(L.pilot, g, 'B'), holderUnclaimedCovered(L.pilot, g, 'C')], [0, 50]);
  L.rotateB();
  L.move('vt_back', ck, bNew, 50);                  // C pays them back to B's new key: the cover comes with them
  assert.deepEqual([holderKeyUnclaimedCovered(L.pilot, g, 'B', bOld), holderKeyUnclaimedCovered(L.pilot, g, 'B', bNew)], [0, 50]);
  L.move('vt_e', bNew, ek, 50);
  assert.deepEqual([holderUnclaimedCovered(L.pilot, g, 'B'), holderUnclaimedCovered(L.pilot, g, 'E')], [0, 50]);
  assert.deepEqual(L.slice('B', bOld), {holder_id: 'B', holder_pubkey: bOld, units: 50}, 'B\'s old-key units stay uncovered');
  assertPortableConservation(L.pilot, g);
  assertSliceCover(L.pilot);
});

test('RT-M2: state written before slices carried cover falls back safely: one key exactly as before, several keys on the frozen ones first', () => {
  const strip = L => { for (const s of L.lot().slices) delete s.cover; };

  // One key: the legacy per-holder total is that key's cover; a transfer moves it first, as before.
  const one = lotWorld();
  one.issue(one.keys.bOld, 100);
  const g1 = one.guarantee(50);
  strip(one);
  one.move('vt_one', one.keys.bOld, one.keys.ck, 50);
  assert.deepEqual([holderUnclaimedCovered(one.pilot, g1, 'B'), holderUnclaimedCovered(one.pilot, g1, 'C')], [0, 50]);
  assertSliceCover(one.pilot);

  // Several keys, migrated at startup: placed on the old (frozen) key's units first.
  const many = lotWorld(), {bOld, bNew, ck, dk} = many.keys;
  many.issue(bOld, 100);
  many.move('vt_before', bOld, dk, 50);
  const g = many.guarantee(50);
  many.rotateB();
  many.move('vt_return', dk, bNew, 50);
  strip(many);
  assert.equal(migrateOriginLots(many.pilot), true, 'the migration records the parts');
  assert.deepEqual([many.slice('B', bOld).cover, many.slice('B', bNew).cover], [{[g.id]: 50}, undefined]);
  assert.equal(migrateOriginLots(many.pilot), false, 'once');
  many.move('vt_launder', bNew, ck, 50);
  assert.deepEqual([holderUnclaimedCovered(many.pilot, g, 'B'), holderUnclaimedCovered(many.pilot, g, 'C')], [50, 0]);

  // Several keys, not migrated: the transfer itself places the legacy total before it moves anything.
  const raw = lotWorld();
  raw.issue(raw.keys.bOld, 100);
  raw.move('vt_before', raw.keys.bOld, raw.keys.dk, 50);
  const gr = raw.guarantee(50);
  raw.rotateB();
  raw.move('vt_return', raw.keys.dk, raw.keys.bNew, 50);
  strip(raw);
  raw.move('vt_launder', raw.keys.bNew, raw.keys.ck, 50);
  assert.deepEqual([holderUnclaimedCovered(raw.pilot, gr, 'B'), holderUnclaimedCovered(raw.pilot, gr, 'C')], [50, 0]);
  assertSliceCover(raw.pilot);
});

test('RT-M2 end to end: B pays C from its new key; the template, the consent and the receipts say no cover moves, C cannot call, and B keeps its old-key cover', async () => {
  const w = makeWorld();
  const [A, B, C, D, G] = ['rt-m2-issuer', 'rt-m2-holder', 'rt-m2-payee', 'rt-m2-other', 'rt-m2-backer'].map(w.person);
  const d = await w.issueDealNote(A, B, 100);
  await w.transferNote(A, B, D, 50);                                        // before the guarantee: D's 50 are uncovered
  const g = await w.offerAndAccept(G, B, w.portableTerms(G, A, B, d, 50));  // covers B's 50 under its first key
  const oldKey = B.pubkey;
  assert.equal(holderUnclaimedCovered(w.pilot, g, B.id), 50);
  w.rotate(B);
  await w.transferNote(A, D, B, 50);                                        // D's uncovered 50 come back to B's new key
  assert.deepEqual([holderKeyUnclaimedCovered(w.pilot, g, B.id, oldKey), holderKeyUnclaimedCovered(w.pilot, g, B.id, B.pubkey)], [50, 0]);
  // B's receipt for its units under its current key shows no cover on them (before: the cover of its frozen units).
  const receipt = await noteReceipt(w.pilot, {dealId: d, holderId: B.id, viewer: B});
  assert.equal(receipt.backing.type, 'none', JSON.stringify(receipt.backing));

  const tr = await w.transferNote(A, B, C, 50);
  assert.equal(tr.tpl.portable_backing?.moving_covered_amount ?? 0, 0, 'the template quotes no cover moving');
  assert.equal(tr.finalRes.portable_backing?.moving_covered_amount ?? 0, 0, 'and none moved');
  assert.deepEqual([holderUnclaimedCovered(w.pilot, g, B.id), holderUnclaimedCovered(w.pilot, g, C.id)], [50, 0]);
  await assert.rejects(w.callGuarantee(C, g, 1), e => e.code === 'not_creditor' || e.code === 'not_found');
  // B's frozen units keep their cover: B may call it, and the call claims those very units.
  const callId = await w.callGuarantee(B, g, 50);
  const call = g.calls.find(c => c.id === callId);
  assert.deepEqual(call.lot_units.map(p => [p.holder_pubkey, p.units]), [[oldKey, 50]]);
  assert.equal(totalUnclaimedCovered(w.pilot, g), 0);
  assert.deepEqual(w.ledgerAlarms(), []);
});

// ================================================================================================= RT-I1
test('RT-I1: balanced() sums exactly past 2^53: the red-team\'s 14-edge vector is unbalanced (B -1, E +1), and its exact twin is balanced', () => {
  const vector = [
    ['A', 'E', 8000000002512856], ['E', 'D', 2000000000425261], ['D', 'B', 4000000000745369], ['B', 'A', 6000000001916617],
    ['B', 'F', 8000000001648163], ['F', 'D', 6000000001051924], ['D', 'E', 4000000000731816], ['E', 'C', 8000000002737497],
    ['C', 'B', 6000000002211142], ['C', 'D', 2000000000526355], ['D', 'F', 2000000000526355], ['F', 'B', 2000000000526355],
    ['E', 'B', 2000000000081915], ['F', 'A', 2000000000596239],
  ];
  const edges = vector.map(([from, to, decrease]) => ({from, to, decrease}));
  assert.ok(edges.every(e => Number.isSafeInteger(e.decrease)), 'every decrease is a safe integer');
  const exact = new Map();
  for (const {from, to, decrease} of edges) {
    exact.set(from, (exact.get(from) ?? 0n) + BigInt(decrease));
    exact.set(to, (exact.get(to) ?? 0n) - BigInt(decrease));
  }
  assert.deepEqual(Object.fromEntries([...exact].filter(([, n]) => n !== 0n)), {B: -1n, E: 1n});
  assert.equal(balanced(edges), false);
  // One unit less on E -> B balances it exactly.
  assert.equal(balanced(edges.map(e => (e.from === 'E' && e.to === 'B' ? {...e, decrease: e.decrease - 1} : e))), true);
  // The same rule in the tracker's field names.
  assert.equal(balanced(edges.map(e => ({issuer_pubkey: e.from, recipient_pubkey: e.to, decrease: e.decrease}))), false);
  // Small packages, and the refusals, as before.
  assert.equal(balanced([{from: 'a', to: 'b', decrease: 5}, {from: 'b', to: 'c', decrease: 5}, {from: 'c', to: 'a', decrease: 5}]), true);
  assert.equal(balanced([{from: 'a', to: 'b', decrease: 5}, {from: 'b', to: 'a', decrease: 4}]), false);
  for (const decrease of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '5', 5n]) assert.equal(balanced([{from: 'a', to: 'b', decrease}, {from: 'b', to: 'a', decrease}]), false, String(decrease));
  assert.equal(balanced([{from: 'a', to: 'a', decrease: 1}]), false);
});
