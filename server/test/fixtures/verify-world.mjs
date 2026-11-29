// A Pilot of the testnet's network (valun-testnet-1) in memory, with a stand-in tracker, whose every signature is a real
// Basis Schnorr signature by made-up keys, so that the server's own lib/pilot/receipts.mjs makes real receipts offline:
// for test/verify-page.test.mjs and for the specimens /verify loads (scripts/build-verify-specimen.mjs): a note receipt,
// and a budget card read with ?proof=1 (lib/pilot/card.mjs budgetCardProof, fix inbox #90). The stand-in tracker names a
// made-up confirmed box; until anchorNow() it names no digest of its notes (00..00) and no committed totals, as before;
// anchorNow() makes that box commit the notes as they are then (their digest by lib/avl.mjs, each note's
// confirmed_total_debt), as a tracker records a confirmed box. Points are made by
// OpenSSL (node:crypto ECDH), not by public/verify.js's own curve code, so the page's checker is tested against points it
// did not compute. Deterministic: the same receipts every run. The keys come from the strings below, so anyone can sign
// with them: never use them for anything real. The caller sets PILOT_NETWORK=valun-testnet-1 before importing this
// module (lib/pilot/units.mjs reads it once, at load).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Pilot, PilotStore, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash, statements, circulationStatements, guaranteeStatements} from '../../lib/pilot/core.mjs';
import {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS_DEALS, COVERS_PORTABLE_DEAL} from '../../lib/pilot/guarantees.mjs';
import {noteReceipt} from '../../lib/pilot/receipts.mjs';
import {budgetCardProof} from '../../lib/pilot/card.mjs';
import {digest as avlDigest} from '../../lib/avl.mjs';
import {SECP256K1, blake2b, schnorrVerify} from '../../public/verify.js';

const DAY = 864e5, PIN = 'cd'.repeat(32), DENOMINATION = 'erg';
const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map(p => Buffer.from(p)))).digest();
const label = (what, n = 64) => sha(`valun-verify-specimen/${what}`).toString('hex').slice(0, n);
const iso = t => new Date(t).toISOString();
const textHex = s => Buffer.from(s, 'utf8').toString('hex');
export const TRACKER_NFT = label('tracker-nft');
export const TRACKER_BOX = label('tracker-box');

const pointOf = scalar => {
  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(scalar);
  return ecdh.getPublicKey(null, 'compressed');
};
const to32 = x => Buffer.from(x.toString(16).padStart(64, '0'), 'hex');
export function testKey(name) {
  const secret = sha(`valun-verify-specimen/key/${name}`);
  return {secret, pubkey: pointOf(secret).toString('hex')};
}
// Basis's signing rule (clients/python/valun_basis.py sign), with a nonce derived from the key and message: z = k + e·s,
// retried until e and z are below 2^255.
export function signMessage(message, key) {
  const n = SECP256K1.n, s = BigInt(`0x${key.secret.toString('hex')}`);
  for (let i = 0; ; i++) {
    const k = BigInt(`0x${sha('valun-verify-specimen/nonce', key.secret, message, String(i)).toString('hex')}`) % n;
    if (k === 0n) continue;
    const a = pointOf(to32(k));
    const eBytes = Buffer.from(blake2b(Buffer.concat([a, message, Buffer.from(key.pubkey, 'hex')])));
    const e = BigInt(`0x${eBytes.toString('hex')}`);
    if (eBytes[0] & 0x80 || e >= n) continue;
    const z = (k + e * s) % n;
    if (z === 0n || z >> 255n) continue;
    return Buffer.concat([a, to32(z)]).toString('hex');
  }
}

// The messages basis_core builds (basis/valun_signer.rs): the 80-byte note message and the 105-byte prior acknowledgment.
const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; };
const debtKey = (issuer, recipient) => Buffer.from(blake2b(Buffer.from(issuer + recipient, 'hex')));
export const noteHex = (issuer, recipient, total, timestamp) =>
  Buffer.concat([debtKey(issuer, recipient), u64(total), u64(timestamp), Buffer.from(TRACKER_NFT, 'hex')]).toString('hex');
const priorAckHex = (issuer, recipient, priorTotal, priorTimestamp, timestamp) => Buffer.concat([Buffer.from('basis/prior-ack/1'),
  debtKey(issuer, recipient), u64(priorTotal), u64(priorTimestamp), u64(timestamp), Buffer.from(TRACKER_NFT, 'hex')]).toString('hex');

// The testnet's capabilities (lib/pilot/caps.mjs REQUIRED_TESTNET): anchored netting, not pure credit.
const CAPS = {
  tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720},
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {
    max_age_ms: 3600000,
    transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']},
  },
  onchain_edges: 0, novations_disabled_reason: null,
};

export function verifyWorld({start = '2026-11-29T12:00:05.600Z'} = {}) {
  if (NETWORK !== 'valun-testnet-1') throw new Error(`verify-world needs PILOT_NETWORK=valun-testnet-1 set before it is imported, not ${NETWORK}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-verify-world-'));
  let t = Date.parse(start), seq = 0;
  const edges = new Map(), keys = new Map();
  // The box anchorNow() confirmed: {digest, totals: edge -> the total it commits}, or null (none yet).
  let anchor = null;
  const tracked = (k, n) => {
    const [issuer_pubkey, recipient_pubkey] = k.split('>'), note = {issuer_pubkey, recipient_pubkey, denomination: DENOMINATION, ...n};
    if (!anchor) return note;
    const committed = anchor.totals.get(k) ?? null;
    return {...note, confirmation: {status: committed === n.amount_collected ? 'confirmed' : 'local_only', confirmed_total_debt: committed}};
  };
  const row = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const basis = {
    nft: TRACKER_NFT, denomination: DENOMINATION,
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pubkey, message, signature) => schnorrVerify(Buffer.from(pubkey, 'hex'), Buffer.from(message, 'hex'), Buffer.from(signature, 'hex')).ok,
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: noteHex(issuer, recipient, total, timestamp)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: priorAckHex(issuer, recipient, priorTotal, priorTimestamp, timestamp)}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: TRACKER_BOX, confirmed_digest: anchor?.digest ?? '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      edges.set(`${body.issuer_pubkey}>${body.recipient_pubkey}`, row(body.amount, body.timestamp, body.signature));
      return {status: 200, json: {success: true}};
    },
    transfer: async body => {
      edges.set(`${body.issuer_pubkey}>${body.from_recipient_pubkey}`, row(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature));
      edges.set(`${body.issuer_pubkey}>${body.to_recipient_pubkey}`, row(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});

  const signHex = (p, messageHex) => signMessage(Buffer.from(messageHex, 'hex'), keys.get(p.id));
  const signText = (p, statement) => signHex(p, textHex(statement));
  const person = handle => {
    const key = testKey(handle), id = `vp_${label(`participant/${handle}`, 12)}`;
    const p = {id, handle, display_name: handle, operator: 'specimen', about: '', services: '', pubkey: key.pubkey,
      status: 'active', created_at: iso(t), owner_token_hash: label(`owner/${handle}`), agent_token_hash: label(`agent/${handle}`), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 500, max_issue_outstanding: 1000, max_accept_per_deal: 500, max_accept_per_issuer: 1000,
        approve_above: 1e9, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    keys.set(id, key);
    pilot.s.participants[id] = p;
    pilot.save();
    return p;
  };

  const propose = async (payer, payee, amount, {proposer = payer, service, extra = {}} = {}) => {
    t += 5000;
    seq += 1;
    const terms = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: TRACKER_NFT, denomination: DENOMINATION, deal_id: `vd_${label(`deal/${seq}`, 16)}`,
      version: 1, prior_terms_hash: null, nonce: label(`nonce/${seq}`, 32), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey},
      payee: {id: payee.id, pubkey: payee.pubkey}, service: service ?? {title: 'A made-up job', description: 'A synthetic job for the specimen.', deliverable: 'text'},
      price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...extra};
    const h = termsHash(terms);
    await pilot.propose(proposer, {terms, terms_hash: h, signature: signText(proposer, statements.propose(h))});
    return {dealId: terms.deal_id, termsHash: h, terms};
  };
  const accept = (who, d) => pilot.accept(who, d.dealId, {terms_hash: d.termsHash, signature: signText(who, statements.accept(d.termsHash))});
  const deliver = async (payee, d) => {
    const content = `A made-up delivery for ${d.dealId}`, digest = sha(content).toString('hex');
    await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: digest, signature: signText(payee, statements.deliver(d.termsHash, digest))});
    d.deliverableSha = digest;
  };
  // The payer pays with its own note: the deal's note, an origin lot.
  const issue = async (payer, payee, amount, opts = {}) => {
    const d = await propose(payer, payee, amount, opts);
    await accept(opts.proposer === payee ? payer : payee, d);
    await deliver(payee, d);
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, d.dealId, {bound: true});
    await pilot.complete(payer, d.dealId, {terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      signature: signText(payer, statements.complete(d.termsHash, d.deliverableSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: signHex(payer, tpl.message_hex), prior_total: tpl.prior_total,
        prior_timestamp: tpl.prior_timestamp, prior_signature: signHex(payer, tpl.prior_message_hex)}});
    return d.dealId;
  };
  // The holder pays payee `amount` with `issuer`'s note (a payment by debt transfer), every consent signed.
  const passOn = async (issuer, holder, payee, amount, opts = {}) => {
    const d = await propose(holder, payee, amount, opts);
    await accept(payee, d);
    await deliver(payee, d);
    t += 5000;
    const tpl = await pilot.transferTemplate(holder, d.dealId, issuer.id);
    const from = tpl.from_edge.edge, to = tpl.to_edge.edge;
    const signed = (who, slots) => Object.fromEntries(slots.map(k => [k, signHex(who, tpl.messages[k])]));
    const res = await pilot.payByTransfer(holder, d.dealId, {issuer_id: issuer.id, terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: signText(holder, statements.complete(d.termsHash, d.deliverableSha)),
      pay_signature: signText(holder, circulationStatements.pay(d.dealId, tpl.quote_digest)),
      signatures: signed(holder, [`${from}:prior`, `${from}:new`, `${to}:new`])});
    await pilot.submitConsent(issuer, res.transfer.id, {signatures: signed(issuer, [`${from}:new`, `${to}:new`])});
    await pilot.submitConsent(payee, res.transfer.id, {signatures: signed(payee, [`${to}:prior`, `${to}:new`])});
    if (pilot.transfer(res.transfer.id).state !== 'applied') throw new Error('the transfer did not apply');
    return d.dealId;
  };
  const guarantee = async (backer, issuer, creditor, cap, more) => {
    t += 5000;
    seq += 1;
    const terms = {protocol: GUARANTEE_PROTOCOL_V2, network: NETWORK, tracker_nft_id: TRACKER_NFT, denomination: DENOMINATION,
      guarantee_id: `vg_${label(`guarantee/${seq}`, 16)}`, nonce: label(`guarantee-nonce/${seq}`, 32), backer: {id: backer.id, pubkey: backer.pubkey},
      issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey}, cap: {amount: cap, unit: pilot.unit},
      due_at: iso(t + 30 * DAY), expires_at: iso(t + 90 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more};
    const h = termsHash(terms);
    await pilot.guarantees.offer(backer, {terms, terms_hash: h, signature: signText(backer, guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(creditor, terms.guarantee_id, {terms_hash: h, signature: signText(creditor, guaranteeStatements.accept(h))});
    return pilot.s.guarantees[terms.guarantee_id];
  };
  const portable = (backer, issuer, creditor, dealId, cap) => guarantee(backer, issuer, creditor, cap,
    {scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  const creditorBound = (backer, issuer, creditor, dealId, cap) => guarantee(backer, issuer, creditor, cap,
    {protocol: GUARANTEE_PROTOCOL, covers: COVERS_DEALS, deals: [dealId]});

  return {
    pilot, keys, person, propose, accept, deliver, issue, passOn, portable, creditorBound, signHex, signText,
    optIn: (level, ...who) => { for (const p of who) pilot.setMandate(p, {receipt_disclosure: level}); },
    // The server's own receipt (lib/pilot/receipts.mjs noteReceipt), as `viewer` (a participant, or null) gets it.
    receipt: (dealId, holder, viewer = holder) => noteReceipt(pilot, {dealId, holderId: holder.id, viewer}),
    // The made-up box confirms the notes as they are now: its digest, and each note's total as the one it commits.
    anchorNow: () => {
      const totals = new Map([...edges].map(([k, n]) => [k, n.amount_collected]));
      anchor = {totals, digest: avlDigest([...edges].map(([k, n]) => ({...tracked(k, n), total: n.amount_collected})))};
      return anchor.digest;
    },
    // The server's own card read with ?proof=1 (lib/pilot/card.mjs budgetCardProof), once p's owner published it.
    card: p => { pilot.setMandate(p, {public_card: true}); return budgetCardProof(pilot, p); },
    close: () => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}),
  };
}

// The specimens /verify loads. The receipt: ana-studio pays bo-relay with a 250 note; g-underwriter covers the current
// holders of that note up to 250 (bo-relay, its first creditor, accepts); bo-relay pays cy-maker with it, and cy-maker
// asks the server for its receipt. Then the card: bo-relay pays cy-maker 120, g-underwriter pays ana-studio 60, cy-maker
// pays dee-press 75 and g-underwriter pays dee-press 30, each with its own note; the made-up tracker box confirms those
// notes (anchorNow); after it, ana-studio pays dee-press 40, a note no box commits yet; and ana-studio's owner publishes
// its budget card, read with ?proof=1. The card is as the server gives it but for its two links (check and page): this
// page's script holds no URL but the local node's. `names` maps each made-up key to its handle (the receipt names only
// two of them).
export async function buildSpecimen() {
  const w = verifyWorld();
  try {
    const [ana, bo, cy, g] = ['ana-studio', 'bo-relay', 'cy-maker', 'g-underwriter'].map(w.person);
    const origin = await w.issue(ana, bo, 250, {service: {title: 'Poster layout', description: 'Lay out the spring show poster (a made-up job).', deliverable: 'one PDF'}});
    await w.portable(g, ana, bo, origin, 250);
    w.optIn('offerees', ana, bo, g);
    await w.passOn(ana, bo, cy, 250, {service: {title: 'Caption translation', description: 'Translate the poster captions (a made-up job).', deliverable: 'text'}});
    const receipt = await w.receipt(origin, cy);
    const dee = w.person('dee-press');
    const job = (title, description) => ({service: {title, description, deliverable: 'text'}});
    await w.issue(bo, cy, 120, job('Venue map', 'Draw the venue map (a made-up job).'));
    await w.issue(g, ana, 60, job('Cover review', 'Review the cover terms (a made-up job).'));
    await w.issue(cy, dee, 75, job('Print run', 'Print the posters (a made-up job).'));
    await w.issue(g, dee, 30, job('Proof sheets', 'Print proof sheets (a made-up job).'));
    w.anchorNow();
    await w.issue(ana, dee, 40, job('Flyers', 'Print the flyers (a made-up job).'));
    const {check, page, ...card} = await w.card(ana);
    return {receipt, card, names: Object.fromEntries([ana, bo, cy, g, dee].map(p => [p.pubkey, p.handle]))};
  } finally {
    w.close();
  }
}
