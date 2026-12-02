import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Client, MemoryStore, ValunError, basis, bytesToHex, utf8, canonical, termsHash,
  buildMandateBody, validateMandateBody, mandateStatements, mandateHash, mandateIdOf,
  parseMandateEnvelope, verifyMandateOffline, verifyCard, avl, sha256Hex, statements} from '../src/index.js';
import * as nv from '../src/novation.js';
import {jsonResponse, testKey} from './helpers.js';

const fixtureText = readFileSync(new URL('../../python/tests/fixtures/mandate-v1.json', import.meta.url), 'utf8');
const fixture = JSON.parse(fixtureText), NOW = Date.parse('2026-12-01T00:00:00.000Z');
const key = label => { const secret = testKey(label); return {secret, pubkey: bytesToHex(basis.publicKey(secret))}; };
const keys = {owner: key('mandate/owner'), agent: key('mandate/agent'), server: key('mandate/server'), creditor: key('mandate/creditor')};
const ids = {owner: 'vp_111111111111', agent: 'vp_222222222222', creditor: 'vp_555555555555'};
const sign = (who, text) => bytesToHex(basis.sign(utf8(text), keys[who].secret, keys[who].pubkey));
const valid = e => verifyMandateOffline(e, {server_pubkey: fixture.signatures.record.server_pubkey, now: NOW});
const copy = value => structuredClone(value);
function envelope(body = buildMandateBody({...fixture.body, owner: {participant_id: ids.owner, pubkey: keys.owner.pubkey},
  agent: {participant_id: ids.agent, pubkey: keys.agent.pubkey}})) {
  const recorded_at = '2026-11-30T01:00:00.000Z', st = mandateStatements(body, {recorded_at});
  return {mandate_id: mandateIdOf(body), body, signatures: {grant: sign('owner', st.grant), ack: sign('agent', st.ack),
    record: {recorded_at, server_pubkey: keys.server.pubkey, signature: sign('server', st.record)}}, revocation: null};
}

test('mandate shared fixture: canonical hash and all three independent signatures', () => {
  assert.equal(mandateHash(fixture.body), fixture.mandate_id.slice(3));
  assert.equal(mandateIdOf(fixture.body), fixture.mandate_id);
  assert.equal(valid(fixture).ok, true);
  assert.equal(valid(fixtureText).status, 'active');
  assert.equal(verifyMandateOffline(fixture, {now: NOW}).ok, false);
  assert.equal(verifyMandateOffline(fixture, {server_pubkey: keys.server.pubkey, now: NOW}).ok, false);
  assert.equal(verifyMandateOffline(fixture, {server_pubkey: fixture.signatures.record.server_pubkey, now: '2026-11-29T00:00:00.000Z'}).status, 'not_yet_valid');
  assert.equal(verifyMandateOffline(fixture, {server_pubkey: fixture.signatures.record.server_pubkey, now: fixture.body.expires_at}).status, 'expired');
});

test('all six mandate statements bind their domain, hash and exact call data', () => {
  const h = mandateHash(fixture.body), args = {recorded_at: '2026-11-30T01:00:00.000Z', revoked_at: '2026-12-02T00:00:00.000Z',
    deal_id: 'vd_aaaaaaaaaaaaaaaa', call_id: 'vmc_bbbbbbbbbbbbbbbb', amount: 123};
  const st = mandateStatements(fixture.body, args);
  for (const [kind, suffix] of Object.entries({grant: '', ack: '', record: `\n${args.recorded_at}`, revoke: `\n${args.revoked_at}`,
    call: `\n${args.deal_id}\n${args.call_id}\n123`, honor: `\n${args.call_id}\n123`})) {
    assert.equal(st[kind], `valun-pilot/mandate-${kind}/1\n${h}${suffix}`);
    const who = kind === 'ack' ? 'agent' : kind === 'record' ? 'server' : kind === 'call' ? 'creditor' : 'owner';
    const signature = sign(who, st[kind]);
    assert.equal(basis.verifyHex(signature, utf8(st[kind]), keys[who].pubkey), true);
    assert.equal(basis.verifyHex(signature, utf8(st[kind] + '\n'), keys[who].pubkey), false);
  }
});

test('changing any signed body leaf, identity, signature or record timestamp fails', () => {
  const paths = [];
  const walk = (value, path = []) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) for (const [k, v] of Object.entries(value)) walk(v, [...path, k]);
    else paths.push(path);
  };
  walk(fixture.body);
  for (const path of paths) {
    const e = copy(fixture); let parent = e.body;
    for (const k of path.slice(0, -1)) parent = parent[k];
    const last = path.at(-1), v = parent[last];
    parent[last] = typeof v === 'number' ? v + 1 : typeof v === 'boolean' ? !v : Array.isArray(v) ? [...v, 'zzz'] : v === null ? 1 : v + 'x';
    assert.equal(valid(e).ok, false, path.join('.'));
  }
  for (const field of ['grant', 'ack']) { const e = copy(fixture); e.signatures[field] = e.signatures.record.signature; assert.equal(valid(e).ok, false); }
  for (const change of [e => { e.mandate_id = 'vm_' + '0'.repeat(64); }, e => { e.signatures.record.recorded_at = '2026-11-30T02:00:00.000Z'; },
    e => { e.signatures.record.server_pubkey = keys.server.pubkey; }, e => { e.signatures.record.signature = e.signatures.grant; }]) {
    const e = copy(fixture); change(e); assert.equal(valid(e).ok, false);
  }
});

test('duplicate keys, unknown fields, omitted nulls and noncanonical values fail closed', () => {
  for (const source of [fixtureText.replace('"mandate_id":', '"mandate_id":"vm_bad","mandate_id":'),
    fixtureText.replace('"unit": "nanoERG"', '"unit":"nanoERG","un\\u0069t":"nanoERG"'),
    fixtureText.replace('"per_deal": 1000000', '"per_deal":1,"per_deal":1000000')]) {
    assert.throws(() => parseMandateEnvelope(source), /duplicate/); assert.equal(valid(source).ok, false);
  }
  const changes = [e => { e.extra = 1; }, e => { e.body.caps.extra = null; }, e => { delete e.body.caps.lifetime; },
    e => { e.body.scope.categories = ['research', 'research']; }, e => { e.body.scope.categories = ['summaries', 'research']; },
    e => { e.body.scope.categories = ['Upper']; }, e => { e.body.caps.per_deal = true; }, e => { e.body.caps.per_deal = 1.5; },
    e => { e.body.caps.outstanding = Number.MAX_SAFE_INTEGER + 1; }, e => { e.body.valid_from = '2026-11-30T00:00:00Z'; },
    e => { e.body.valid_from = '2026-02-30T00:00:00.000Z'; }, e => { e.body.caps.per_period = null; },
    e => { e.body.owner = copy(e.body.agent); }, e => { e.body.backing.owner_cover.expires_at = e.body.valid_from; }];
  for (const change of changes) { const e = copy(fixture); change(e); assert.throws(() => parseMandateEnvelope(e)); assert.equal(valid(e).ok, false); }
});

test('builder supplies nulls, policy defaults, and canonical sorted sets', () => {
  const b = buildMandateBody({...fixture.body, caps: undefined, scope: undefined, backing: undefined,
    per_deal: 10, outstanding: 20, categories: ['z', 'a', 'z'], counterparties: [ids.creditor, ids.owner, ids.creditor],
    cap_total: 30, cover_expires_at: fixture.body.backing.owner_cover.expires_at});
  assert.deepEqual(b.caps, {per_deal: 10, outstanding: 20, per_period: null, period_seconds: null, lifetime: null});
  assert.deepEqual(b.scope.categories, ['a', 'z']); assert.deepEqual(b.scope.counterparties, [ids.owner, ids.creditor]);
  assert.equal(b.scope.only_own_proposals, true); assert.equal(b.scope.max_offer_ttl_seconds, 7200);
  assert.equal(b.backing.owner_cover.call_after_hours, 24); assert.equal(b.backing.owner_cover.honor_within_hours, 72);
  assert.deepEqual(validateMandateBody(b), b);
});

test('owner revocation verifies and always removes present spending authority', () => {
  const e = envelope(), revoked_at = '2026-12-01T00:00:00.000Z';
  e.revocation = {revoked_at, signature: sign('owner', mandateStatements(e.body, {revoked_at}).revoke)};
  const opts = {server_pubkey: keys.server.pubkey, now: NOW};
  const report = verifyMandateOffline(e, opts); assert.equal(report.ok, true); assert.equal(report.status, 'revoked'); assert.equal(report.in_force, false);
  e.revocation.revoked_at = '2026-12-02T00:00:00.000Z'; assert.equal(verifyMandateOffline(e, opts).ok, false);
});

function world({bound = true, retry = false, templateOnly = false, templateCall = false} = {}) {
  const w = {mandate: envelope(), calls: [], requests: [], swapKey: false, corruptRecord: false, corruptRevoke: false,
    noteTotal: 0, note: null, honorAttempts: 0, signed: null, templatePatch: {}};
  const view = () => ({mandate: copy(w.mandate), status: 'active', room: {outstanding: 0, room_left: 2000000}, ...((templateOnly || templateCall) ? {} : {calls: copy(w.calls)})});
  w.client = who => new Client({store: new MemoryStore({state: {server: 'https://valun.invalid', participant_id: ids[who],
    pubkey: keys[who].pubkey, network: fixture.body.network}, secret: bytesToHex(keys[who].secret), token: `token-${who}`}),
  now: () => NOW, randomBytes: n => new Uint8Array(n).fill(7), fetch: async (url, init = {}) => {
    const u = new URL(url), path = u.pathname.replace('/pilot/v1', ''), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : null;
    w.requests.push({path, method, body, query: u.search});
    if (path === '/info') return jsonResponse(200, {network: fixture.body.network, protocol: 'valun-deal/1', unit: 'nanoERG',
      tracker_nft_id: fixture.body.tracker_nft_id, denomination: 'erg', mandate_record_pubkey: w.swapKey ? keys.creditor.pubkey : keys.server.pubkey,
      features: bound ? ['bound_notes/1'] : [], novation: {...nv.CONTRACT}});
    if (path === '/me') return jsonResponse(200, {signed_mandate: who === 'agent' ? w.mandate : null});
    if (path.startsWith('/participants/')) {
      const name = Object.keys(ids).find(k => ids[k] === path.slice('/participants/'.length));
      return jsonResponse(200, {id: ids[name], pubkey: keys[name].pubkey, status: 'active'});
    }
    if (path === '/mandates' && method === 'POST') {
      const recorded_at = '2026-12-01T00:00:00.000Z';
      w.mandate = {...body, signatures: {...body.signatures, record: {recorded_at, server_pubkey: keys.server.pubkey,
        signature: sign('server', mandateStatements(body.body, {recorded_at}).record)}}, revocation: null};
      const r = view(); if (w.corruptRecord) r.mandate.signatures.record.signature = r.mandate.signatures.grant;
      return jsonResponse(201, r);
    }
    if (path === '/mandates/' + w.mandate.mandate_id) return jsonResponse(200, view());
    if (path.endsWith('/revoke')) {
      w.mandate.revocation = body; const r = view(); if (w.corruptRevoke) r.mandate.revocation = null; return jsonResponse(200, r);
    }
    if (path.endsWith('/calls') && method === 'POST') {
      assert.equal(basis.verifyHex(body.signature, utf8(mandateStatements(w.mandate.body, body).call), keys[who].pubkey), true);
      w.calls.push({...body, state: 'open', creditor: {id: ids[who], pubkey: keys[who].pubkey}}); return jsonResponse(201, view());
    }
    if (path.endsWith('/note-template')) {
      const c = w.calls.find(c => path.includes(c.call_id)), isBound = u.searchParams.get('bound') === '1';
      return jsonResponse(200, {issuer_pubkey: keys.owner.pubkey, recipient_pubkey: keys.creditor.pubkey, amount: c.amount,
        tracker_nft_id: fixture.body.tracker_nft_id, denomination: 'erg', prior_total: w.noteTotal, total: w.noteTotal + c.amount,
        timestamp: isBound ? NOW - 3 : NOW, prior_timestamp: w.note?.timestamp ?? 0, prior_note: w.note,
        ...(templateCall ? {call: copy(c)} : {}), ...w.templatePatch});
    }
    if (path.endsWith('/honor')) {
      w.honorAttempts++;
      if (retry && w.honorAttempts === 1) return jsonResponse(409, {error: 'bound_note_required', message: 'bound required'});
      const c = w.calls.find(c => path.includes(c.call_id)), note = body.credit_note;
      assert.equal(basis.verifyHex(body.signature, utf8(mandateStatements(w.mandate.body, {call_id: c.call_id, amount: c.amount}).honor), keys.owner.pubkey), true);
      assert.equal(basis.verifyHex(note.signature, nv.message(keys.owner.pubkey, keys.creditor.pubkey, note.total, note.timestamp,
        fixture.body.tracker_nft_id, 'erg'), keys.owner.pubkey), true);
      if (note.prior_signature) assert.equal(basis.verifyHex(note.prior_signature, nv.priorMessage(keys.owner.pubkey, keys.creditor.pubkey,
        note.prior_total, note.prior_timestamp, note.timestamp, fixture.body.tracker_nft_id, 'erg'), keys.owner.pubkey), true);
      w.noteTotal = note.total; w.note = {total: note.total, timestamp: note.timestamp, signature: note.signature}; c.state = 'honored';
      return jsonResponse(200, view());
    }
    if (method === 'GET' && path.startsWith('/deals/')) return jsonResponse(200, w.deal);
    if (path.endsWith('/counter')) { w.signed = body; return jsonResponse(200, {current: {terms: body.terms, terms_hash: body.terms_hash}}); }
    if (path === '/deals') { w.signed = body; return jsonResponse(201, {current: {terms: body.terms, terms_hash: body.terms_hash}}); }
    return jsonResponse(404, {error: 'not_found', message: path});
  }});
  return w;
}

test('HTTP: create from local owner or prepared grant; verify record and persist the first recording key', async () => {
  const w = world(), owner = w.client('owner'), agent = w.client('agent');
  const r = await agent.createMandate(owner, {per_deal: 10, outstanding: 20, cover_cap: 20});
  assert.equal(r.mandate.body.agent.pubkey, keys.agent.pubkey);
  assert.equal(agent.state.mandate_record_pubkey, keys.server.pubkey);
  const fetched = await agent.getMandate(r.mandate.mandate_id); assert.deepEqual(fetched.mandate, r.mandate);
  assert.equal(Object.hasOwn(fetched, 'checked_by_your_client'), false);
  const grant = await owner.prepareMandate({agent: {id: ids.agent, pubkey: keys.agent.pubkey}, per_deal: 10, outstanding: 20});
  assert.equal((await agent.createMandate(JSON.stringify(grant))).mandate.signatures.grant, grant.signatures.grant);
  w.swapKey = true; await assert.rejects(agent.info(), e => e instanceof ValunError && e.code === 'mandate_record_key_changed');
  assert.equal(agent.state.mandate_record_pubkey, keys.server.pubkey);
});

test('HTTP: reject corrupt record, wrong owner/agent and missing returned revocation', async () => {
  const w = world(), owner = w.client('owner'), agent = w.client('agent'); w.corruptRecord = true;
  await assert.rejects(agent.createMandate(owner, {per_deal: 10, outstanding: 20}), e => e.code === 'invalid_mandate');
  assert.throws(() => agent.signMandateGrant(w.mandate.body), e => e.code === 'wrong_key');
  assert.throws(() => owner.signMandateAck(w.mandate.body), e => e.code === 'wrong_key');
  w.corruptRecord = false; w.corruptRevoke = true;
  await assert.rejects(owner.revokeMandate(w.mandate.mandate_id), e => e.code === 'invalid_mandate');
  w.corruptRevoke = false; assert.equal((await owner.revokeMandate(w.mandate.mandate_id)).mandate.revocation.revoked_at, new Date(NOW).toISOString());
});

test('HTTP: payer proposal attaches signed reference and clamps only the unspecified TTL', async () => {
  const w = world(), agent = w.client('agent'), args = {counterpartyId: ids.creditor, role: 'payer', title: 'Research', description: 'Work', deliverable: 'Summary', price: 10, category: 'research'};
  await agent.propose(args);
  assert.deepEqual(w.signed.terms.mandate, {mandate_id: w.mandate.mandate_id, category: 'research'});
  assert.equal(Date.parse(w.signed.terms.offer_expires_at) - NOW, 7200000);
  await agent.propose({...args, offerTtlHours: 1}); assert.equal(Date.parse(w.signed.terms.offer_expires_at) - NOW, 3600000);
  await assert.rejects(agent.propose({...args, offerTtlHours: 3}), e => e.code === 'mandate_scope');
  const t = copy(w.signed.terms); delete t.mandate; const before = termsHash(t);
  assert.equal(termsHash(JSON.parse(canonical(t))), before);
  await assert.rejects(agent.propose({...args, category: 'UPPER'}), e => e.code === 'bad_arguments');
});

test('HTTP: creditor call and owner bound-note honor validate each signature and approval snapshot', async () => {
  const w = world(), owner = w.client('owner'), creditor = w.client('creditor'), id = w.mandate.mandate_id;
  await creditor.callMandateCover(id, 'vd_aaaaaaaaaaaaaaaa', 100);
  const cid = w.calls[0].call_id;
  await assert.rejects(owner.honorMandateCover(id, cid, {expectedAmount: 99}), e => e.code === 'stale_call');
  await assert.rejects(owner.honorMandateCover(id, cid, {expectedRecipientPubkey: keys.agent.pubkey}), e => e.code === 'stale_call');
  assert.equal(w.honorAttempts, 0);
  await owner.honorMandateCover(id, cid, {expectedAmount: 100, expectedRecipientPubkey: keys.creditor.pubkey});
  assert.equal(w.calls[0].state, 'honored'); assert.equal(w.noteTotal, 100);
  await assert.rejects(owner.honorMandateCover(id, cid), e => e.code === 'wrong_state');
});

test('HTTP: honor retries a bound_note_required refusal with a bound template', async () => {
  const w = world({bound: false, retry: true}), id = w.mandate.mandate_id;
  await w.client('creditor').callMandateCover(id, 'vd_aaaaaaaaaaaaaaaa', 100);
  await w.client('owner').honorMandateCover(id, w.calls[0].call_id);
  assert.equal(w.honorAttempts, 2); assert.equal(w.noteTotal, 100);
  assert.ok(w.requests.some(r => r.path.endsWith('/note-template') && r.query === '?bound=1'));
});

test('card verification refuses a signed mandate under an untrusted recording key', () => {
  const e = envelope();
  // Wave 33 parity sweep: the JavaScript verifier checks in the Python reference's order, so a packet with no card
  // version or mandate is invalid_card before its signed mandate is read (it was invalid_mandate here, invalid_card there).
  const r = verifyCard({signed_mandate: e, agent: {id: ids.agent}, network: e.body.network}, {mandate_record_pubkey: keys.creditor.pubkey, now: NOW});
  assert.equal(r.valid, false); assert.equal(r.code, 'invalid_card');
});


test('HTTP: template-only and template.call contracts both honor the exact approved note', async () => {
  for (const options of [{templateOnly: true}, {templateCall: true}]) {
    const w = world(options), id = w.mandate.mandate_id, owner = w.client('owner');
    await w.client('creditor').callMandateCover(id, 'vd_aaaaaaaaaaaaaaaa', 100);
    await owner.honorMandateCover(id, w.calls[0].call_id, {expectedAmount: 100, expectedRecipientPubkey: keys.creditor.pubkey});
    assert.equal(w.noteTotal, 100);
    assert.equal(owner.state.mandate_honors[id][w.calls[0].call_id].state, 'pending'); // absent result evidence remains pending
  }
});

test('HTTP: no note signed for malformed templates, call signatures, excessive cover or revoked grant', async () => {
  for (const patch of [{mandate_id: 'vm_' + '0'.repeat(64)}, {call_id: 'vmc_' + '0'.repeat(16)},
    {recipient_pubkey: keys.agent.pubkey}, {issuer_pubkey: keys.agent.pubkey}, {amount: 101}, {total: 101},
    {tracker_nft_id: '0'.repeat(64)}, {denomination: 'token:' + '0'.repeat(64)}, {timestamp: NOW + 999997},
    {prior_total: 1, total: 101}]) {
    const w = world(), id = w.mandate.mandate_id;
    await w.client('creditor').callMandateCover(id, 'vd_aaaaaaaaaaaaaaaa', 100); w.templatePatch = patch;
    await assert.rejects(w.client('owner').honorMandateCover(id, w.calls[0].call_id));
    assert.equal(w.honorAttempts, 0, JSON.stringify(patch));
  }
  const w = world(), owner = w.client('owner'), creditor = w.client('creditor'), id = w.mandate.mandate_id;
  await assert.rejects(creditor.callMandateCover(id, 'vd_aaaaaaaaaaaaaaaa', 2000001), e => e.code === 'bad_arguments');
  assert.equal(w.calls.length, 0);
  await creditor.callMandateCover(id, 'vd_aaaaaaaaaaaaaaaa', 100);
  w.calls[0].signature = w.mandate.signatures.grant;
  await assert.rejects(owner.honorMandateCover(id, w.calls[0].call_id), e => e.code === 'bad_signature');
  assert.equal(w.honorAttempts, 0);
  const revoked = copy(w.mandate), revoked_at = new Date(NOW).toISOString();
  revoked.revocation = {revoked_at, signature: sign('owner', mandateStatements(revoked.body, {revoked_at}).revoke)};
  const posts = w.requests.filter(r => r.method === 'POST').length;
  await assert.rejects(w.client('agent').recordMandate(revoked), e => e.code === 'invalid_mandate');
  assert.equal(w.requests.filter(r => r.method === 'POST').length, posts);
  const foreign = copy(w.mandate.body); foreign.network = 'foreign';
  assert.throws(() => owner.signMandateGrant(foreign), e => e.code === 'wrong_network');
});

test('HTTP: local honored history defeats a server replaying a call as open', async () => {
  const w = world(), id = w.mandate.mandate_id, owner = w.client('owner');
  await w.client('creditor').callMandateCover(id, 'vd_aaaaaaaaaaaaaaaa', 100);
  const cid = w.calls[0].call_id;
  await owner.honorMandateCover(id, cid); w.calls[0].state = 'open';
  await assert.rejects(owner.honorMandateCover(id, cid), e => e.code === 'honor_pending');
  assert.equal(w.honorAttempts, 1); assert.equal(owner.state.mandate_honors[id][cid].state, 'honored');
});

test('card binds a verified mandate to agent, key, network, unit and tracker', () => {
  const e = envelope(), tree = avl.buildTree([]);
  const c = {card: 1, network: e.body.network, unit: e.body.unit, agent: {id: ids.agent, pubkey: keys.agent.pubkey},
    mandate: {}, signed_mandate: e, anchor_proof: {protocol: 'valun-card-proof/1', construction: 'basis-avl/1',
      proof_protocol: avl.PROOF_PROTOCOL, tracker_nft_id: e.body.tracker_nft_id, denomination: 'erg', tree_digest: tree.digest,
      r5_hex: avl.r5Hex(tree.digest), agent_pubkeys: [keys.agent.pubkey], edges: []}};
  c.card_hash = sha256Hex(canonical({card: 1, network: c.network, agent: ids.agent, mandate: c.mandate}));
  const opts = {mandate_record_pubkey: keys.server.pubkey, now: NOW}, r = verifyCard(c, opts);
  assert.equal(r.valid, true); assert.equal(r.signed_mandate.ok, true); assert.equal(r.does_not_prove.includes('mandate authenticity'), false);
  for (const mutate of [x => { x.agent.id = ids.owner; }, x => { x.agent.pubkey = keys.owner.pubkey; },
    x => { x.unit = 'other'; }, x => { x.network = 'other'; }, x => { x.anchor_proof.tracker_nft_id = '0'.repeat(64); }]) {
    const changed = copy(c); mutate(changed); assert.equal(verifyCard(changed, opts).valid, false);
  }
});


test('HTTP: verify and counter a signed mandate offer while preserving its reference and category', async () => {
  const w = world(), agent = w.client('agent'), args = {counterpartyId: ids.creditor, role: 'payer', title: 'Research',
    description: 'Work', deliverable: 'Summary', price: 10, category: 'research'};
  const t = await agent.buildTerms(args); t.proposer = ids.creditor;
  const h = termsHash(t);
  w.deal = {id: t.deal_id, state: 'offered', current: {terms: t, terms_hash: h, by: ids.creditor, signature: sign('creditor', statements.propose(h))}};
  assert.equal((await agent.verifyOffer(w.deal)).terms_hash, h);
  await agent.counter(t.deal_id, {price: 11});
  assert.deepEqual(w.signed.terms.mandate, t.mandate);
  assert.equal(w.signed.terms.version, 2); assert.equal(w.signed.terms.prior_terms_hash, h);
  assert.ok(Date.parse(w.signed.terms.offer_expires_at) - NOW <= 7200000);
  await assert.rejects(agent.propose({...args, price: 1000001}), e => e.code === 'mandate_cap');
  await assert.rejects(agent.propose({...args, category: 'other'}), e => e.code === 'mandate_scope');
  const malformed = copy(w.deal); malformed.current.terms.mandate.extra = 1;
  await assert.rejects(agent.verifyOffer(malformed), e => e.code === 'bad_terms');
});


test('HTTP: public mandate reads need no enrollment and verify using the advertised recording key', async () => {
  const e = envelope(), body = {mandate: e, status: 'active', room: {room_left: 2000000}, acts_for: e.body.owner};
  let advertisedKey = keys.server.pubkey, result = body;
  const requests = [];
  const makeClient = () => new Client({server: 'https://valun.invalid', now: () => NOW, fetch: async (url, init = {}) => {
    requests.push({path: new URL(url).pathname, headers: init.headers});
    assert.equal(new Headers(init.headers).has('Authorization'), false);
    if (new URL(url).pathname.endsWith('/info')) return jsonResponse(200, {network: e.body.network, unit: e.body.unit,
      tracker_nft_id: e.body.tracker_nft_id, denomination: 'erg', ...(advertisedKey ? {mandate_record_pubkey: advertisedKey} : {})});
    return jsonResponse(200, result);
  }});
  const publicClient = makeClient();
  assert.equal(publicClient.participantId, null); assert.equal(publicClient.connected, false);
  assert.deepEqual(await publicClient.getMandate(e.mandate_id), body);
  assert.equal(publicClient.state.mandate_record_pubkey, keys.server.pubkey);
  assert.equal(requests[0].path, '/pilot/v1/info');
  result = copy(body); result.mandate.signatures.ack = e.signatures.grant;
  await assert.rejects(publicClient.getMandate(e.mandate_id), err => err.code === 'invalid_mandate');
  result = body; advertisedKey = keys.creditor.pubkey;
  await assert.rejects(publicClient.getMandate(e.mandate_id), err => err.code === 'mandate_record_key_changed');
  advertisedKey = null;
  const unknownKeyClient = makeClient();
  assert.deepEqual(await unknownKeyClient.getMandate(e.mandate_id), body);
  assert.equal(unknownKeyClient.state.mandate_record_pubkey, undefined);
});
