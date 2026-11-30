// M-134: pair and portable guarantee choices retain exact arguments in both views.
import test from 'node:test';
import assert from 'node:assert/strict';
import {ID, posts, scenario, world} from './agent-world.js';

const D1 = 'vd_d1d1d1d1d1d1d1d1', D2 = 'vd_d2d2d2d2d2d2d2d2';
const SECOND = 'evaluate_offer: the QUEUE 388 second-hand offer';
const OWN = 'evaluate_offer: an own-note offer covered by guarantees naming you';
async function ask({name = SECOND, brief = false, edit = () => {}} = {}) {
  const sc = structuredClone(scenario(name));
  edit(sc.routes);
  const w = world(sc), out = await w.agent.call(sc.tool, {...sc.args, brief});
  assert.deepEqual(posts(w.fetch), []);
  return out.accounting.decision_options.ask_for_cover;
}

test('second-hand pair and portable choices in full and brief output', async () => {
  for (const brief of [false, true]) {
    const a = await ask({brief});
    assert.deepEqual(a.args, {issuer: 'frank', creditor: 'alice', cap: 5_000_000, scope: 'creditor',
      due_in_hours: 72, callable_for_hours: 168});
    assert.deepEqual(a.portable_args, {...a.args, creditor: 'bob', scope: 'current_holder_of_deal', origin_deal_id: D1});
    assert.match(a.means, /pair guarantee naming you as creditor/);
    assert.match(a.means, /current holder/);
    assert.match(a.means, /follows the note to you/);
    assert.match(a.or_decline.args.reason, /pair guarantee naming me as creditor/);
    assert.match(a.or_decline.args.reason, /follows the note to me/);
  }
});

test('pointer supplies origin when the note receipt is unavailable', async () => {
  const a = await ask({brief: true, edit: routes => {
    routes[`GET /pilot/v1/deals/${D1}/receipt?holder=${ID.bob}`] = {status: 404,
      body: {error: 'not_found', message: 'not disclosed'}};
  }});
  assert.equal(a.portable_args.origin_deal_id, D1);
  assert.equal(a.portable_args.creditor, 'bob');
});

test('unknown and malformed origins yield only a creditor guarantee', async () => {
  for (const pointer of [null, {receipts: [{origin_deal_id: 'untrusted text', units: 25_000_000}]}]) {
    const a = await ask({edit: r => { r[`GET /pilot/v1/deals/${D2}`].body.payment_issuer.note_receipt = pointer; }});
    assert.equal(a.args.scope, 'creditor');
    assert.ok(!Object.hasOwn(a, 'portable_args'));
  }
});

test('own-note choices name the payee as creditor', async () => {
  for (const brief of [false, true]) {
    const a = await ask({name: OWN, brief});
    assert.deepEqual([a.args.issuer, a.args.creditor, a.args.scope], ['bob', 'alice', 'creditor']);
    assert.ok(!Object.hasOwn(a.args, 'origin_deal_id'));
    assert.ok(!Object.hasOwn(a, 'portable_args'));
  }
});
