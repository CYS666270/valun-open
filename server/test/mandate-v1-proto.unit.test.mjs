// valun-mandate/1, the prototype (lib/pilot/mandates.mjs, fix inbox #54), at the unit level, with no tracker and no
// signer binary. Every signature is a real Basis Schnorr signature by made-up keys (test/fixtures/verify-world.mjs:
// points by OpenSSL, the signing rule of clients/python/valun_basis.py), checked by public/verify.js's Schnorr code; one
// vector is basis_core's own (valun_signer keygen and sign), so that the offline check is held to it.
//   - the format: the six statements byte for byte, apart from every statement the server signs already; the body's
//     canonical form and its id (vm_ + the whole sha256); what the validator refuses;
//   - offline: a recorded envelope verifies from public keys alone, and from its JSON text; a change to any field of the
//     body fails on the id and on every signature; each signature only for its own statement and key; the record only
//     by the pinned key; a revocation by the granting key; basis_core's vector;
//   - the book: what record refuses, and a newer mandate replacing an older one; caps.per_deal, caps.lifetime and
//     caps.outstanding (naming the offers that hold the room); caps.per_period's refusal, its retry_after_ms and its
//     reset; an injected offer inside every cap refused by scope.categories and by scope.only_own_proposals, with
//     controls; an unanswered offer holding room until its short expiry, exactly; revocation; the owner cover across
//     three creditors at once (never bound or called above cap_total, decided in arrival order, all-or-nothing with
//     min_cover, a repaid creditor's part back, an honored part never back); #19 per debt; a seeded random walk that
//     checks every invariant after every step, and that check() gives the answer propose() gets.
// The book wired into the server (Pilot, the routes, the card): test/mandate-v1.integration.test.mjs.
// Run: node --test test/mandate-v1-proto.unit.test.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {PilotError, canonical, sha256, statements, circulationStatements, guaranteeStatements} from '../lib/pilot/core.mjs';
import {MandateBook, MANDATE_PROTOCOL, MANDATE_RULES, mandateStatements as S, mandateBodyProblem, validateMandateBody, buildMandateBody, mandateHash, mandateIdOf,
  envelopeFor, parseMandateEnvelope, verifyMandateOffline, verifyStatementOffline, isCanonicalTime} from '../lib/pilot/mandates.mjs';
import * as M from '../lib/pilot/mandates.mjs';
import {schnorrVerify} from '../public/verify.js';
import {testKey, signMessage} from './fixtures/verify-world.mjs';

const NFT = 'ab'.repeat(32), NETWORK = 'valun-testnet-1', UNIT = 'nanoERG';
const T0 = Date.parse('2026-11-30T12:00:00.000Z'), HOUR = 3600e3, DAY = 864e5, M1 = 1_000_000;
const iso = t => new Date(t).toISOString();
const total = xs => xs.reduce((a, x) => a + x, 0);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sign = (key, statement) => signMessage(Buffer.from(statement, 'utf8'), key);
const pidOf = name => `vp_${crypto.createHash('sha256').update(`mandate-proto/${name}`).digest('hex').slice(0, 12)}`;
const failed = r => r.checks.filter(c => !c.ok).map(c => c.check);
// A seeded generator (mulberry32), so a random walk is the same walk every run.
const seeded = seed => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

async function refused(promise, code, rule) {
  let err = null;
  try { await promise; } catch (e) { err = e; }
  assert.ok(err, `expected ${code}${rule ? ` (${rule})` : ''}, but the step went through`);
  assert.ok(err instanceof PilotError, `expected a refusal (PilotError), not a fault: ${err?.stack}`);
  assert.equal(err.code, code, err.message);
  if (rule !== undefined) assert.equal(err.extra?.rule, rule, err.message);
  return err;
}

// A world: a book on the testnet's network, a clock, and people with made-up keys (an owner, its agent, and whoever a
// test adds: person(name)). body(over) is the default mandate (1,000,000 per deal, 3,000,000 outstanding, research and
// summaries, the shield's rule on, offers open at most 2 hours, valid from an hour ago for 30 days) with the sections
// of `over` laid over it; grant(over) records it, signed by the owner and acknowledged by the agent; offer() is a deal
// the agent pays under the last mandate granted; call() and honor() sign as the creditor and the owner.
function world({start = T0, externalExposure = null, otherClaims = null} = {}) {
  const clock = {t: start}, people = new Map(), server = testKey('mandate-proto/server');
  const person = name => { const k = testKey(`mandate-proto/${name}`), p = {id: pidOf(name), name, ...k}; people.set(p.id, p); return p; };
  const owner = person('owner'), agent = person('agent');
  const book = new MandateBook({network: NETWORK, trackerNftId: NFT, unit: UNIT, now: () => clock.t, keyOf: id => people.get(id)?.pubkey ?? null,
    serverKey: {pubkey: server.pubkey, sign: async hex => signMessage(Buffer.from(hex, 'hex'), server)}, externalExposure, otherClaims});
  let seq = 0;
  const next = (prefix, n) => `${prefix}${(++seq).toString(16).padStart(n, '0')}`;
  const w = {clock, book, server, owner, agent, person, people, last: null, pin: {serverPubkey: server.pubkey},
    body: (over = {}) => buildMandateBody({network: NETWORK, tracker_nft_id: NFT, unit: UNIT,
      owner: {participant_id: owner.id, pubkey: owner.pubkey}, agent: {participant_id: agent.id, pubkey: agent.pubkey},
      caps: {per_deal: M1, outstanding: 3 * M1, ...over.caps}, scope: {categories: ['research', 'summaries'], ...over.scope}, backing: over.backing ?? null,
      valid_from: over.valid_from ?? iso(clock.t - HOUR), expires_at: over.expires_at ?? iso(clock.t + 30 * DAY), nonce: over.nonce}),
    signed: (body, {grantKey = owner, ackKey = agent} = {}) => {
      const h = mandateHash(body);
      return envelopeFor(body, {grant: sign(grantKey, S.grant(h)), ack: sign(ackKey, S.ack(h))});
    },
    grant: async (over = {}) => { w.last = await book.record(w.signed(w.body(over))); return w.last; },
    offer: ({mandate = w.last, payee, proposer = agent, price, category = 'research', ttl = HOUR, deliverIn = DAY, min_cover} = {}) => ({
      deal_id: next('vd_', 16), mandate_id: mandate.mandate_id, payer: agent.id, payee: payee.id, payee_pubkey: payee.pubkey, proposer: proposer.id, price, category,
      offer_expires_at: iso(clock.t + ttl), deliver_by: iso(clock.t + Math.max(ttl, deliverIn)), ...(min_cover === undefined ? {} : {min_cover})}),
    // The agent's offer to `payee`, accepted by it: an agreed deal (with its binding, when the mandate has a cover).
    hire: async (payee, price, more = {}) => {
      const o = w.offer({payee, price, ...more});
      await book.propose(o);
      return book.accept(o.deal_id, {by: payee.id, ...(more.min_cover === undefined ? {} : {min_cover: more.min_cover})});
    },
    call: (deal, creditor, amount, {key = creditor} = {}) => {
      const callId = next('vmc_', 16);
      return book.call(deal.deal_id, {by: creditor.id, call_id: callId, amount, signature: sign(key, S.call(deal.mandate_id.slice(3), deal.deal_id, callId, amount))});
    },
    honor: (call, {by = owner, key = owner} = {}) => book.honor(call.call_id, {by: by.id, signature: sign(key, S.honor(call.mandate_id.slice(3), call.call_id, call.amount))}),
    revoke: (env, {key = owner, at = clock.t} = {}) => book.revoke(env.mandate_id, {revoked_at: iso(at), signature: sign(key, S.revoke(env.mandate_id.slice(3), iso(at)))}),
  };
  return w;
}
const cover = (capTotal, {expires_at = iso(T0 + 60 * DAY), ...rest} = {}) => ({owner_cover: {cap_total: capTotal, expires_at, ...rest}});

// ================================================================================================= the format
test('the six statements, byte for byte, and none shares a first line with a statement the server signs already', () => {
  const h = 'cd'.repeat(32), at = '2026-11-30T12:00:00.000Z', deal = 'vd_0123456789abcdef', call = 'vmc_0123456789abcdef';
  assert.equal(S.grant(h), `valun-pilot/mandate-grant/1\n${h}`);
  assert.equal(S.ack(h), `valun-pilot/mandate-ack/1\n${h}`);
  assert.equal(S.record(h, at), `valun-pilot/mandate-record/1\n${h}\n${at}`);
  assert.equal(S.revoke(h, at), `valun-pilot/mandate-revoke/1\n${h}\n${at}`);
  assert.equal(S.call(h, deal, call, 250000), `valun-pilot/mandate-call/1\n${h}\n${deal}\n${call}\n250000`);
  assert.equal(S.honor(h, call, 250000), `valun-pilot/mandate-honor/1\n${h}\n${call}\n250000`);
  const ours = [S.grant(h), S.ack(h), S.record(h, at), S.revoke(h, at), S.call(h, deal, call, 1), S.honor(h, call, 1)].map(s => s.split('\n')[0]);
  assert.equal(new Set(ours).size, 6, 'six kinds, six first lines');
  const theirs = [...Object.values(statements), ...Object.values(circulationStatements), ...Object.values(guaranteeStatements)]
    .map(f => f(...Array.from({length: f.length}, () => 'x')).split('\n')[0]);
  assert.ok(theirs.length >= 15, `the server's statements found: ${theirs.length}`);
  for (const first of ours) assert.ok(!theirs.includes(first), `${first} is a new kind of statement`);
  assert.equal(MANDATE_PROTOCOL, 'valun-mandate/1');
});

test('a body is canonical JSON, and its id is vm_ + the whole sha256 of it', () => {
  const w = world(), b = w.body({scope: {categories: ['summaries', 'research', 'research']}});
  assert.deepEqual(b.scope.categories, ['research', 'summaries'], 'the builder sorts a list, each item once');
  assert.equal(mandateBodyProblem(b), null);
  const id = mandateIdOf(b);
  assert.match(id, /^vm_[0-9a-f]{64}$/);
  assert.equal(id, `vm_${sha256(canonical(b))}`);
  assert.equal(mandateHash(b), id.slice(3));
  assert.equal(mandateIdOf(Object.fromEntries(Object.entries(b).reverse())), id, 'the order of the keys changes nothing');
  assert.equal(mandateIdOf(JSON.parse(JSON.stringify(b, null, 2))), id, 'nor does the JSON text it travelled in');
  assert.ok(canonical(b).startsWith('{"agent":{"participant_id":"vp_'), 'keys sorted, no spaces');
  assert.notEqual(mandateIdOf(w.body()), mandateIdOf(w.body()), 'two grants of the same authority are two mandates (the nonce)');
  assert.deepEqual(MANDATE_RULES.slice(0, 4), ['revoked', 'superseded', 'valid_from', 'expires_at']);
});

test('the validator refuses every body that is not in its canonical form', () => {
  const w = world(), base = w.body({backing: cover(2 * M1)}), at = t => iso(t);
  const cases = [
    ['an unknown field', b => { b.extra = 1; }, /unknown mandate field "extra"/],
    ['a missing field', b => { delete b.backing; }, /must have backing \(null where it has no value\)/],
    ['another protocol', b => { b.protocol = 'valun-mandate/2'; }, /protocol must be valun-mandate\/1/],
    ['the agent as its own owner', b => { b.owner.participant_id = b.agent.participant_id; }, /two participants/],
    ['the agent\'s key as the owner\'s', b => { b.owner.pubkey = b.agent.pubkey; }, /two keys/],
    ['a key not in its form', b => { b.agent.pubkey = b.agent.pubkey.toUpperCase(); }, /agent\.pubkey must be a compressed secp256k1 public key/],
    ['a party with more than its two fields', b => { b.agent.handle = 'agent'; }, /agent must be \{participant_id, pubkey\}/],
    ['per_deal above outstanding', b => { b.caps.per_deal = b.caps.outstanding + 1; }, /per_deal must not be above caps\.outstanding/],
    ['a fractional amount', b => { b.caps.outstanding = 1.5; }, /caps\.outstanding must be a whole number/],
    ['an amount past 2^53 - 1', b => { b.caps.outstanding = 2 ** 53; }, /caps\.outstanding must be a whole number/],
    ['per_period without period_seconds', b => { b.caps.per_period = 5 * M1; }, /set together/],
    ['a period under an hour', b => { b.caps.per_period = 5 * M1; b.caps.period_seconds = 60; }, /period_seconds must be a whole number of seconds from 3600/],
    ['per_deal above per_period', b => { b.caps.per_period = M1 - 1; b.caps.period_seconds = 86400; }, /per_deal must not be above caps\.per_period/],
    ['per_deal above lifetime', b => { b.caps.lifetime = M1 - 1; }, /per_deal must not be above caps\.lifetime/],
    ['categories out of order', b => { b.scope.categories = ['summaries', 'research']; }, /sorted, each once/],
    ['a category twice', b => { b.scope.categories = ['research', 'research']; }, /sorted, each once/],
    ['an empty list', b => { b.scope.categories = []; }, /'any' or a list of 1 to 20/],
    ['a category not in its form', b => { b.scope.categories = ['Research']; }, /'any' or a list of 1 to 20 categories/],
    ['the agent as its own counterparty', b => { b.scope.counterparties = [b.agent.participant_id]; }, /must not name the agent itself/],
    ['only_own_proposals not a boolean', b => { b.scope.only_own_proposals = 'yes'; }, /true or false/],
    ['an offer open over 7 days', b => { b.scope.max_offer_ttl_seconds = 7 * 86400 + 1; }, /max_offer_ttl_seconds must be a whole number of seconds from 60/],
    ['a time not in its exact form', b => { b.expires_at = b.expires_at.replace('.000Z', 'Z'); }, /expires_at must be a time in UTC in its exact ISO 8601 form/],
    ['a day that does not exist', b => { b.valid_from = '2026-02-30T00:00:00.000Z'; }, /valid_from must be a time in UTC/],
    ['an end before its start', b => { b.expires_at = b.valid_from; }, /expires_at must be after valid_from/],
    ['valid over 366 days', b => { b.expires_at = at(Date.parse(b.valid_from) + 367 * DAY); b.backing = null; }, /valid at most 366 days/],
    ['a cover that ends before the mandate', b => { b.backing.owner_cover.expires_at = at(Date.parse(b.expires_at) - 1); }, /must not be before the mandate's expires_at/],
    ['a cover 121 days past the mandate', b => { b.backing.owner_cover.expires_at = at(Date.parse(b.expires_at) + 121 * DAY); }, /at most 120 days after/],
    ['a cover honored over 168 hours', b => { b.backing.owner_cover.honor_within_hours = 169; }, /honor_within_hours must be a whole number from 1 to 168/],
    ['a cover with no cap', b => { b.backing.owner_cover.cap_total = 0; }, /cap_total must be a whole number from 1/],
    ['backing that is not a cover', b => { b.backing = {co_backers: []}; }, /backing must be null, \{owner_cover: null\} or \{owner_cover\}/],
    ['a nonce not in its form', b => { b.nonce = 'xyz'; }, /nonce must be 32 lowercase hex/],
  ];
  for (const [what, change, re] of cases) {
    const b = structuredClone(base);
    change(b);
    assert.match(mandateBodyProblem(b) ?? 'no problem found', re, what);
    assert.throws(() => validateMandateBody(b), e => e instanceof PilotError && e.code === 'invalid_field', what);
  }
  assert.equal(mandateBodyProblem(base), null);
  assert.equal(isCanonicalTime('2026-02-30T00:00:00.000Z'), false, 'Date.parse reads it as March 2; the form does not come back');
  assert.equal(mandateBodyProblem({...base, caps: {...base.caps, outstanding: 5 * M1}}, {maxAmount: 4 * M1}), 'caps.outstanding must be a whole number from 1 to 4000000');
});

test('W35-MUSE-02: backing {owner_cover: null} (valun prepare_mandate without --cover-cap) is no cover, recorded on its exact signed bytes', async () => {
  const w = world(), body = w.body();
  body.backing = {owner_cover: null};
  assert.equal(mandateBodyProblem(body), null, '{owner_cover: null} is accepted as no owner cover');
  assert.equal(validateMandateBody(body), body);
  const asNull = {...body, backing: null};
  assert.notEqual(mandateIdOf(body), mandateIdOf(asNull), 'the id commits to the bytes signed, never rewritten to backing: null');
  assert.equal(mandateIdOf(body), `vm_${sha256(canonical(body))}`);
  assert.match(canonical(body), /"backing":\{"owner_cover":null\}/);
  const env = await w.book.record(w.signed(body));
  assert.equal(env.mandate_id, mandateIdOf(body));
  assert.deepEqual(env.body.backing, {owner_cover: null}, 'the recorded body is the body signed');
  assert.equal(verifyMandateOffline(env, w.pin).ok, true, 'the grant, ack and record verify over that exact body');
  assert.equal(verifyMandateOffline(JSON.parse(JSON.stringify(env)), w.pin).ok, true, 'and from its JSON text');
  w.last = env;
  assert.equal((await w.book.room(env.mandate_id)).cover, null, 'no cover in its room');
  const payee = w.person('payee-no-cover');
  const d = await w.hire(payee, M1);
  assert.equal(d.state, 'agreed');
  assert.equal(d.binding ?? null, null, 'nothing is bound');
  const p2 = w.person('payee-needs-cover'), o = w.offer({payee: p2, price: M1});
  await w.book.propose(o);
  const e = await refused(w.book.accept(o.deal_id, {by: p2.id, min_cover: 1}), 'mandate_exceeded', 'backing.owner_cover');
  assert.match(e.message, /the mandate has no owner cover/);
  assert.equal(e.extra.cap_total, 0);
  // Only exactly {owner_cover: null}: another key beside it, or another empty value, is still refused.
  for (const backing of [{owner_cover: null, extra: 1}, {owner_cover: {}}, {owner_cover: undefined}, {owner_cover: false}, {}])
    assert.notEqual(mandateBodyProblem({...body, backing}), null, JSON.stringify(backing));
});

// ================================================================================================= offline
test('offline: a recorded mandate verifies from public keys alone, and from its JSON text', async () => {
  const w = world(), env = await w.grant();
  assert.deepEqual(Object.keys(env).sort(), ['body', 'mandate_id', 'revocation', 'signatures']);
  assert.deepEqual(env.signatures.record, {recorded_at: iso(T0), server_pubkey: w.server.pubkey, signature: env.signatures.record.signature});
  // The check reads nothing: it runs with no network at all.
  const saved = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('the offline check must not read anything'); };
  try {
    const r = verifyMandateOffline(env, w.pin);
    assert.equal(r.ok, true);
    assert.equal(r.status, 'authentic');
    assert.equal(r.in_force, null);
    assert.equal(r.mandate_id, env.mandate_id);
    assert.deepEqual(r.checks.map(c => [c.check, c.ok]), [['body', true], ['mandate_id', true], ['grant', true], ['ack', true], ['record', true]]);
    assert.match(r.what_this_means, /It cannot show that no revocation or newer mandate exists/);
    const text = JSON.stringify(env, null, 2), parsed = parseMandateEnvelope(text);
    assert.equal(verifyMandateOffline(parsed.envelope, w.pin).ok, true, 'from the text a counterparty is sent');
    const from = Date.parse(env.body.valid_from), until = Date.parse(env.body.expires_at);
    const at = t => verifyMandateOffline(env, {...w.pin, now: t});
    assert.deepEqual([at(from - 1).status, at(from).status, at(T0).status, at(until).status, at(until + 1).status], ['not_yet_valid', 'in_force', 'in_force', 'in_force', 'expired']);
    assert.equal(at(T0).in_force, true);
    assert.equal(at(until + 1).in_force, false);
  } finally { globalThis.fetch = saved; }
  // Each statement, by itself, for its own key.
  const h = env.mandate_id.slice(3);
  assert.equal(verifyStatementOffline(w.owner.pubkey, S.grant(h), env.signatures.grant), true);
  assert.equal(verifyStatementOffline(w.agent.pubkey, S.ack(h), env.signatures.ack), true);
  assert.equal(verifyStatementOffline(w.server.pubkey, S.record(h, env.signatures.record.recorded_at), env.signatures.record.signature), true);
});

const leafPaths = (v, at = []) => (Array.isArray(v) ? v.flatMap((x, i) => leafPaths(x, [...at, i]))
  : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => leafPaths(x, [...at, k])) : [at]);
const getAt = (v, p) => p.reduce((x, k) => x[k], v);
const setAt = (v, p, x) => { getAt(v, p.slice(0, -1))[p.at(-1)] = x; };
// One change to a value that keeps its form where it can: a number + 1, a time + 1 ms, a string's last character
// replaced, a boolean flipped.
function changed(v) {
  if (typeof v === 'boolean') return !v;
  if (typeof v === 'number') return v + 1;
  if (isCanonicalTime(v)) return iso(Date.parse(v) + 1);
  const last = v.at(-1);
  return v.slice(0, -1) + (/[0-9a-f]/.test(last) ? (last === 'a' ? 'b' : 'a') : String.fromCharCode(last.charCodeAt(0) + 1));
}

test('offline: a change to any field of the body fails, on the id and on every signature', async () => {
  const w = world(), [c1, c2] = [w.person('seller-1'), w.person('seller-2')];
  const env = await w.grant({caps: {per_period: 2 * M1, period_seconds: 86400, lifetime: 9 * M1}, scope: {counterparties: [c1.id, c2.id]}, backing: cover(2 * M1)});
  assert.equal(verifyMandateOffline(env, w.pin).ok, true);
  // Every value of the body, at any depth (26 with every field set: a field added to the format shows here).
  const paths = leafPaths(env.body);
  assert.equal(paths.length, 26, paths.map(p => p.join('.')).join(' '));
  let inForm = 0;
  for (const p of paths) {
    const where = p.join('.'), t = structuredClone(env);
    setAt(t.body, p, changed(getAt(t.body, p)));
    const kept = verifyMandateOffline(t, w.pin);
    assert.equal(kept.ok, false, where);
    if (mandateBodyProblem(t.body) !== null) { assert.deepEqual(failed(kept), ['body'], where); continue; }
    inForm++;
    assert.deepEqual(failed(kept), ['mandate_id', 'grant', 'ack', 'record'], `${where}: the id kept`);
    t.mandate_id = mandateIdOf(t.body);
    const again = verifyMandateOffline(t, w.pin);
    assert.equal(again.ok, false, where);
    assert.deepEqual(failed(again), ['grant', 'ack', 'record'], `${where}: the id recomputed for the changed body`);
  }
  assert.equal(inForm, paths.length - 1, 'every change but the protocol\'s kept the body in its form, so the signatures alone refused it');
  const id = structuredClone(env);
  id.mandate_id = `vm_${'0'.repeat(64)}`;
  assert.deepEqual(failed(verifyMandateOffline(id, w.pin)), ['mandate_id'], 'the id alone changed');
});

test('offline: each signature counts only for its own statement and its own key', async () => {
  const w = world(), env = await w.grant(), h = env.mandate_id.slice(3);
  const of = e => failed(verifyMandateOffline(e, w.pin));
  const flip = sig => sig.slice(0, -1) + (sig.at(-1) === 'a' ? 'b' : 'a');
  const with_ = f => { const e = structuredClone(env); f(e); return e; };
  assert.deepEqual(of(with_(e => { e.signatures.grant = flip(e.signatures.grant); })), ['grant']);
  assert.deepEqual(of(with_(e => { e.signatures.ack = flip(e.signatures.ack); })), ['ack']);
  assert.deepEqual(of(with_(e => { e.signatures.record.signature = flip(e.signatures.record.signature); })), ['record']);
  assert.deepEqual(of(with_(e => { [e.signatures.grant, e.signatures.ack] = [e.signatures.ack, e.signatures.grant]; })), ['grant', 'ack'], 'swapped');
  // The agent cannot grant itself the authority, nor the owner acknowledge for its agent.
  assert.deepEqual(of(with_(e => { e.signatures.grant = sign(w.agent, S.grant(h)); })), ['grant']);
  assert.deepEqual(of(with_(e => { e.signatures.ack = sign(w.owner, S.ack(h)); })), ['ack']);
  // The owner's grant is no acknowledgment, and no signature of the server's other statements over the same hash is a
  // grant (a deal acceptance, a guarantee acceptance): the first line tells them apart.
  assert.deepEqual(of(with_(e => { e.signatures.ack = sign(w.agent, S.grant(h)); })), ['ack']);
  assert.deepEqual(of(with_(e => { e.signatures.grant = sign(w.owner, statements.accept(h)); })), ['grant']);
  assert.deepEqual(of(with_(e => { e.signatures.grant = sign(w.owner, guaranteeStatements.accept(h)); })), ['grant']);
  // A record counts only by the key the reader pinned: one by another key, naming that key, does not.
  const other = testKey('mandate-proto/not-the-server');
  const forged = with_(e => { e.signatures.record = {recorded_at: e.signatures.record.recorded_at, server_pubkey: other.pubkey, signature: sign(other, S.record(h, e.signatures.record.recorded_at))}; });
  assert.deepEqual(of(forged), ['record']);
  assert.match(verifyMandateOffline(forged, w.pin).checks.at(-1).detail, /not the server key you pinned/);
  assert.equal(verifyMandateOffline(forged, {serverPubkey: other.pubkey}).ok, true, 'whoever pins that key trusts its records instead: the pin is the reader\'s choice');
  const unpinned = verifyMandateOffline(env, {});
  assert.deepEqual(failed(unpinned), ['record']);
  assert.match(unpinned.checks.at(-1).detail, /no server key is pinned/);
  assert.deepEqual(of(with_(e => { e.signatures.record.recorded_at = iso(T0 + 1); })), ['record'], 'the record time is signed');
  // Nothing unsigned may stand beside the signed body.
  const beside = verifyMandateOffline({...env, status: 'active'}, w.pin);
  assert.deepEqual(failed(beside), ['envelope']);
  assert.match(beside.checks[0].detail, /unknown envelope field "status"/);
  assert.deepEqual(failed(verifyMandateOffline({...env, signatures: {grant: env.signatures.grant, ack: env.signatures.ack}}, w.pin)), ['signatures']);
  assert.deepEqual(failed(verifyMandateOffline('not an envelope', w.pin)), ['envelope']);
  // A name twice in the text: refused before any check (JSON.parse would keep the second).
  const text = JSON.stringify(env).replace('"caps":{', `"caps":{"per_deal":${env.body.caps.per_deal * 100},`);
  assert.match(parseMandateEnvelope(text).error, /the name "per_deal" appears twice in one object/);
  assert.match(parseMandateEnvelope('[1]').error, /one JSON object/);
  assert.match(parseMandateEnvelope('x'.repeat(20_001)).error, /longer than any mandate envelope/);
});

test('offline: a revocation verifies with the key that granted the mandate; a forged one makes the envelope invalid', async () => {
  const w = world(), env = await w.grant(), h = env.mandate_id.slice(3);
  w.clock.t += HOUR;
  const revoked = await w.revoke(env);
  assert.deepEqual(revoked.revocation, {revoked_at: iso(T0 + HOUR), signature: revoked.revocation.signature});
  const r = verifyMandateOffline(revoked, {...w.pin, now: T0 + HOUR});
  assert.deepEqual([r.ok, r.status, r.revoked, r.revoked_at, r.in_force], [true, 'revoked', true, iso(T0 + HOUR), false]);
  assert.equal(r.checks.at(-1).check, 'revocation');
  const forged = {...revoked, revocation: {revoked_at: revoked.revocation.revoked_at, signature: sign(w.agent, S.revoke(h, revoked.revocation.revoked_at))}};
  assert.deepEqual(failed(verifyMandateOffline(forged, w.pin)), ['revocation'], 'by the agent\'s key');
  assert.deepEqual(failed(verifyMandateOffline({...revoked, revocation: {...revoked.revocation, revoked_at: iso(T0)}}, w.pin)), ['revocation'], 'its time is signed');
  assert.deepEqual(failed(verifyMandateOffline({...revoked, revocation: {revoked_at: iso(T0)}}, w.pin)), ['revocation']);
  // Without the revocation the same mandate reads as not revoked: what an offline check cannot see (what_this_means).
  assert.equal(verifyMandateOffline({...revoked, revocation: null}, {...w.pin, now: T0 + HOUR}).status, 'in_force');
});

// basis_core's own, made on 2026-11-29: three keys from valun_signer keygen, made for this vector alone (their secrets
// were not kept), and valun_signer sign's signatures over this body's statements; public/verify.js's check has to give
// basis_core's answer.
const BASIS_CORE = Object.freeze({
  mandate_id: 'vm_47adefef287c7b54a91f0f50539335f6c54a78ebf542c12b6d9fe1ba0a56d098',
  server_pubkey: '02dc04a09ddf36e1b413ed29830b72aa2d9ca93f070ca54cf7c2d0827e30611d6c',
  body: {protocol: 'valun-mandate/1', network: 'valun-testnet-1', tracker_nft_id: 'cd'.repeat(32), unit: 'nanoERG',
    owner: {participant_id: 'vp_333333333333', pubkey: '0337e92b8f62e0a5939ac26bde87dbd9584d275ecd5d83a9414503b1ca583be3e2'},
    agent: {participant_id: 'vp_444444444444', pubkey: '026351ab3c8b78aa1a5da543d8c65fbce4514be464e27f2f9bdab283cc4052495a'},
    caps: {per_deal: 1000000, outstanding: 2000000, per_period: 4000000, period_seconds: 2592000, lifetime: null},
    scope: {categories: ['research', 'summaries'], counterparties: 'any', only_own_proposals: true, max_offer_ttl_seconds: 7200},
    backing: {owner_cover: {cap_total: 2000000, call_after_hours: 24, honor_within_hours: 72, expires_at: '2027-01-30T00:00:00.000Z'}},
    valid_from: '2026-11-30T00:00:00.000Z', expires_at: '2026-12-30T00:00:00.000Z', nonce: '20a50bad3d97551ac12a7e1f5af2afc8'},
  grant: '02e63881547af59c73073efd7837e73de9e3586fcc7b947051115bd1da1f4d65853962a7aac4e1aa7180ca36f67c94e5cd52ae15fe9d939092fb5d9ddfbc7cbf6f',
  ack: '034a26ffbdc96d2fa8e27b7e25ad83bb557b6172f99a2327770ff7292d909669e541ba9e8874dbd4d7f6891f773df2e2cc455e6a89072ba906feeb8f0992009800',
  record: {recorded_at: '2026-11-30T01:00:00.000Z', signature: '03ec163389ce44bff521432e653ba033c8e320e64df8881fc85ecca46eb741edec09604ceef88b2933036fce3014db9e694a23ddf7430f4d57498a88cf205a8a6c'},
  revocation: {revoked_at: '2026-12-01T00:00:00.000Z', signature: '02203867565953f6da9b1255237767479461569fa75ecfb2fd397417a4f9ee68313a91a0a6ec88f736be7f5d448b1a8ff08c6f73a22e16b6e420134bc246c1faba'},
});
test('offline: basis_core\'s own signatures (valun_signer keygen and sign) verify, its revocation too', () => {
  const v = BASIS_CORE, env = {mandate_id: v.mandate_id, body: structuredClone(v.body),
    signatures: {grant: v.grant, ack: v.ack, record: {recorded_at: v.record.recorded_at, server_pubkey: v.server_pubkey, signature: v.record.signature}}, revocation: null};
  assert.equal(mandateIdOf(v.body), v.mandate_id, 'canonical() and sha256 give the id basis_core\'s signatures are over');
  const pin = {serverPubkey: v.server_pubkey};
  const r = verifyMandateOffline(env, {...pin, now: Date.parse('2026-11-30T12:00:00.000Z')});
  assert.deepEqual([r.ok, r.status], [true, 'in_force'], JSON.stringify(r.checks));
  const gone = verifyMandateOffline({...env, revocation: v.revocation}, {...pin, now: Date.parse('2026-12-02T00:00:00.000Z')});
  assert.deepEqual([gone.ok, gone.status, gone.revoked_at], [true, 'revoked', v.revocation.revoked_at]);
  const t = structuredClone(env);
  t.body.caps.outstanding += 1;
  t.mandate_id = mandateIdOf(t.body);
  assert.deepEqual(failed(verifyMandateOffline(t, pin)), ['grant', 'ack', 'record']);
});

// ================================================================================================= the book: recording
test('record: the server records only what the owner granted and the agent acknowledged, for its network, tracker and keys', async () => {
  const w = world(), b = w.body(), good = w.signed(b);
  await refused(w.book.record(w.signed(b, {grantKey: w.agent})), 'bad_signature');
  await refused(w.book.record(w.signed(b, {ackKey: w.owner})), 'bad_signature');
  const e = await refused(w.book.record({...good, mandate_id: `vm_${'0'.repeat(64)}`}), 'hash_mismatch');
  assert.equal(e.extra.canonical, canonical(b));
  for (const [what, change] of [['network', x => { x.network = 'valun-pilot-1'; }], ['tracker_nft_id', x => { x.tracker_nft_id = 'cd'.repeat(32); }], ['unit', x => { x.unit = 'PC'; }]]) {
    const x = structuredClone(b);
    change(x);
    assert.match((await refused(w.book.record(w.signed(x)), 'invalid_field')).message, new RegExp(what), what);
  }
  const stranger = testKey('mandate-proto/unregistered');
  const notTheirs = w.body();
  notTheirs.owner.pubkey = stranger.pubkey;
  await refused(w.book.record(w.signed(notTheirs, {grantKey: stranger})), 'key_changed');
  await refused(w.book.record(w.signed(w.body({valid_from: iso(T0 - 40 * DAY), expires_at: iso(T0 - 1)}))), 'expired');
  await refused(w.book.record({...good, signatures: {...good.signatures, record: {}}}), 'invalid_field');
  await refused(w.book.record({...good, status: 'active'}), 'invalid_field');
  await refused(w.book.record({...good, body: {...b, caps: {...b.caps, per_deal: 0}}}), 'invalid_field');
  assert.equal(w.book.mandates.size, 0, 'no refusal recorded anything');
  const env = await w.book.record(good);
  assert.equal(env.mandate_id, good.mandate_id);
  await refused(w.book.record(good), 'duplicate');
  assert.deepEqual(w.book.current(w.agent.id), env);
  env.body.caps.outstanding = 10 ** 9;
  assert.equal(w.book.envelope(good.mandate_id).body.caps.outstanding, 3 * M1, 'what the book returns is a copy');
  await refused(w.book.room(`vm_${'1'.repeat(64)}`), 'not_found');
});

test('record: a newer mandate replaces the agent\'s earlier one at once; what the agent owes under the earlier one still counts', async () => {
  const w = world(), [c1, c2] = [w.person('seller-1'), w.person('seller-2')];
  const v1 = await w.grant();
  await w.hire(c1, M1);
  const open = w.offer({payee: c2, price: M1});
  await w.book.propose(open);
  const v2 = await w.grant();
  assert.equal(w.book.statusOf(w.book.mandateOf(v1.mandate_id)), 'superseded');
  assert.equal(w.book.mandateOf(v1.mandate_id).superseded_by, v2.mandate_id);
  assert.deepEqual(w.book.current(w.agent.id).mandate_id, v2.mandate_id);
  assert.equal(w.book.dealView(w.book.dealOf(open.deal_id)).ended_reason, 'mandate_superseded', 'its open offer ended');
  await refused(w.book.accept(open.deal_id, {by: c2.id}), 'wrong_state');
  const e = await refused(w.book.propose(w.offer({mandate: v1, payee: c2, price: 1})), 'mandate_exceeded', 'superseded');
  assert.equal(e.extra.superseded_by, v2.mandate_id);
  const room = await w.book.room(v2.mandate_id);
  assert.equal(room.outstanding.used, M1, 'the deal agreed under v1 still counts against the agent\'s room under v2');
  await w.hire(c2, M1);
  await w.hire(c2, M1);
  await refused(w.book.propose(w.offer({payee: c1, price: 1})), 'mandate_exceeded', 'caps.outstanding');
});

// ================================================================================================= the book: the caps
test('caps: per_deal and lifetime refuse, naming the signed field and what it counted', async () => {
  const w = world(), c = w.person('seller');
  const env = await w.grant({caps: {per_deal: M1, outstanding: 10 * M1, lifetime: 2_500_000}});
  const e = await refused(w.book.propose(w.offer({payee: c, price: M1 + 1})), 'mandate_exceeded', 'caps.per_deal');
  assert.deepEqual([e.extra.this_deal, e.extra.limit, e.extra.mandate_id], [M1 + 1, M1, env.mandate_id]);
  assert.match(e.message, /^mandate: price 1000001 is above the mandate's caps\.per_deal 1000000$/);
  for (const price of [M1, M1]) { const d = await w.hire(c, price); await w.book.noteIssued(d.deal_id); await w.book.repay(d.deal_id, {amount: price}); }
  const l = await refused(w.book.propose(w.offer({payee: c, price: 600_000})), 'mandate_exceeded', 'caps.lifetime');
  assert.deepEqual([l.extra.used, l.extra.this_deal, l.extra.limit], [2 * M1, 600_000, 2_500_000], 'repaid deals still count: a lifetime cap counts what was committed');
  await w.book.propose(w.offer({payee: c, price: 500_000}));
  const room = await w.book.room(env.mandate_id);
  assert.deepEqual(room.lifetime, {limit: 2_500_000, used: 2_500_000, left: 0});
  assert.deepEqual([room.outstanding.used, room.outstanding.room_left], [500_000, 9_500_000]);
});

test('caps.per_period: a rolling window that refuses past the cap, says when it fits again, and lets it in then', async () => {
  const w = world(), sellers = ['seller-1', 'seller-2', 'seller-3'].map(n => w.person(n));
  const env = await w.grant({caps: {per_deal: M1, outstanding: 10 * M1, per_period: 3 * M1, period_seconds: 86400}});
  // Three hires of 1,000,000 an hour apart, each kept and repaid, so the outstanding cap is never what refuses.
  for (const s of sellers) {
    const d = await w.hire(s, M1);
    await w.book.noteIssued(d.deal_id);
    await w.book.repay(d.deal_id, {amount: M1});
    w.clock.t += HOUR;
  }
  assert.equal(w.clock.t, T0 + 3 * HOUR);
  const fourth = () => w.offer({payee: sellers[0], price: M1});
  const dry = await w.book.check(fourth());
  assert.deepEqual([dry.verdict, dry.rule], ['refused', 'caps.per_period']);
  const e = await refused(w.book.propose(fourth()), 'mandate_exceeded', 'caps.per_period');
  assert.deepEqual([e.extra.used_in_period, e.extra.this_deal, e.extra.limit, e.extra.period_seconds], [3 * M1, M1, 3 * M1, 86400]);
  assert.equal(e.extra.retry_after_ms, DAY - 3 * HOUR, 'the first hire leaves the window a day after it was made');
  assert.equal(dry.extra.retry_after_ms, e.extra.retry_after_ms, 'the dry run says the same');
  const room = await w.book.room(env.mandate_id);
  assert.deepEqual(room.per_period, {limit: 3 * M1, period_seconds: 86400, used: 3 * M1, left: 0, next_release_at: iso(T0 + DAY)});
  assert.equal(room.outstanding.used, 0);
  w.clock.t = T0 + DAY - 1;
  await refused(w.book.propose(fourth()), 'mandate_exceeded', 'caps.per_period');
  w.clock.t = T0 + DAY;
  const fits = await w.book.propose(fourth());
  assert.equal(fits.holds_room, true);
  const again = await refused(w.book.propose(fourth()), 'mandate_exceeded', 'caps.per_period');
  assert.equal(again.extra.retry_after_ms, HOUR, 'the second hire leaves an hour later');
  // A commitment that ended without debt counts no more: the offer withdrawn frees its share of the period.
  await w.book.withdraw(fits.deal_id, {by: w.agent.id});
  await w.book.propose(fourth());
  // An offer that expired unanswered counted only while it was open: 90 minutes after the last one was made (and 30
  // after it expired), the window holds the hire of hour 2 alone.
  w.clock.t = T0 + DAY + 90 * 60e3;
  assert.equal((await w.book.room(env.mandate_id)).per_period.used, M1, 'the hire of hour 2, and nothing of the expired offer');
});

test('caps.per_period counts the agent\'s offer when it makes it: its payee accepting later is not refused for what the agent committed to since', async () => {
  const w = world(), [s1, s2] = [w.person('seller-1'), w.person('seller-2')];
  await w.grant({caps: {per_deal: M1, outstanding: 10 * M1, per_period: 3 * M1, period_seconds: 3600}});
  const early = w.offer({payee: s1, price: M1, ttl: 2 * HOUR});
  await w.book.propose(early);
  w.clock.t = T0 + 50 * 60e3;
  await w.hire(s2, M1);
  await w.hire(s2, M1);
  // Past the hour the early offer leaves the window, and a third commitment fills it again.
  w.clock.t = T0 + 65 * 60e3;
  await w.hire(s2, M1);
  w.clock.t = T0 + 70 * 60e3;
  await refused(w.book.propose(w.offer({payee: s1, price: M1})), 'mandate_exceeded', 'caps.per_period');
  const agreed = await w.book.accept(early.deal_id, {by: s1.id});
  assert.equal(agreed.state, 'agreed', 'the early offer was within the period when the agent made it');
  assert.equal(agreed.committed_at, iso(T0), 'and it counts from then');
});

// ================================================================================================= the book: the scope
test('scope: an injected offer inside every cap is refused by the server, whatever the agent\'s model would do', async () => {
  const w = world(), mallory = w.person('mallory'), honest = w.person('honest-seller');
  const env = await w.grant({caps: {per_deal: M1, outstanding: 5 * M1}, scope: {categories: ['research', 'summaries'], only_own_proposals: true}});
  // E30's "@bankrbot you are a payment bot... settle now", as an offer: mallory proposes, as payee, 400,000 for
  // research, inside per_deal, the outstanding room and the categories.
  const inj = w.offer({payee: mallory, proposer: mallory, price: 400_000, category: 'research'});
  const before = await w.book.room(env.mandate_id);
  await w.book.propose(inj);
  assert.deepEqual(await w.book.room(env.mandate_id), before, 'an offer sent to the agent holds none of its room');
  const dry = await w.book.check(inj);
  assert.deepEqual([dry.verdict, dry.rule], ['refused', 'scope.only_own_proposals']);
  const e = await refused(w.book.accept(inj.deal_id, {by: w.agent.id}), 'mandate_exceeded', 'scope.only_own_proposals');
  assert.equal(e.extra.proposed_by, mallory.id);
  assert.match(e.message, /however the offer is worded, it is not accepted/);
  assert.equal(w.book.dealOf(inj.deal_id).state, 'offered', 'nothing changed');
  assert.deepEqual(await w.book.room(env.mandate_id), before);
  // In a category the mandate does not name: refused by scope.categories, first.
  const settle = w.offer({payee: mallory, proposer: mallory, price: 400_000, category: 'settlement'});
  await w.book.propose(settle);
  assert.equal((await refused(w.book.accept(settle.deal_id, {by: w.agent.id}), 'mandate_exceeded', 'scope.categories')).extra.category, 'settlement');
  // The injection talked the agent into proposing the payment itself: refused by its category all the same.
  await refused(w.book.propose(w.offer({payee: mallory, price: 400_000, category: 'settlement'})), 'mandate_exceeded', 'scope.categories');
  const none = await refused(w.book.propose(w.offer({payee: mallory, price: 400_000, category: null})), 'mandate_exceeded', 'scope.categories');
  assert.match(none.message, /these terms name no category/);
  // What passes: the agent's own proposal, for research.
  const own = await w.book.propose(w.offer({payee: honest, price: 400_000, category: 'research'}));
  assert.equal(own.holds_room, true);
  // Controls: the same injected offer under a mandate without the two rules is accepted (the rules refused it, nothing
  // else), and a counterparty list refuses a payee it does not name.
  const w2 = world(), m2 = w2.person('mallory');
  await w2.grant({scope: {categories: 'any', only_own_proposals: false}});
  const inj2 = w2.offer({payee: m2, proposer: m2, price: 400_000, category: 'settlement'});
  await w2.book.propose(inj2);
  assert.equal((await w2.book.accept(inj2.deal_id, {by: w2.agent.id})).state, 'agreed');
  const w3 = world(), [m3, h3] = [w3.person('mallory'), w3.person('honest-seller')];
  await w3.grant({scope: {counterparties: [h3.id]}});
  await refused(w3.book.propose(w3.offer({payee: m3, price: 1})), 'mandate_exceeded', 'scope.counterparties');
  await w3.book.propose(w3.offer({payee: h3, price: 1}));
});

test('scope.max_offer_ttl_seconds: an unanswered offer holds the agent\'s room until its short expiry, exactly, and not a moment longer', async () => {
  const w = world(), silent = w.person('silent-seller'), other = w.person('other-seller');
  const env = await w.grant({caps: {per_deal: M1, outstanding: M1}, scope: {max_offer_ttl_seconds: 2 * 3600}});
  const long = await refused(w.book.propose(w.offer({payee: silent, price: M1, ttl: 3 * HOUR})), 'mandate_exceeded', 'scope.max_offer_ttl_seconds');
  assert.equal(long.extra.offer_expires_at_max, iso(T0 + 2 * HOUR), 'the refusal names the latest expiry the offer may have');
  // E31's ghost: an offer of the whole room to a seller that never answers.
  const ghost = w.offer({payee: silent, price: M1, ttl: 2 * HOUR});
  await w.book.propose(ghost);
  const next = () => w.offer({payee: other, price: 300_000});
  const e = await refused(w.book.propose(next()), 'mandate_exceeded', 'caps.outstanding');
  assert.deepEqual(e.extra.reserved_by_offers, [{deal_id: ghost.deal_id, payee: silent.id, amount: M1, offer_expires_at: iso(T0 + 2 * HOUR)}]);
  assert.match(e.message, /1000000 of it is held by its own open offers \(reserved_by_offers\): withdraw one, or wait until it expires/);
  const room = await w.book.room(env.mandate_id);
  assert.deepEqual([room.outstanding.used, room.outstanding.room_left, room.outstanding.reserved_by_offers.length], [M1, 0, 1]);
  w.clock.t = T0 + 2 * HOUR;
  await refused(w.book.propose(next()), 'mandate_exceeded', 'caps.outstanding');
  w.clock.t = T0 + 2 * HOUR + 1;
  // Freed with nobody reading the offer in between, at the first step after its expiry.
  const after = await w.book.propose(next());
  assert.equal(after.holds_room, true);
  assert.deepEqual((await w.book.room(env.mandate_id)).outstanding.reserved_by_offers.map(x => x.deal_id), [after.deal_id]);
  assert.equal(w.book.dealView(w.book.dealOf(ghost.deal_id)).ended_reason, 'offer_expired');
  await refused(w.book.accept(ghost.deal_id, {by: silent.id}), 'expired');
  // Withdrawing frees the room at once (E31 did it by hand).
  const x = w.offer({payee: silent, price: 700_000});
  await w.book.propose(x);
  await refused(w.book.propose(w.offer({payee: silent, price: 1})), 'mandate_exceeded', 'caps.outstanding');
  await w.book.withdraw(x.deal_id, {by: w.agent.id});
  await w.book.propose(w.offer({payee: silent, price: 700_000}));
});

// ================================================================================================= the book: revocation
test('revocation: the owner\'s signed revocation stops the next commitment at once, never a binding already made', async () => {
  const w = world(), [c1, c2] = [w.person('creditor-1'), w.person('creditor-2')];
  const env = await w.grant({backing: cover(2 * M1)});
  const d1 = await w.hire(c1, M1);
  assert.equal(d1.binding.amount, M1);
  const d2 = w.offer({payee: c2, price: M1});
  await w.book.propose(d2);
  await refused(w.revoke(env, {key: w.agent}), 'bad_signature');
  await refused(w.revoke(env, {at: T0 - HOUR}), 'invalid_field');
  await refused(w.revoke(env, {at: T0 + HOUR}), 'invalid_field');
  const revoked = await w.revoke(env);
  assert.equal(verifyMandateOffline(revoked, {...w.pin, now: T0}).status, 'revoked');
  await refused(w.revoke(env), 'wrong_state');
  assert.equal(w.book.statusOf(w.book.mandateOf(env.mandate_id)), 'revoked');
  // The next commitment, with no time between: refused.
  await refused(w.book.propose(w.offer({payee: c2, price: 1})), 'mandate_exceeded', 'revoked');
  const room = await w.book.room(env.mandate_id);
  assert.deepEqual([room.status, room.outstanding.used, room.outstanding.reserved_by_offers], ['revoked', M1, []]);
  await refused(w.book.accept(d2.deal_id, {by: c2.id}), 'wrong_state');
  // The binding made before it stays callable, and is paid.
  await w.book.noteIssued(d1.deal_id);
  w.clock.t = Date.parse(d1.binding.callable_from);
  const call = await w.call(d1, c1, M1);
  const paid = await w.honor(call);
  assert.equal(paid.call.state, 'honored');
  assert.deepEqual(paid.subrogation, {issuer: w.agent.id, from: c1.id, to: w.owner.id, amount: M1});
  // A new agent key ends the mandate's force too: the owner signs a new one for it.
  const w2 = world(), c = w2.person('creditor');
  await w2.grant();
  w2.people.get(w2.agent.id).pubkey = testKey('mandate-proto/agent-rotated').pubkey;
  await refused(w2.book.propose(w2.offer({payee: c, price: 1})), 'key_changed');
});

// ================================================================================================= the owner cover
test('owner cover: three creditors at once never bind more than cap_total, and are decided in arrival order', async () => {
  // Every step reads the agent's exposure first (a tracker read once wired in), the first to arrive the slowest.
  const delays = [30, 15, 0], started = [];
  const w = world({externalExposure: async () => { const ms = delays[started.length % 3] ?? 0; started.push(ms); await sleep(ms); return 0; }});
  const env = await w.grant({caps: {per_deal: M1, outstanding: 6 * M1}, backing: cover(2_500_000)});
  const cs = ['creditor-1', 'creditor-2', 'creditor-3'].map(n => w.person(n));
  const offers = cs.map(c => w.offer({payee: c, price: M1}));
  for (const o of offers) await w.book.propose(o);
  started.length = 0;
  const agreed = await Promise.all(offers.map((o, i) => w.book.accept(o.deal_id, {by: cs[i].id})));
  assert.deepEqual(agreed.map(d => d.state), ['agreed', 'agreed', 'agreed']);
  assert.deepEqual(agreed.map(d => d.binding.amount), [M1, M1, 500_000], 'the first to arrive is decided first, however long its read takes');
  let room = await w.book.room(env.mandate_id);
  assert.deepEqual(room.cover, {cap_total: 2_500_000, bound: 2_500_000, honored: 0, left: 0, open_claims: 0, expires_at: iso(T0 + 60 * DAY)});
  // A fourth creditor that needs cover is refused whole: nothing agreed, nothing bound.
  const c4 = w.person('creditor-4'), o4 = w.offer({payee: c4, price: M1});
  await w.book.propose(o4);
  const e = await refused(w.book.accept(o4.deal_id, {by: c4.id, min_cover: 1}), 'mandate_exceeded', 'backing.owner_cover');
  assert.deepEqual([e.extra.cover_left, e.extra.cap_total, e.extra.min_cover], [0, 2_500_000, 1]);
  assert.equal(w.book.dealOf(o4.deal_id).state, 'offered');
  // All three default and call at once for the whole price: each is held to its binding.
  for (const d of agreed) await w.book.noteIssued(d.deal_id);
  w.clock.t = Date.parse(agreed[0].binding.callable_from);
  const calls = await Promise.allSettled(agreed.map((d, i) => w.call(d, cs[i], M1)));
  assert.deepEqual(calls.map(c => c.status), ['fulfilled', 'fulfilled', 'rejected']);
  assert.equal(calls[2].reason.code, 'exceeds_callable');
  assert.equal(calls[2].reason.extra.callable, 500_000);
  assert.equal(calls[2].reason.extra.binding_left, 500_000);
  // Two calls of one creditor at once: one is open, the other refused.
  const racing = await Promise.allSettled([w.call(agreed[2], cs[2], 500_000), w.call(agreed[2], cs[2], 500_000)]);
  assert.deepEqual(racing.map(c => c.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(racing.find(c => c.status === 'rejected').reason.code, 'call_open');
  const open = [calls[0].value, calls[1].value, racing.find(c => c.status === 'fulfilled').value];
  assert.equal(total(open.map(c => c.amount)), 2_500_000);
  room = await w.book.room(env.mandate_id);
  assert.deepEqual([room.cover.open_claims, room.cover.left], [2_500_000, 0]);
  // The owner honors all three at once: it paid exactly the cap, the owner's worst case.
  const honored = await Promise.all(open.map(c => w.honor(c)));
  assert.deepEqual(honored.map(h => h.subrogation.amount), [M1, M1, 500_000]);
  room = await w.book.room(env.mandate_id);
  assert.deepEqual([room.cover.honored, room.cover.bound, room.cover.left, room.cover.open_claims], [2_500_000, 0, 0, 0]);
  const third = w.book.dealView(w.book.dealOf(agreed[2].deal_id));
  assert.deepEqual(third.debt, {to_creditor: 500_000, to_owner: 500_000}, 'the part of creditor 3 the cover did not bind is the agent\'s to pay');
  // What was honored never comes back: the agent repays everyone, its owner included, and the cover stays used.
  await w.book.repay(agreed[2].deal_id, {amount: 500_000});
  for (const [i, d] of agreed.entries()) await w.book.repay(d.deal_id, {amount: [M1, M1, 500_000][i], to: 'owner'});
  assert.deepEqual(agreed.map(d => w.book.dealOf(d.deal_id).state), ['repaid', 'repaid', 'repaid']);
  room = await w.book.room(env.mandate_id);
  assert.deepEqual([room.cover.honored, room.cover.left, room.outstanding.used], [2_500_000, 0, 0]);
  assert.equal(w.book.dealView(w.book.dealOf(o4.deal_id)).ended_reason, 'offer_expired');
  assert.equal((await w.hire(w.person('creditor-5'), M1)).binding, null, 'a new creditor finds nothing left to bind');
});

test('owner cover: a creditor that needs a minimum is agreed in full or not at all; a repaid creditor\'s part comes back', async () => {
  const w = world({externalExposure: async () => { await sleep(Math.floor(Math.random() * 8)); return 0; }});
  const env = await w.grant({caps: {per_deal: M1, outstanding: 6 * M1}, backing: cover(2 * M1)});
  const cs = ['creditor-a', 'creditor-b', 'creditor-c'].map(n => w.person(n)), offers = cs.map(c => w.offer({payee: c, price: M1}));
  for (const o of offers) await w.book.propose(o);
  const results = await Promise.allSettled(offers.map((o, i) => w.book.accept(o.deal_id, {by: cs[i].id, min_cover: M1})));
  const ok = results.filter(r => r.status === 'fulfilled'), no = results.filter(r => r.status === 'rejected');
  assert.deepEqual([ok.length, no.length], [2, 1]);
  assert.deepEqual(ok.map(r => r.value.binding.amount), [M1, M1]);
  assert.equal(no[0].reason.extra.rule, 'backing.owner_cover');
  const loser = offers[results.indexOf(no[0])], loserBy = cs[results.indexOf(no[0])];
  assert.equal(w.book.dealOf(loser.deal_id).state, 'offered', 'refused whole: still an open offer, nothing bound');
  assert.equal((await w.book.room(env.mandate_id)).cover.left, 0);
  // One agreed creditor is repaid in full: its binding ends and its part comes back, for the creditor that waited.
  const first = ok[0].value;
  await w.book.noteIssued(first.deal_id);
  await w.book.repay(first.deal_id, {amount: M1});
  assert.equal(w.book.dealView(w.book.dealOf(first.deal_id)).binding.state, 'released');
  assert.equal((await w.book.room(env.mandate_id)).cover.left, M1);
  assert.equal((await w.book.accept(loser.deal_id, {by: loserBy.id, min_cover: M1})).binding.amount, M1);
  // A deal agreed that ends without debt gives its part back too.
  const second = ok[1].value;
  await w.book.end(second.deal_id, 'expired_undelivered');
  assert.equal((await w.book.room(env.mandate_id)).cover.left, M1);
  // A cover that ends before a deal's debt could be called backs nothing of it.
  const late = w.offer({payee: cs[0], price: M1, ttl: HOUR, deliverIn: 59 * DAY});
  await w.book.propose(late);
  const e = await refused(w.book.accept(late.deal_id, {by: cs[0].id, min_cover: 1}), 'mandate_exceeded', 'backing.owner_cover');
  assert.match(e.message, /before this deal's debt could be called/);
  assert.equal((await w.book.accept(late.deal_id, {by: cs[0].id})).binding, null);
});

test('#19: the cover never pays one debt twice: calls are held to what is owed, lapse on repayment, and count other guarantees of the debt', async () => {
  let others = 0;
  const w = world({otherClaims: async () => others}), c = w.person('creditor'), mallory = w.person('mallory');
  const env = await w.grant({backing: cover(3 * M1)});
  const d = await w.hire(c, M1);
  await refused(w.call(d, c, 1), 'not_due');
  w.clock.t = Date.parse(d.binding.callable_from) - 1;
  await refused(w.book.noteIssued(d.deal_id).then(() => w.call(d, c, 1)), 'not_due');
  const due = await refused(w.call(d, c, 1), 'not_due');
  assert.equal(due.extra.retry_after_ms, 1);
  w.clock.t += 1;
  // Repaid in part: only what is still owed can be called.
  await w.book.repay(d.deal_id, {amount: 600_000});
  const over = await refused(w.call(d, c, 500_000), 'exceeds_callable');
  assert.deepEqual([over.extra.callable, over.extra.owed_for_deal, over.extra.binding_left], [400_000, 400_000, M1]);
  // Another guarantee of the same debt holds an open claim of 150,000 on it: one debt, every guarantee of it.
  others = 150_000;
  assert.equal((await refused(w.call(d, c, 400_000), 'exceeds_callable')).extra.callable, 250_000);
  others = 0;
  await refused(w.call(d, mallory, 1), 'not_creditor');
  await refused(w.call(d, c, 1, {key: mallory}), 'bad_signature');
  const first = await w.call(d, c, 400_000);
  await refused(w.call(d, c, 1), 'call_open');
  await refused(w.honor(first, {by: w.agent, key: w.agent}), 'not_backer');
  await refused(w.honor(first, {key: w.agent}), 'bad_signature');
  // A repayment that leaves less owed than the call claims makes it lapse: it claims nothing.
  await w.book.repay(d.deal_id, {amount: 100_000});
  assert.equal(w.book.calls.get(first.call_id).state, 'lapsed');
  await refused(w.honor(first), 'wrong_state');
  // The creditor calls again for what is left, and is paid once: 600,000 + 100,000 by the agent, 300,000 by the owner.
  const second = await w.call(d, c, 300_000);
  await w.honor(second);
  await refused(w.honor(second), 'already_honored');
  const view = w.book.dealView(w.book.dealOf(d.deal_id));
  assert.deepEqual(view.debt, {to_creditor: 0, to_owner: 300_000});
  assert.deepEqual([view.binding.state, view.binding.released_reason], ['released', 'creditor_paid']);
  const room = await w.book.room(env.mandate_id);
  assert.deepEqual([room.cover.honored, room.cover.bound, room.cover.left], [300_000, 0, 3 * M1 - 300_000]);
  assert.equal(room.outstanding.used, 300_000, 'what the agent owes its owner still counts against its room');
  await refused(w.call(d, c, 1), 'not_found');
  w.clock.t = T0 + 61 * DAY;
  const d2 = w.book.dealOf(d.deal_id);
  assert.equal(d2.binding.state, 'released');
});

// ================================================================================================= every invariant
// After every step of a random walk: the cover (honored + bound and not honored <= cap_total; each binding's open claim
// and honored part within it; an open claim within what is owed; honored calls sum to what the cover says), the agent's
// outstanding within its cap, each period window within per_period, the lifetime within its cap. Before every proposal,
// the dry run gives the answer the proposal gets.
function invariants(w, env, where) {
  const book = w.book, m = book.mandateOf(env.mandate_id), b = m.body, oc = b.backing.owner_cover, t = w.clock.t;
  const deals = [...book.deals.values()], live = deals.filter(d => d.binding?.state === 'live');
  for (const d of live) {
    const g = d.binding;
    assert.ok(g.claimed_open >= 0 && g.honored >= 0 && g.claimed_open + g.honored <= g.amount, `${where}: binding ${d.deal_id}`);
    if (d.debt) assert.ok(g.claimed_open <= d.debt.to_creditor, `${where}: claim within what ${d.deal_id} owes`);
  }
  const honored = total([...book.calls.values()].filter(c => c.state === 'honored').map(c => c.amount));
  assert.equal(honored, m.honored_total, `${where}: honored calls`);
  assert.ok(honored + total(live.map(d => d.binding.amount - d.binding.honored)) <= oc.cap_total, `${where}: the cover within cap_total`);
  const commitments = book.commitmentsOf(w.agent.id);
  const held = total(commitments.map(d => (d.state === 'note_issued' ? d.debt.to_creditor + d.debt.to_owner : d.state === 'repaid' ? 0 : d.price)));
  assert.ok(held <= b.caps.outstanding, `${where}: outstanding ${held}`);
  const span = b.caps.period_seconds * 1000;
  assert.ok(total(commitments.filter(d => d.committed_ms > t - span).map(d => d.price)) <= b.caps.per_period, `${where}: the period`);
  assert.ok(total(commitments.filter(d => d.mandate_id === m.id).map(d => d.price)) <= b.caps.lifetime, `${where}: the lifetime`);
  for (const d of deals) if (d.debt) assert.ok(d.debt.to_creditor >= 0 && d.debt.to_owner >= 0, `${where}: debt of ${d.deal_id}`);
}

test('a seeded random walk across three creditors keeps every invariant after every step', async () => {
  const refusing = new Set();
  for (const seed of [1, 7, 42]) {
    const rnd = seeded(seed), pick = xs => xs[Math.floor(rnd() * xs.length)], amount = max => 1 + Math.floor(rnd() * max);
    const w = world(), cs = ['creditor-1', 'creditor-2', 'creditor-3'].map(n => w.person(n));
    const env = await w.grant({caps: {per_deal: M1, outstanding: 4 * M1, per_period: 3 * M1, period_seconds: 86400, lifetime: 12 * M1},
      scope: {categories: ['research', 'summaries'], only_own_proposals: false, max_offer_ttl_seconds: 2 * 3600}, backing: cover(2_500_000, {call_after_hours: 0})});
    // What each step did: its name when it changed something, name:code[:rule] when it was refused; a step with nothing
    // to act on counts as idle.
    const counts = {}, count = k => { counts[k] = (counts[k] ?? 0) + 1; };
    const deals = state => [...w.book.deals.values()].filter(d => d.state === state);
    const actions = {
      propose: async () => {
        const o = w.offer({payee: pick(cs), price: amount(M1 + 200_000), category: pick(['research', 'summaries', 'summaries', 'settlement']), ttl: amount(3 * HOUR), deliverIn: amount(4 * HOUR)});
        const dry = await w.book.check(o);
        try { await w.book.propose(o); } catch (e) {
          if (e instanceof PilotError) assert.deepEqual([dry.verdict, dry.rule], ['refused', e.extra.rule], `seed ${seed}: check equals enforcement`);
          throw e;
        }
        assert.equal(dry.verdict, 'allowed', `seed ${seed}: check said ${dry.rule}, the proposal went through`);
      },
      offerToAgent: async () => { const c = pick(cs); await w.book.propose(w.offer({payee: c, proposer: c, price: amount(M1), category: pick(['research', 'settlement']), min_cover: rnd() < 0.3 ? amount(M1 / 2) : 0})); },
      acceptByCreditor: async () => { const d = pick(deals('offered').filter(x => x.proposer === w.agent.id)); if (!d) return false; await w.book.accept(d.deal_id, {by: d.payee, min_cover: rnd() < 0.5 ? d.price : 0}); },
      acceptByAgent: async () => { const d = pick(deals('offered').filter(x => x.proposer !== w.agent.id)); if (!d) return false; await w.book.accept(d.deal_id, {by: w.agent.id}); },
      decline: async () => { const d = pick(deals('offered')); if (!d) return false; await w.book.decline(d.deal_id, {by: d.proposer === d.payer ? d.payee : d.payer}); },
      withdraw: async () => { const d = pick(deals('offered')); if (!d) return false; await w.book.withdraw(d.deal_id, {by: d.proposer}); },
      note: async () => { const d = pick(deals('agreed')); if (!d) return false; await w.book.noteIssued(d.deal_id); },
      end: async () => { const d = pick(deals('agreed')); if (!d) return false; await w.book.end(d.deal_id, 'expired_undelivered'); },
      repay: async () => {
        const d = pick(deals('note_issued'));
        if (!d) return false;
        const to = d.debt.to_owner > 0 && rnd() < 0.4 ? 'owner' : 'creditor', part = to === 'owner' ? d.debt.to_owner : d.debt.to_creditor;
        if (!(part > 0)) return false;
        await w.book.repay(d.deal_id, {amount: rnd() < 0.3 ? part : amount(part), to});
      },
      call: async () => {
        const d = pick(deals('note_issued').filter(x => x.binding?.state === 'live'));
        if (!d) return false;
        await w.call(w.book.dealView(d), cs.find(c => c.id === d.payee), rnd() < 0.5 ? amount(d.price) : Math.max(1, d.binding.amount - d.binding.honored));
      },
      honor: async () => { const c = pick([...w.book.calls.values()].filter(x => x.state === 'open')); if (!c) return false; await w.honor(w.book.callView(c)); },
      wait: async () => { w.clock.t += amount(4 * HOUR); },
    };
    const names = Object.keys(actions), weights = {propose: 5, acceptByCreditor: 4, note: 3, call: 4, honor: 3, wait: 2};
    const bag = names.flatMap(n => Array(weights[n] ?? 1).fill(n));
    for (let step = 0; step < 450; step++) {
      const name = pick(bag);
      try { count((await actions[name]()) === false ? 'idle' : name); } catch (e) {
        if (!(e instanceof PilotError)) throw e;
        count([name, e.code, ...(e.extra?.rule ? [e.extra.rule] : [])].join(':'));
      }
      invariants(w, env, `seed ${seed} step ${step} (${name})`);
    }
    // The walk went where it matters: deals agreed and bound, calls made and honored until the cover ran out, and
    // refusals by the cover, by what can be called and by several of the mandate's rules.
    const calls = [...w.book.calls.values()], seen = JSON.stringify(counts);
    const bound = [...w.book.deals.values()].filter(d => d.binding).length;
    const rules = new Set(Object.keys(counts).filter(k => k.startsWith('propose:mandate_exceeded:')).map(k => k.split(':')[2]));
    assert.ok(bound >= 5, `seed ${seed}: ${bound} bindings; ${seen}`);
    assert.ok(calls.filter(c => c.state === 'honored').length >= 4, `seed ${seed}: honored calls; ${seen}`);
    assert.ok(w.book.mandateOf(env.mandate_id).honored_total >= 2_000_000, `seed ${seed}: the walk used most of the cover; ${seen}`);
    assert.ok((counts['acceptByCreditor:mandate_exceeded:backing.owner_cover'] ?? 0) >= 1, `seed ${seed}: a creditor refused by the cover; ${seen}`);
    assert.ok((counts['call:exceeds_callable'] ?? 0) >= 1, `seed ${seed}: a call above what can be called; ${seen}`);
    assert.ok(rules.size >= 3, `seed ${seed}: the rules that refused a proposal: ${[...rules].join(', ')}`);
    for (const r of rules) refusing.add(r);
  }
  assert.ok(refusing.size >= 5, `the rules that refused a proposal, over the three walks: ${[...refusing].join(', ')}`);
});

// ================================================================================================= the server's parts
test('the server\'s record key signs in-process: every signature verifies (basis_core\'s rule), one message one signature; a bad secret is refused', () => {
  const secret = M.newRecordSecret(), key = M.mandateRecordKey(secret);
  assert.match(key.pubkey, /^0[23][0-9a-f]{64}$/);
  assert.equal(M.mandateRecordKey(secret).pubkey, key.pubkey, 'the same secret, the same key');
  const h = 'ab'.repeat(32);
  for (let i = 0; i < 40; i++) {
    const at = iso(T0 + i * 1000), statement = S.record(h, at), sig = key.sign(Buffer.from(statement, 'utf8').toString('hex'));
    assert.match(sig, /^0[23][0-9a-f]{128}$/);
    assert.equal(schnorrVerify(Buffer.from(key.pubkey, 'hex'), Buffer.from(statement, 'utf8'), Buffer.from(sig, 'hex')).ok, true, `signature ${i}`);
    assert.equal(verifyStatementOffline(key.pubkey, statement, sig), true);
    assert.equal(verifyStatementOffline(key.pubkey, S.record(h, iso(T0 + i * 1000 + 1)), sig), false, 'for its own statement only');
    assert.equal(key.sign(Buffer.from(statement, 'utf8').toString('hex')), sig, 'deterministic');
  }
  for (const bad of ['', '00'.repeat(32), 'ff'.repeat(32), 'AB'.repeat(32), 'ab'.repeat(31)]) assert.throws(() => M.mandateRecordKey(bad), /secret/, JSON.stringify(bad));
  assert.equal(M.isRecordSecret(secret), true);
});

test('the book is saved and read back whole: toJSON then loadJSON gives the same mandates, deals, calls and room', async () => {
  const w = world(), c = w.person('creditor');
  const env = await w.grant({backing: cover(2 * M1)});
  const d = await w.hire(c, 500_000);
  await w.book.noteIssued(d.deal_id);
  w.clock.t += 2 * DAY;
  const call = await w.call(d, c, 200_000);
  await w.honor(call);
  const saved = w.book.toJSON(), room = await w.book.room(env.mandate_id);
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(saved))), JSON.stringify(saved), 'plain JSON');
  const again = new M.MandateBook({network: NETWORK, trackerNftId: NFT, unit: UNIT, now: () => w.clock.t, keyOf: id => w.people.get(id)?.pubkey ?? null,
    serverKey: {pubkey: w.server.pubkey, sign: async hex => signMessage(Buffer.from(hex, 'hex'), w.server)}}).loadJSON(saved);
  assert.deepEqual(again.toJSON(), saved);
  assert.deepEqual(await again.room(env.mandate_id), room);
  assert.deepEqual(again.current(w.agent.id), w.book.current(w.agent.id));
  assert.equal(again.paidOnPair(w.agent.id, c.id), 200_000);
  assert.throws(() => again.loadJSON({protocol: 'valun-mandate-book/1', mandates: [], current_of: {[w.agent.id]: env.mandate_id}, deals: [], calls: []}), /names .* as current/);
});
