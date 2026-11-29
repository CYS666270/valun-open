// The tracker's anchoring on Ergo testnet as this server can tell it (fix inbox #14 and the loop pages' explorer links):
// the tracker's state (GET /tracker/state: its local digest, the digest its confirmed tracker box commits, an update in
// flight) and the wallet adapter's spend ledger (ergo/wallet-shim.mjs writes a line for every transaction it signs, each
// tracker-box update with the time it signed it and the boxes it spends).
//
// The tracker box updater checks every BASIS_TRACKER_UPDATE_INTERVAL_SECONDS and posts a new box only when the state
// changed; a redemption does not change it (Basis records redemptions in the reserve box). So `anchored: false` with no
// update in flight is normal for up to one interval after a change. Longer than that (plus a grace for the node) is a
// fault, shown as state `overdue`.
//
// The confirmed box's age (fix inbox #62, boxWindows): what the tracker and the reserve contract allow depends on how
// many blocks old the confirmed tracker box is, counted from its creation height (the tracker's confirmed_height).
import fs from 'node:fs';
import {ANCHORED_NETTING} from './caps.mjs';

export const CHECK_INTERVAL_S = Number(process.env.BASIS_TRACKER_UPDATE_INTERVAL_SECONDS) || 1800;
export const OVERDUE_GRACE_S = 180;
// The owner's daily cap on tracker-box signatures (per UTC day), as the wallet adapter enforces it (ergo/chain.mjs
// DEFAULT_DAILY_TRACKER_SIGNATURES; test/anchoring.test.mjs checks they agree). Once it is used up the tracker posts no
// box until 00:00 UTC: GET /chain says so (state daily_cap_reached), not that the tracker failed.
export const DAILY_TRACKER_SIGNATURES = 50;
// A loop's set-off applied this soon before an update was signed may or may not be in it (the updater reads the digest a
// moment before it signs): such an update counts for the loop only while the tracker's state is anchored now.
export const LOOP_GUARD_MS = 15_000;
const HEX64 = /^[0-9a-f]{64}$/;

// The two windows of a tracker box's age, in blocks after its creation height H:
//   - from H + 1440 (ANCHORED_NETTING.fresh_blocks) the tracker refuses a set-off or debt transfer that lowers an edge
//     with an on-chain total (tracker v4.4 check_onchain_scope: age >= 1440, the age being the node's height minus H,
//     plus a block per 2 minutes since the updater last read it), until a newer box is posted; the updater refreshes an
//     unchanged box once it is 720 blocks old (keepalive_blocks), so this needs that many blocks without one;
//   - from H + 2161 the reserve contract lets a holder redeem without the tracker's signature: its emergency branch
//     takes a tracker box with HEIGHT - H > 2160 (TRACKER_LESS_AFTER_BLOCKS; Basis basis.es), HEIGHT being the height
//     of the block that includes the redemption.
export const TRACKER_LESS_AFTER_BLOCKS = 2160;
const block = h => (Number.isSafeInteger(h) && h > 0 ? h : null);
// {node_height, box_age_blocks, novations_refused_from_height, tracker_less_redemption_from_height} for a confirmed
// box made at `confirmedHeight`, the node's tip at `nodeHeight`: every field null when its input is unknown (not a
// positive whole number); box_age_blocks also when the node is behind the box (it cannot tell the age).
export function boxWindows(confirmedHeight, nodeHeight) {
  const h = block(confirmedHeight), n = block(nodeHeight);
  return {node_height: n, box_age_blocks: h !== null && n !== null && n >= h ? n - h : null,
    novations_refused_from_height: h === null ? null : h + ANCHORED_NETTING.fresh_blocks,
    tracker_less_redemption_from_height: h === null ? null : h + TRACKER_LESS_AFTER_BLOCKS + 1};
}

// The node's height, as ergo/chain.mjs height() and the tracker's updater read it: GET /info, fullHeight (the server
// does not load ergo/chain.mjs, which loads ergo-lib). null when the node does not answer within timeoutMs, or answers
// no positive whole number. A height read is kept NODE_HEIGHT_KEEP_MS per node (a block comes about every 2 minutes),
// so box_age_blocks may be one block behind; a failed read is kept NODE_HEIGHT_FAILED_KEEP_MS. Both count from when the
// read ended (`clock` read again then: a node that hangs takes timeoutMs of it), and calls made while a read of the
// node is under way share it, so a node that is down or hangs costs GET /chain one wait of timeoutMs at most once per
// NODE_HEIGHT_FAILED_KEEP_MS after the last one ended, whatever the number of readers.
export const NODE_HEIGHT_KEEP_MS = 20_000, NODE_HEIGHT_FAILED_KEEP_MS = 5_000;
// The node's tip (fix inbox #241: the testnet node stopped advancing, and GET /chain still said a box in flight would
// be in a block within minutes): {height, header_id, block_ms, seen_ms}, read as nodeHeight's height is (one
// read, kept and shared as above). block_ms is the tip block's timestamp (GET /blocks/<bestFullHeaderId>/header, read
// once per header, within the same timeoutMs as GET /info; null when the node names no header or that read fails);
// seen_ms is when this server first read that height (it outlives a failed read, not a restart).
const heights = new Map(), reading = new Map(), tips = new Map();
export const NODE_LAG_BLOCKS = 6;
export async function nodeTip(node, {fetchFn = fetch, timeoutMs = 4000, clock = Date.now, peerUrls = process.env.ERGO_PEER_URLS} = {}) {
  if (typeof node !== 'string' || !/^https?:\/\//.test(node)) return null;
  const peers = String(peerUrls || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(u => /^https?:\/\//.test(u) && u !== node.replace(/\/+$/, ''));
  const cacheKey = peers.length ? `${node}|${peers.join(',')}` : node;
  const kept = heights.get(cacheKey), now = clock();
  if (kept && now >= kept.at && now - kept.at < (kept.tip === null ? NODE_HEIGHT_FAILED_KEEP_MS : NODE_HEIGHT_KEEP_MS)) return kept.tip;
  if (reading.has(cacheKey)) return reading.get(cacheKey);
  const read = (async () => {
    let tip = null;
    try {
      const base = node.replace(/\/+$/, ''), signal = AbortSignal.timeout(timeoutMs);
      const peerReads = Promise.all(peers.map(async u => {
        try { const pr = await fetchFn(`${u}/info`, {signal}); return pr.ok ? await pr.json() : null; } catch { return null; }
      }));
      const r = await fetchFn(`${base}/info`, {signal});
      const info = r.ok ? await r.json() : null, height = block(info?.fullHeight);
      if (height !== null) {
        const prev = tips.get(node) ?? null, id = HEX64.test(String(info.bestFullHeaderId)) ? info.bestFullHeaderId : null;
        const headersHeight = block(info?.headersHeight), maxPeerHeight = block(info?.maxPeerHeight);
        const peerInfos = await peerReads;
        let networkHeight = Math.max(height, headersHeight ?? 0, maxPeerHeight ?? 0);
        for (const pi of peerInfos) {
          if (!pi) continue;
          for (const k of ['fullHeight', 'headersHeight', 'maxPeerHeight']) {
            const ph = block(pi[k]);
            if (ph !== null && ph > networkHeight) networkHeight = ph;
          }
        }
        // Each configured peer against the network's height (fix inbox #241: a peer frozen ~6,700 blocks behind counted
        // as checked, though it can never show that this node lags): stale from NODE_LAG_BLOCKS behind it. Only a peer
        // that answered with a full height and is not stale counts in peers_checked.
        let forked = false;
        const peerList = peers.map((url, i) => {
          const pi = peerInfos[i];
          if (!pi) return {url, height: null, headers_height: null, lag_blocks: null, stale: null, unreachable: true};
          const pFull = block(pi.fullHeight), pId = HEX64.test(String(pi.bestFullHeaderId)) ? pi.bestFullHeaderId : null;
          if (id && pId && pFull === height && pId !== id) forked = true;
          const peerLag = pFull === null ? null : Math.max(0, networkHeight - pFull);
          return {url, height: pFull, headers_height: block(pi.headersHeight), lag_blocks: peerLag, stale: peerLag === null ? null : peerLag >= NODE_LAG_BLOCKS};
        });
        let blockMs = prev && id && prev.header_id === id ? prev.block_ms : null;
        if (id && blockMs === null) {
          try {
            const hr = await fetchFn(`${base}/blocks/${id}/header`, {signal});
            if (hr.ok) blockMs = block((await hr.json())?.timestamp);
          } catch { /* no header time: the age counts from when this server first saw the height */ }
        }
        const lagBlocks = Math.max(0, networkHeight - height);
        tip = {height, header_id: id, block_ms: blockMs, seen_ms: prev && prev.height === height ? prev.seen_ms : clock(),
          headers_height: headersHeight, max_peer_height: maxPeerHeight, network_height: networkHeight,
          lag_blocks: lagBlocks, forked, lagging: lagBlocks >= NODE_LAG_BLOCKS || forked,
          peers_checked: peerList.filter(x => x.stale === false).length, peers_stale: peerList.filter(x => x.stale === true).length, peers: peerList};
        tips.set(node, tip);
      }
    } catch { /* the node did not answer: null */ }
    heights.set(cacheKey, {at: clock(), tip});
    return tip;
  })();
  reading.set(cacheKey, read);
  try { return await read; } finally { if (reading.get(cacheKey) === read) reading.delete(cacheKey); }
}
export async function nodeHeight(node, opts) { return (await nodeTip(node, opts))?.height ?? null; }

// A node whose newest block is older than this has stalled (fix inbox #241): Ergo testnet aims at a block every 2
// minutes, and a slow stretch has gone about 30 minutes without one (BLOCK_WAIT_MAX_S), never an hour as it did then.
export const NODE_STALL_S = 3600;
export const NOVATION_MAX_BOX_AGE_S = ANCHORED_NETTING.fresh_blocks * 120;
const iso = ms => new Date(ms).toISOString();
// What GET /chain shows of the node's tip (anchoring.node_tip), at `now`: its height; the tip block's time (block_time,
// null when the node did not give it); when this server first read that height (first_seen_at); how old the tip is
// (age_seconds, from block_time, else from first_seen_at, so then at least that old: age_from says which); peer/header
// lag fields (`lagging`, `lag_blocks`, `headers_height`, `max_peer_height`, `network_height`); with peers configured,
// each peer's height and lag (`peers`), how many answered and are fresh (`peers_checked`) and how many are stale
// (`peers_stale`); and whether the node has stalled (age_seconds over stalled_after_seconds OR lagging >=
// NODE_LAG_BLOCKS / off peers' chain).
export function nodeTipStatus(tip, now = Date.now()) {
  if (!tip || block(tip.height) === null || !Number.isFinite(tip.seen_ms)) return null;
  const at = Number.isFinite(tip.block_ms) ? tip.block_ms : null;
  const age = Math.max(0, Math.floor((now - (at ?? tip.seen_ms)) / 1000));
  const lagBlocks = Number.isSafeInteger(tip.lag_blocks) && tip.lag_blocks >= 0 ? tip.lag_blocks : 0;
  const lagging = Boolean(tip.lagging) || lagBlocks >= NODE_LAG_BLOCKS;
  return {height: tip.height, block_time: at === null ? null : iso(at), first_seen_at: iso(tip.seen_ms), age_seconds: age,
    age_from: at === null ? 'first_seen_at' : 'block_time',
    headers_height: tip.headers_height ?? null, max_peer_height: tip.max_peer_height ?? null,
    network_height: tip.network_height ?? tip.height, lag_blocks: lagBlocks, lagging,
    ...(tip.forked ? {forked: true} : {}),
    ...(tip.peers?.length ? {peers_checked: tip.peers_checked, peers_stale: tip.peers_stale, peers: tip.peers} : tip.peers_checked ? {peers_checked: tip.peers_checked} : {}),
    stalled: age > NODE_STALL_S || lagging, stalled_after_seconds: NODE_STALL_S};
}

export const EXPLORER_KEEP_MS = 60_000;
const explorerCache = new Map(), explorerReading = new Map();
export async function explorerStatus(explorerApi, currentHeight = null, {fetchFn = fetch, timeoutMs = 3000, clock = Date.now} = {}) {
  if (typeof explorerApi !== 'string' || !/^https?:\/\//.test(explorerApi)) return null;
  const base = explorerApi.replace(/\/+$/, ''), now = clock(), kept = explorerCache.get(base);
  let height;
  if (kept && now >= kept.at && now - kept.at < EXPLORER_KEEP_MS) height = kept.height;
  else {
    if (!explorerReading.has(base)) {
      const p = (async () => {
        let h = null;
        try {
          const r = await fetchFn(`${base}/info`, {signal: AbortSignal.timeout(timeoutMs)});
          if (r.ok) { const j = await r.json(); h = block(j?.height ?? j?.fullHeight); }
        } catch { /* explorer unreachable */ }
        explorerCache.set(base, {at: clock(), height: h});
        return h;
      })();
      explorerReading.set(base, p);
      try { height = await p; } finally { if (explorerReading.get(base) === p) explorerReading.delete(base); }
    } else height = await explorerReading.get(base);
  }
  const nh = block(currentHeight);
  const lagBlocks = height !== null && nh !== null ? Math.max(0, nh - height) : null;
  const lagging = height === null || (lagBlocks !== null && lagBlocks >= NODE_LAG_BLOCKS);
  return {height, lagging, lag_blocks: lagBlocks,
    ...(lagging ? {note: 'Public explorer is unreachable or stuck behind the live chain; use node_tx_url to inspect confirmed transactions directly on the Ergo node.'} : {})};
}

export function novationFreshness({st = null, tip = null, boxAgeBlocks = null, lastConfirmedMs = null, pendingSignedMs = null, now = Date.now()} = {}) {
  if (tip?.lagging) return {fresh: false, reason: 'node_tip_lagging'};
  if (tip?.stalled) return {fresh: false, reason: 'node_tip_stalled'};
  if (Number.isSafeInteger(boxAgeBlocks) && boxAgeBlocks >= ANCHORED_NETTING.fresh_blocks) return {fresh: false, reason: 'box_age_blocks'};
  if (Number.isFinite(st?.observed_at_ms) && now - st.observed_at_ms > TRACKER_OBSERVATION_MAX_AGE_MS) return {fresh: false, reason: 'box_observation_stale'};
  if (st?.pending_tx_id && Number.isFinite(pendingSignedMs) && now - pendingSignedMs > IN_FLIGHT_OVERDUE_S * 1000) return {fresh: false, reason: 'anchor_update_overdue'};
  if (Number.isFinite(lastConfirmedMs) && now - lastConfirmedMs > NOVATION_MAX_BOX_AGE_S * 1000) return {fresh: false, reason: 'box_age_wall_clock'};
  return {fresh: true, reason: null};
}

let cache = null;
// The tracker-box updates in the spend ledger, in the order they were signed: [{t (ms), tx_id, input}] where input is
// the tracker box the update spends. An update followed by another that spends the same tracker box was dropped and
// replaced (the updater resubmits): it is left out. Read again only when the file changed.
export function trackerBoxUpdates(file) {
  if (!file) return [];
  let st;
  try { st = fs.statSync(file); } catch { return []; }
  if (cache && cache.file === file && cache.size === st.size && cache.mtimeMs === st.mtimeMs) return cache.rows;
  const all = [];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const t = Date.parse(r?.t);
    if (r?.kind !== 'tracker_box' || !HEX64.test(String(r.tx_id)) || !Number.isFinite(t)) continue;
    all.push({t, tx_id: r.tx_id, input: Array.isArray(r.inputs) && HEX64.test(String(r.inputs[0])) ? r.inputs[0] : null});
  }
  const rows = all.filter((u, i) => !(all[i + 1] && u.input && all[i + 1].input === u.input));
  cache = {file, size: st.size, mtimeMs: st.mtimeMs, rows, all};
  return rows;
}

// The owner's daily cap as it stands at `now`: the tracker-box signatures of this UTC day (every one the adapter
// recorded, as it counts them), the limit, and when the day ends (when a used-up cap resets).
export function dailyCap(file, now = Date.now(), limit = DAILY_TRACKER_SIGNATURES) {
  trackerBoxUpdates(file);
  const day = new Date(now).toISOString().slice(0, 10);
  const signed = (cache && cache.file === file ? cache.all : []).filter(u => new Date(u.t).toISOString().slice(0, 10) === day).length;
  const resets = new Date(`${day}T00:00:00.000Z`).getTime() + 864e5;
  return {limit, signed_today: signed, used_up: signed >= limit, resets_at: new Date(resets).toISOString()};
}

// The confirmed updates: every update but the one in flight (the updater posts the next only after the previous one
// confirmed); with `confirmedTx` (the transaction that made the tracker's confirmed box, read from the node) exactly the
// updates up to it.
export function confirmedUpdates(rows, st, confirmedTx = null) {
  if (confirmedTx) {
    const i = rows.findIndex(u => u.tx_id === confirmedTx);
    if (i >= 0) return rows.slice(0, i + 1);
  }
  const pending = st?.pending_tx_id ?? null;
  return rows.filter(u => u.tx_id !== pending);
}

// The updates GET /chain names (fix inbox #241: last_update linked a box update the node had dropped, as if it were on
// chain). `boxTx`: the transaction that made the tracker's confirmed box, as the node names it (creatingTx), or null.
//   - last: the update that made the confirmed box ({tx_id, t, confirmed: true}; t null when the spend ledger does not
//     have it); without boxTx, the newest update not in flight, as before, with confirmed null (not checked);
//   - pending: the update in flight (pending_tx_id) as the spend ledger has it (t: when it was signed), or null;
//   - dropped: with boxTx in the ledger, the newest update signed after it that is not in flight, signed more than
//     DROPPED_AFTER_MS before `now` (the tracker names a box in flight only once it has broadcast it): the tracker no
//     longer waits for it, so the node dropped it or never took it. null when there is none, or it cannot be told.
export const DROPPED_AFTER_MS = 60_000;
export function chainUpdates(rows, st, boxTx = null, now = Date.now()) {
  const inFlight = st?.pending_tx_id ?? null;
  const pending = inFlight ? rows.find(u => u.tx_id === inFlight) ?? null : null;
  if (!HEX64.test(String(boxTx))) {
    const last = confirmedUpdates(rows, st).at(-1);
    return {last: last ? {...last, confirmed: null} : null, pending, dropped: null};
  }
  const i = rows.findIndex(u => u.tx_id === boxTx);
  if (i < 0) return {last: {tx_id: boxTx, t: null, input: null, confirmed: true}, pending, dropped: null};
  const dropped = rows.slice(i + 1).filter(u => u.tx_id !== inFlight && now - u.t > DROPPED_AFTER_MS).at(-1) ?? null;
  return {last: {...rows[i], confirmed: true}, pending, dropped};
}

export const isAnchored = st => !!st?.confirmed_digest && st.confirmed_digest === st.local_digest;

// How long the tracker trusts its last observation of its box on chain for a novation that lowers an edge with an
// on-chain total: tracker v4.4 check_onchain_scope refuses one with ANCHOR_UNOBSERVED when the observation is older
// (basis_store ANCHOR_OBSERVATION_MAX_AGE_MS; its GET /capabilities anchored_netting.observation_max_age_ms, which
// caps.mjs does not require). The updater observes the box on each update check in which it reads the box and the
// node's height and no update of its own is waiting to confirm.
export const TRACKER_OBSERVATION_MAX_AGE_MS = 2 * 3600 * 1000;
// The anchored state's what_this_means (fix inbox #62): what the box commits holds whatever its age; what the tracker
// still accepts on top depends on it (boxWindows) and on more than it, so the text names the fields that say the age,
// and says a novation may still be refused sooner (check_onchain_scope's observation, check_authorization_floor).
export const ANCHORED_MEANS = `The tracker box on Ergo testnet commits the tracker's current state: every note recorded so far can be redeemed against a tERG reserve locked under the key that signed it (if one was posted), and every netting so far is committed (it stays committed only as long as the tracker key never commits an earlier total again: see skill.md, Trust model). The tracker builds a redemption only while its records of what the box commits agree with the box. A set-off or transfer that lowers an edge with an on-chain total needs the box fresh, younger than ${ANCHORED_NETTING.fresh_blocks} blocks (box_age_blocks): the tracker refreshes an unchanged box every ${ANCHORED_NETTING.keepalive_blocks} blocks to keep it so, and refuses such a novation from novations_refused_from_height until the next box. It may refuse one sooner: when it has not observed its box on chain for ${TRACKER_OBSERVATION_MAX_AGE_MS / 3_600_000} hours (it observes it on each update check in which it can read the box and the node and no update is waiting to confirm), and when the novation would lower the edge below a total it signed a redemption for. From tracker_less_redemption_from_height (${TRACKER_LESS_AFTER_BLOCKS + 1} blocks after the box was made) the reserve contract lets a holder redeem without the tracker's signature.`;
// The update that committed a set-off applied at `appliedAt` on chain: the first confirmed update signed more than
// LOOP_GUARD_MS after it; one signed within that time only if it is the last confirmed one and the state is anchored now
// (then that box commits the current state, the set-off included). null while none has.
export function loopAnchor(appliedAt, confirmed, st) {
  const at = Date.parse(appliedAt);
  if (!Number.isFinite(at)) return null;
  const near = confirmed.find(u => u.t > at);
  if (!near) return null;
  if (near.t - at > LOOP_GUARD_MS) return near;
  if (near === confirmed.at(-1) && isAnchored(st)) return near;
  return confirmed.find(u => u.t - at > LOOP_GUARD_MS) ?? null;
}

// What a committed netting guarantees (skill.md, Trust model; fix inbox #85, #100): a netting revokes nothing on chain,
// so a lowered total stays committed only as long as the tracker key never commits an earlier total again. Every anchoring
// state that speaks of nettings says so; none calls them final.
export const NETTING_FINALITY = 'it stays committed only as long as the tracker key never commits an earlier total again: see skill.md, Trust model';
// How long a tracker box waits for an Ergo testnet block, as every text of this server says it (one wording everywhere,
// and no date in a server's text). It promises no time (fix inbox #241: "usually within minutes" stayed up while blocks
// had stopped, as this server saw them): it says what decides it, and where the current state of both shows.
export const BLOCK_WAIT = 'at a time that depends on Ergo testnet blocks, as anchoring.state and node_tip on GET /pilot/v1/chain show';
// The longest wait for a block measured while testnet blocks were slow, about 30 minutes (the muse report's replay of the
// Nov 16-17 blocks). A box in flight longer than that and the grace is overdue (fix inbox #241: one waited for hours
// while GET /chain still called it in flight), and so is one in flight while the node has stalled (NODE_STALL_S): no
// block can include it until blocks come again.
export const BLOCK_WAIT_MAX_S = 1800;
export const IN_FLIGHT_OVERDUE_S = BLOCK_WAIT_MAX_S + OVERDUE_GRACE_S;
// How long, in words: whole minutes under 2 hours, else whole hours (said as "more than", of a time that is more).
const longer = s => (s < 7200 ? `${Math.floor(s / 60)} minutes` : `${Math.floor(s / 3600)} hours`);
// The wait for a block, as the states that name it say it: BLOCK_WAIT, unless the node has stalled or lagged (node_tip).
const STALL = tip => tip?.lagging
  ? `the Ergo testnet node this server reads is ${tip.lag_blocks > 0 ? `${tip.lag_blocks} blocks behind its peers/headers` : 'off its peers\' chain'} (node_tip); confirmations shown may be out of date`
  : `the Ergo testnet node this server reads has seen no new block for more than ${longer(tip.age_seconds)} (node_tip)`;
export const blockWait = tip => (tip?.stalled ? `not before Ergo testnet blocks come again: ${STALL(tip)}` : BLOCK_WAIT);
const UNREDEEMABLE = 'the notes recorded since the last confirmed box cannot be redeemed, and the nettings since then are not committed on chain';

// Since when the tracker's state has differed from its confirmed box with no update in flight (in this process: a poll
// and every GET /chain observe it). null while it is anchored or an update is in flight. A confirmed box that changed
// since the last look means the tracker posted one meanwhile: the wait starts again then. (The readiness assessment of
// Nov 18: a box signed and confirmed between two looks left the wait counted from before it, and GET /chain called a
// normal wait for the next check "a fault of the tracker", 24 s before the next box was in flight.) Only a box named in
// place of another one counts: a tracker that restarts names none until its first update check (core.mjs
// committedSnapshot's 503 no_confirmed_box) and then the same box again, so a state that names no box changes neither
// the wait nor the box it is compared with (the review of gap/first-use: a tracker restarting every few minutes was
// never overdue).
export class AnchorWatch {
  constructor({now = () => Date.now()} = {}) {
    this.now = now; this.since = null; this.box = null; this.inFlightSince = null; this.pendingTx = null;
  }
  observe(st) {
    if (!st) return this.since;
    const box = st.confirmed_box_id ?? null, pending = st.pending_tx_id ?? null;
    if (isAnchored(st) || pending) this.since = null;
    else if (this.since === null || (box !== null && this.box !== null && box !== this.box)) this.since = this.now();
    if (box !== null) this.box = box;
    if (isAnchored(st) || !pending) { this.inFlightSince = null; this.pendingTx = null; }
    else if (this.inFlightSince === null || pending !== this.pendingTx) {
      this.inFlightSince = this.now(); this.pendingTx = pending;
    }
    return this.since;
  }
  // The anchoring state GET /chain shows, with what it means for a creditor who wants to redeem. `cap`: the owner's
  // daily cap as dailyCap() gives it (none: not known, as before). `lastSignedMs`: when the newest confirmed tracker
  // box the wallet adapter signed was signed, if known. `tip`: nodeTipStatus() for stall detection; `pendingSignedMs`:
  // when the pending tx was signed (spend ledger). An in-flight update is `overdue` when `tip.stalled` or waited
  // past IN_FLIGHT_OVERDUE_S.
  state(st, cap = null, lastSignedMs = null, {tip = null, pendingSignedMs = null} = {}) {
    const since = this.observe(st);
    if (!st) return {state: 'unknown', what_this_means: 'The tracker\'s state could not be read just now; try again in a minute.'};
    const n = CHECK_INTERVAL_S, wait = blockWait(tip);
    if (isAnchored(st)) {
      return {state: 'anchored', what_this_means: tip?.stalled ? `${ANCHORED_MEANS} Note: ${STALL(tip)}.` : ANCHORED_MEANS};
    }
    if (st.pending_tx_id) {
      const inFlightAt = Number.isFinite(pendingSignedMs) ? pendingSignedMs : this.inFlightSince;
      const inFlightSince = inFlightAt === null ? {} : {in_flight_since: new Date(inFlightAt).toISOString()};
      const inFlightOverdue = inFlightAt !== null && this.now() - inFlightAt > IN_FLIGHT_OVERDUE_S * 1000;
      if (tip?.stalled) {
        return {state: 'overdue', ...inFlightSince,
          what_this_means: `The tracker posted a new tracker box (pending_tx_id), which is not in a block yet because ${STALL(tip)}: until blocks come again, ${UNREDEEMABLE}.`};
      }
      if (inFlightOverdue) {
        return {state: 'overdue', ...inFlightSince,
          what_this_means: `The tracker posted a new tracker box (pending_tx_id) more than ${Math.round(IN_FLIGHT_OVERDUE_S / 60)} minutes ago and no block has included it yet: ${UNREDEEMABLE}.`};
      }
      return {state: 'update_in_flight', ...inFlightSince,
        what_this_means: `The tracker posted a new tracker box (pending_tx_id): once a block includes it (${wait}), the notes recorded before it can be redeemed and the nettings before it are committed (${NETTING_FINALITY}).`};
    }
    if (cap?.used_up) {
      return {state: 'daily_cap_reached', ...(since !== null ? {unanchored_since: new Date(since).toISOString()} : {}), resumes_at: cap.resets_at,
        what_this_means: `The tracker's state changed since its last tracker box, and the operator's daily cap of ${cap.limit} tracker boxes (per UTC day) is used up: the next box is posted after ${cap.resets_at} (within ${Math.round(n / 60) + 3} minutes of it). This is a limit the operator set, not a fault. Nothing is lost: once a block includes that box (${wait}), the notes recorded since the last box can be redeemed, and the nettings since then are committed (${NETTING_FINALITY}).`};
    }
    const from = since === null ? null : Math.max(since, Number.isFinite(lastSignedMs) ? lastSignedMs : -Infinity);
    const overdue = from !== null && this.now() - from > (n + OVERDUE_GRACE_S) * 1000;
    if (overdue) {
      return {state: 'overdue', unanchored_since: new Date(since).toISOString(),
        what_this_means: `The tracker's state changed and no new tracker box has been posted for more than ${Math.round((n + OVERDUE_GRACE_S) / 60)} minutes: that is a fault of the tracker, not of your note. Until it is fixed, the notes recorded since its last box cannot be redeemed, and the nettings since then are not committed on chain.`};
    }
    return {state: 'waiting_for_next_update', ...(since !== null ? {unanchored_since: new Date(since).toISOString()} : {}),
      what_this_means: `The tracker's state changed since its last tracker box. The tracker checks every ${n} seconds and posts a new box when its state changed; once a block includes that box (${wait}), the notes recorded since its last box can be redeemed, and the nettings since then are committed (${NETTING_FINALITY}).`};
  }
}

// The transaction that made a box, read once from the node (GET /utxo/byId/<box>: the confirmed tracker box is unspent
// while it is the confirmed one); null when the node does not answer. Cached per box id. A lookup that found nothing is
// not asked again for CREATING_TX_FAILED_KEEP_MS after it ended, and lookups meanwhile share one read, so a node that is
// down costs the reads that need it (the loop views, and the positions and agent pages that say whether a netting is
// committed) one wait of timeoutMs at most that often.
export const CREATING_TX_FAILED_KEEP_MS = 30_000;
const boxTx = new Map(), boxTxFailed = new Map(), boxTxReading = new Map();
export async function creatingTx(node, boxId, {fetchFn = fetch, timeoutMs = 4000, clock = Date.now} = {}) {
  if (!node || !HEX64.test(String(boxId))) return null;
  if (boxTx.has(boxId)) return boxTx.get(boxId);
  const failed = boxTxFailed.get(boxId), now = clock();
  if (failed !== undefined && now >= failed && now - failed < CREATING_TX_FAILED_KEEP_MS) return null;
  if (boxTxReading.has(boxId)) return boxTxReading.get(boxId);
  const read = (async () => {
    let tx = null;
    try {
      const r = await fetchFn(`${node}/utxo/byId/${boxId}`, {signal: AbortSignal.timeout(timeoutMs)});
      if (r.ok) { const j = await r.json(); tx = HEX64.test(String(j?.transactionId)) ? j.transactionId : null; }
    } catch { /* the node did not answer: null */ }
    if (tx) { boxTx.set(boxId, tx); boxTxFailed.delete(boxId); } else boxTxFailed.set(boxId, clock());
    return tx;
  })();
  boxTxReading.set(boxId, read);
  try { return await read; } finally { if (boxTxReading.get(boxId) === read) boxTxReading.delete(boxId); }
}
