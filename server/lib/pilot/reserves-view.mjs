// Ergo testnet reserve visibility for the views an agent reads (QUEUE 388). Released clients never call GET
// /pilot/v1/reserves, so an agent weighing a note or a guarantee could not see whether any tERG is locked behind its
// issuer or backer. The same facts, per owner key, go on the views valun 0.7.8 already passes to its agent:
//   - valun_deal on terms naming a payment issuer: payment_issuer.ergo_reserve and .portable_backing_reserves
//   - valun_deal on a deal the agent is no party to: labels.ergo_reserve, portable_guarantees[].backer_ergo_reserve and
//     a sentence of the summary
//   - valun_guarantees with guarantee_id: a sentence of what_this_means (over HTTP: backer_ and issuer_ergo_reserve)
//   - valun_check_payer: payer_ergo_reserve (and the budget card's ergo_reserve)
// It is the server's read of its tracker, never a proof: no client verifies it, and every place says so.
// A Basis reserve pays only notes signed with its own owner key (the contract checks the note's issuer key against R4),
// so a summary is of ONE key: what its reserves hold, against the outstanding amount of the notes that key signed. A
// token reserve (reserve_token_id) holds nothing in nanoERG; one whose refund was started (refund_initiation_height
// above 0) counts nothing, as Pilot.reservesById and reserveWords have it.
// Shown only on the testnet, its tracker on chain, with circulating credit on (modes sandbox and on). Anywhere else
// every function here gives null and the views keep their shape (modes off and bound stay as they were).
// The redemption floor (QUEUE 400, M-048) goes beside them: a deal or guarantee view showing an amount below the smallest
// redemption says that much on its own cannot be redeemed, so nobody learns it from POST /redemption/build's refusal.
import {ON_TESTNET, PUBLIC_ORIGIN, REDEMPTION_MIN_NANOERG} from './units.mjs';

export const RESERVE_SOURCE = 'server_read_of_tracker_reserves';
export const RESERVE_VERIFICATION_NOTE = 'Reported by this Valun server from the Ergo testnet tracker (/pilot/v1/reserves), not cryptographically verified offline by your client; verify box_id on an Ergo testnet node if relying on locked tERG.';
const UNAVAILABLE_NOTE = 'tracker reserves could not be read just now (GET /pilot/v1/reserves)';

// The figures GET /reserves is made of too (reserveRows, http.mjs). A whole non-negative amount, else null:
export const wholeOf = v => ((typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v))) && Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null);
// the outstanding amount of ledger rows, at least 0 a note; null when a row has no whole total or redeemed amount, or
// the sum is above what a JavaScript number counts exactly;
export const outstandingOf = rows => {
  if (rows.some(l => wholeOf(l.total) === null || wholeOf(l.redeemed) === null)) return null;
  const s = rows.reduce((a, l) => a + Math.max(0, l.total - l.redeemed), 0);
  return Number.isSafeInteger(s) ? s : null;
};
// collateral over debt, rounded down to 4 decimals; null without a collateral amount or with nothing owed.
export const ratioOf = (collateral, debt) => (collateral !== null && debt > 0 ? Number(BigInt(collateral) * 10000n / BigInt(debt)) / 10000 : null);
export const isTokenReserve = r => typeof r?.reserve_token_id === 'string' && r.reserve_token_id !== '';
const refunding = r => Number(r?.refund_initiation_height ?? 0) > 0;

export const reservesShown = pilot => ON_TESTNET && !!pilot.chain?.on_chain && typeof pilot.basis?.reserves === 'function' && !!pilot.circulating;

// The redemption floor's words and fields. A view adds the fields only when an amount it shows is below the floor (and
// reserves are shown there or stand behind it): every other view keeps its shape. The redemption build redeems at least
// REDEMPTION_MIN_NANOERG of the holder's note of one issuer key; no transfer or set-off has a minimum above 1.
export const REDEMPTION_FLOOR_NOTE = 'Below the 1,000,000 nanoERG (0.001 tERG) on-chain redemption minimum (miner fee): cannot be redeemed on-chain alone until total claim on that key reaches at least 1,000,000 nanoERG; transfers and set-offs work at any amount.';
export const belowRedemptionFloor = amount => Number.isSafeInteger(amount) && amount > 0 && amount < REDEMPTION_MIN_NANOERG;
export const redemptionFloor = () => ({min_redemption_nanoerg: REDEMPTION_MIN_NANOERG, below_min_redemption: true, redemption_floor_warning: REDEMPTION_FLOOR_NOTE});
// Whether any of `keys` has a reserve box with tERG in it (one being refunded included: the box is still there), from
// readReserveList's answer: unreadable (null) counts as yes, reserves not shown (undefined) as no.
export const anyReserveOf = (list, keys) => {
  if (list === undefined) return false;
  if (list === null) return true;
  const mine = new Set(keys.filter(Boolean));
  return list.some(r => mine.has(r?.owner_pubkey) && !isTokenReserve(r) && wholeOf(r.collateral_amount) > 0);
};

// How long a view waits for the tracker's reserves before it says they are unknown (pilot.reserveReadMs overrides it).
// The tracker client waits up to 30 s, as long as a released client waits for the whole answer, so a slow reserve read
// must not take a deal or guarantee view with it.
export const RESERVE_READ_MS = 4000;
const within = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(null), ms);
  promise.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
});

// The tracker's reserves for one view: undefined when they are not shown, null when they cannot be read (in time).
export async function readReserveList(pilot) {
  if (!reservesShown(pilot)) return undefined;
  try {
    const list = await within(Promise.resolve(typeof pilot.readReserves === 'function' ? pilot.readReserves() : pilot.basis.reserves()), pilot.reserveReadMs ?? RESERVE_READ_MS);
    return Array.isArray(list) ? list : null;
  } catch { return null; }
}

// One key's reserves, from one read (list) and the tracker's notes (ledger: Pilot.ledger() rows, null when unreadable).
function keyReserve(pilot, list, ledger, owner) {
  const own = list.filter(r => r?.owner_pubkey === owner && !isTokenReserve(r));
  const live = own.filter(r => !refunding(r) && wholeOf(r.collateral_amount) > 0), pending = own.filter(refunding);
  const collateral = live.reduce((a, r) => a + wholeOf(r.collateral_amount), 0);
  const debt = ledger ? outstandingOf(ledger.filter(l => l.issuer_pubkey === owner)) : null;
  const node = pilot.chain.node?.replace(/\/+$/, '');
  return {
    status: live.length ? 'locked' : pending.length ? 'refund_pending' : 'none',
    has_live_reserve: live.length > 0,
    owner_pubkey: owner,
    collateral_nanoerg: collateral,
    total_debt_nanoerg: debt,
    collateralization_ratio: collateral > 0 ? ratioOf(collateral, debt) : null,
    refund_pending: pending.length > 0,
    boxes: [...live, ...pending].map(r => ({
      box_id: r.box_id ?? null,
      collateral_nanoerg: Number(r.collateral_amount ?? 0),
      last_updated_height: r.last_updated_height ?? null,
      refund_initiation_height: r.refund_initiation_height ?? null,
      ...(node && r.box_id ? {node_box_url: `${node}/blockchain/box/byId/${r.box_id}`} : {}),
    })),
    reserves_url: `${PUBLIC_ORIGIN}/pilot/v1/reserves`,
    source: RESERVE_SOURCE,
    verification_note: RESERVE_VERIFICATION_NOTE,
  };
}

// The summaries of one read: null when reserves are not shown (list undefined); else {of(ownerPubkey)}, the summary of
// that key's reserves (null for no key; {status: 'unavailable'} when the read failed: unknown, never "none").
export function reservesOfKeys(pilot, list, ledger) {
  if (list === undefined) return null;
  return {of: key => (typeof key !== 'string' || !key ? null
    : list === null ? {status: 'unavailable', source: RESERVE_SOURCE, note: UNAVAILABLE_NOTE}
      : keyReserve(pilot, list, ledger, key))};
}

// Both reads, for a view that has not read them. `ledger`: the rows the caller read already (null: that read failed);
// left out, they are read here.
export async function reserveRead(pilot, {ledger} = {}) {
  const list = await readReserveList(pilot);
  if (list && ledger === undefined) ledger = await pilot.ledger().catch(() => null);
  return reservesOfKeys(pilot, list, ledger);
}
export const keyReserveNow = async (pilot, pubkey, {ledger} = {}) => (pubkey ? (await reserveRead(pilot, {ledger}))?.of(pubkey) ?? null : null);

// A participant's current agent key, or null (revoked and none enrolled, or not active).
const currentKey = q => (q?.status === 'active' && q.pubkey ? q.pubkey : null);

// The reserves behind a guarantee's backer: of the key its terms name (backer_ergo_reserve). A call is honored with a
// note signed by the backer's current key (GuaranteeBook.noteParties), which only that key's reserve can pay: when it
// is another key, or there is none, that is said too.
export function backerReserves(pilot, g, read) {
  const named = g.terms.backer.pubkey, now = currentKey(pilot.s.participants[g.backer]);
  return {backer_ergo_reserve: read.of(named),
    ...(now === named ? {} : now ? {backer_key_rotated: true, backer_current_key_ergo_reserve: read.of(now)} : {backer_key_revoked: true})};
}

// A summary in words, for the sentences: stock clients show their agents only text on some views.
export function reserveStatusWords(s) {
  if (s.status === 'unavailable') return 'unknown (the tracker\'s reserves could not be read just now)';
  if (s.status === 'refund_pending') return 'no live tERG reserve locked (a refund is pending, after which its owner may take it all)';
  if (s.status !== 'locked') return 'no live tERG reserve locked';
  const ids = s.boxes.filter(b => !(Number(b.refund_initiation_height ?? 0) > 0)).map(b => b.box_id ?? '(unnamed)');
  const ratio = s.collateralization_ratio !== null ? `ratio ${s.collateralization_ratio}`
    : s.total_debt_nanoerg === null ? 'ratio unknown: the notes could not be read' : 'no ratio: nothing is owed on that key\'s notes';
  return `locked ${s.collateral_nanoerg} nanoERG in ${ids.length === 1 ? 'box' : 'boxes'} ${ids.join(', ')} (${ratio})${s.refund_pending ? ', with another box of it being refunded' : ''}`;
}
// A backer's part of a sentence (backerReserves' fields): its key is named only when it is not the one in the terms.
export function backerReserveWords(handle, b) {
  const terms = reserveStatusWords(b.backer_ergo_reserve);
  if (b.backer_key_revoked) return `backer ${handle} (no active key now, so an honor note waits for a new one; the key in the guarantee's terms): ${terms}`;
  if (b.backer_key_rotated) return `backer ${handle} (its current key, which would sign an honor note): ${reserveStatusWords(b.backer_current_key_ergo_reserve)}, and (the key in the guarantee's terms, rotated since): ${terms}`;
  return `backer ${handle}: ${terms}`;
}
// How each sentence starts and what every reserve figure is subject to.
export const RESERVE_LEAD = 'Ergo testnet reserves (server-read via GET /pilot/v1/reserves, not verified by your client; ratio: collateral over what the notes signed with that key owe)';
export const RESERVE_CAVEAT = 'a reserve is shared by every note its key signs, and its owner can take it back 60 days after starting a refund';

// A guarantee view's fields and the sentence its what_this_means adds: the backer's and the issuer's reserves.
export function guaranteeReserves(pilot, g, read) {
  const P = pilot.s.participants, backer = backerReserves(pilot, g, read), issuer = read.of(g.terms.issuer.pubkey);
  const handle = id => P[id]?.handle ?? id;
  const issuerKey = currentKey(P[g.issuer]) === g.terms.issuer.pubkey ? '' : ' (the key in the guarantee\'s terms, no longer its current key)';
  return {fields: {...backer, issuer_ergo_reserve: issuer},
    words: ` ${RESERVE_LEAD}: ${backerReserveWords(handle(g.backer), backer)}; issuer ${handle(g.issuer)}${issuerKey}: ${reserveStatusWords(issuer)}; `
      + `this guarantee locks no tERG itself (a call is paid with the backer's own note); ${RESERVE_CAVEAT}.`};
}
