// Fix inbox #139 (QUEUE 398, M-046), backer subrogation, against the real server on valun-testnet-1: the server's own
// pilot code (a valun-app checkout with lib/pilot/subrogation.mjs; $VALUN_PILOT_DIR, else ../valun-app beside this
// repository or this worktree's folder) over the in-memory tracker of scripts/rollover_pilot_harness.mjs, which verifies
// every signature of a note and all seven of a transfer; the JavaScript twin of python/tests/test_subrogation_139.py.
// Every profile has the consent policy `valun join` writes (INVITE_CONSENT_POLICY, its max_PC in nanoERG), so this
// client declares the consent role subrogation with set-offs.
// - The chain: I owes C 1,000,000 nanoERG by its own note; G guarantees it; C calls and G honors. The server opens the
//   subrogation at once; G's and C's consent runs (this version) and I's (the released 0.8.0 JavaScript client, the
//   v0.8.0 tag of this repository, in a child process) sign it, and the tracker moves the 1,000,000 of I's note from C to
//   G. C's held_for_backers is gone, G's view says subrogated_to_backer, C may release, and after syncEdges each party's
//   records confirm every edge it has on the tracker at the tracker's total, under its issuer's signature.
// - A released (0.8.0) holder declares no subrogation: nothing is opened, it is asked nothing and refuses nothing; once
//   its client is this version, its consent poll opens it and it is signed.
// The harness runs in a child process (the server reads its network once per process). Skipped without such a checkout
// (and, for the released client, without git and the v0.8.0 tag).
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Client, INVITE_CONSENT_POLICY, MemoryStore, ValunAgent, basis, bytesToHex, novation as nv, records, verifyNote} from '../src/index.js';
import {serverDir} from '../../scripts/rollover_pilot_harness.mjs';
import {testKey} from './helpers.js';

const HARNESS = fileURLToPath(new URL('../../scripts/rollover_pilot_harness.mjs', import.meta.url));
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const NEEDS = ['rollover.mjs', 'reserves-view.mjs', 'subrogation.mjs'];
const skip = serverDir(undefined, NEEDS) && Number(process.versions.node.split('.')[0]) >= 20 ? false
  : 'needs Node 20+ and a server checkout with fix inbox #139 (set VALUN_PILOT_DIR)';
const H = 1_000_000;                                        // nanoERG: what I owes C, what G guarantees and honors
const POLICY = {...INVITE_CONSENT_POLICY, max_PC: INVITE_CONSENT_POLICY.max_PC * 1_000_000};
const HANDLES = ['s-issuer', 's-holder', 's-backer'];
const keyOf = h => testKey(`test/subrogation-139-js/${h}`);
const pubkey = secret => bytesToHex(basis.publicKey(secret));

/** js/src of this repository at `tag`, written to a temporary folder (null without git or the tag). */
function releasedClient(tag = 'v0.8.0') {
  const git = (...args) => spawnSync('git', ['-C', REPO, ...args], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
  const listed = git('ls-tree', '-r', '--name-only', tag, 'js/src', 'js/package.json');
  if (listed.error || listed.status !== 0) return null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-080-js-'));
  for (const name of listed.stdout.split('\n').filter(Boolean)) {
    const shown = git('show', `${tag}:${name}`);
    if (shown.status !== 0) return null;
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
    fs.writeFileSync(path.join(root, name), shown.stdout);
  }
  return root;
}
const OLD = skip ? null : releasedClient();
test.after(() => { if (OLD) fs.rmSync(OLD, {recursive: true, force: true}); });

// One consent run of a profile by the released client: {src, server, state, secret, token} on stdin, {report, state} out.
const OLD_RUN = `
let s = '';
for await (const c of process.stdin) s += c;
const req = JSON.parse(s);
const {Client, MemoryStore} = await import(req.src);
const store = new MemoryStore({state: req.state, secret: req.secret, token: req.token});
const report = await new Client({server: req.server, store}).processConsents();
process.stdout.write(JSON.stringify({report, state: store.state}));
`;

async function world(t) {
  const child = spawn(process.execPath, [HARNESS, serverDir(undefined, NEEDS)], {stdio: ['pipe', 'pipe', 'pipe']});
  let errors = '';
  child.stderr.on('data', d => { errors += d; });
  const exited = new Promise(r => child.once('exit', r));
  t.after(async () => {
    child.stdin.end();                                      // the harness serves until stdin ends
    const stuck = setTimeout(() => child.kill(), 30_000);
    await exited;
    clearTimeout(stuck);
  });
  const lines = readline.createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const ask = async message => {
    child.stdin.write(JSON.stringify(message) + '\n');
    const {value, done} = await lines.next();
    assert.ok(!done, `the harness ended: ${errors.slice(-3000)}`);
    return JSON.parse(value);
  };
  const pilot = await ask({participants: HANDLES.map(h => ({handle: h, pubkey: pubkey(keyOf(h))})), network: 'valun-testnet-1'});
  const people = Object.fromEntries(pilot.participants.map(p => [p.handle, p]));
  const stores = {};
  const [I, C, G] = HANDLES.map(h => {
    stores[h] = new MemoryStore({state: {server: pilot.base, participant_id: people[h].id, pubkey: pubkey(keyOf(h)), handle: h,
      network: pilot.network, consent_policy: {...POLICY}}, secret: bytesToHex(keyOf(h)), token: people[h].token});
    return new ValunAgent(new Client({server: pilot.base, store: stores[h]}), {checkLinkHosts: false});
  });
  const tracker = async () => (await ask({op: 'edges'}));
  const edge = async (i, r) => {
    const n = (await tracker()).edges[`${pubkey(keyOf(i))}>${pubkey(keyOf(r))}`];
    return n ? Number(n.amount_collected) : null;
  };
  const issue = async (payer, payee, payeeHandle, price) => {
    const d = (await payer.call('valun_propose', {counterparty: payeeHandle, role: 'payer', title: 'research', description: 'Do it.',
      deliverable: 'text', price})).deal_id;
    assert.equal((await payee.call('valun_respond', {deal_id: d, action: 'accept'})).status, 'agreed');
    await payee.call('valun_deliver', {deal_id: d, content: 'The research, done.', send_anyway: true});
    assert.equal((await payer.call('valun_review_delivery', {deal_id: d, decision: 'accept'})).status, 'note_issued');
    return d;
  };
  /** I owes C H by its own note; G guarantees it (cap H, due now); C calls, G honors. The guarantee id. */
  const honored = async () => {
    await issue(I, C, 's-holder', H);
    const gid = (await G.call('valun_offer_guarantee', {issuer: 's-issuer', creditor: 's-holder', cap: H, due_in_hours: 0})).guarantee.guarantee_id;
    await C.call('valun_respond_guarantee', {guarantee_id: gid, action: 'accept'});
    await C.call('valun_call_guarantee', {guarantee_id: gid});
    await G.call('valun_respond_guarantee', {guarantee_id: gid, action: 'honor'});
    assert.equal(await edge('s-backer', 's-holder'), H, "G's honor note");
    return gid;
  };
  const items = async agent => (await agent.client().consents()).consents;
  /** One consent run of `handle`'s profile by the released client; its records written back. */
  const runOld = async (t2, handle) => {
    if (!OLD) { t2.skip('needs git and the v0.8.0 tag of this repository'); return null; }
    assert.equal(JSON.parse(fs.readFileSync(path.join(OLD, 'js', 'package.json'), 'utf8')).version, '0.8.0');
    const st = stores[handle];
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', OLD_RUN], {encoding: 'utf8', input: JSON.stringify({
      src: pathToFileURL(path.join(OLD, 'js', 'src', 'index.js')).href, server: pilot.base, state: st.state, secret: st.secret(),
      token: st.token()})});
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    for (const k of Object.keys(st.state)) delete st.state[k];
    Object.assign(st.state, out.state);
    return out.report;
  };
  /** After syncEdges, every edge of `agent` on the tracker is confirmed in its records at the tracker's total, under its
   *  issuer's signature (what valun audit --mine calls signed). The number of edges checked. */
  const proven = async agent => {
    const c = agent.client();
    await c.syncEdges();
    const pins = c.state.pins, me = c.pubkey;
    let n = 0;
    for (const [k, row] of Object.entries((await tracker()).edges)) {
      const [i, r] = k.split('>');
      if (i !== me && r !== me) continue;
      const conf = records.get(c.state.records, k).confirmed;
      assert.ok(conf, `${k}: not in the records`);
      assert.equal(conf.total, Number(row.amount_collected), k);
      assert.ok(verifyNote(i, r, conf.total, conf.timestamp, conf.signature, pins.tracker_nft_id, pins.denomination), k);
      n += 1;
    }
    return n;
  };
  return {I, C, G, stores, tracker, edge, honored, items, runOld, proven};
}

test('#139: the honored part of the issuer\'s note moves to the backer; a released issuer signs its slot', {skip}, async t => {
  const {I, C, G, stores, tracker, edge, honored, items, runOld, proven} = await world(t);
  const gid = await honored();
  const cid = (await G.client().guarantee(gid)).calls[0].call_id;
  const before = (await tracker()).transfers;
  assert.equal((await C.client().me()).position.held_for_backers, H);
  const [backer] = await items(G), [holder] = await items(C), [issuer] = await items(I);
  assert.deepEqual([backer.id, holder.id], [issuer.id, issuer.id]);
  assert.deepEqual([backer.your_roles, holder.your_roles, issuer.your_roles], [['payee'], ['payer'], ['issuer']]);
  assert.deepEqual([holder.context.subrogation.call_id, holder.context.amount, 'deal' in holder.context], [cid, H, false]);
  for (const [agent, role, handle] of [[G, 'payee', 's-backer'], [C, 'payer', 's-holder']]) {
    const r = await agent.client().processConsents();
    assert.equal(r.signed.length, 1, JSON.stringify(r));
    const [s] = r.signed;
    assert.deepEqual([s.role, s.amount, s.subrogation, s.state], [role, H, {guarantee_id: gid, call_id: cid}, 'collecting']);
    const rec = stores[handle].state[nv.SUBROGATIONS_KEY][cid];
    assert.deepEqual([rec.guarantee_id, rec.role, rec.amount, rec.attempts.length], [gid, role, H, 1]);
  }
  assert.equal((await tracker()).transfers, before, 'nothing applies before the issuer signs');
  const report = await runOld(t, 's-issuer');
  if (report === null) return;
  assert.equal(report.signed.length, 1, JSON.stringify(report));
  assert.deepEqual([report.signed[0].role, report.signed[0].state, report.refused, report.waiting], ['issuer', 'applied', [], []]);
  assert.equal((await tracker()).transfers, before + 1);
  assert.deepEqual([await edge('s-issuer', 's-holder'), await edge('s-issuer', 's-backer')], [0, H]);
  const gv = await G.call('valun_guarantees', {guarantee_id: gid});
  assert.deepEqual([gv.subrogated_to_backer, gv.recovered_for_backer, gv.calls[0].subrogated_amount, gv.calls[0].subrogation.state],
    [H, H, H, 'done']);
  assert.ok(!('problem' in gv.checked_by_your_client), JSON.stringify(gv.checked_by_your_client));
  assert.ok((await C.call('valun_guarantees', {guarantee_id: gid})).next_actions.includes('release'));
  assert.ok(!('held_for_backers' in (await C.client().me()).position));
  assert.equal((await C.call('valun_respond_guarantee', {guarantee_id: gid, action: 'release'})).guarantee.state, 'released');
  for (const [agent, handle] of [[C, 's-holder'], [G, 's-backer']]) {
    const r = await agent.client().processConsents();
    assert.deepEqual([r.signed, r.refused, r.waiting], [[], [], []]);
    assert.equal(stores[handle].state[nv.SUBROGATIONS_KEY][cid].outcome, 'applied');
  }
  for (const agent of [I, C, G]) assert.ok(await proven(agent) >= 1);
});

test('#139: a released holder is asked nothing until its client signs subrogations', {skip}, async t => {
  const {I, C, G, edge, honored, items, runOld} = await world(t);
  C.declareRoles = false;                                   // C's requests declare nothing: the server keeps 0.8.0's roles for it
  const gid = await honored();
  assert.deepEqual([await items(G), await items(I)], [[], []], 'nothing is opened while the holder cannot sign it');
  const report = await runOld(t, 's-holder');
  if (report === null) return;
  assert.deepEqual([report.signed, report.refused, report.waiting], [[], [], []]);
  assert.deepEqual([await items(G), await items(I)], [[], []]);
  const waiting = (await C.call('valun_guarantees', {guarantee_id: gid})).calls[0].subrogation;
  assert.deepEqual([waiting.state, waiting.waiting_for], ['waiting', 'your_client']);
  C.declareRoles = true;
  const r = await C.client().processConsents();
  assert.deepEqual([r.signed.length, r.signed[0]?.role, r.signed[0]?.amount], [1, 'payer', H], JSON.stringify(r));
  assert.equal((await G.client().processConsents()).signed[0]?.role, 'payee');
  const done = (await I.client().processConsents()).signed[0];
  assert.deepEqual([done?.role, done?.state], ['issuer', 'applied']);
  assert.deepEqual([await edge('s-issuer', 's-holder'), await edge('s-issuer', 's-backer')], [0, H]);
});
