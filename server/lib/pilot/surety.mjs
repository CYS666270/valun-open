// valun-guarantee/3 (fix inbox #92, #105; Phase 1): what a /3 guarantee's terms add to /2's, and fresh reads of the
// reserve box they name. The added terms are signed with the rest (termsHash over the whole object):
//   backing_level  'promise_only' (collateral_ref null) or 'shared_reserve'. 'dedicated_box' is refused
//                  (unsupported_backing_level): no contract yet holds a box for one guarantee.
//   collateral_ref {chain, box_id, contract_hash, verified_amount, verified_height, encumbrance_mode: 'shared'}: one
//                  Basis ERG reserve box of the backer's key. contract_hash: SHA-256 of the reserve contract's ErgoTree
//                  bytes (GET /info guarantees.collateral). verified_amount: the box's value in nanoERG at
//                  verified_height, the node's tip when the offer was checked. Not an allocation or a collectible amount.
//   surety_fee     {bps_or_flat: {type: 'bps', value} | {type: 'flat', amount, unit}, payer, paid_deal_id: null | vd_}.
// A shared reserve is not a lock: every note of its key can draw on it, first come, and its owner can start a refund.
// So no observation gives an amount for one holder or locked for the guarantee, and the promise and its cover never
// change with the box. A box is read on the trusted Ergo node (pilot.chain.node; pilot.chain.fetchFn in tests) at one
// tip, and must also be among the tracker's reserves, through which alone a note is redeemed against it.
import crypto from 'node:crypto';
import {PilotError} from './core.mjs';
import {BACKING_LEVELS} from './guarantees.mjs';
import {CHAIN, amt} from './units.mjs';
import {NODE_LAG_BLOCKS} from './anchors.mjs';
import {readReserveList, isTokenReserve} from './reserves-view.mjs';

export const COLLATERAL_READ_MS = 4000;
const REF_FIELDS = 'box_id,chain,contract_hash,encumbrance_mode,verified_amount,verified_height';
const HEX64 = /^[0-9a-f]{64}$/, PID_RE = /^vp_[0-9a-f]{12}$/, DEAL_RE = /^vd_[0-9a-f]{16}$/;
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const isInt = (v, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max;
const keysAre = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === keys;

export function isSurety(t) { return t?.protocol === 'valun-guarantee/3'; }

// The configured reserve contract: the ErgoTree (hex) of its pay-to-script address (base58: a prefix byte of type 3,
// the tree, a 4-byte checksum) and the SHA-256 of it; null without one.
export function reserveContract(pilot) {
  const address = pilot.chain?.reserve_contract;
  if (typeof address !== 'string' || !address || [...address].some(c => !B58.includes(c))) return null;
  let n = [...address].reduce((a, c) => a * 58n + BigInt(B58.indexOf(c)), 0n);
  const bytes = [];
  for (; n > 0n; n >>= 8n) bytes.unshift(Number(n & 0xffn));
  for (const c of address) { if (c !== '1') break; bytes.unshift(0); }
  if (bytes.length < 6 || (bytes[0] & 0x0f) !== 3) return null;
  const tree = Buffer.from(bytes.slice(1, -4));
  return {tree: tree.toString('hex'), hash: crypto.createHash('sha256').update(tree).digest('hex')};
}
// GET /info guarantees: what a shared_reserve's collateral_ref must name here.
export function suretyInfo(pilot) {
  const c = CHAIN && reserveContract(pilot);
  return c ? {collateral: {chain: CHAIN, contract_hash: c.hash, encumbrance_mode: 'shared'}} : {};
}

// The /3 terms beyond /2's (GuaranteeBook.validateTerms; `bad` refuses with invalid_terms).
export function validateSurety(pilot, t, bad) {
  const invalid = m => { throw new PilotError('invalid_collateral', m); };
  const level = t.backing_level, ref = t.collateral_ref;
  const levels = BACKING_LEVELS.map(l => `"${l}"`).join(' or ');
  if (level === 'dedicated_box')
    throw new PilotError('unsupported_backing_level', `backing_level "dedicated_box" is not supported: no contract yet holds a reserve box for one guarantee. Use ${levels}.`, 400, {supported_backing_levels: BACKING_LEVELS});
  if (!BACKING_LEVELS.includes(level)) bad(`backing_level must be ${levels}`);
  if (level === 'promise_only') {
    if (ref !== null) invalid('collateral_ref must be null for backing_level "promise_only"');
  } else {
    if (!CHAIN) invalid('this network has no chain, so no reserve can back a guarantee here: use backing_level "promise_only"');
    if (!keysAre(ref, REF_FIELDS)) invalid('collateral_ref must be {chain, box_id, contract_hash, verified_amount, verified_height, encumbrance_mode} for backing_level "shared_reserve"');
    if (ref.chain !== CHAIN) invalid(`collateral_ref.chain must be "${CHAIN}"`);
    if (typeof ref.box_id !== 'string' || !HEX64.test(ref.box_id)) invalid('collateral_ref.box_id must be 64 lowercase hex');
    const contract = reserveContract(pilot);
    if (typeof ref.contract_hash !== 'string' || !HEX64.test(ref.contract_hash) || (contract && ref.contract_hash !== contract.hash))
      invalid(`collateral_ref.contract_hash must be ${contract?.hash ?? '64 lowercase hex'}, the SHA-256 of the reserve contract's ErgoTree (GET /pilot/v1/info guarantees.collateral)`);
    if (!isInt(ref.verified_amount, 0)) invalid('collateral_ref.verified_amount must be the box\'s value in nanoERG, a whole number');
    if (!isInt(ref.verified_height, 1)) invalid('collateral_ref.verified_height must be a block height');
    if (ref.encumbrance_mode !== 'shared') invalid('collateral_ref.encumbrance_mode must be "shared" for backing_level "shared_reserve"');
  }
  const fee = t.surety_fee;
  if (!keysAre(fee, 'bps_or_flat,paid_deal_id,payer')) bad('surety_fee must be {bps_or_flat, payer, paid_deal_id}');
  const f = fee.bps_or_flat;
  const bps = keysAre(f, 'type,value') && f.type === 'bps' && isInt(f.value, 0, 10000);
  const flat = keysAre(f, 'amount,type,unit') && f.type === 'flat' && isInt(f.amount, 0) && f.unit === t.cap.unit;
  if (!bps && !flat) bad(`surety_fee.bps_or_flat must be {type: "bps", value: 0 to 10000} or {type: "flat", amount: a whole number, unit: "${t.cap.unit}"}`);
  if (typeof fee.payer !== 'string' || !PID_RE.test(fee.payer) || !Object.hasOwn(pilot.s.participants, fee.payer)) bad('surety_fee.payer must be a participant id');
  if (fee.paid_deal_id !== null && !(typeof fee.paid_deal_id === 'string' && DEAL_RE.test(fee.paid_deal_id))) bad('surety_fee.paid_deal_id must be null or a deal id (vd_ + 16 hex)');
}

// The fee the terms name: flat, or ceil(cap x bps / 10000), once.
export function feeAmount(t) {
  const f = t.surety_fee.bps_or_flat;
  return f.type === 'flat' ? f.amount : Number((BigInt(t.cap.amount) * BigInt(f.value) + 9999n) / 10000n);
}
// Whether the deal g's terms name is completed with the signed payer paying the backer exactly the fee in the cap's unit.
function paysFee(pilot, g) {
  const {paid_deal_id: id, payer} = g.terms.surety_fee, fee = feeAmount(g.terms);
  const d = id !== null && Object.hasOwn(pilot.s.deals, id) ? pilot.s.deals[id] : null;
  const price = d?.agreement?.terms?.price;
  return fee > 0 && d?.payer === payer && d.payee === g.backer && price?.amount === fee && price.unit === g.terms.cap.unit
    && ((d.status === 'note_issued' && d.credit_note?.state === 'recorded') || d.status === 'paid_by_transfer');
}
// 'verified' only when the named deal pays the fee and pays it for g: one payment pays one fee, the oldest of the
// accepted or still open guarantees it pays (one naming it that it does not pay claims nothing). Else 'unverified': a
// deal id alone proves nothing. Acceptance never waits for it.
export function feePaymentStatus(pilot, g) {
  if (!paysFee(pilot, g)) return 'unverified';
  const open = x => (x.state === 'offered' || x.state === 'awaiting_owner') && Date.parse(x.terms.offer_expires_at) > pilot.now();
  const claims = Object.values(pilot.s.guarantees).filter(x => x.id === g.id
    || (x.terms.surety_fee?.paid_deal_id === g.terms.surety_fee.paid_deal_id && (x.acceptance || open(x)) && paysFee(pilot, x)));
  const first = claims.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))[0];
  return first.id === g.id ? 'verified' : 'unverified';
}

// The node's view of one box at one tip: {at: 'confirmed' | 'spent' | 'mempool' | 'absent' | 'unknown', tip, box?,
// inclusion?, why?}. confirmed: in the node's UTXO set, and in its index unspent and included at or below that tip.
export async function nodeBox(chain, boxId, {timeoutMs = COLLATERAL_READ_MS} = {}) {
  const node = typeof chain?.node === 'string' ? chain.node.replace(/\/+$/, '') : '';
  const unknown = (why, tip = null) => ({at: 'unknown', tip, why});
  if (!node) return unknown('node_not_configured');
  const fetchFn = chain.fetchFn ?? fetch, signal = AbortSignal.timeout(timeoutMs);
  const get = async route => {
    const r = await fetchFn(`${node}${route}`, {signal});
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await get('/info'), tip = before?.fullHeight;
      if (!isInt(tip, 1)) return unknown('node_has_no_height');
      if (Math.max(before.headersHeight ?? 0, before.maxPeerHeight ?? 0) - tip >= NODE_LAG_BLOCKS) return unknown('node_lagging', tip);
      const [utxo, indexed] = await Promise.all([get(`/utxo/byId/${boxId}`), get(`/blockchain/box/byId/${boxId}`)]);
      const pooled = utxo || indexed ? null : await get(`/utxo/withPool/byId/${boxId}`);
      const after = await get('/info');
      if (after?.fullHeight !== tip || after.bestFullHeaderId !== before.bestFullHeaderId) continue;   // a block came: read again
      if ([utxo, indexed, pooled].some(b => b && b.boxId !== boxId)) return unknown('inconsistent_node_view', tip);
      if (!utxo && !indexed) return {at: pooled ? 'mempool' : 'absent', tip};
      if (!utxo && indexed.spentTransactionId) return {at: 'spent', tip};
      if (!utxo || !indexed || indexed.spentTransactionId || !isInt(indexed.inclusionHeight, 1, tip)) return unknown('inconsistent_node_view', tip);
      return {at: 'confirmed', tip, box: utxo, inclusion: indexed.inclusionHeight};
    }
    return unknown('tip_moved');
  } catch { return unknown('node_unreachable'); }
}
// Why `box` is not an ERG reserve of the terms' backer, for this tracker, at the reserve contract; else null. Registers
// as basis.es reads them: R4 the owner's key, R5 the redemption tree, R6 the tracker NFT, R7 the height a refund was
// started at (absent or Long 0: none). Its one token is the reserve's NFT: a token reserve holds a second one.
function boxProblem(box, t, tree, nft) {
  const r = box.additionalRegisters ?? {}, assets = Array.isArray(box.assets) ? box.assets : [];
  if (box.ergoTree !== tree) return 'not_the_reserve_contract';
  if (assets.length !== 1 || Number(assets[0]?.amount) !== 1) return 'not_an_erg_reserve';
  if (r.R4 !== `07${t.backer.pubkey}`) return 'owner_mismatch';
  if (r.R6 !== `0e20${nft}`) return 'tracker_mismatch';
  if (!String(r.R5 ?? '').startsWith('64') || (r.R7 !== undefined && !/^05[0-9a-f]+$/.test(r.R7))) return 'bad_registers';
  return isInt(box.value, 0) ? null : 'bad_value';
}

// One fresh check of the reserve box `t` names: {kind: 'verified' | 'invalid' | 'unavailable' | 'unconfirmed' |
// 'absent' | 'unknown', reason, tip, at (when it was read), value?, inclusion?}.
export async function checkCollateral(pilot, t) {
  const ref = t.collateral_ref, contract = reserveContract(pilot), at = pilot.now();
  const out = (kind, reason, tip = null, more = {}) => ({kind, reason, tip, at, ...more});
  if (!pilot.chain?.on_chain || !contract) return out('unknown', 'chain_not_configured');
  const read = await nodeBox(pilot.chain, ref.box_id);
  if (read.at === 'unknown') return out('unknown', read.why, read.tip);
  if (read.at === 'spent') return out('unavailable', 'box_spent', read.tip);
  if (read.at === 'mempool') return out('unconfirmed', 'in_mempool_only', read.tip);
  if (read.at === 'absent') return out('absent', 'box_not_found', read.tip);
  const problem = boxProblem(read.box, t, contract.tree, pilot.basis.nft);
  if (problem) return out('invalid', problem, read.tip);
  if ((read.box.additionalRegisters.R7 ?? '0500') !== '0500') return out('unavailable', 'refund_initiated', read.tip);
  const list = await readReserveList(pilot);
  if (!list) return out('unknown', 'tracker_reserves_unreadable', read.tip);
  const row = list.find(r => r?.box_id === ref.box_id);
  if (!row || row.owner_pubkey !== t.backer.pubkey || isTokenReserve(row)) return out('unknown', 'not_listed_by_tracker', read.tip);
  if (Number(row.refund_initiation_height ?? 0) > 0) return out('unavailable', 'refund_initiated', read.tip);
  return out('verified', 'shared_competing_claims', read.tip, {value: read.box.value, inclusion: read.inclusion});
}

// The unsigned observation of a check. A shared reserve has no amount for one holder and nothing locked: available_amount
// is never above 0, exclusively_locked never above 0, and both are null when the box's state is not known.
const STATUS = Object.freeze({verified: 'verified', unavailable: 'unavailable', invalid: 'unavailable', unconfirmed: 'unconfirmed'});
function observation(pilot, ref, c) {
  const status = STATUS[c.kind] ?? 'unknown', gone = status === 'unavailable';
  return {status, checked_at: new Date(c.at ?? pilot.now()).toISOString(), tip_height: c.tip, box_id: ref.box_id,
    available_amount: gone ? 0 : null, exclusively_locked: gone || status === 'verified' ? 0 : null, reason: c.reason};
}
// What a non-party's summary shows of it: no box id (#266).
export const publicObservation = ({box_id: _box, ...rest}) => rest;

// A shared_reserve's check for one request, made before the pilot lock is taken (GuaranteeBook.serialAfter) so that a
// slow node never holds up every other write; null when the terms name no box. requireCollateral takes it.
export function startCheck(pilot, t) {
  const boxId = t?.collateral_ref?.box_id;
  if (!isSurety(t) || t.backing_level !== 'shared_reserve' || typeof boxId !== 'string' || !HEX64.test(boxId)) return null;
  const check = checkCollateral(pilot, t);
  check.catch(() => {});           // the request may be refused before it is used (then it is never awaited)
  return check;
}
// The fresh check before an offer, an acceptance and an owner's approval: the observation (null: promise_only; undefined:
// not /3), or a refusal that changes nothing. At the offer the signed verified_height is the tip of this very read;
// later it lies between the box's inclusion height and the tip.
export async function requireCollateral(pilot, t, {atOffer = false, check = null} = {}) {
  if (!isSurety(t)) return undefined;
  if (t.backing_level !== 'shared_reserve') return null;
  const ref = t.collateral_ref, c = await (check ?? checkCollateral(pilot, t));
  const refuse = (code, status, m) => {
    throw new PilotError(code, `${m}; nothing changed`, status, {box_id: ref.box_id, reason: c.reason,
      ...(c.tip === null ? {} : {tip_height: c.tip}), ...(status === 503 ? {retry_after_ms: 60000} : {})});
  };
  if (c.kind === 'invalid' || (c.kind === 'absent' && atOffer)) refuse('invalid_collateral', 400, `box ${ref.box_id} is not a reserve of the backer's key for this tracker (${c.reason})`);
  if (c.kind === 'unavailable') refuse('collateral_unavailable', 409, `reserve box ${ref.box_id} is spent or being refunded (${c.reason})`);
  if (c.kind === 'unconfirmed') refuse('collateral_unconfirmed', 409, `reserve box ${ref.box_id} is not in a block yet`);
  if (c.kind !== 'verified') refuse('collateral_unknown', 503, `reserve box ${ref.box_id} cannot be checked right now (${c.reason})`);
  if (c.value !== ref.verified_amount) refuse('invalid_collateral', 400, `collateral_ref.verified_amount is ${ref.verified_amount}, but the box holds ${c.value} nanoERG`);
  if (atOffer && ref.verified_height !== c.tip) refuse('invalid_collateral', 400, `collateral_ref.verified_height must be the node's tip at this check, ${c.tip}, not ${ref.verified_height}: sign the terms again with it`);
  if (!atOffer && (ref.verified_height > c.tip || ref.verified_height < c.inclusion)) refuse('collateral_unknown', 503, `the node's view does not fit the signed verified_height ${ref.verified_height}`);
  return observation(pilot, ref, c);
}
// A view's fresh observation (as requireCollateral's, never a refusal). A backer whose current key is not the terms' has
// lost the binding: its honor notes are signed with another key, which this reserve cannot pay.
export async function observeCollateral(pilot, g) {
  const t = g.terms;
  if (!isSurety(t)) return undefined;
  if (t.backing_level !== 'shared_reserve') return null;
  let c = await checkCollateral(pilot, t).catch(() => ({kind: 'unknown', reason: 'check_failed', tip: null}));
  const B = pilot.s.participants[g.backer];
  if (!(B?.status === 'active' && B.pubkey === t.backer.pubkey)) c = {...c, kind: 'unavailable', reason: 'backer_key_changed'};
  return observation(pilot, t.collateral_ref, c);
}

// What a party's view adds for /3 terms; nothing for /1 and /2.
export function suretyView(pilot, g, collateral) {
  if (!isSurety(g.terms)) return {};
  return {backing_level: g.terms.backing_level, fee_amount: feeAmount(g.terms), fee_payment_status: feePaymentStatus(pilot, g),
    ...(collateral === undefined ? {} : {collateral_observation: collateral})};
}
// The /3 sentences of what_this_means and of an owner's approval ('' for /1 and /2).
export function suretyWords(pilot, t) {
  if (!isSurety(t)) return '';
  const payer = pilot.s.participants[t.surety_fee.payer]?.handle ?? t.surety_fee.payer;
  const level = t.backing_level === 'shared_reserve'
    ? `Backing level shared_reserve: the terms name reserve box ${t.collateral_ref.box_id} of the backer's key. It is not locked for this guarantee: every note of that key can draw on it, first come, its owner can start a refund, and a call is still paid only with the backer's own note.`
    : 'Backing level promise_only: the terms name no collateral.';
  return ` ${level} Surety fee: ${amt(feeAmount(t))}, which ${payer} is to pay the backer. It is a signed term only: Valun collects nothing, and acceptance does not wait for it.`;
}
