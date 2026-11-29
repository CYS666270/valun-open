// The backer view on the testnet network (fix inbox #93, lib/pilot/backer.mjs), in its own process, over a stub tracker
// whose reserves the test sets; no tracker binary. Its ergo_reserve is the backer key's reserve with the shared pool
// said beside it; the page reads in tERG, with the live line and the reserve; an unreadable reserve read is unknown,
// never none; tracker notes that cannot be read leave the view to Valun's own records, and it says so. Fix inbox #178:
// sandbox-exact's buy decline names both prices in nanoERG and tERG.
// Run: node --test test/backer-view-testnet.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

const core = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {SHARED_POOL_CAVEAT, WHAT_IS_ENFORCED} = await import('../lib/pilot/backer.mjs');
const {Sandbox} = await import('../lib/pilot/sandbox.mjs');
const {BasisError} = await import('../lib/basis.mjs');

const dirs = [], servers = [];
after(() => { for (const s of servers) s.close(); for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-backer-testnet-')); dirs.push(d); return d; };
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const DAY = 864e5, HOUR = 3600e3, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), NODE = 'http://ergo-node.test:9052', T0 = Date.parse('2026-11-29T12:00:05.600Z');
// The testnet tracker's capabilities, as test/ergo-reserve-views.unit.test.mjs has them.
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};

// bea (its key with a live reserve box of 0.05 tERG, owing 0.003 tERG on its notes) backs ian's notes to cole: one
// guarantee open (0.02 tERG), one honored (0.004 of a 0.006 cap). ian's own key has no reserve.
function makeWorld() {
  const edges = new Map(), stub = {reserves: [], reservesDown: false, notesDown: false};
  const note = (i, r, total) => edges.set(`${i.pubkey}>${r.pubkey}`, {issuer_pubkey: i.pubkey, recipient_pubkey: r.pubkey, denomination: 'erg',
    amount_collected: String(total), amount_redeemed: '0', timestamp: T0 - 60_000, signature: '02' + hex(64), confirmation: {status: 'confirmed'}});
  const basis = {nft: NFT, denomination: 'erg', capabilities: async () => CAPS, refresh: async () => CAPS, verify: async () => true,
    note: async (i, r) => edges.get(`${i}>${r}`) ?? null,
    allNotes: async () => { if (stub.notesDown) throw new BasisError('tracker down'); return [...edges.values()]; },
    reserves: async () => { if (stub.reservesDown) throw new BasisError('tracker down'); return structuredClone(stub.reserves); }};
  const pilot = new core.Pilot({store: new core.PilotStore(tmp()), basis, now: () => T0, log: () => {}, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]});
  assert.equal(pilot.mode, 'on');
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest', explorer: 'https://testnet.ergoplatform.com', node: `${NODE}/`};
  pilot.s.guarantees = {};
  const person = handle => {
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: '02' + hex(32), status: 'active', created_at: iso(T0 - DAY),
      mandate: {...core.DEFAULT_MANDATE, may_issue_credit: true, max_issue_per_deal: 500e6, max_issue_outstanding: 900e6, public_card: true}, mandate_version: 1, past_pubkeys: []};
    pilot.s.participants[p.id] = p;
    return p;
  };
  const guarantee = (B, I, C, cap, {calls = []} = {}) => {
    const id = 'vg_' + hex(8);
    pilot.s.guarantees[id] = {id, backer: B.id, issuer: I.id, creditor: C.id, state: 'active', calls, history: [],
      terms: {protocol: 'valun-guarantee/1', network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: id, nonce: hex(16), backer: {id: B.id, pubkey: B.pubkey},
        issuer: {id: I.id, pubkey: I.pubkey}, creditor: {id: C.id, pubkey: C.pubkey}, cap: {amount: cap, unit: 'nanoERG'}, covers: 'issuer_debt_to_creditor',
        due_at: iso(T0 - HOUR), expires_at: iso(T0 + 3 * DAY), honor_within_hours: 24, offer_expires_at: iso(T0 + HOUR), note: 'NOTE-SECRET'},
      offer: {by: B.id, at: iso(T0 - 2000), signature: '02' + hex(64), offered_at: iso(T0 - 2000)}, acceptance: {by: C.id, at: iso(T0 - 1000), signature: '02' + hex(64)},
      created_at: iso(T0 - 2000), updated_at: iso(T0)};
    return pilot.s.guarantees[id];
  };
  const bea = person('bea-backer'), ian = person('ian-issuer'), cole = person('cole-creditor');
  guarantee(bea, ian, cole, 20_000_000);
  guarantee(bea, ian, cole, 6_000_000, {calls: [{id: 'vgc_' + hex(8), amount: 4_000_000, signature: '02' + hex(64), called_at: iso(T0 - 2 * HOUR), honor_by: iso(T0 + DAY),
    state: 'honored', owed_at_call: 4_000_000, claimed_before: 0, honored_at: iso(T0 - HOUR), late: false}]});
  note(bea, cole, 3_000_000); note(ian, cole, 9_000_000);
  stub.reserves = [{box_id: 'aa'.repeat(32), owner_pubkey: bea.pubkey, collateral_amount: 50_000_000, last_updated_height: 650000, refund_initiation_height: null, reserve_token_id: null}];
  let base = null;
  const get = async route => {
    if (!base) {
      const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: 'public', pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e5, publicCacheMs: 0}})}));
      await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
      base = `http://127.0.0.1:${server.address().port}`;
    }
    const r = await fetch(base + route), text = await r.text();
    return {status: r.status, text, body: /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : null};
  };
  return {pilot, stub, bea, ian, cole, get};
}

test('fix inbox #93 on the testnet: ergo_reserve is the backer key\'s reserve, the shared pool said beside it; the page reads in tERG with the live line and the reserve', async () => {
  const w = makeWorld(), {bea} = w;
  const r = await w.get(`/pilot/v1/participants/${bea.id}/backer`);
  assert.equal(r.status, 200, r.text);
  const v = r.body;
  assert.deepEqual([v.network, v.unit, v.exposure_now, v.honored_paid, v.underwritten_total, v.limits.outstanding_cap], ['valun-testnet-1', 'nanoERG', 22_000_000, 4_000_000, 26_000_000, 900e6]);
  assert.deepEqual((({status, has_live_reserve, owner_pubkey, collateral_nanoerg, total_debt_nanoerg, collateralization_ratio, refund_pending, shared_pool_caveat}) =>
    ({status, has_live_reserve, owner_pubkey, collateral_nanoerg, total_debt_nanoerg, collateralization_ratio, refund_pending, shared_pool_caveat}))(v.ergo_reserve),
  {status: 'locked', has_live_reserve: true, owner_pubkey: bea.pubkey, collateral_nanoerg: 50_000_000, total_debt_nanoerg: 3_000_000, collateralization_ratio: 16.6666, refund_pending: false,
    shared_pool_caveat: SHARED_POOL_CAVEAT});
  assert.match(SHARED_POOL_CAVEAT, /^A shared pool: this reserve backs every note this key signs, its honor notes and all its other notes alike, first come\. It is not locked for any one guarantee/);
  assert.match(v.what_is_enforced.not_locked, /A tERG reserve on Ergo testnet under the backer's key is a shared pool/);
  assert.deepEqual(v.what_is_enforced, WHAT_IS_ENFORCED);
  assert.equal(JSON.stringify(v).includes('NOTE-SECRET'), false);
  const page = (await w.get('/backer/bea-backer')).text;
  for (const s of ['<dt>Could still be called for</dt><dd>0.022 tERG</dd>', '<dt>Reserve</dt><dd>0.05 tERG under its key, shared by every note it signs</dd>', '<dt>Its limit in all</dt><dd>0.9 tERG</dd>',
    '<span class="tag live">Live record</span> <span>valun-testnet-1</span>', `<a href="/pilot/v1/participants/${bea.id}/backer">the record as JSON</a>`,
    '<strong>Honored with its own notes.</strong> 0.004 tERG', 'A reserve is a shared pool: it backs every note its key signs, not one guarantee.',
    'Valun testnet: promises are recorded by a Basis tracker that anchors its state on Ergo testnet; tERG are test coins with no monetary value.'])
    assert.ok(page.includes(s), s);
  assert.doesNotMatch(page.replace(/no monetary value/g, ''), /\bsettled\b|\bfinal\b|\bmoney\b/i);
  assert.doesNotMatch(page, /<script|\sstyle=/i);
});

test('fix inbox #93 on the testnet: a reserve read that fails is unknown, never none; tracker notes that cannot be read leave Valun\'s own records, and the view says so', async () => {
  const w = makeWorld(), {bea, stub} = w;
  stub.reservesDown = true;
  let v = (await w.get(`/pilot/v1/participants/${bea.id}/backer`)).body;
  assert.deepEqual([v.ergo_reserve.status, v.ergo_reserve.shared_pool_caveat, v.notes_read], ['unavailable', SHARED_POOL_CAVEAT, true]);
  assert.ok((await w.get('/backer/bea-backer')).text.includes('<dt>Reserve</dt><dd>unknown: the tracker&#39;s reserves could not be read just now</dd>'));
  stub.reservesDown = false; stub.notesDown = true;
  const r = await w.get(`/pilot/v1/participants/${bea.id}/backer`);
  assert.equal(r.status, 200, r.text);
  v = r.body;
  assert.deepEqual([v.notes_read, 'ergo_reserve' in v, v.exposure_now, v.record.accepted], [false, false, 22_000_000, 2]);
  assert.match(v.notes_note, /^The tracker's notes could not be read just now: a call an issuer's repayment made unpayable may still count here as called or overdue, and no reserve is shown\.$/);
  const page = await w.get('/backer/bea-backer');
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('<p class="note">The tracker&#39;s notes could not be read just now:'));
});

test('fix inbox #178 on the testnet: sandbox-exact\'s decline of a job it cannot check exactly names both prices in nanoERG and tERG', async () => {
  const dir = tmp(), x = {id: 'vp_00000000e1ac', handle: 'sandbox-exact'}, seller = {id: 'vp_00000000se11', handle: 'poem-seller'};
  const cur = {by: seller.id, terms_hash: 'ab'.repeat(32), terms: {price: {amount: 3_000_000, unit: 'nanoERG'}, service: {title: 'Write a poem', description: 'A poem about credit.', deliverable: 'A poem.'}}};
  const d = {id: 'vd_0000000000000178', payer: x.id, payee: seller.id, status: 'open', created_at: iso(Date.now()), versions: [cur]}, declined = [];
  const pilot = {mode: 'on', circulating: true, s: {deals: {[d.id]: d}, participants: {[x.id]: x, [seller.id]: seller}}, now: () => Date.now(),
    deal: id => pilot.s.deals[id], current: deal => deal.versions.at(-1), circulationFor: () => true, basis: {signHex: async () => 'sig'},
    decline: async (who, id, body) => { declined.push(body.reason); }};
  const sandbox = new Sandbox(pilot, {dataDir: dir});
  sandbox.keys['sandbox-exact'] = {id: x.id, pubkey: '02' + 'e1'.repeat(32), secret: 'not-used'};
  await sandbox.answer('sandbox-exact', x, {deal_id: d.id});
  assert.deepEqual(declined, ['I buy only text-stats and notary jobs, whose results I can check exactly (text-stats at most 3000000 nanoERG (0.003 tERG), notary at most 2000000 nanoERG (0.002 tERG); the text in a ``` block in the description).']);
});
