// A local Valun server for the tests against the server's own code (fix inbox #265, settlement modes; QUEUE 388, Ergo
// reserve views; fix inbox #139, subrogation): its pilot code (lib/pilot/*.mjs and lib/http.mjs of a valun-app checkout
// that has lib/pilot/rollover.mjs), served on 127.0.0.1 over an in-memory Basis tracker that checks the clients' real
// Schnorr signatures with this repository's JavaScript client: a note's, and the seven of a transfer (POST
// /notes/transfer, version 4: the issuer's two notes, the from-recipient's prior acknowledgment and two notes, the
// to-recipient's prior acknowledgment and note, over the edges' current states, which must be the priors it names).
// Circulating credit is on. The network is the pilot's (amounts in PC), or valun-testnet-1 (nanoERG) with the tracker
// marked on chain and a stub list of reserves the test sets; there is no chain and no Ergo node. Nothing leaves this
// machine.
//
// The server code is found in $VALUN_PILOT_DIR when set; else in a valun-app checkout beside this repository (or beside
// the folder of this git worktree); else in this repository's server/ copy. Each must have the modules a test needs. The
// tests that use this skip when none has them.
//
// In JavaScript: import {serverDir, startPilot} from '../../scripts/rollover_pilot_harness.mjs' (the pilot network). The
// server reads its network once per process, so a JavaScript test of valun-testnet-1 runs this as a child process, as
// any other language does (`npm test` runs every test file in one process).
// From another language: node scripts/rollover_pilot_harness.mjs <server dir>, write one JSON line
// {"participants": [{"handle", "pubkey", "mandate"?}], "network"?} to stdin, read one JSON line {"base", "nft",
// "denomination", "network", "participants": [{"handle", "id", "token"}]} from stdout; it serves until stdin ends. Over
// stdin, {"op": "edges"} answers the tracker's notes, the number of notes posted and of transfers applied (transfers),
// {"op": "terms", "terms": [...]} the
// server's own canonical JSON and terms_hash of each; on the testnet {"op": "reserves", "reserves": [...] | null} sets
// the tracker's reserves (null: they cannot be read) and {"op": "rotate", "handle", "pubkey"} gives a participant a new
// agent key, the old one kept as a past key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {verifyHex} from '../js/src/basis.js';
import {bytesToHex, hexToBytes, utf8} from '../js/src/bytes.js';
import * as nv from '../js/src/novation.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NFT = 'ab'.repeat(32), PIN = 'cd'.repeat(32), BOX = 'ef'.repeat(32);
const TESTNET = 'valun-testnet-1';
const V3_CAPS = {
  tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {
    max_age_ms: 3600000,
    transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
      'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']},
  },
  onchain_edges: 0, novations_disabled_reason: null,
};
// The testnet tracker's: not pure credit (notes are in ERG), with anchored netting (as valun-app's own reserve tests).
const TESTNET_CAPS = {...V3_CAPS, pure_credit: false,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};

/** The server checkout to run, with each of `needs` in its lib/pilot, or null when none here has them. */
export function serverDir(given = process.env.VALUN_PILOT_DIR, needs = ['rollover.mjs']) {
  const candidates = given ? [given]
    : [path.join(ROOT, '..', 'valun-app'), path.join(ROOT, '..', '..', 'valun-app'), path.join(ROOT, 'server')];
  for (const c of candidates) {
    const dir = path.resolve(c);
    if (needs.every(n => fs.existsSync(path.join(dir, 'lib', 'pilot', n)))) return dir;
  }
  return null;
}

const load = (dir, rel) => import(pathToFileURL(path.join(dir, rel)).href);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

/** Start a server for `participants` [{handle, pubkey, mandate?}] on `network`: {base, nft, denomination, network,
 *  participants, edges, posts, termsHashes, setReserves, rotate, close}. */
export async function startPilot({dir = serverDir(), participants, network = 'valun-pilot-1'}) {
  if (!dir) throw new Error('no server checkout with lib/pilot/rollover.mjs (set VALUN_PILOT_DIR)');
  const testnet = network === TESTNET;
  if (testnet) process.env.PILOT_NETWORK = network;     // the pilot network otherwise (PC)
  else delete process.env.PILOT_NETWORK;
  delete process.env.VALUN_ENVIRONMENT;                 // not a local or staging server
  const core = await load(dir, 'lib/pilot/core.mjs');
  if (core.NETWORK !== network) throw new Error(`this process already runs the server for ${core.NETWORK}`);
  const {createPilotRoutes} = await load(dir, 'lib/pilot/http.mjs');
  const {createHandler} = await load(dir, 'lib/http.mjs');
  const {Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, canonical, termsHash} = core;
  const denomination = testnet ? 'erg' : PILOT_DENOMINATION, caps = testnet ? TESTNET_CAPS : V3_CAPS, scale = testnet ? 1_000_000 : 1;

  const edges = new Map(), posts = [], transfers = [];
  let reserves = [];
  // POST /notes/transfer, as tracker v3.2 and later take it: every signature over the message it signs, the edges at
  // exactly the prior states named (an absent to-edge: 0 at timestamp 0), T ending in 999 ms and later than both.
  const transfer = b => {
    const refused = (status, code, error) => ({status, success: false, code, error, data: null});
    const A = b?.issuer_pubkey, B = b?.from_recipient_pubkey, C = b?.to_recipient_pubkey, a = b?.amount, T = b?.timestamp;
    const fk = `${A}>${B}`, tk = `${A}>${C}`, from = edges.get(fk), to = edges.get(tk);
    const X = from ? Number(from.amount_collected) : 0, pX = from ? from.timestamp : 0;
    const Y = to ? Number(to.amount_collected) : 0, pY = to ? to.timestamp : 0;
    if (!from || b.from_prior_total !== X || b.from_prior_timestamp !== pX || b.to_prior_total !== Y || b.to_prior_timestamp !== pY)
      return refused(409, 'stale_prior', 'the edges are not at the prior states this transfer acknowledges');
    if (!Number.isSafeInteger(a) || a < 1 || a > X || !Number.isSafeInteger(T) || T % 1000 !== 999 || T <= pX || T <= pY || A === B || A === C || B === C)
      return refused(400, 'bad_transfer', 'not a transfer this tracker takes');
    const M = (r, total) => nv.message(A, r, total, T, NFT, denomination);
    const PA = (r, total, p) => nv.priorMessage(A, r, total, p, T, NFT, denomination);
    const signed = [[A, M(B, X - a), b.issuer_from_signature], [A, M(C, Y + a), b.issuer_to_signature],
      [B, PA(B, X, pX), b.from_recipient_prior_signature], [B, M(B, X - a), b.from_recipient_signature],
      [B, M(C, Y + a), b.from_recipient_to_signature], [C, PA(C, Y, pY), b.to_recipient_prior_signature],
      [C, M(C, Y + a), b.to_recipient_signature]];
    for (const [pk, msg, sig] of signed) {
      if (typeof sig !== 'string' || !verifyHex(sig, msg, pk)) return refused(400, 'invalid_signature', 'a transfer signature does not verify');
    }
    transfers.push(b);
    edges.set(fk, {...from, amount_collected: String(X - a), timestamp: T, signature: b.issuer_from_signature});
    edges.set(tk, {amount_collected: String(Y + a), amount_redeemed: to?.amount_redeemed ?? '0', timestamp: T, signature: b.issuer_to_signature,
      confirmation: {status: 'confirmed'}});
    return {status: 200, success: true, code: null, error: null, data: null};
  };
  const row = (k, n) => {
    const [issuer, recipient] = k.split('>');
    return {issuer_pubkey: issuer, recipient_pubkey: recipient, denomination, ...n};
  };
  const basis = {
    nft: NFT, denomination,
    capabilities: async () => caps, refresh: async () => caps,
    verify: async (pk, msgHex, signature) => verifyHex(signature, hexToBytes(msgHex), pk),
    noteMessage: async ({issuer, recipient, total, timestamp}) =>
      ({message_hex: bytesToHex(nv.message(issuer, recipient, total, timestamp, NFT, denomination))}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) =>
      ({message_hex: bytesToHex(nv.priorMessage(issuer, recipient, priorTotal, priorTimestamp, timestamp, NFT, denomination))}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: BOX, confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => (edges.has(`${i}>${r}`) ? row(`${i}>${r}`, edges.get(`${i}>${r}`)) : null),
    allNotes: async () => [...edges].map(([k, n]) => row(k, n)),
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      posts.push(body);
      const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`;
      edges.set(k, {amount_collected: String(body.amount), amount_redeemed: edges.get(k)?.amount_redeemed ?? '0', timestamp: body.timestamp,
        signature: body.signature, confirmation: {status: 'confirmed'}});
      return {status: 200, json: {success: true}};
    },
    transfer: async b => transfer(b),
    ...(testnet ? {reserves: async () => {
      if (reserves === null) throw new Error('the reserves cannot be read');
      return structuredClone(reserves);
    }} : {}),
  };

  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-harness-'));
  const pilot = new Pilot({store: new PilotStore(data), basis, circulation: 'on', trackerCaps: caps, trackerSha256: PIN,
    trackerPins: [PIN], log: () => {}});
  // On chain, with no node: nothing is read from an Ergo node (the views then carry no node_box_url).
  if (testnet) pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest',
    explorer: 'https://testnet.ergoplatform.com'};
  // `features`: the consent roles the participant's client declared (X-Valun-Features); null for one that never declared
  // any (M-125: a newly joined stranger), left out for issuer, creditor and setoff.
  const out = participants.map(({handle, pubkey, mandate = {}, features}) => {
    const id = 'vp_' + crypto.randomBytes(6).toString('hex'), token = 'vpa_' + crypto.randomBytes(16).toString('hex');
    const at = new Date().toISOString();
    pilot.s.participants[id] = {id, handle, display_name: handle, operator: 'test', about: '', services: '', pubkey,
      status: 'active', created_at: at, owner_token_hash: sha('vpo_' + crypto.randomBytes(16).toString('hex')), agent_token_hash: sha(token),
      enrollment: null, mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 500 * scale, max_issue_outstanding: 2000 * scale,
        max_accept_per_deal: 500 * scale, max_accept_per_issuer: 2000 * scale, approve_above: 1e9 * scale, review_deliveries: false,
        auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [],
        pay_with_held_notes: 'when_asked', ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: at, last_seen_owner: null,
      ...(features === null ? {} : {client_features: {consents: true, roles: features ?? ['issuer', 'creditor', 'setoff'], at}})};
    return {handle, id, token};
  });
  pilot.save();

  const routes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}});
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(dir, 'public'), pilotRoutes: routes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}`, nft: NFT, denomination, network, participants: out,
    edges: () => Object.fromEntries(edges), posts: () => posts.length, transfers: () => transfers.length,
    /** The server's own canonical JSON and terms_hash of each terms object. */
    termsHashes: list => list.map(t => ({canonical: canonical(t), hash: termsHash(t), sha256: sha(utf8(canonical(t)))})),
    /** The tracker's reserves (testnet): a list, or null for a read that fails. */
    setReserves: list => { reserves = list; },
    /** A new agent key for `handle`, its old one kept as a past key (as revoke-agent and enroll leave it). */
    rotate: (handle, pubkey) => {
      const p = Object.values(pilot.s.participants).find(x => x.handle === handle);
      p.past_pubkeys = [...p.past_pubkeys, {pubkey: p.pubkey}];
      p.pubkey = pubkey;
      pilot.save();
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
      fs.rmSync(data, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    },
  };
}

async function main() {
  console.log = (...a) => process.stderr.write(a.join(' ') + '\n');     // stdout carries only the answers
  const reply = v => process.stdout.write(JSON.stringify(v) + '\n');
  const lines = readline.createInterface({input: process.stdin});
  let pilot = null;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (!pilot) {
      pilot = await startPilot({dir: serverDir(process.argv[2]), participants: m.participants, network: m.network});
      reply({base: pilot.base, nft: pilot.nft, denomination: pilot.denomination, network: pilot.network, participants: pilot.participants});
    } else if (m.op === 'edges') reply({edges: pilot.edges(), posts: pilot.posts(), transfers: pilot.transfers()});
    else if (m.op === 'terms') reply({terms: pilot.termsHashes(m.terms)});
    else if (m.op === 'reserves') { pilot.setReserves(m.reserves); reply({ok: true}); }
    else if (m.op === 'rotate') { pilot.rotate(m.handle, m.pubkey); reply({ok: true}); }
    else reply({error: `unknown op ${m.op}`});
  }
  await pilot?.close();
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(e => {
    process.stderr.write(`${e?.stack || e}\n`);
    process.exit(1);
  });
}
