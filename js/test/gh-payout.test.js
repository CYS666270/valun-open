// Wave 34 (WIRE-SPEC-W34 section 4.2): the author-verified GitHub claim payout. findVerifiedAuthorClaim and
// renderClaimPayoutMarkdown answer spec/vectors/gh-payout.json exactly as the Python client does (python/tests/
// test_gh_payout.py runs the same cases): a third party's comment never front-runs the contributor's Valun-Claim line.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import {findVerifiedAuthorClaim, renderClaimPayoutMarkdown, gh, GitHubClient, GitHubError} from '../src/index.js';
import {fakeFetch} from './helpers.js';

const VECTORS = JSON.parse(readFileSync(new URL('../../spec/vectors/gh-payout.json', import.meta.url), 'utf8'));
const REPO = 'fitzss/valun-open', ISSUE = 42, URL_ = `https://github.com/${REPO}/issues/${ISSUE}`;

function expand(page) {
  const filler = [];
  for (let i = 0; i < (page.pad || 0); i++) {
    filler.push({id: 900000 + i, user: {login: 'mallory', type: 'User'}, body: 'Valun-Claim: mallory',
      html_url: `${URL_}#issuecomment-${900000 + i}`, created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z'});
  }
  return [...filler, ...(page.items || [])];
}

/** GitHub as a vector case shows it; records each call as the Python fake does. */
function fakeGitHub(issue, pages, raw) {
  const calls = [];
  return {
    calls,
    async getIssue(repo, number) { calls.push(['issue', repo, number]); return issue; },
    async listIssueComments(_repo, _number, page, perPage) {
      calls.push(['comments', page, perPage]);
      if (raw !== undefined && raw !== null) return raw;
      return page <= pages.length ? expand(pages[page - 1]) : [];
    },
  };
}

const T0 = '2026-12-01T10:00:00Z', T1 = '2026-12-01T11:00:00Z';
const USER_IDS = {'alice-dev': 51001, mallory: 66601, fitzss: 10001};
const comment = (id, login, body, type = 'User', updated = T0) => ({id, user: {login, type, id: USER_IDS[login] ?? 77701}, body,
  html_url: `${URL_}#issuecomment-${id}`, created_at: T0, updated_at: updated});
const ISSUE_DOC = {number: ISSUE, user: {login: 'fitzss', type: 'User'}, body: 'Bounty: 5 Credits.', html_url: URL_};

test('the vectors pin the same page size and page limit', () => {
  assert.equal(VECTORS.protocol, 'valun-gh-payout-vectors/1');
  assert.equal(VECTORS.claim_page_size, gh.CLAIM_PAGE_SIZE);
  assert.equal(VECTORS.claim_pages_max, gh.CLAIM_PAGES_MAX);
  assert.ok(VECTORS.claims.length >= 25);
  assert.ok(VECTORS.markdown.length >= 30);
});

test('findVerifiedAuthorClaim answers every claim vector as the Python client does', async t => {
  for (const c of VECTORS.claims) {
    await t.test(c.name, async () => {
      const g = fakeGitHub(c.issue, c.pages, c.comments_raw);
      let got;
      try {
        got = {result: await findVerifiedAuthorClaim(g, c.repo ?? REPO, c.number ?? ISSUE, c.author)};
      } catch (e) {
        assert.ok(e instanceof GitHubError, String(e));
        got = {error: e.code};
      }
      got.calls = g.calls;
      assert.deepEqual(got, c.expect);
    });
  }
});

test('renderClaimPayoutMarkdown is byte for byte the Python comment', async t => {
  for (const c of VECTORS.markdown) {
    await t.test(c.name, () => {
      const md = 'client_pin' in c ? renderClaimPayoutMarkdown(c.report, c.client_pin) : renderClaimPayoutMarkdown(c.report);
      assert.equal(md, c.markdown.replace(/(valun gh accept-payout vd_[0-9a-f]{16})(?! --wait)/g, '$1 --wait'));
    });
  }
  assert.throws(() => renderClaimPayoutMarkdown({status: 'paid'}, 'valun>=0.8'), TypeError);
});

test('a third party cannot front-run the contributor, before or after their claim', async () => {
  const g = fakeGitHub(ISSUE_DOC, [{items: [comment(1, 'mallory', 'Valun-Claim: mallory'), comment(2, 'alice-dev', 'Valun-Claim: alice'),
    comment(3, 'mallory', 'Valun-Claim: mallory'), comment(4, 'alice-dev', 'Valun-Claim: eve', 'Bot'),
    comment(5, 'аlice-dev', 'Valun-Claim: eve'), comment(6, 'alice-dev2', 'Valun-Claim: eve')]}]);
  const got = await findVerifiedAuthorClaim(g, REPO, ISSUE, 'ALICE-DEV');
  assert.equal(got.ok, true);
  assert.equal(got.claim, 'alice');
  assert.equal(got.comment_url, `${URL_}#issuecomment-2`);
  assert.equal(got.github_author, 'alice-dev');

  const none = await findVerifiedAuthorClaim(fakeGitHub(ISSUE_DOC, [{items: [comment(1, 'mallory', 'Valun-Claim: alice')]}]), REPO, ISSUE, 'alice-dev');
  assert.deepEqual([none.ok, none.code, none.claim], [false, 'not_found', null]);
});

test('an edit counts only on a comment, and the claim carries the numeric GitHub user id', async () => {
  const edited = await findVerifiedAuthorClaim(fakeGitHub(ISSUE_DOC, [{items: [comment(2, 'alice-dev', 'Valun-Claim: alice', 'User', T1)]}]),
    REPO, ISSUE, 'alice-dev');
  assert.deepEqual([edited.ok, edited.edited, edited.github_user_id], [true, true, 51001]);
  const mine = {...ISSUE_DOC, user: {login: 'alice-dev', type: 'User', id: 51001}, body: 'Valun-Claim: alice', created_at: T0, updated_at: T1};
  const body = await findVerifiedAuthorClaim(fakeGitHub(mine, [{items: [comment(1, 'mallory', 'Valun-Claim: mallory')]}]), REPO, ISSUE, 'alice-dev');
  assert.deepEqual([body.ok, body.source, body.edited, body.github_user_id], [true, 'body', false, 51001]);

  const md = renderClaimPayoutMarkdown({status: 'claim_unreadable', repo: REPO, issue: ISSUE, github_author: 'alice-dev', claim_code: 'edited'});
  assert.ok(md.includes('cannot be used: the claim was edited after it was posted; ask `alice-dev` to post it again in a new comment.'));
  const moved = renderClaimPayoutMarkdown({status: 'claim_changed', github_author: 'alice-dev', claim: 'alice', new_claim: 'alice', user_changed: true});
  assert.ok(moved.includes('`alice-dev` is now another GitHub account'));
});

test('listIssueComments asks api.github.com for one page of 100, and refuses a page out of range', async () => {
  const f = fakeFetch({[`GET /repos/${REPO}/issues/${ISSUE}/comments?per_page=100&page=2`]: {body: []}}, 'https://api.github.com');
  const client = new GitHubClient({token: 'ghp_test', fetch: f});
  assert.deepEqual(await client.listIssueComments(REPO, ISSUE, 2), []);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, `https://api.github.com/repos/${REPO}/issues/${ISSUE}/comments?per_page=100&page=2`);
  for (const bad of [0, 101, 1.5, true]) assert.throws(() => client.listIssueComments(REPO, ISSUE, bad), GitHubError);

  const all = fakeFetch(key => {
    if (key === `GET /repos/${REPO}/issues/${ISSUE}`) return {body: ISSUE_DOC};
    if (key.startsWith(`GET /repos/${REPO}/issues/${ISSUE}/comments?per_page=100&page=1`)) return {body: [comment(7, 'alice-dev', 'Valun-Claim: alice')]};
    return null;
  }, 'https://api.github.com');
  const found = await findVerifiedAuthorClaim(new GitHubClient({token: 'ghp_test', fetch: all}), REPO, ISSUE, 'alice-dev');
  assert.equal(found.claim, 'alice');
  assert.equal(all.calls.length, 2);
});
