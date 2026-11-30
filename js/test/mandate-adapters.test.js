import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import {ValunAgent, valunTools, schemas} from '../src/index.js';

const vector = JSON.parse(fs.readFileSync(new URL('../../python/tests/fixtures/mandate-v1.json', import.meta.url), 'utf8'));
const key = vector.signatures.record.server_pubkey, mid = vector.mandate_id, cid = 'vmc_' + '12'.repeat(8);
const room = {room_left: 1500000, reserved_by_offers: 500000, per_period: {room_left: 3500000}, cover: {available: 2000000}};

function world() {
  const calls = [];
  const client = {
    state: {server: 'https://valun.invalid', mandate_record_pubkey: key, network: 'valun-testnet-1'},
    connected: true, participantId: vector.body.owner.participant_id, pubkey: vector.body.owner.pubkey,
    unit: 'nanoERG', network: 'valun-testnet-1',
    async deal() {}, async complete() {},
    async me() { return {participant: {id: vector.body.agent.participant_id}, mandate: {}, mandate_version: 1,
      position: {}, authority: 'agent', signed_mandate: vector, mandate_room: room}; },
    async info() { return {network: 'valun-testnet-1', unit: 'nanoERG', features: [], mandate_record_pubkey: key}; },
    async getMandate() { return {mandate: vector, status: 'active', room}; },
    async request() { return {amount: 250, recipient_pubkey: vector.body.agent.pubkey}; },
    async callMandateCover(...args) { calls.push(['call', ...args]); return {call: {amount: 250}}; },
    async honorMandateCover(...args) { calls.push(['honor', ...args]); return {call: {state: 'honored'}}; },
  };
  return {client, calls, agent: new ValunAgent(client, {processConsents: false})};
}

test('status keeps signed mandate, verification and room in full and brief modes', async () => {
  const {agent} = world();
  for (const brief of [false, true]) {
    const out = await agent.call('valun_status', {brief});
    assert.deepEqual(out.signed_mandate, vector);
    assert.deepEqual(out.mandate_room, room);
    assert.equal(out.mandate_verification.ok, true);
  }
});

test('mandate actions dispatch and honors bind exact amount and recipient for approval', async () => {
  const {agent, calls} = world();
  for (const action of ['show', 'verify', 'call_cover']) assert.equal(await agent.isCommitment('valun_mandate', {action}), false);
  for (const action of ['honor_cover', 'HONOR']) assert.equal(await agent.isCommitment('valun_mandate', {action}), true);
  const verified = await agent.call('valun_mandate', {action: 'verify', envelope: JSON.stringify(vector)});
  assert.equal(verified.ok, true);
  const duplicate = JSON.stringify(vector).replace('"protocol":', '"protocol":"bad","protocol":');
  assert.equal((await agent.call('valun_mandate', {action: 'verify', envelope: duplicate})).ok, false);
  await agent.call('valun_mandate', {action: 'call_cover', mandate_id: mid, deal_id: 'vd_' + '34'.repeat(8), amount: 250});
  assert.deepEqual(calls[0], ['call', mid, 'vd_' + '34'.repeat(8), 250]);
  const prepared = await agent.prepare('valun_mandate', {action: 'honor_cover', mandate_id: mid, call_id: cid});
  assert.equal(prepared.args.expected_amount, 250);
  assert.ok(prepared.text.includes(vector.body.agent.pubkey));
  await agent.call('valun_mandate', prepared.args);
  assert.deepEqual(calls[1], ['honor', mid, cid, {expectedAmount: 250, expectedRecipientPubkey: vector.body.agent.pubkey}]);
  await assert.rejects(agent.prepare('valun_mandate', {...prepared.args, expected_amount: 251}), {code: 'approval_unbound'});
});

test('framework tools expose compact mandate actions and approve honors', async () => {
  const {agent, calls} = world();
  let approved = null;
  const tools = valunTools(agent, {compact: true, approve: async (text, name, args) => { approved = {text, name, args}; return true; }});
  const tool = tools.find(t => t.name === 'valun_mandate');
  assert.deepEqual(tool.parameters, schemas.forNetwork(null, true).find(t => t.name === 'valun_mandate').parameters);
  assert.equal((await tool.execute({action: 'show', mandate_id: mid})).mandate.mandate_id, mid);
  assert.equal(approved, null);
  assert.equal((await tool.execute({action: 'honor_cover', mandate_id: mid, call_id: cid})).call.state, 'honored');
  assert.equal(approved.args.expected_amount, 250);
  assert.equal(calls.length, 1);
});
