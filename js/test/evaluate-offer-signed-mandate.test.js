// A mandated payer: three real signatures, binding and unsigned owner-cover room.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {basis, bytesToHex, statements, termsHash} from '../src/index.js';
import {mandateIdOf, mandateStatements} from '../src/records.js';
import {ID, KEYS, T0, posts, scenario, world} from './agent-world.js';

const OWN = 'evaluate_offer: an own-note offer covered by guarantees naming you';
const iso = delta => new Date(T0 + delta).toISOString();
const sign = (who, text) => bytesToHex(basis.sign(new TextEncoder().encode(text), KEYS[who].secret));
const flip = sig => sig.slice(0, -1) + (sig.at(-1) === '0' ? '1' : '0');
function evidence(edit = () => {}, room = null, editBody = () => {}) {
  const sc = structuredClone(scenario(OWN)), routes = sc.routes;
  const deal = routes[`GET /pilot/v1/deals/${sc.args.deal_id}`].body;
  const body = JSON.parse(fs.readFileSync(new URL('../../python/tests/fixtures/mandate-v1.json', import.meta.url))).body;
  Object.assign(body, {tracker_nft_id: deal.current.terms.tracker_nft_id, valid_from: iso(-3_600_000),
    expires_at: iso(30 * 86_400_000), owner: {participant_id: ID.erin, pubkey: KEYS.erin.pubkey},
    agent: {participant_id: ID.bob, pubkey: KEYS.bob.pubkey}});
  body.scope.categories = ['research'];
  Object.assign(body.caps, {per_deal: 30_000_000, outstanding: 60_000_000, per_period: 120_000_000});
  Object.assign(body.backing.owner_cover, {cap_total: 20_000_000, expires_at: iso(60 * 86_400_000)});
  editBody(body);
  const agent = Object.keys(ID).find(name => ID[name] === body.agent.participant_id);
  const at = iso(-1_800_000), stmt = mandateStatements(body, {recorded_at: at});
  const envelope = {mandate_id: mandateIdOf(body), body, signatures: {grant: sign('erin', stmt.grant), ack: sign(agent, stmt.ack),
    record: {recorded_at: at, server_pubkey: KEYS.carol.pubkey, signature: sign('carol', stmt.record)}}, revocation: null};
  edit(envelope);
  routes['GET /pilot/v1/info'].body.mandate_record_pubkey = KEYS.carol.pubkey;
  deal.current.terms.mandate = {mandate_id: envelope.mandate_id, category: 'research'};
  deal.current.terms_hash = termsHash(deal.current.terms);
  deal.current.signature = sign('bob', statements.propose(deal.current.terms_hash));
  routes['GET /pilot/v1/guarantees'].body = {guarantees: []};
  routes[`GET /pilot/v1/mandates/${envelope.mandate_id}`] = {body: {mandate: envelope, status: 'active',
    room: room === null ? {} : {cover: room}}};
  return sc;
}
async function packet(sc, brief = false) {
  const w = world(structuredClone(sc)), out = await w.agent.call(sc.tool, {...sc.args, brief});
  assert.deepEqual(posts(w.fetch), []);
  return out;
}

test('three signatures and bound available owner cover survive brief', async () => {
  const sc = evidence(undefined, {available: 80_000_000});
  for (const brief of [false, true]) {
    const out = await packet(sc, brief), m = out.counterparty.signed_mandate;
    assert.equal(m.verified_for_offer, true, JSON.stringify(m));
    assert.ok(Object.values(m.binding_checks).every(Boolean));
    const checks = Object.fromEntries(m.verification.checks.map(c => [c.name, c.ok]));
    for (const kind of ['grant', 'ack', 'record', 'server_key']) assert.equal(checks[kind], true);
    assert.equal(m.owner_cover.bound_to_offer, true);
    assert.equal(m.owner_cover.available, 20_000_000);
    assert.equal(m.owner_cover.available_source, 'unsigned_server_room');
    assert.equal(m.owner_cover.covered_for_you, 0);
    assert.equal(out.accounting.covered_for_you, 0);
    assert.equal(Object.hasOwn(m, 'envelope'), !brief);
  }
});

test('signed cap with absent live room leaves available cover unknown', async () => {
  const cover = (await packet(evidence())).counterparty.signed_mandate.owner_cover;
  assert.equal(cover.cap_total, 20_000_000);
  assert.equal(cover.available, null);
  assert.equal(cover.available_source, null);
});

test('each broken signature fails closed in full and brief', async () => {
  for (const kind of ['grant', 'ack', 'record']) {
    const sc = evidence(e => {
      if (kind === 'record') e.signatures.record.signature = flip(e.signatures.record.signature);
      else e.signatures[kind] = flip(e.signatures[kind]);
    }, {available: 10_000_000});
    for (const brief of [false, true]) {
      const out = await packet(sc, brief), m = out.counterparty.signed_mandate;
      assert.equal(m.verified_for_offer, false);
      assert.equal(out.cryptographic_proof.failed, true);
      assert.equal(out.accounting.decision_options.accept.available, false);
      assert.equal(m.owner_cover.available, null);
    }
  }
});

test('offer category and pinned server key are checked', async () => {
  for (const field of ['category', 'server_key']) {
    const sc = evidence();
    if (field === 'category') {
      const cur = sc.routes[`GET /pilot/v1/deals/${sc.args.deal_id}`].body.current;
      cur.terms.mandate.category = 'unapproved';
      cur.terms_hash = termsHash(cur.terms);
      cur.signature = sign('bob', statements.propose(cur.terms_hash));
    } else sc.routes['GET /pilot/v1/info'].body.mandate_record_pubkey = KEYS.erin.pubkey;
    const out = await packet(sc);
    assert.equal(out.counterparty.signed_mandate.verified_for_offer, false);
    assert.equal(out.cryptographic_proof.failed, true);
  }
});

test('valid signatures do not make foreign or expired mandates usable', async () => {
  const edits = [body => { body.agent = {participant_id: ID.carol, pubkey: KEYS.carol.pubkey}; },
    body => { Object.assign(body, {valid_from: iso(-7_200_000), expires_at: iso(-3_600_000)}); }];
  for (const edit of edits) {
    const out = await packet(evidence(undefined, {available: 10_000_000}, edit), true), m = out.counterparty.signed_mandate;
    assert.equal(m.verification.ok, true);
    assert.equal(m.verified_for_offer, false);
    assert.equal(m.owner_cover.available, null);
    assert.equal(out.accounting.decision_options.accept.available, false);
  }
});
