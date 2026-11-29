// Fix inbox #237: the Valun TESTNET network (PILOT_NETWORK=valun-testnet-1, set by the caller before this module loads
// lib/pilot) with one deal: issuer-a's 30,000,000 nanoERG note to holder-d, which the tracker recorded. The keys are #238's
// own: issuer A and holder D of Basis's S35-A run. A stub tracker held in memory answers the single-note read of that
// pair with the tracker answers in test/fixtures/holder-reserve-238.json (FIXTURE: recorded answers, not a live tracker):
//   read1    node reachable: D owed 16,000,000, collectable 0, checked at block height 2277;
//   read2    node unreachable: owed 16,000,000, collectable unknown (node_unreachable), no height;
//   read3    node reachable again: owed 16,000,000, collectable 0, checked at block height 2278;
//   older    read1 as a tracker without #220 and #235 answers it: no confirmation.reserve;
//   unreadable  the tracker cannot be read at all (BasisError);
//   before   #237's first acceptance case, NOT one of Basis's screens: D after B collected 20,000,000, before D collects:
//            owed 30,000,000, up to 14,000,000 at block height 2725, if first (our run of the same step, which Basis's
//            run reproduced at block height 2274).
// w.use(name) picks the answer every later read gets. The real Pilot, the real routes (lib/http.mjs, lib/pilot/http.mjs)
// and the real pages (public/) serve it over HTTP, as the testnet serves them. Used by test/holder-reserve-237.test.mjs
// and scripts/review/capture-holder-reserve-237.mjs. The deal's own records (its proposal, acceptance, delivery and
// signatures) are synthetic: what is under test is what the deal page and the note summary make of the tracker's answers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';

if (process.env.PILOT_NETWORK !== 'valun-testnet-1') throw new Error('set PILOT_NETWORK=valun-testnet-1 before loading test/holder-reserve-world.mjs');
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE = JSON.parse(fs.readFileSync(path.join(root, 'test', 'fixtures', 'holder-reserve-238.json'), 'utf8'));
const core = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {appendEntries} = await import('../lib/pilot/journal.mjs');
const {BasisError} = await import('../lib/basis.mjs');
const {NETWORK, UNIT} = await import('../lib/pilot/units.mjs');

const hex = n => crypto.randomBytes(n).toString('hex'), sha = s => crypto.createHash('sha256').update(s).digest('hex'), iso = t => new Date(t).toISOString();
const DAY = 864e5, NFT = 'dc'.repeat(32), PIN = 'cd'.repeat(32);
// Tracker v4 with anchored netting: the testnet's tracker contract (as test/console-testnet.test.mjs).
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 7, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};
const POLICY = {auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'};
export const PRICE = 30_000_000;
// The testnet's default mandate allows 25,000,000 a deal; #238's claim is 30,000,000.
const LIMITS = {max_issue_per_deal: 50_000_000, max_issue_outstanding: 100_000_000, max_accept_per_deal: 50_000_000, max_accept_per_issuer: 100_000_000};

const answers = {
  read1: FIXTURE.reads[0].note, read2: FIXTURE.reads[1].note, read3: FIXTURE.reads[2].note, older: FIXTURE.older_tracker.note, unreadable: null,
  before: FIXTURE.d_before_collecting.note,
};

export async function holderReserveWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-holder-reserve-237-'));
  // The server's clock: five minutes after the note's own timestamp (Basis's "Created"), so the deal's records keep their
  // order. The pages' relative times use the browser's clock.
  const TS = FIXTURE.reads[0].note.timestamp;
  let clock = TS - 3600e3, using = 'read1', reads = 0;
  const A = FIXTURE.issuer_pubkey, D = FIXTURE.recipient_pubkey;
  const note = async (i, r) => {
    reads++;
    if (i !== A || r !== D) return null;
    if (using === 'unreadable') throw new BasisError('note read failed: fixture: the tracker cannot be read', {status: 502});
    return structuredClone(answers[using]);
  };
  const basis = {nft: NFT, denomination: 'erg', note, allNotes: async () => (using === 'unreadable' ? [] : [structuredClone(answers[using])]),
    capabilities: async () => CAPS, refresh: async () => CAPS, verify: async () => true, reserves: async () => structuredClone(FIXTURE.reserves_list.rows)};
  const pilot = new core.Pilot({store: new core.PilotStore(dir), basis, now: () => clock, circulation: 'on', openNetwork: true, trackerCaps: CAPS, trackerSha256: PIN,
    trackerPins: [PIN], log: () => {}});
  pilot.serverSigner = {has: () => false, signFor: async () => { throw new Error('no signing in this fixture'); }};
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, explorer: 'https://testnet.ergoplatform.com'};
  const tokens = {};
  const person = (handle, pubkey) => {
    const owner = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: `${handle} ops (fixture)`, about: '', services: '', wants: '', pubkey, status: 'active',
      created_at: iso(clock - DAY), owner_token_hash: sha(owner), agent_token_hash: sha('vpa_' + hex(16)), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, expires_at: iso(clock + 30 * DAY), ...POLICY, ...LIMITS}, mandate_version: 1, past_pubkeys: [], last_seen_agent: null, last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    tokens[handle] = owner;
    return p;
  };
  const issuer = person('issuer-a', A), holder = person('holder-d', D);
  // The deal, as the server's state holds one whose credit note the tracker recorded (test/console-testnet.test.mjs
  // recordedDeal): agreed an hour before the note, delivered, accepted, the note recorded a second after its timestamp.
  // When the tracker recorded it, no tracker box had committed the pair yet (local_only); the signatures are synthetic
  // (02 then zeros), so the server's own check of them is not claimed (verified_by_valun null).
  const at = ms => iso(TS + ms), zeros = '02' + '00'.repeat(64), id = 'vd_' + hex(8);
  await pilot.propose(issuer, {signature: zeros, terms: {protocol: core.PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: id, version: 1,
    prior_terms_hash: null, nonce: hex(16), proposer: issuer.id, payer: {id: issuer.id, pubkey: A}, payee: {id: holder.id, pubkey: D},
    service: {title: "Fixture: issuer-a's note to holder-d (#238, S35-A)", description: "A synthetic deal carrying the claim of #238's S35-A run.", deliverable: 'text'},
    price: {amount: PRICE, unit: UNIT}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(TS + DAY), deliver_by: iso(TS + 2 * DAY)}});
  const d = pilot.s.deals[id], v = d.versions[0];
  for (const a of Object.values(pilot.s.approvals)) if (a.deal_id === id) Object.assign(a, {state: 'approved', decided_at: at(-3550e3)});
  Object.assign(v, {state: 'accepted', offered_at: at(-3550e3)});
  d.acceptance = {version: 1, by: holder.id, terms_hash: v.terms_hash, signature: zeros, at: at(-3500e3), mandate_check: null, state: 'final'};
  d.agreement = {version: 1, terms: v.terms, terms_hash: v.terms_hash, proposer_signature: v.signature, acceptor_signature: zeros, proposer: issuer.id,
    acceptor: holder.id, formed_at: at(-3500e3)};
  const work = 'The fixture deal\'s deliverable.';
  d.delivery = {by: holder.id, title: 'done', content: work, sha256: sha(work), bytes: Buffer.byteLength(work), signature: zeros, at: at(-600e3), late: false};
  d.completion = {by: issuer.id, signature: zeros, at: at(-2e3), deliverable_sha256: sha(work)};
  d.credit_note = {amount: PRICE, prior_total: 0, issuer_pubkey: A, recipient_pubkey: D, note: {total: PRICE, timestamp: TS, signature: zeros},
    message_hex: '00'.repeat(80), signed_at: at(-2e3), state: 'recorded', outstanding: true, settled: false, tracker_status: 200, recorded_at: at(1e3),
    tracker_note: {amount_collected: PRICE, amount_redeemed: 0, timestamp: TS, signature: zeros, confirmation: 'local_only'}, verified_by_valun: null, proof: null};
  d.status = 'note_issued';
  const [entry] = appendEntries(pilot, [{kind: 'issue', ref: id, issuer_pubkey: A, recipient_pubkey: D, delta: PRICE, total_after: PRICE, timestamp: TS, signature: zeros}]);
  d.journal_seq = entry.seq;
  pilot.save();
  clock = TS + 300e3;
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'),
    pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6}})}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    pilot, issuer, holder, deal: id, tokens, base: `http://127.0.0.1:${server.address().port}`,
    use(name) { if (!(name in answers)) throw new Error(`no fixture answer ${name}`); using = name; },
    get reads() { return reads; },
    view: async who => pilot.dealView(pilot.s.deals[id], who),
    close() { server.close(); fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); },
  };
}
