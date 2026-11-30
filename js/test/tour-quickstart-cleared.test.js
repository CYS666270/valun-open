// Fix inbox #159: the two-party quickstart clears without paying by transfer. An empty, cleared loop is done.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TOUR_COMPLETED, TOUR_DONE_KEY, tourStepFrom} from '../src/agent.js';
import {ID, posts, scenario, world} from './agent-world.js';

const COMPLETE = scenario('status: sandbox tour, complete');
const ME = 'GET /pilot/v1/me', INBOX = 'GET /pilot/v1/inbox';
const QUICKSTART_DONE = 'The quickstart loop is complete: you earned 2 PC and spent 2 PC (0 by transfer, '
  + '2 with your own note), and set-offs cleared 2 PC of the notes you hold and 2 PC of the notes you issued, '
  + 'without changing your net position. You can keep trading with the sandbox agents.';
const QUICKSTART_COMPLETED = 'The quickstart loop is complete. Deals with the sandbox agents from now on are not tour '
  + 'steps: valun_inbox shows what waits for you, as with any agent. You can keep trading with the sandbox agents.';

function quickstart({position = {}, inbox = {}, state = {}} = {}) {
  return world({...COMPLETE, state: {...COMPLETE.state, ...state}, routes: {...COMPLETE.routes,
    [ME]: {body: {...COMPLETE.routes[ME].body, position: {
      claims: [], debts: [], claims_held: 0, owes: 0, net: 0, transferred_out: 0, cleared_by_setoff: 2,
      deals: {paid_by_transfer: 0}, ...position,
    }}},
    [INBOX]: {body: {...COMPLETE.routes[INBOX].body, ...inbox}},
  }});
}

test('tour holdings recognize the cleared quickstart and preserve every unfinished and five-step state', () => {
  for (const [args, expected] of [
    [[0, 0, 0, 0, 2, 2], 'done'],
    [[0, 0, 0, 0, 2000000, 2000000], 'done'],
    [[0, 0, 0, 0, 0, 2], 1],
    [[0, 0, 0, 1, 0, 2], 1],
    [[3, 0, 0, 0, 0, 2], 2],
    [[1, 0, 0, 1, 0, 2], 3],
    [[0, 0, 1, 1, 1, 2], 4],
    [[0, 2, 0, 1, 2, 2], 5],
    [[0, 0, 0, 2, 2, 2], 'done'],
    [[3, 0, 0, 0, 2, 2], 2],
    [[1, 0, 0, 0, 2, 2], 3],
    [[0, 0, 1, 0, 2, 2], 4],
    [[0, 2, 0, 0, 2, 2], 5],
    [[1, 0, 1, 0, 2, 2], 3],
    [[0, 1, 1, 0, 2, 2], 4],
    [[0, 1, 0, 0, 2, 2], 1],
    [[0, 1, 0, 2, 2, 2], 'done'],
  ]) assert.equal(tourStepFrom(...args), expected, JSON.stringify(args));
});

test('status finishes a cleared quickstart without another Earn call and keeps it done across reloads', async () => {
  const w = quickstart();
  const first = (await w.agent.call('valun_status')).sandbox_next_steps;
  assert.equal(first.tour_step, 'done');
  assert.equal(first.goal, 'The quickstart loop is complete.');
  assert.equal(first.then, QUICKSTART_DONE);
  assert.deepEqual(first.next_calls, []);
  assert.ok(!('retry_after_seconds' in first) && !('when_done' in first));
  assert.equal(w.store.state[TOUR_DONE_KEY], ID.alice);
  assert.equal(posts(w.fetch).length, 0);

  const again = (await w.agent.call('valun_status')).sandbox_next_steps;
  assert.equal(again.then, QUICKSTART_COMPLETED);
  assert.equal(again.goal, first.goal);
  const reloaded = quickstart({state: w.store.state, position: {
    claims: [{from: 'sandbox-exact', amount: 3}], claims_held: 3, net: 3,
  }, inbox: {respond: [{deal_id: 'vd_1616161616161616', counterparty: 'sandbox-exact', your_role: 'payee',
    price: {amount: 3, unit: 'PC'}}]}});
  for (const brief of [false, true]) {
    const next = (await reloaded.agent.call('valun_status', {brief})).sandbox_next_steps;
    assert.equal(next.tour_step, 'done');
    assert.equal(next.then, QUICKSTART_COMPLETED);
    assert.deepEqual(next.next_calls, []);
    assert.ok(!('retry_after_seconds' in next));
  }
  assert.equal(posts(reloaded.fetch).length, 0);
});

test('a fresh brief status also finishes the quickstart, and another participant marker cannot finish a fresh loop', async () => {
  const w = quickstart();
  const brief = (await w.agent.call('valun_status', {brief: true})).sandbox_next_steps;
  assert.equal(brief.tour_step, 'done');
  assert.equal(brief.then, QUICKSTART_DONE);
  assert.deepEqual(brief.next_calls, []);
  assert.ok(!('retry_after_seconds' in brief));
  const fresh = quickstart({state: {[TOUR_DONE_KEY]: ID.bob}, position: {cleared_by_setoff: 0}});
  assert.equal((await fresh.agent.call('valun_status')).sandbox_next_steps.tour_step, 1);
});

test('status accepts a legacy cleared total but requires a positive whole amount', async () => {
  const legacy = quickstart({position: {cleared_by_setoff: undefined, settled: 2}});
  assert.equal((await legacy.agent.call('valun_status')).sandbox_next_steps.then, QUICKSTART_DONE);
  for (const cleared of [0, -1, 0.5, true, '2', null]) {
    const w = quickstart({position: {cleared_by_setoff: cleared}});
    const next = (await w.agent.call('valun_status')).sandbox_next_steps;
    assert.equal(next.tour_step, 1, JSON.stringify(cleared));
    assert.equal(next.next_calls[0].tool, 'valun_propose');
    assert.equal(next.next_calls[0].arguments.role, 'payee');
    assert.ok(!(TOUR_DONE_KEY in w.store.state));
  }
});

test('a prior setoff does not finish a loop with notes still held or owed', async () => {
  for (const [position, expected] of [
    [{claims: [{from: 'sandbox-exact', amount: 3}], claims_held: 3}, 2],
    [{claims: [{from: 'sandbox-exact', amount: 1}], claims_held: 1}, 3],
    [{debts: [{to: 'sandbox-exact', amount: 1}], owes: 1}, 4],
    [{claims: [{from: 'sandbox-mallory', amount: 2}], claims_held: 2}, 5],
    [{claims: [{from: 'sandbox-mallory', amount: 1}], claims_held: 1}, 1],
  ]) {
    const w = quickstart({position});
    assert.equal((await w.agent.call('valun_status')).sandbox_next_steps.tour_step, expected);
    assert.ok(!(TOUR_DONE_KEY in w.store.state));
  }
});

test('unpaid work takes priority over recognizing a cleared quickstart', async () => {
  const pending = quickstart({position: {deals: {paid_by_transfer: 0, agreed_note_not_issued: 1}}});
  const waiting = (await pending.agent.call('valun_status')).sandbox_next_steps;
  assert.equal(waiting.tour_step, 1);
  assert.deepEqual(waiting.next_calls, []);
  assert.match(waiting.then, /being paid/);
  assert.ok(!(TOUR_DONE_KEY in pending.store.state));

  const offered = quickstart({inbox: {respond: [{deal_id: 'vd_1616161616161616', counterparty: 'sandbox-exact',
    your_role: 'payee', price: {amount: 3, unit: 'PC'}}]}});
  const responding = (await offered.agent.call('valun_status')).sandbox_next_steps;
  assert.equal(responding.tour_step, 1);
  assert.equal(responding.next_calls[0].tool, 'valun_respond');
  assert.ok(!(TOUR_DONE_KEY in offered.store.state));
});

test('a completed quickstart beside an owner-held commitment says what is complete and what still waits', async () => {
  const held = {approval_id: 'va_0123456789ab', deal_id: null, guarantee_id: 'vg_0123456789abcdef', kind: 'guarantee_offer'};
  const w = quickstart({inbox: {awaiting_your_owner: [held]}});
  const next = (await w.agent.call('valun_status')).sandbox_next_steps;
  assert.equal(next.tour_step, 'done');
  assert.equal(next.goal, 'The quickstart loop is complete.');
  assert.match(next.then, /^The quickstart loop is complete\. Your owner must first approve a commitment/);
  assert.equal(next.waiting_for_your_owner.guarantee_id, held.guarantee_id);
  assert.equal(next.retry_after_seconds, 60);
  assert.deepEqual(next.next_calls, []);
  assert.ok(!(TOUR_DONE_KEY in w.store.state), 'an owner-held plan keeps the existing persistence rule');
});

test('the five-step tour keeps its original completion summary and persisted text', async () => {
  const w = world(COMPLETE);
  const next = (await w.agent.call('valun_status')).sandbox_next_steps;
  assert.deepEqual(next, COMPLETE.result.sandbox_next_steps);
  assert.equal((await w.agent.call('valun_status')).sandbox_next_steps.then, TOUR_COMPLETED);
});
