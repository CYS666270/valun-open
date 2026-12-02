// Fix inbox #273 (the testnet's server stalled for 30-64 s, with 502s, in bursts: each save of a 27 MB state ran close to
// the app's V8 heap cap) and M-054 (nothing a party to a collecting transfer could read named whose consent it waited
// for), on the testnet's network over a stub tracker (every signature verifies; no tracker binary: CI's no-tracker list):
//   - PilotStore.save() writes the state as compact JSON on one line, which loads back as it was; a state an earlier
//     release saved indented still loads;
//   - a self-serve sandbox join saves the state once, not twice: its mandate (version 2, the operator's) is set with the
//     lock held and saved with the participant, and its audit lines keep their order; a join whose _afterJoin throws
//     stores, saves and audits nothing;
//   - while a payment by transfer collects signatures, GET /transfers/{vt} and the deal's payment block (deal view and
//     inbox) name the roles it still waits for (waiting_for), the signatures still withheld; once it applied or expired
//     the key is absent;
//   - the Fly configs give the app a V8 old space of half its machine (the testnet: 512 MB of 1024 MB, since Wave 39;
//     staging: 256 MB of 512 MB) and the health check 10 s every 15 s; the entrypoint gives the wallet adapter a 96 MB
//     one of its own.
// Run: node --test test/m273-perf-and-m054.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';

const core = await import('../lib/pilot/core.mjs');
const {pc} = await import('../lib/pilot/units.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-m273-')); dirs.push(d); return d; };
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sig = () => '02' + hex(64);
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
const ALL = 'consents/1;roles=setoff,issuer,creditor,subrogation';
const WITHHELD = 'withheld until the Basis tracker records the transfer; then each party sees the signatures on its own edges';
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};
const read = f => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const auditOf = dir => {
  const f = path.join(dir, 'pilot-audit.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
};
// Counts the writes of pilot-state.json (PilotStore.save).
function countSaves(pilot) {
  const real = pilot.store.save.bind(pilot.store), n = {saves: 0};
  pilot.store.save = () => { n.saves += 1; real(); };
  return n;
}

// A testnet Pilot over a stub tracker that records notes and applies transfers (as test/m125-consent-movability does);
// `circulation` 'on' (default) or 'off'; `openSandbox`: self-serve joins. Every agent's client signs every consent role.
function world({circulation = 'on', openSandbox = false} = {}) {
  let t = Date.parse('2026-11-30T12:00:05.600Z');
  const edges = new Map();
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const note = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const message = (...parts) => ({message_hex: Buffer.from(parts.join(':')).toString('hex')});
  const basis = {
    nft: NFT, denomination: 'erg', capabilities: async () => CAPS, refresh: async () => CAPS, verify: async () => true, proof: async () => null,
    trackerState: async () => ({confirmed_box_id: 'ab'.repeat(32), confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    noteMessage: async a => message('note', a.issuer, a.recipient, a.total, a.timestamp),
    priorAckMessage: async a => message('prior', a.issuer, a.recipient, a.timestamp),
    reserves: async () => [],
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, ok: false, json: {code: 'not_found'}};
      edges.set(`${body.issuer_pubkey}>${body.recipient_pubkey}`, note(body.amount, body.timestamp, body.signature));
      return {status: 200, ok: true, json: {success: true}};
    },
    transfer: async b => {
      edges.set(`${b.issuer_pubkey}>${b.from_recipient_pubkey}`, note(b.from_prior_total - b.amount, b.timestamp, b.issuer_from_signature));
      edges.set(`${b.issuer_pubkey}>${b.to_recipient_pubkey}`, note(b.to_prior_total + b.amount, b.timestamp, b.issuer_to_signature));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
    setoff: async () => ({status: 503, success: false, code: null, error: 'stub', data: null}),
  };
  const pilot = new core.Pilot({store: new core.PilotStore(tmp()), basis, now: () => t, log: () => {}, openSandbox,
    ...(circulation === 'off' ? {} : {circulation, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]})});
  assert.equal(pilot.mode, circulation);
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest', explorer: 'https://testnet.ergoplatform.com'};
  const tokens = new Map();
  const person = handle => {
    const pubkey = '02' + hex(32), agent = 'vpa_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: `operator of ${handle}`, about: '', services: '', pubkey, status: 'active', created_at: iso(t),
      owner_token_hash: core.sha256('vpo_' + hex(16)), agent_token_hash: core.sha256(agent), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, max_issue_per_deal: 500e6, max_issue_outstanding: 900e6, max_accept_per_deal: 500e6, max_accept_per_issuer: 900e6,
        approve_above: 1e15, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    tokens.set(p.id, agent);
    pilot.authenticate(agent, {features: ALL});
    pilot.save();
    return p;
  };
  const party = p => ({id: p.id, pubkey: p.pubkey});
  const propose = async (payer, payee, amount) => {
    t += 1000;
    const terms = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null,
      nonce: hex(16), proposer: payer.id, payer: party(payer), payee: party(payee), service: {title: 'job', description: 'say OK', deliverable: 'text'},
      price: {amount, unit: 'nanoERG'}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY)};
    const hash = core.termsHash(terms);
    await pilot.propose(payer, {terms, terms_hash: hash, signature: sig()});
    return {id: terms.deal_id, hash, payer, payee};
  };
  // The payee accepts and delivers.
  const agreeAndDeliver = async d => {
    await pilot.accept(d.payee, d.id, {terms_hash: d.hash, signature: sig()});
    await pilot.deliver(d.payee, d.id, {terms_hash: d.hash, title: 'OK', content: 'OK', sha256: core.sha256('OK'), signature: sig()});
    t += 5000;
  };
  // payer pays payee `amount` with its own note: the note the payee then holds.
  const payOwn = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await agreeAndDeliver(d);
    const tpl = await pilot.noteTemplate(payer, d.id, {bound: true});
    const v = await pilot.complete(payer, d.id, {terms_hash: d.hash, deliverable_sha256: core.sha256('OK'), signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    assert.equal(v.status, 'note_issued');
    t += 5000;
    return d;
  };
  // The holder starts paying deal d by passing on the issuer's note: its template and its post, with the payer's three
  // signatures; the issuer's and the payee's are left to their clients.
  const startTransfer = async (issuer, d) => {
    const tpl = await pilot.transferTemplate(d.payer, d.id, issuer.id);
    const fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const res = await pilot.payByTransfer(d.payer, d.id, {issuer_id: issuer.id, terms_hash: d.hash, deliverable_sha256: core.sha256('OK'),
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: sig(), pay_signature: sig(), signatures: {[`${fe}:prior`]: sig(), [`${fe}:new`]: sig(), [`${te}:new`]: sig()}});
    return {id: res.transfer.id, fe, te};
  };
  let base = null;
  const listen = async () => {
    if (base) return base;
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'),
      pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}})}));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return (base = `http://127.0.0.1:${server.address().port}`);
  };
  // An agent's read over the real HTTP routes.
  const get = async (route, who) => {
    const r = await fetch(`${await listen()}/pilot/v1${route}`, {headers: {authorization: `Bearer ${tokens.get(who.id)}`, 'x-valun-features': ALL}});
    const body = await r.json();
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(body).slice(0, 300)}`);
    return body;
  };
  return {pilot, person, propose, agreeAndDeliver, payOwn, startTransfer, get, now: () => t, advance: ms => { t += ms; }};
}

// ---------------------------------------------------------------------------------------------------------------
// #273: the state file
test('#273: PilotStore.save() writes compact JSON on one line, which loads back as it was; a state saved indented before still loads, and the next save makes it compact', () => {
  const dir = tmp(), file = path.join(dir, 'pilot-state.json'), store = new core.PilotStore(dir);
  Object.assign(store.state, {
    participants: {vp_000000000001: {id: 'vp_000000000001', handle: 'm273-café', about: 'line one\nline two, "quoted", tab\tend', created_at: iso(0),
      mandate: {...core.DEFAULT_MANDATE, counterparties: ['vp_000000000002'], max_issue_per_deal: 5e9, expires_at: null}, mandate_version: 2}},
    deals: {vd_0000000000000001: {id: 'vd_0000000000000001', history: [{at: iso(0), event: 'proposed'}], versions: [{v: 1, terms: {price: {amount: 250, unit: 'nanoERG'}}}]}},
    counters: {edge_seq: 7}, empty: {}, none: null, list: []});
  store.save();
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text, JSON.stringify(store.state), 'compact: no indentation');
  assert.ok(!text.includes('\n'), 'one line: a newline inside a string is escaped');
  assert.deepEqual(JSON.parse(text), store.state);
  assert.deepEqual(new core.PilotStore(dir).state, store.state, 'a restart reads the same state');
  assert.ok(Buffer.byteLength(text) < Buffer.byteLength(JSON.stringify(store.state, null, 1)), 'smaller than the indented text');
  assert.deepEqual(fs.readdirSync(dir), ['pilot-state.json'], 'no temporary file left behind');
  // A state an earlier release saved indented loads as it was; the next save writes it compact.
  fs.writeFileSync(file, JSON.stringify(store.state, null, 1));
  const earlier = new core.PilotStore(dir);
  assert.deepEqual(earlier.state, store.state);
  earlier.save();
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(store.state));
});

// #273: a self-serve join used to save the whole state twice (the participant, then its mandate, outside the lock).
for (const circulation of ['off', 'on']) {
  test(`#273: a self-serve sandbox join saves the state once (circulation ${circulation}): its mandate, version 2 and the operator's, is saved with the participant, and the audit lines keep their order`, async () => {
    const w = world({circulation, openSandbox: true}), {pilot} = w, dir = pilot.store.dir;
    const X = w.person('sandbox-exact');
    pilot.sandboxIds = new Set([X.id]);
    const n = countSaves(pilot), generation = pilot.generation ?? 0, lines = auditOf(dir).length;
    const j = await pilot.joinSandbox({handle: `m273-join-${circulation}`, operator: 'x'}, {addressKey: '203.0.113.7'});
    assert.equal(n.saves, 1, 'one write of pilot-state.json per join (two before #273)');
    assert.equal(pilot.generation - generation, 1);
    const p = pilot.s.participants[j.participant_id];
    assert.deepEqual([p.sandbox_only, p.mandate_version, p.mandate_changed_by, p.mandate_changed_at, p.mandate.expires_at, j.sandbox_expires_at],
      [true, 2, 'operator', iso(w.now()), p.sandbox_expires_at, p.sandbox_expires_at]);
    assert.deepEqual([p.mandate.counterparties, p.mandate.approve_above, p.mandate.min_payer_coverage_pct, p.mandate.max_issue_per_deal, p.mandate.max_issue_outstanding],
      [[X.id], pc(1000), 0, core.SANDBOX_CAPS.max_issue_per_deal, core.SANDBOX_CAPS.max_issue_outstanding]);
    assert.equal(p.mandate.objective, 'Self-serve sandbox: deal with sandbox-exact and sandbox-mallory to try Valun.');
    if (circulation === 'on') assert.deepEqual([p.mandate.accept_transfers, p.mandate.accept_notes_from], [true, [X.id]], 'the sandbox agents\' notes only');
    // The one save holds all of it: what is on disk is the participant as it is, and a restart reads it so.
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'pilot-state.json'), 'utf8')).participants[p.id];
    assert.deepEqual(onDisk, JSON.parse(JSON.stringify(p)));
    assert.equal(new core.PilotStore(dir).state.participants[p.id].mandate_version, 2);
    // The audit lines, in the order the two saves wrote them.
    assert.deepEqual(auditOf(dir).slice(lines).map(({at, ...e}) => e), [
      {type: 'participant.joined', id: p.id, handle: p.handle, invite: p.invite_id},
      {type: 'mandate.updated', id: p.id, version: 2, by: 'operator'},
      {type: 'participant.sandbox_joined', id: p.id}]);

    // A join whose _afterJoin throws is refused with nothing stored, saved or audited: no participant, the invite unused.
    const inv = pilot.createInvite({persist: false}), before = structuredClone(pilot.s), saves = n.saves, audited = auditOf(dir).length;
    await assert.rejects(pilot.join({invite: inv.code, handle: `m273-refused-${circulation}`, operator: 'x'},
      {_afterJoin: () => { throw new core.PilotError('invalid_field', 'refused by _afterJoin'); }}), e => e instanceof core.PilotError && e.code === 'invalid_field');
    assert.deepEqual(pilot.s, before);
    assert.deepEqual([n.saves - saves, auditOf(dir).length - audited], [0, 0]);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// M-054: whose consent a collecting transfer waits for
// Every view of transfer `id` its parties read: GET /transfers/{vt} for each (in the core, and once over HTTP), the
// payment block of the deal (the core's, the payer's deal view, the payee's inbox).
async function views(w, id, deal, {I, B, C}) {
  const out = Object.fromEntries([I, B, C].map(P => [P.handle, w.pilot.transferFor(P, id)]));
  out.http = await w.get(`/transfers/${id}`, C);
  out.payment = w.pilot.paymentView(w.pilot.deal(deal.id));
  out.deal = (await w.get(`/deals/${deal.id}`, B)).payment;
  out.inbox = (await w.get('/inbox', C)).payments_in_progress.find(x => x.deal_id === deal.id)?.payment ?? null;
  return out;
}
const TRANSFER_VIEWS = ['m054-issuer', 'm054-payer', 'm054-payee', 'http'], PAYMENT_VIEWS = ['payment', 'deal', 'inbox'];
// While it collects: waiting_for is `want` in every view; no signature is shown, and none is in the text.
function collecting(v, want, t) {
  for (const k of TRANSFER_VIEWS) assert.deepEqual([v[k].state, v[k].waiting_for, v[k].signatures, v[k].signatures_withheld], ['collecting', want, null, WITHHELD], k);
  for (const k of PAYMENT_VIEWS) assert.deepEqual([v[k].state, v[k].waiting_for, v[k].signatures_withheld], ['collecting', want, WITHHELD], k);
  const text = JSON.stringify(v);
  for (const s of Object.values(t.slots)) assert.ok(!text.includes(s.signature), 'no signature in any view while it collects');
}

test('M-054: while a payment by transfer collects signatures, each party reads whose consent it waits for (waiting_for: issuer and payee, then the payee), the signatures still withheld; once it applied the key is gone', async () => {
  const w = world();
  const I = w.person('m054-issuer'), B = w.person('m054-payer'), C = w.person('m054-payee'), who = {I, B, C};
  await w.payOwn(I, B, 250);                          // B holds I's note
  const d = await w.propose(B, C, 250);
  await w.agreeAndDeliver(d);
  const {id, fe, te} = await w.startTransfer(I, d);   // B's three slots are signed; I's two and C's two are not
  collecting(await views(w, id, d, who), ['issuer', 'payee'], w.pilot.transfer(id));
  assert.deepEqual(w.pilot.transferWaitingFor(w.pilot.transfer(id)), ['issuer', 'payee']);

  // The issuer's client signs its two slots: the payee's consent is all it waits for.
  await w.pilot.submitConsent(I, id, {signatures: {[`${fe}:new`]: sig(), [`${te}:new`]: sig()}});
  collecting(await views(w, id, d, who), ['payee'], w.pilot.transfer(id));

  // The payee's client signs: the last signature applies it, and no view has waiting_for any more.
  await w.pilot.submitConsent(C, id, {signatures: {[`${te}:prior`]: sig(), [`${te}:new`]: sig()}});
  assert.equal(w.pilot.transfer(id).state, 'applied');
  const v = await views(w, id, d, who);
  for (const k of TRANSFER_VIEWS) {
    assert.deepEqual([v[k].state, 'waiting_for' in v[k], 'signatures_withheld' in v[k]], ['applied', false, false], k);
    assert.equal(typeof v[k].signatures, 'object', k);
    assert.notEqual(v[k].signatures, null, `${k}: each party now sees the signatures on its own edges`);
  }
  for (const k of ['payment', 'deal']) assert.deepEqual([v[k].state, 'waiting_for' in v[k], v[k].signatures_withheld], ['applied', false, null], k);
  assert.equal(v.inbox, null, 'no longer in progress');
});

test('M-054 (the issuer offline): the payer and the payee have signed, so the transfer waits for the issuer alone, and says so to both; once it expired the key is gone', async () => {
  const w = world();
  const I = w.person('m054-issuer'), B = w.person('m054-payer'), C = w.person('m054-payee'), who = {I, B, C};
  await w.payOwn(I, B, 250);
  const d = await w.propose(B, C, 250);
  await w.agreeAndDeliver(d);
  const {id, te} = await w.startTransfer(I, d);
  await w.pilot.submitConsent(C, id, {signatures: {[`${te}:prior`]: sig(), [`${te}:new`]: sig()}});
  collecting(await views(w, id, d, who), ['issuer'], w.pilot.transfer(id));

  // I's client does not sign within the window: the transfer expires, and its views no longer wait for anyone.
  w.advance(Date.parse(w.pilot.transfer(id).expires_at) - w.now() + 1);
  const t = w.pilot.transferFor(C, id), deal = await w.get(`/deals/${d.id}`, B);
  assert.deepEqual([t.state, 'waiting_for' in t, t.signatures, t.signatures_withheld], ['expired', false, null, WITHHELD]);
  assert.deepEqual([deal.status, deal.payment.state, 'waiting_for' in deal.payment, w.pilot.paymentView(w.pilot.deal(d.id)).waiting_for], ['payment_due', 'expired', false, undefined]);
});

// ---------------------------------------------------------------------------------------------------------------
// #273: the machine's settings. As test/desk-optional.test.mjs: a missing file skips the test in the image's copy
// (VALUN_APP_COPY=image, whose app folder holds neither the Fly configs nor the entrypoint), else fails it.
function needs(t, ...files) {
  const missing = files.filter(f => !fs.existsSync(path.join(root, f)));
  if (!missing.length) return true;
  if (process.env.VALUN_APP_COPY !== 'image') assert.fail(`missing ${missing.join(', ')}`);
  t.skip(`needs ${missing.join(', ')}, which the container image's copy of the app does not have (VALUN_APP_COPY=image)`);
  return false;
}

test('#273: the testnet and staging Fly configs give the app half its machine as V8 old space (testnet 512 of 1024 MB, staging 256 of 512 MB) and the health check 10 s every 15 s; the entrypoint gives the wallet adapter its own 96 MB', t => {
  if (!needs(t, 'fly.testnet.toml', 'fly.staging.toml', 'scripts/docker-entrypoint.sh')) return;
  for (const [f, oldSpace, machine] of [['fly.testnet.toml', 512, '1024mb'], ['fly.staging.toml', 256, '512mb']]) {
    const text = read(f);
    assert.deepEqual(text.match(/^\s*NODE_OPTIONS = .*$/gm).map(l => l.trim()), [`NODE_OPTIONS = "--max-old-space-size=${oldSpace}"`], f);
    assert.deepEqual(text.split('[[vm]]').slice(1).map(b => (/^\s*memory = "([^"]+)"/m.exec(b) || [])[1]), [machine], `${f}: one machine size`);
    const checks = text.split('[[http_service.checks]]').slice(1).map(b => b.split('\n[')[0]);
    assert.equal(checks.length, 1, `${f}: one check`);
    const setting = k => (new RegExp(`^\\s*${k} = "([^"]+)"`, 'm').exec(checks[0]) || [])[1];
    assert.deepEqual(['grace_period', 'interval', 'timeout', 'method', 'path'].map(setting), ['30s', '15s', '10s', 'GET', '/pilot/v1/info'], f);
  }
  // The wallet adapter's command (one line once its continuation is joined) sets its own cap; the app's inherits Fly's.
  const lines = read('scripts/docker-entrypoint.sh').replace(/\\\n\s*/g, '').split('\n').filter(l => !/^\s*#/.test(l));
  const shim = lines.filter(l => l.includes('ergo/wallet-shim.mjs'));
  assert.equal(shim.length, 1);
  assert.match(shim[0], /^\s*TRACKER_PUBKEY=\$PK TRACKER_NFT_ID=\$ONCHAIN_NFT SPEND_LEDGER="[^"]+" NODE_OPTIONS="--max-old-space-size=96" node "\$ROOT\/ergo\/wallet-shim\.mjs" /);
  assert.deepEqual(lines.filter(l => l.includes('app/server.mjs')).map(l => l.trim()), ['node "$ROOT/app/server.mjs" &']);
});
