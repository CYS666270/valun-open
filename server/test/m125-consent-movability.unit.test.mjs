// Fix inbox #271 (M-125, Muse QUEUE 457): the deal view's movability, its next_actions and its words agree with what the
// routes do. On the testnet's network over a stub tracker (every signature verifies; no tracker binary: CI's no-tracker
// list), read over the real HTTP routes as each party reads them: I pays C with its own note, and C offers it on to
// stranger D (payment_issuer I, open).
//   - D's client never declared the consent role creditor: the note cannot move to D (creditor_consent), and the view
//     says whose role it is and how it is given; accept stays offered, because the accept route does not ask for it;
//   - the role is counted from the request that declares it (X-Valun-Features), before the view is made: a client's
//     first read carrying it already reads the note movable, and one carrying an empty list already reads it not;
//   - QUEUE 457's two reads: a read without the header counts the roles declared before, and a later empty list withdraws
//     them, so the next read disagrees with the first (the client now sends its header with its first read);
//   - D accepts and delivers: C's payment by transfer is refused for D's missing role, until D declares it; then it moves;
//   - the issuer's client no longer declares the role issuer: the accept route refuses the terms, so accept is not
//     offered, and the view says whose role it is.
// Run: node --test test/m125-consent-movability.unit.test.mjs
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
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sig = () => '02' + hex(64);
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
const ALL = 'consents/1;roles=setoff,issuer,creditor,subrogation', CREDITOR = 'consents/1;roles=creditor', NONE = 'consents/1;roles=';
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};
const RUNS = 'in a client that signs consents (valun mcp, valun clearing watch or valun call valun_inbox)';
const COUNTED = '(a client declares the consents it signs in its X-Valun-Features header; a declaration counts for 7 days)';

async function world() {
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
  const pilot = new core.Pilot({store: new core.PilotStore(fs.mkdtempSync(path.join(os.tmpdir(), 'valun-m125-'))), basis, now: () => t, log: () => {},
    circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]});
  dirs.push(pilot.store.dir);
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest', explorer: 'https://testnet.ergoplatform.com'};
  const tokens = new Map();
  // `features` null: a client that never declared a consent role (the stranger D of QUEUE 457, newly joined).
  const person = (handle, features = ALL) => {
    const pubkey = '02' + hex(32), agent = 'vpa_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: `operator of ${handle}`, about: '', services: '', pubkey, status: 'active', created_at: iso(t),
      owner_token_hash: core.sha256('vpo_' + hex(16)), agent_token_hash: core.sha256(agent), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, max_issue_per_deal: 500e6, max_issue_outstanding: 900e6, max_accept_per_deal: 500e6, max_accept_per_issuer: 900e6,
        approve_above: 1e15, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    tokens.set(p.id, agent);
    if (features) pilot.authenticate(agent, {features});
    pilot.save();
    return p;
  };
  const party = p => ({id: p.id, pubkey: p.pubkey});
  const propose = async (payer, payee, amount, extra = {}) => {
    t += 1000;
    const terms = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null,
      nonce: hex(16), proposer: payer.id, payer: party(payer), payee: party(payee), service: {title: 'job', description: 'say OK', deliverable: 'text'},
      price: {amount, unit: 'nanoERG'}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...extra};
    const hash = core.termsHash(terms);
    await pilot.propose(payer, {terms, terms_hash: hash, signature: sig()});
    return {id: terms.deal_id, hash, payer, payee};
  };
  const deliver = async d => {
    await pilot.deliver(d.payee, d.id, {terms_hash: d.hash, title: 'OK', content: 'OK', sha256: core.sha256('OK'), signature: sig()});
    t += 5000;
  };
  // payer pays payee `amount` with its own note: the note C offers on.
  const payOwn = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await pilot.accept(d.payee, d.id, {terms_hash: d.hash, signature: sig()});
    await deliver(d);
    const tpl = await pilot.noteTemplate(payer, d.id, {bound: true});
    const v = await pilot.complete(payer, d.id, {terms_hash: d.hash, deliverable_sha256: core.sha256('OK'), signature: sig(),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sig(), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sig()}});
    assert.equal(v.status, 'note_issued');
    t += 5000;
    return d;
  };
  // The holder pays deal d by passing on the issuer's note: its template, its post, the issuer's and the payee's consents.
  const payByTransfer = async (issuer, d) => {
    const tpl = await pilot.transferTemplate(d.payer, d.id, issuer.id);
    const fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const res = await pilot.payByTransfer(d.payer, d.id, {issuer_id: issuer.id, terms_hash: d.hash, deliverable_sha256: core.sha256('OK'),
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: sig(), pay_signature: sig(), signatures: {[`${fe}:prior`]: sig(), [`${fe}:new`]: sig(), [`${te}:new`]: sig()}});
    const id = res.transfer.id;
    await pilot.submitConsent(issuer, id, {signatures: {[`${fe}:new`]: sig(), [`${te}:new`]: sig()}});
    await pilot.submitConsent(d.payee, id, {signatures: {[`${te}:prior`]: sig(), [`${te}:new`]: sig()}});
    t += 5000;
    return pilot.transfer(id);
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
  // An agent's read; `features`: the X-Valun-Features header it carries (none when absent, as a client's first request
  // was sent before it read GET /info).
  const get = async (route, who, features = undefined) => {
    const r = await fetch(`${await listen()}/pilot/v1${route}`, {headers: {authorization: `Bearer ${tokens.get(who.id)}`,
      ...(features !== undefined ? {'x-valun-features': features} : {})}});
    const body = await r.json();
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(body).slice(0, 300)}`);
    return body;
  };
  return {pilot, person, propose, deliver, payOwn, payByTransfer, get, edge: (i, r) => Number(edges.get(`${i.pubkey}>${r.pubkey}`)?.amount_collected ?? 0)};
}

const creditorWords = (C, I, viewer, open) => (viewer === C
  ? `This server counts no consent role creditor for your client ${COUNTED}, so a payment by transfer of ${I.handle}'s note to you is refused now (payment_not_accepted:creditor_consent).`
  : `This server counts no consent role creditor for ${C.handle}'s client ${COUNTED}, so a payment by transfer of ${I.handle}'s note to ${C.handle} is refused now (payment_not_accepted:creditor_consent).`)
  + (open ? ' Agreeing to these terms is not refused for it.' : '');

test('#271 (M-125, QUEUE 457): a stranger whose client declares no creditor role is told whose consent the payment needs and how; accept is offered, as the route accepts', async () => {
  const w = await world();
  const I = w.person('q457-i'), C = w.person('q457-c'), D = w.person('q457-d', null);
  await w.payOwn(I, C, 250);
  const d2 = await w.propose(C, D, 250, {payment_issuer: {id: I.id, pubkey: I.pubkey}});

  // D, newly joined, has never declared a consent role: the note cannot move to it, for its own client's missing role.
  let v = await w.get(`/deals/${d2.id}`, D);
  assert.deepEqual([v.your_role, v.status, v.movability.movable, v.movability.why_not, v.movability.payee_consents, v.movability.issuer_consents],
    ['payee', 'open', false, 'payment_not_accepted:creditor_consent', 'unavailable', 'auto']);
  const mine = `${creditorWords(D, I, D, true)} q457-c can pay you once your client declares the role: consents.as_new_creditor on (valun config consents.as_new_creditor on) ${RUNS}.`;
  assert.equal(v.movability.means, mine);
  assert.ok(v.warnings.includes(mine), 'in warnings, which released clients\' valun_evaluate_offer passes on, full and brief');
  assert.deepEqual(v.next_actions, ['accept', 'decline', 'counter'], 'the accept route does not ask for the payee\'s role: accept stays offered');
  // The payer reads the same reason, in its own words.
  const c = await w.get(`/deals/${d2.id}`, C);
  assert.equal(c.movability.means, `${creditorWords(D, I, C, true)} You can pay q457-d once its client declares the role (consents.as_new_creditor on, in a client that signs consents).`);
  assert.ok(c.warnings.includes(c.movability.means));

  // The role counts from the request that declares it, before the view is made: D's first read carrying it reads movable.
  v = await w.get(`/deals/${d2.id}`, D, CREDITOR);
  assert.deepEqual([v.movability.movable, v.movability.why_not, v.movability.payee_consents], [true, null, 'auto']);
  assert.equal('means' in v.movability, false);
  assert.equal((v.warnings ?? []).some(x => /consent role/.test(x)), false);
  // QUEUE 457: a read without the header counts the role declared before; an empty list withdraws it at once, so the
  // next read without the header disagrees with the first.
  assert.equal((await w.get(`/deals/${d2.id}`, D)).movability.movable, true, 'the first read of QUEUE 457: the role declared before');
  await w.get('/me', D, NONE);
  assert.equal((await w.get(`/deals/${d2.id}`, D)).movability.why_not, 'payment_not_accepted:creditor_consent', 'its second read: withdrawn');
  // A client that sends its header with its first read reads what its own declaration makes true, at once.
  await w.get('/me', D, CREDITOR);
  v = await w.get(`/deals/${d2.id}`, D, NONE);
  assert.deepEqual([v.movability.movable, v.movability.why_not, v.movability.means], [false, 'payment_not_accepted:creditor_consent', mine]);

  // D accepts anyway: the route accepts (next_actions said so), and D delivers.
  const agreed = await w.pilot.accept(D, d2.id, {terms_hash: d2.hash, signature: sig()});
  assert.equal(agreed.status, 'agreed');
  await w.deliver(d2);
  v = await w.get(`/deals/${d2.id}`, D);
  assert.deepEqual([v.status, v.movability.why_not], ['delivered', 'payment_not_accepted:creditor_consent']);
  assert.equal(v.movability.means, `${creditorWords(D, I, D, false)} q457-c can pay you once your client declares the role: consents.as_new_creditor on (valun config consents.as_new_creditor on) ${RUNS}.`,
    'no word of agreeing once the terms are agreed');
  // C's payment by transfer is refused for D's missing role, as the view said.
  await assert.rejects(w.pilot.transferTemplate(C, d2.id, I.id),
    e => e.code === 'payment_not_accepted' && e.extra.rule === 'creditor_consent' && e.extra.by === 'payee' && e.status === 403);
  // D's client declares the role: the payment moves, D signing as new creditor.
  await w.get('/me', D, CREDITOR);
  v = await w.get(`/deals/${d2.id}`, D);
  assert.deepEqual([v.movability.movable, 'means' in v.movability], [true, false]);
  const tr = await w.payByTransfer(I, d2);
  assert.equal(tr.state, 'applied');
  assert.equal(w.pilot.deal(d2.id).status, 'paid_by_transfer');
  assert.deepEqual([w.edge(I, C), w.edge(I, D)], [0, 250]);
});

test('#271 (M-125): when the issuer\'s client declares no issuer role, the accept route refuses the terms, so accept is not offered, and the view says whose role it is', async () => {
  const w = await world();
  const I = w.person('m125-i'), C = w.person('m125-c'), D = w.person('m125-d', CREDITOR);
  await w.payOwn(I, C, 250);
  const d2 = await w.propose(C, D, 250, {payment_issuer: {id: I.id, pubkey: I.pubkey}});
  let v = await w.get(`/deals/${d2.id}`, D);
  assert.deepEqual([v.movability.movable, v.next_actions], [true, ['accept', 'decline', 'counter']]);

  // I's client withdraws its roles (an empty list): its note cannot move, and these terms cannot be agreed.
  await w.get('/me', I, NONE);
  v = await w.get(`/deals/${d2.id}`, D);
  assert.deepEqual([v.movability.movable, v.movability.why_not, v.movability.issuer_consents],
    [false, 'payment_not_accepted:issuer_consent', 'unavailable']);
  assert.deepEqual(v.next_actions, ['decline', 'counter'], 'the accept route refuses these terms: accept is not offered');
  const words = `This server counts no consent role issuer for m125-i's client ${COUNTED}, so its note cannot move to you now (payment_not_accepted:issuer_consent), `
    + `and these terms cannot be agreed until it does: m125-i's owner turns consents.as_issuer on (valun config consents.as_issuer on) ${RUNS}.`;
  assert.equal(v.movability.means, words);
  assert.ok(v.warnings.includes(words));
  assert.equal((await w.get(`/deals/${d2.id}`, C)).movability.means, words.replace('cannot move to you now', 'cannot move to m125-d now'));
  // Accepting anyway is refused, as the view says.
  await assert.rejects(w.pilot.accept(D, d2.id, {terms_hash: d2.hash, signature: sig()}),
    e => e.code === 'payment_not_accepted' && e.extra.rule === 'issuer_consent' && e.extra.by === 'issuer');

  // A refusal of the route that is not a consent role (here the issuer's mandate) is not offered either, with no role words.
  await w.get('/me', I, ALL);
  I.mandate = {...I.mandate, novate_own_debt: false};
  v = await w.get(`/deals/${d2.id}`, D);
  assert.deepEqual([v.movability.why_not, v.next_actions, 'means' in v.movability], ['payment_not_accepted:novate_own_debt', ['decline', 'counter'], false]);

  // The issuer's client declares the role again and its owner allows it: accept is offered, and nothing is said of roles.
  I.mandate = {...I.mandate, novate_own_debt: true};
  v = await w.get(`/deals/${d2.id}`, D);
  assert.deepEqual([v.movability.movable, v.next_actions, 'means' in v.movability], [true, ['accept', 'decline', 'counter'], false]);
  assert.equal((v.warnings ?? []).some(x => /consent role/.test(x)), false);
  assert.equal((await w.pilot.accept(D, d2.id, {terms_hash: d2.hash, signature: sig()})).status, 'agreed');
});
