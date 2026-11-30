// Guarantee memos are signed free text; display the enforced scope beside them without changing signed inputs.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ValunAgent} from '../src/index.js';
import {guaranteeBrief} from '../src/agent.js';

const GID = 'vg_' + '12'.repeat(8), ORIGIN = 'vd_' + '34'.repeat(8);
const PEOPLE = {backer: {id: 'vp_' + 'a1'.repeat(6), handle: 'backer'},
  issuer: {id: 'vp_' + 'b2'.repeat(6), handle: 'issuer'}, creditor: {id: 'vp_' + 'c3'.repeat(6), handle: 'creditor'}};
const MEMO = 'Cover this note wherever it goes.\nA backer-written promise.';
const CAVEAT = "Free-text backer memo (signed as written); enforced scope is creditor-bound: covers issuer's "
  + 'direct tracker debt to creditor (not a specific note) and does not follow transferred notes.';
const DEAL_CAVEAT = ' Only the deals named in the signed terms are covered.';
const freeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};
const guarantee = () => ({guarantee_id: GID, state: 'active', your_role: 'creditor', ...structuredClone(PEOPLE),
  terms: {protocol: 'valun-guarantee/1', note: MEMO, ...structuredClone(PEOPLE)}, terms_hash: 'ab'.repeat(32),
  cap: 5, calls: [], next_actions: ['call'], covers: 'issuer_debt_to_creditor', what_this_means: 'A capped promise.'});

function agentFor(view = guarantee()) {
  return new ValunAgent({
    connected: true, participantId: PEOPLE.backer.id, unit: 'nanoERG', network: 'valun-testnet-1',
    async deal() { throw new Error('unexpected deal read'); },
    async complete() { throw new Error('display must not sign'); },
    async info() { return {features: []}; },
    async directory() { return Object.values(PEOPLE); },
    async guarantee(id) { assert.equal(id, GID); return view; },
    async guarantees() { return [view]; },
    async verifyGuarantee(g) { assert.equal(g, view); return {terms: g.terms, terms_hash: g.terms_hash}; },
  }, {processConsents: false});
}

test('guarantee brief keeps a signed memo beside its creditor-bound scope without mutating the view', () => {
  const view = guarantee(), before = structuredClone(view);
  freeze(view);
  const out = guaranteeBrief(view);
  assert.equal(out.note, MEMO, 'fall back to the signed terms memo');
  assert.equal(out.note_scope_caveat, CAVEAT);
  assert.equal(out.terms_hash, view.terms_hash);
  assert.deepEqual(out.next_actions, view.next_actions);
  assert.deepEqual(out.calls, []);
  assert.deepEqual(view, before);
  assert.equal(Object.hasOwn(view, 'note'), false);
  assert.equal(Object.hasOwn(view.terms, 'note_scope_caveat'), false);
  const topLevel = {...view, note: 'The displayed memo.'};
  assert.equal(guaranteeBrief(topLevel).note, topLevel.note);
  assert.equal(guaranteeBrief(topLevel).note_scope_caveat, CAVEAT);
});

test('guarantee caveat preserves supplied text and respects portable scope and empty memos', () => {
  for (const scope of ['creditor', 'current_holder_of_deal']) {
    for (const location of ['view', 'terms']) {
      const view = guarantee();
      view.terms.scope = scope;
      (location === 'view' ? view : view.terms).note_scope_caveat = 'Server-supplied scope explanation.';
      assert.equal(guaranteeBrief(freeze(view)).note_scope_caveat, 'Server-supplied scope explanation.');
    }
  }
  const portable = guarantee();
  portable.terms.scope = 'current_holder_of_deal';
  portable.scope = 'creditor';
  assert.equal(Object.hasOwn(guaranteeBrief(portable), 'note_scope_caveat'), false, 'signed scope takes precedence');
  assert.equal(guaranteeBrief(portable).note, MEMO);
  assert.equal(Object.hasOwn(guaranteeBrief({note: MEMO, scope: 'current_holder_of_deal'}), 'note_scope_caveat'), false);
  for (const note of ['', null, undefined]) {
    const view = guarantee();
    view.terms.note = note;
    assert.equal(Object.hasOwn(guaranteeBrief(view), 'note_scope_caveat'), false);
  }
  assert.equal(guaranteeBrief({note: MEMO, terms: {issuer: 'alice', creditor: {id: PEOPLE.creditor.id}}}).note_scope_caveat,
    `Free-text backer memo (signed as written); enforced scope is creditor-bound: covers alice's direct tracker debt to ${PEOPLE.creditor.id} `
      + '(not a specific note) and does not follow transferred notes.');
});

test('guarantee detail and list show the caveat while preserving the original signed terms', async () => {
  for (const portable of [false, true]) {
    const view = guarantee();
    if (portable) view.terms.scope = 'current_holder_of_deal';
    const before = structuredClone(view), agent = agentFor(freeze(view));
    const full = await agent.call('valun_guarantees', {guarantee_id: GID});
    const list = await agent.call('valun_guarantees', {});
    for (const out of [full, list.guarantees[0]]) {
      assert.equal(out.note, MEMO);
      assert.equal(out.note_scope_caveat, portable ? undefined : CAVEAT);
      assert.equal(out.terms_hash, view.terms_hash);
    }
    assert.deepEqual(full.terms, before.terms);
    assert.deepEqual(full.checked_by_your_client, {terms_hash_recomputed: view.terms_hash, backer_signature_valid: true});
    assert.deepEqual(view, before);
  }
});

test('deal-restricted creditor memos name the restriction without rewriting supplied caveats', async () => {
  for (const location of ['view', 'terms']) {
    const view = guarantee();
    (location === 'view' ? view : view.terms).deals = [ORIGIN];
    assert.equal(guaranteeBrief(view).note_scope_caveat, CAVEAT + DEAL_CAVEAT);
    view.note_scope_caveat = 'Server-supplied scope explanation.';
    assert.equal(guaranteeBrief(view).note_scope_caveat, view.note_scope_caveat);
  }
  const args = {issuer: 'issuer', creditor: 'creditor', cap: 5, due_in_hours: 0, note: MEMO, deals: [ORIGIN]};
  const prepared = await agentFor().prepare('valun_offer_guarantee', freeze(args));
  const prefix = 'Scope of the guarantee (quoted exactly): ';
  assert.deepEqual(JSON.parse(prepared.text.split('\n').at(-1).slice(prefix.length)),
    {note_scope_caveat: CAVEAT + DEAL_CAVEAT});
  assert.deepEqual(prepared.args.deals, [ORIGIN]);
  assert.equal(Object.hasOwn(prepared.args, 'note_scope_caveat'), false);
});

test('guarantee approval keeps the original memo line and quotes its scope on the adjacent line', async () => {
  for (const portable of [false, true]) {
    for (const note of [MEMO, '']) {
      const args = {issuer: 'issuer', creditor: 'creditor', cap: 5, due_in_hours: 0, note,
        ...(portable ? {scope: 'current_holder_of_deal', origin_deal_id: ORIGIN} : {})};
      const before = structuredClone(args);
      const prepared = await agentFor().prepare('valun_offer_guarantee', freeze(args));
      const prefix = 'Note written by your agent (quoted exactly): ';
      const lines = prepared.text.split('\n'), memoIndex = lines.findIndex(line => line.startsWith(prefix));
      assert.ok(memoIndex >= 0);
      assert.deepEqual(JSON.parse(lines[memoIndex].slice(prefix.length)), {note});
      if (!portable && note) {
        const scopePrefix = 'Scope of the guarantee (quoted exactly): ';
        assert.equal(memoIndex, lines.length - 2);
        assert.ok(lines[memoIndex + 1].startsWith(scopePrefix));
        assert.deepEqual(JSON.parse(lines[memoIndex + 1].slice(scopePrefix.length)), {note_scope_caveat: CAVEAT});
      } else {
        assert.equal(memoIndex, lines.length - 1);
        assert.equal(prepared.text.includes('note_scope_caveat'), false);
      }
      assert.deepEqual(prepared.args, {...before, issuer: PEOPLE.issuer.id, creditor: PEOPLE.creditor.id});
      assert.deepEqual(args, before);
      assert.equal(Object.hasOwn(prepared.args, 'note_scope_caveat'), false);
    }
  }
});
