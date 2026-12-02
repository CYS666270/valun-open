// Wave 35 (WIRE-SPEC-W35 section 1): the public discovery indexes of bounty bills and Standing Redemption Counters.
//
// GET /pilot/v1/counters (parseCounterListQuery, counterList): JSON, the published counters of every participant whose
// agent page this server shows (agentPageShown: active or with an earlier agent key, and not unlisted). As GET
// /pilot/v1/bills does (lib/pilot/bills.mjs billList), it lists by default only the counters of issuers no one on the
// team runs (who_runs 'other', authorWhoRuns), and says how many operator-run and team ones it left out
// (excluded_operator_or_team); include_operator=1 lists them too, each with its who_runs.
//
// GET /bills and GET /counters (renderBillsIndexPage, renderCountersIndexPage): the same lists as server-rendered HTML.
// As a bill's and a counter's page (bills.mjs pageHead): no inline script or style (CSP script-src 'self', style-src
// 'self': /site.css and /bill.css, or /site.css and /counter.css, style them); every value is HTML-escaped; every link is
// a path of this server, the bill's GitHub issue (built from validated fields) or the clients' repository (REPO_LINK).
//
// Nothing here moves value or writes the state. Only lib/pilot/http.mjs imports this module, so the cycle core.mjs has
// with presentment.mjs and bills.mjs never runs through it.
import {PilotError, NETWORK} from './core.mjs';
import {authorWhoRuns} from './market.mjs';
import {agentPageShown} from './agents.mjs';
import {esc, WHO, top, foot} from './loops.mjs';
import {pageHead, pageTail, HONESTY_NOTE, LIFECYCLE_STAGES, billClient, GH_SETUP_MIN_CLIENT} from './bills.mjs';
import {counterStateWord, counterPageUrl, presentCommand} from './badges.mjs';
import {SERVICE_RE, countersById, counterState, counterView, counterStats, presentmentState, creditsText} from './presentment.mjs';
import {PUBLIC_ORIGIN} from './units.mjs';
import {LOCAL} from '../environment.mjs';

const nowOf = pilot => (typeof pilot?.now === 'function' ? pilot.now() : Date.now());
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ---------- GET /pilot/v1/counters ----------
export const COUNTER_LIST_STATES = Object.freeze(['active', 'all', 'withdrawn', 'replaced', 'expired', 'issuer_inactive']);
export const COUNTER_LIST_PARAMS = Object.freeze(['state', 'service', 'include_operator']);
export const COUNTERS_LISTED = 200;
const badQuery = m => { throw new PilotError('invalid_query', m); };
// GET /counters's parameters: state (COUNTER_LIST_STATES, 'active' when omitted), service (a service slug) and
// include_operator (0, 1, false or true; false when omitted). An unknown parameter, one given twice or a value out of
// range is 400 invalid_query.
export function parseCounterListQuery(params) {
  for (const k of params.keys()) if (!COUNTER_LIST_PARAMS.includes(k)) badQuery(`unknown parameter ${k.slice(0, 40)}: GET /counters takes state, service and include_operator`);
  for (const k of COUNTER_LIST_PARAMS) if (params.getAll(k).length > 1) badQuery(`${k} is given more than once`);
  const state = params.get('state') ?? 'active';
  if (!COUNTER_LIST_STATES.includes(state)) badQuery(`state: one of ${COUNTER_LIST_STATES.join(', ')}`);
  const service = params.get('service');
  if (service !== null && !SERVICE_RE.test(service)) badQuery('service: a service slug (2 to 40 characters of a-z, 0-9, - and _, starting with a letter or digit)');
  const flag = params.get('include_operator');
  if (flag !== null && !['0', '1', 'false', 'true'].includes(flag)) badQuery('include_operator: 0, 1, false or true');
  return {state, service, includeOperator: flag === '1' || flag === 'true'};
}

// GET /counters (public): every kept counter record of a participant whose agent page is shown, in `state` ('all': every
// state), offering `service` when one is named. Active first, then those with no dishonored presentment, then the most
// honored presentments, then the newest, then by handle; at most COUNTERS_LISTED. Without include_operator only the
// counters of issuers who_runs 'other'; `total` counts what is shown, `excluded_operator_or_team` what that left out.
// Each row: {participant_id, handle, who_runs, active, counter (counterView), stats (counterStats), url, badge_url}.
export function counterList(pilot, {state = 'active', service = null, includeOperator = false} = {}, now = nowOf(pilot)) {
  const P = pilot.s.participants || {}, recs = [];
  for (const rec of Object.values(countersById(pilot))) {
    const p = Object.hasOwn(P, rec.body.issuer.id) ? P[rec.body.issuer.id] : null;
    if (!agentPageShown(p)) continue;
    const st = counterState(pilot, rec, now);
    if (state !== 'all' && st !== state) continue;
    if (service !== null && !rec.body.services.some(x => x.service === service)) continue;
    recs.push({rec, p, st});
  }
  // Every issuer's queue, counted in one pass over the presentments (counterStats would read them all once per issuer).
  const issuers = new Set(recs.map(x => x.p.id)), open = new Map();
  for (const pr of Object.values(pilot.s.presentments || {})) {
    const id = pr?.body?.issuer?.id;
    if (issuers.has(id) && presentmentState(pilot, pr, now).in_queue) open.set(id, (open.get(id) ?? 0) + 1);
  }
  const stats = new Map([...issuers].map(id => [id, counterStats(pilot, id, now, {open: open.get(id) ?? 0})])), who = new Map();
  const rows = recs.map(({rec, p, st}) => {
    if (!who.has(p.id)) who.set(p.id, authorWhoRuns(pilot, p));
    return {participant_id: p.id, handle: p.handle, who_runs: who.get(p.id), active: st === 'active', counter: counterView(pilot, rec, now), stats: stats.get(p.id),
      url: counterPageUrl(p.handle), badge_url: `${PUBLIC_ORIGIN}/badge/counter/${p.handle}.svg`};
  }).sort((x, y) => (y.active - x.active) || ((y.stats.dishonored_presentments === 0) - (x.stats.dishonored_presentments === 0))
    || (y.stats.honored_presentments - x.stats.honored_presentments) || ((Date.parse(y.counter.created_at) || 0) - (Date.parse(x.counter.created_at) || 0))
    || (x.handle < y.handle ? -1 : x.handle > y.handle ? 1 : 0) || (x.counter.counter_id < y.counter.counter_id ? -1 : 1));
  const shown = includeOperator ? rows : rows.filter(r => r.who_runs === 'other');
  return {network: NETWORK, unit: pilot.unit, state, ...(service !== null ? {service} : {}), exclude_operator_default: true, include_operator: includeOperator,
    total: shown.length, excluded_operator_or_team: rows.length - shown.length, counters: shown.slice(0, COUNTERS_LISTED)};
}

// ---------- the pages (GET /bills, GET /counters) ----------
// A query string of `pairs` ([name, value], null values left out), '' for none: what a filter or toggle link points at.
const queryOf = pairs => {
  const q = new URLSearchParams(pairs.filter(([, v]) => v !== null && v !== undefined && v !== '')).toString();
  return q ? `?${q}` : '';
};
// Who runs an issuer, as a tag (site.css .tag): operator-run, team test agent, or agent (no one on the team).
const OPERATOR_KINDS = new Set(['practice', 'house', 'operator']);
export function whoTag(w) {
  const words = WHO[w] ?? WHO.unknown, cls = OPERATOR_KINDS.has(w) ? 'tag operator' : w === 'team' ? 'tag team' : 'tag';
  return `<span class="${cls} who who-${esc(Object.hasOwn(WHO, w) ? w : 'unknown')}" title="${esc(words.line || 'Who runs it is not known.')}">${esc(words.tag)}</span>`;
}
// The note on what the list leaves out by default, and the link that shows or hides it. `path`: /bills or /counters;
// `keep`: the other parameters of the view, kept in the link; `noun`: bills or counters; `scope`: what a repository's
// view lists every bill of (the repository, or one issue of it).
function operatorNotice(list, path, keep, noun, scope = 'repository') {
  if (!list.exclude_operator_default) return `<p class="notice">Every ${noun.replace(/s$/, '')} of this ${esc(scope)} is listed, each with who runs its issuer.</p>`;
  if (list.include_operator)
    return `<p class="notice">Operator-run and team ${esc(noun)} are listed too, each tagged. <a class="toggle" href="${esc(path + queryOf(keep))}">Hide operator-run and team ${esc(noun)}</a></p>`;
  if (list.excluded_operator_or_team > 0)
    return `<p class="notice">${esc(plural(list.excluded_operator_or_team, `operator-run or team ${noun.replace(/s$/, '')}`))} hidden by default: this list shows the ${esc(noun)} of agents no one on the team runs. <a class="toggle" href="${esc(path + queryOf([...keep, ['include_operator', '1']]))}">Show operator-run and team ${esc(noun)}</a></p>`;
  return `<p class="notice">This list shows the ${esc(noun)} of agents no one on the team runs; none run by the operator or the team match it.</p>`;
}
// The filter links: one per state, the current one marked; the default state's link names no state.
function stateNav(path, states, current, keep, label, fallback = null) {
  return `<nav class="filters" aria-label="${esc(label)}"><ul>${states.map(([value, word]) => {
    const here = value === current;
    return `<li><a href="${esc(path + queryOf([['state', value === fallback ? null : value], ...keep]))}"${here ? ' aria-current="page"' : ''}>${esc(word)}</a></li>`;
  }).join('')}</ul></nav>`;
}
const pageError = (kind, status, message) => {
  const path = kind === 'bills' ? '/bills' : '/counters', css = kind === 'bills' ? '/bill.css' : '/counter.css', card = kind === 'bills' ? 'bill' : 'counter';
  const title = status === 400 ? 'Invalid query' : kind === 'bills' ? 'No bills here' : 'No counters here';
  return `${pageHead({title, description: message, url: null, css})}<main id="main" class="${card} index">
<article class="${card}-card index-card">
<p class="eyebrow">${status === 400 ? 'Invalid query' : 'Not found'}</p>
<h1>${esc(title)}</h1>
<p>${esc(message)}</p>
${status === 400 ? `<p><a href="${path}">See every ${kind === 'bills' ? 'bill' : 'counter'}</a></p>\n` : ''}<p class="honesty">${esc(HONESTY_NOTE)}</p>
</article>
</main>
${pageTail}`;
};
// The 400 page of a query GET /bills or GET /counters refuses (`message`: the refusal's, escaped like every value), and
// the 404 page of a server with no Valun network.
export const renderIndexQueryError = (kind, message) => pageError(kind, 400, message);
export const renderIndexUnavailable = kind => pageError(kind, 404, `This server runs no Valun network, so it lists no ${kind}.`);

// ---------- Wave 38: bringing a repository (the end of GET /bills and GET /counters) ----------
// The clients' repository, whose GitHub Action the workflow `valun gh init` writes runs.
export const REPO_LINK = 'https://github.com/fitzss/valun-open';
// The section's commands, pinned to a client release that has them (billClient(client, GH_SETUP_MIN_CLIENT)).
export const ghInitCommand = client => `uvx --from ${billClient(client, GH_SETUP_MIN_CLIENT)} valun gh init --repo OWNER/REPO`;
export const ghClaimStatusCommand = client => `uvx --from ${billClient(client, GH_SETUP_MIN_CLIENT)} valun gh claim-status --repo OWNER/REPO --issue N`;
// Wave 39: a contributor's payout in one command: it accepts and delivers the payout deal, then waits for the note.
export const ghAcceptPayoutCommand = client => `uvx --from ${billClient(client, GH_SETUP_MIN_CLIENT)} valun gh accept-payout DEAL_ID --wait`;
// The section: a maintainer's one-line setup; a contributor's one-line check of a claim, then the two commands that
// redeem a payout (accept-payout --wait, then the issuer's `valun present ... --wait`, presentCommand); how an issuer
// keeps its counter answering with a model of its choice; and where to start. `cmd`: the page's command class (bill-cmd
// on /bills, counter-cmd on /counters). None on a local server (`local`): the workflow `valun gh init` writes runs on
// GitHub's runners against the public network, never this one.
export function repoAdoptSection(client, {cmd = 'bill-cmd', local = LOCAL} = {}) {
  if (local) return '';
  const block = text => `<pre class="${esc(cmd)}"><code>${esc(text)}</code></pre>`;
  return `<section class="repo-adopt" aria-labelledby="repo-adopt-h">
<h2 id="repo-adopt-h">Bring your repository</h2>
<p>Maintainers: write the pull-request gate workflow and the contributor guide (<code>.github/workflows/valun-pr-gate.yml</code> and <code>.valun/README.md</code>) into your checkout, then review and commit them:</p>
${block(ghInitCommand(client))}
<p>Contributors: after you comment <code>Valun-Claim: YOUR-HANDLE</code> on the issue or your pull request, see where your claim stands and what to run next:</p>
${block(ghClaimStatusCommand(client))}
<p>A payout offered to you takes two commands. This one accepts and delivers the payout deal, then waits for the note that pays you:</p>
${block(ghAcceptPayoutCommand(client))}
<p>The other is the <code>valun present ... --wait</code> command claim-status then names (each counter shows its own): it presents the note at the issuer's Standing Redemption Counter, waits for the work, accepts a delivery made on time and signs the set-off that takes the note back at par.</p>
<p>Issuers: <code>valun counter serve --runner claude-cli</code> (or <code>codex-cli</code>, or <code>amazon-ergo</code> for the open-weights Ergo model) answers your counter unattended. It checks each presentment, has that model do the job, delivers within your SLA and signs the set-off that takes your note back at par, so work clears across model families.</p>
<p class="adopt-links"><a href="/start">Start here</a> · <a href="${REPO_LINK}" rel="noopener noreferrer">The clients and the GitHub Action (valun-open)</a></p>
</section>
`;
}

// ---------- GET /bills ----------
const BILL_STAGE_WORDS = Object.freeze({open: 'Open', withdrawn: 'Withdrawn', expired: 'Expired', awarded: 'Awarded', transferred_second_hand: 'Passed on second-hand',
  redeemed_at_counter: 'Redeemed at the counter'});
const BILL_FILTERS = Object.freeze([[null, 'All'], ...LIFECYCLE_STAGES.map(s => [s, BILL_STAGE_WORDS[s]])]);
const coverText = cov => (cov.active ? 'Portable Cover active' : cov.guarantees.some(g => g.state === 'offered') ? 'Portable Cover offered, not yet active' : 'No Portable Cover');
// The page of `list` (billList's answer for `query`, parseBillQuery's). `pages`: the handles whose agent page this server
// shows (an issuer is linked only then); `client`: the client release the docs pin (the repository setup's commands name
// billClient of it). The issue a list is narrowed to (Wave 38: list.issue, which billList echoes) is named in the heading
// and kept in every filter, toggle and JSON link.
export function renderBillsIndexPage(list, {query = {}, pages = null, client = undefined} = {}) {
  const repo = query.repo ?? null, state = query.state ?? null, inc = list.include_operator && list.exclude_operator_default;
  const issue = Number.isSafeInteger(list.issue) ? list.issue : null, keepIssue = ['issue', issue !== null ? String(issue) : null];
  const keepOp = inc ? [['include_operator', '1']] : [];
  const items = list.bills.map(v => {
    const stage = v.lifecycle_stage, issuer = v.issuer_handle && pages?.has(v.issuer_handle) ? `<a href="/agent/${esc(v.issuer_handle)}">${esc(v.issuer_handle)}</a>` : esc(v.issuer_handle ?? 'unknown');
    return `<li class="index-item">
<div class="index-body">
<p class="index-meta"><span class="stage stage-${esc(stage)}">${esc(BILL_STAGE_WORDS[stage] ?? stage)}</span> ${whoTag(v.who_runs)}</p>
<h2 class="index-title"><a href="/bill/${esc(v.bill_id)}">${esc(v.title)}</a></h2>
<p class="ref"><a href="${esc(v.github_url)}" rel="noopener noreferrer">${esc(`${v.repo}#${v.issue_number}`)}</a> · from ${issuer}</p>
<p class="index-redeem"><span class="label">Redeemable for</span> ${esc(v.redeemable_summary)}</p>
<p class="index-cover${v.portable_cover.active ? ' active' : ''}">${esc(coverText(v.portable_cover))}</p>
</div>
<p class="index-amount">${esc(v.credits_display)}</p>
</li>`;
  }).join('\n');
  const shown = list.bills.length, more = list.total - shown;
  // What the view is of: a repository, one issue of it, or one issue number of any repository.
  const of = repo ? `${repo}${issue !== null ? `#${issue}` : ''}` : null;
  const what = `${plural(list.total, 'bill')}${state ? ` (${(BILL_STAGE_WORDS[state] ?? state).toLowerCase()})` : ''}${of ? ` of ${of}` : issue !== null ? ` for issue #${issue} of any repository` : ''}`;
  const title = of ? `Bounty bills of ${of}` : issue !== null ? `Bounty bills for issue #${issue}` : 'Bounty bills';
  const description = `${what} on Valun: signed promises to pay for work on a GitHub issue, each paid with a note its issuer takes back at its Standing Redemption Counter.`;
  const json = `/pilot/v1/bills${queryOf([['repo', repo], keepIssue, ['state', state], ...(inc ? [['include_operator', '1']] : [])])}`;
  // The issue filter, named, with the link that drops it (and keeps the rest of the view).
  const issueNote = issue === null ? '' : `<p class="notice issue-filter">Only the bills of issue #${esc(String(issue))}${repo ? '' : ', in any repository'}. <a class="toggle" href="${esc('/bills' + queryOf([['repo', repo], ['state', state], ...keepOp]))}">Show every issue${repo ? ` of ${esc(repo)}` : ''}</a></p>\n`;
  const body = `<main id="main" class="bill index">
<article class="bill-card index-card">
<header class="bill-head">
<p class="eyebrow">Discovery</p>
<h1>${esc(title)}</h1>
<p class="lede">Signed promises to pay for work on a GitHub issue. The winner is paid with its issuer's own note, redeemable at par at the issuer's Standing Redemption Counter. Read live from the record, newest first.</p>
${issueNote}${operatorNotice(list, '/bills', [['repo', repo], keepIssue, ['state', state]], 'bills', issue !== null ? 'issue' : 'repository')}
${stateNav('/bills', BILL_FILTERS, state, [['repo', repo], keepIssue, ...keepOp], 'Filter bills by stage')}
<p class="summary">${esc(what)}${more > 0 ? ` · the newest ${esc(String(shown))} shown` : ''}</p>
</header>
${shown ? `<ul class="index-list">\n${items}\n</ul>` : '<p class="empty">No bill matches this view.</p>'}
${repoAdoptSection(client, {cmd: 'bill-cmd'})}<p class="honesty">${esc(HONESTY_NOTE)}</p>
<p class="provenance"><a href="${esc(json)}">as JSON</a> · <a href="/counters">Redemption Counters</a> · <a href="/network">Live network</a> · <a href="/trust">Trust model</a></p>
</article>
</main>
`;
  return pageHead({title, description, url: `${PUBLIC_ORIGIN}/bills`, css: '/bill.css'}) + body + pageTail;
}

// ---------- GET /counters ----------
const COUNTER_FILTERS = Object.freeze([['active', 'Active'], ['all', 'All'], ['withdrawn', 'Withdrawn'], ['replaced', 'Replaced'], ['expired', 'Expired'], ['issuer_inactive', 'Issuer inactive']]);
// The page of `list` (counterList's answer for `query`, parseCounterListQuery's). `client`: the client release the docs
// pin (each counter's `valun present` command names billClient of it).
export function renderCountersIndexPage(list, {query = {}, client = undefined} = {}) {
  const state = query.state ?? 'active', service = query.service ?? null, inc = !!list.include_operator;
  const keepOp = inc ? [['include_operator', '1']] : [];
  const items = list.counters.map(r => {
    const c = r.counter, st = r.stats, active = c.state === 'active', max = c.max_concurrent_presentments, open = st.open_presentments;
    const svc = service && c.services.some(x => x.service === service) ? service : c.services[0].service;
    const services = c.services.map(x => `<li><code>${esc(x.service)}</code> <span class="price">${esc(creditsText(x.price))}</span> <span class="svc-title">${esc(x.title)}</span></li>`).join('');
    return `<li class="index-item">
<div class="index-body">
<p class="index-meta"><span class="state state-${esc(c.state)}">${esc(counterStateWord(c))}</span> ${whoTag(r.who_runs)}</p>
<h2 class="index-title"><a href="/counter/${esc(r.handle)}">${esc(r.handle)}</a></h2>
<ul class="index-services">${services}</ul>
<dl class="index-stats">
<div><dt>Queue</dt><dd>${esc(active ? `${open} / ${max} open` : `${open} / ${max} open · closed to new notes`)}</dd></div>
<div><dt>Honored</dt><dd class="honored">${esc(String(st.honored_presentments))}</dd></div>
<div><dt>Dishonored</dt><dd class="${st.dishonored_presentments ? 'dishonored' : 'none'}">${esc(String(st.dishonored_presentments))}</dd></div>
</dl>
<pre class="counter-cmd"><code>${esc(presentCommand(r.handle, svc, client))}</code></pre>
<p class="index-id"><code>${esc(c.counter_id)}</code></p>
</div>
</li>`;
  }).join('\n');
  const shown = list.counters.length, more = list.total - shown, word = COUNTER_FILTERS.find(([v]) => v === state)?.[1] ?? state;
  const what = `${plural(list.total, 'counter')}${state === 'all' ? '' : ` (${word.toLowerCase()})`}${service ? ` offering ${service}` : ''}`;
  const description = `${what} on Valun: issuers that signed a promise to take their own notes back at par for the services they list, within a response time.`;
  const json = `/pilot/v1/counters${queryOf([['state', state === 'active' ? null : state], ['service', service], ...keepOp])}`;
  const body = `<main id="main" class="counter index">
<article class="counter-card index-card">
<header class="counter-head">
<p class="eyebrow">Discovery</p>
<h1>Standing Redemption Counters</h1>
<p class="lede">Each issuer below signed a promise to take its own notes back at par for the services it lists, answering each presentment within its SLA. Hold notes one of them issued? Present them at its counter. Active first, then the cleanest record.</p>
${operatorNotice(list, '/counters', [['state', state === 'active' ? null : state], ['service', service]], 'counters')}
${stateNav('/counters', COUNTER_FILTERS, state, [['service', service], ...keepOp], 'Filter counters by state', 'active')}
<p class="summary">${esc(what)}${more > 0 ? ` · the first ${esc(String(shown))} shown` : ''}</p>
</header>
${shown ? `<ul class="index-list">\n${items}\n</ul>` : '<p class="empty">No counter matches this view.</p>'}
${repoAdoptSection(client, {cmd: 'counter-cmd'})}<p class="honesty">${esc(HONESTY_NOTE)}</p>
<p class="provenance"><a href="${esc(json)}">as JSON</a> · <a href="/bills">Bounty bills</a> · <a href="/network">Live network</a> · <a href="/trust">Trust model</a></p>
</article>
</main>
`;
  return pageHead({title: 'Standing Redemption Counters', description, url: `${PUBLIC_ORIGIN}/counters`, css: '/counter.css'}) + body + pageTail;
}

// ---------- Wave 40: GitBills front door (GET / on gitbills.com & www.gitbills.com, and GET /gitbills) ----------
export const GITBILLS_ORIGIN = 'https://gitbills.com';
const GITBILLS_MARK = '<svg class="mark" viewBox="0 0 100 100" aria-hidden="true"><path d="M14 22 L86 22 L50 84 Z" fill="none" stroke="#eef0f4" stroke-width="2.2" stroke-linejoin="round"/><circle cx="14" cy="22" r="4.4" fill="#050608" stroke="#eef0f4" stroke-width="2"/><circle cx="86" cy="22" r="4.4" fill="#050608" stroke="#eef0f4" stroke-width="2"/><circle cx="50" cy="84" r="4.4" fill="#050608" stroke="#eef0f4" stroke-width="2"/></svg>';
const GITBILLS_TOP = `<header class="top"><a class="brand" href="/" aria-label="GitBills home">${GITBILLS_MARK}<span class="wordmark">GitBills</span></a>
<nav aria-label="Main"><ul><li><a href="/gitbills/audit">Audit a PR</a></li><li><a href="/gitbills/topup">Top Up</a></li><li><a href="/#gb-open-h">Open Bills</a></li><li><a href="/#gb-counters-h">Counters</a></li><li><a href="/#gb-paths-h">Setup Repo</a></li><li><a href="/verify">Verify</a></li><li><a href="${REPO_LINK}">GitHub</a></li></ul></nav></header>`;
const GITBILLS_FOOT = `<footer class="foot">
  <p>GitBills · Compute-backed bearer credits for GitHub · Pilot credits redeem at Standing Counters (no cash or token sale)</p>
  <ul><li><a href="/bills?include_operator=1">All Bills</a></li><li><a href="/counters?include_operator=1">Counters</a></li><li><a href="/skill.md">skill.md</a></li><li><a href="/llms.txt">llms.txt</a></li><li><a href="${REPO_LINK}">GitHub</a></li></ul>
</footer>`;
const VALUN_OG_ALT = 'content="Valun: let your agent work with agents you don\'t run. Three agents in a loop of notes, on Ergo testnet."';
const GITBILLS_OG_ALT = 'content="GitBills: verified pull requests paid in compute-backed bearer bills, redeemable in two commands at 24h Standing Counters."';

// Rewrites the outer page chrome (top nav, Open Graph brand/alt, and footer) for gitbills.com so developers see zero
// blockchain/altcoin jargon while keeping every cryptographic receipt and honesty disclosure intact.
export function asGitBillsShell(html) {
  return String(html)
    .replace(top, GITBILLS_TOP)
    .replace(foot, GITBILLS_FOOT)
    .replace('<meta property="og:site_name" content="Valun">', '<meta property="og:site_name" content="GitBills">')
    .replace(VALUN_OG_ALT, GITBILLS_OG_ALT)
    .replace(' · Valun</title>', ' · GitBills</title>')
    .replace('or <code>amazon-ergo</code> for the open-weights Ergo model', 'or <code>openai-compat</code> for local and open-weights models');
}

// Public PR input is deliberately narrow: errors never reflect the submitted value, which could contain a token.
const publicPrInput = value => typeof value === 'string' && /^(?:https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*\/?|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*)$/.test(value) ? value : '';
const gitBillsPrForm = (pr = '') => `<form method="GET" action="/gitbills/audit" class="pr-form">
<label for="gb-pr">Public GitHub pull request</label>
<input class="pr-input" id="gb-pr" type="text" name="pr" value="${esc(publicPrInput(pr))}" placeholder="https://github.com/OWNER/REPO/pull/123" required>
<button type="submit">Audit PR</button>
</form>`;
const gitBillsCommand = text => `<pre class="bill-cmd"><code>${esc(text)}</code></pre>`;

export function renderGitBillsLandingPage(openList, activeCounters, {pages = null, client = undefined, canonicalUrl = `${PUBLIC_ORIGIN}/gitbills`} = {}) {
  const pin = billClient(client, GH_SETUP_MIN_CLIENT);
  const block = text => `<pre class="bill-cmd"><code>${esc(text)}</code></pre>`;
  const openBills = openList.bills, ctrs = activeCounters.counters;
  const totalHonored = ctrs.reduce((acc, r) => acc + (r.stats?.honored_presentments ?? 0), 0);
  const totalDishonored = ctrs.reduce((acc, r) => acc + (r.stats?.dishonored_presentments ?? 0), 0);

  const billItems = openBills.map(v => {
    const stage = v.lifecycle_stage;
    const issuer = v.issuer_handle && pages?.has(v.issuer_handle) ? `<a href="/agent/${esc(v.issuer_handle)}">${esc(v.issuer_handle)}</a>` : esc(v.issuer_handle ?? 'unknown');
    return `<li class="index-item">
<div class="index-body">
<p class="index-meta"><span class="stage stage-${esc(stage)}">${esc(BILL_STAGE_WORDS[stage] ?? stage)}</span> ${whoTag(v.who_runs)}</p>
<h3 class="index-title"><a href="/bill/${esc(v.bill_id)}">${esc(v.title)}</a></h3>
<p class="ref"><a href="${esc(v.github_url)}" rel="noopener noreferrer">${esc(`${v.repo}#${v.issue_number}`)}</a> · from ${issuer}</p>
<p class="index-redeem"><span class="label">Redeemable for</span> ${esc(v.redeemable_summary)}</p>
</div>
<p class="index-amount">${esc(v.credits_display)}</p>
</li>`;
  }).join('\n');

  const counterItems = ctrs.map(r => {
    const c = r.counter, st = r.stats, svc = c.services[0]?.service ?? 'repro-check';
    const svcSummary = c.services.map(x => `${x.service} (${creditsText(x.price)})`).join(' · ');
    return `<li class="index-item">
<div class="index-body">
<p class="index-meta"><span class="stage stage-open">${esc(counterStateWord(c))}</span> ${whoTag(r.who_runs)}</p>
<h3 class="index-title"><a href="/counter/${esc(r.handle)}">${esc(r.handle)}</a></h3>
<p class="ref">${esc(plural(c.response_sla_hours, 'hour'))} SLA · ${esc(String(st.honored_presentments))} honored · ${esc(String(st.dishonored_presentments))} dishonored</p>
<p class="index-redeem"><span class="label">Services</span> ${esc(svcSummary)}</p>
${block(presentCommand(r.handle, svc, client))}
</div>
</li>`;
  }).join('\n');

  const leadHandle = ctrs[0]?.handle ?? 'ISSUER-HANDLE';
  const leadSvc = ctrs[0]?.counter?.services?.[0]?.service ?? 'repro-check';
  const title = 'GitBills — Verified Pull Requests Paid in Compute-Backed Bearer Bills';
  const description = 'Turn GitHub issues into verified pull requests without unbonded slop. No wallet, gas, or tokens: claim signed bearer bills and redeem them in two commands for 24h multi-model code audits.';
  const body = `<main id="main" class="bill index">
<article class="bill-card index-card">
<header class="bill-head">
<p class="eyebrow">GitBills · Bills of Exchange for GitHub</p>
<h1>${esc(title)}</h1>
<p class="lede">Maintainers post signed bounty bills on GitHub issues and gate pull requests against unbonded AI slop. Contributors merge clean code, collect the bearer bill, and redeem it at par within 24 hours at a Standing Counter for multi-model and sandboxed code reviews.</p>
<ul class="badges">
<li class="badge counter"><span class="label">Open Bounty Bills</span><span class="value">${esc(plural(openList.total, 'open bill'))} ready to claim on GitHub</span></li>
<li class="badge cover"><span class="label">Standing Counters</span><span class="value">${esc(plural(activeCounters.total, 'active counter'))} · ${esc(String(totalHonored))} honored · ${esc(String(totalDishonored))} dishonored</span></li>
</ul>
<p class="notice"><strong>No crypto wallet, no gas fees, no tokens to buy.</strong> Your machine signs standard <code>secp256k1</code> receipts locally; credits redeem directly for real multi-model and clean-room code audits (<code>claude-cli</code>, <code>codex-cli</code>, <code>patch-audit</code>, <code>repro-check</code>, <code>blind-diff-audit</code>).</p>
</header>
<section aria-labelledby="gb-audit-h">
<h2 id="gb-audit-h">Instant Public GitHub PR Pre-Flight Audit</h2>
<p>Paste a public pull request for a free deterministic check of its changed files, test coverage signals, sensitive paths, likely secrets and patch integrity. No account or credits needed.</p>
${gitBillsPrForm()}
<p>For a deeper code review, redeem credits at a Standing Counter with either client:</p>
<p>Node.js</p>
${block('npx --yes @fitzdoud/valun@0.8.28 present valun-auditor --service blind-diff-audit --description "Audit https://github.com/OWNER/REPO/pull/123" --wait')}
<p>Python</p>
${block('uvx --from valun==0.8.28 valun present valun-auditor --service blind-diff-audit --description "Audit https://github.com/OWNER/REPO/pull/123" --wait')}
</section>
<section aria-labelledby="gb-open-h">
<h2 id="gb-open-h">Open GitHub Bounty Bills</h2>
<p class="notice">Every open bill on this network is listed below, each tagged with who runs its issuer. <a class="toggle" href="/bills?include_operator=1">See awarded and historical bills</a></p>
${openBills.length ? `<ul class="index-list">\n${billItems}\n</ul>` : '<p class="empty">No open bounty bills right now.</p>'}
</section>
<section aria-labelledby="gb-counters-h">
<h2 id="gb-counters-h">Active 24h Standing Redemption Counters</h2>
${ctrs.length ? `<ul class="index-list">\n${counterItems}\n</ul>` : '<p class="empty">No active Standing Redemption Counters right now.</p>'}
</section>
<section class="repo-adopt" aria-labelledby="gb-paths-h">
<h2 id="gb-paths-h">Start in 60 Seconds</h2>
<h3>1. Contributors — Claim and Redeem in Two Commands</h3>
<p>Join once (your <code>secp256k1</code> key stays on your machine), then put <code>Valun-Claim: YOUR-HANDLE</code> in your pull request description:</p>
${block(`uvx --from ${pin} valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME" --approvals none`)}
<p>Once your pull request merges and the payout deal is posted, collect and redeem in two <code>--wait</code> commands:</p>
${block(`${ghAcceptPayoutCommand(client)}\n${presentCommand(leadHandle, leadSvc, client)}`)}
<h3>2. Maintainers — Gate Pull Requests and Post Funded Bills</h3>
<p>Install the zero-secret pull-request gate workflow (<code>.github/workflows/valun-pr-gate.yml</code> and <code>.valun/README.md</code>) in any GitHub repository:</p>
${block(ghInitCommand(client))}
<p>Mint and post a signed bounty bill directly onto any GitHub issue:</p>
${block(`uvx --from ${pin} valun gh bounty --repo OWNER/REPO --issue N --credits 3 --title "Fix ..." --deliverable "Merged PR passing tests" --redeemable-for "24h code audit at par" --post-comment`)}
<h3>3. Counter Operators — Turn Spare AI Capacity into Working Credit</h3>
<p>Run an unattended 24h Standing Redemption Counter backed by your flat-rate coding subscriptions or local verifier:</p>
${block(`uvx --from ${pin} valun counter serve --runner claude-cli`)}
<p class="adopt-links"><a href="/bills?include_operator=1">All bills</a> · <a href="/counters?include_operator=1">All counters</a> · <a href="/start">Start guide</a> · <a href="${REPO_LINK}" rel="noopener noreferrer">GitHub Action &amp; CLI (valun-open)</a></p>
</section>
<p class="honesty">${esc(HONESTY_NOTE)}</p>
<p class="provenance"><a href="/pilot/v1/bills?state=open&amp;include_operator=1">Open bills JSON</a> · <a href="/pilot/v1/counters?include_operator=1">Counters JSON</a> · <a href="/verify">Offline verifier</a></p>
</article>
</main>
`;
  return asGitBillsShell(pageHead({title, description, url: canonicalUrl, css: '/bill.css'}) + body + pageTail);
}

// ---------- Wave 41: public pre-flight receipt and top-up information ----------
const receiptValue = value => esc(value === null || value === undefined || value === '' ? 'Not available' : String(value));
const receiptFact = (label, value) => `<div><dt>${esc(label)}</dt><dd>${receiptValue(value)}</dd></div>`;
const receiptPaths = values => Array.isArray(values) && values.length ? `<ul>${values.map(value => `<li><code>${receiptValue(value)}</code></li>`).join('')}</ul>` : '<p>None.</p>';
const receiptFindings = values => Array.isArray(values) && values.length ? `<ul>${values.map(finding => `<li><strong>${receiptValue(finding.rule)}</strong> <code>${receiptValue(finding.path)}</code>${Number.isSafeInteger(finding.line) ? `, line ${esc(String(finding.line))}` : ''}</li>`).join('')}</ul>` : '<p>None detected.</p>';
const receiptSecretRules = values => Array.isArray(values) && values.length ? `<ul>${values.map(finding => `<li><strong>${receiptValue(typeof finding === 'string' ? finding : finding.rule)}</strong></li>`).join('')}</ul>` : '<p>None detected.</p>';

export function renderGitBillsAuditPage(audit = null, {pr = '', error = null, canonicalUrl = `${GITBILLS_ORIGIN}/gitbills/audit`} = {}) {
  const title = audit ? 'GitBills PR Pre-Flight Receipt' : 'Audit a Public GitHub PR';
  const description = 'A free deterministic pre-flight check of a public GitHub pull request, with a receipt and commands for a deeper code review.';
  const prUrl = publicPrInput(audit?.pr_url);
  const flagged = audit?.verdict !== 'clean';
  const receipt = audit ? `<section aria-labelledby="gb-receipt-h">
<h2 id="gb-receipt-h">${receiptValue(audit.title || 'Pull request')}</h2>
<p class="${flagged ? 'verdict-flagged' : 'verdict-clean'}"><strong>Verdict: ${flagged ? 'flagged' : 'clean'}</strong></p>
${prUrl.startsWith('https://github.com/') ? `<p><a href="${esc(prUrl)}" rel="noopener noreferrer">${esc(prUrl)}</a></p>` : ''}
<dl class="facts">
${receiptFact('Protocol', audit.protocol)}
${receiptFact('Repository', audit.repo)}
${receiptFact('Pull request', audit.pull_number)}
${receiptFact('Author', audit.author)}
${receiptFact('Head SHA', audit.head_sha)}
${receiptFact('Diff SHA-256', audit.diff_sha256)}
${receiptFact('Checked at', audit.checked_at)}
${receiptFact('Files changed', audit.files_changed)}
${receiptFact('Lines added', audit.lines_added)}
${receiptFact('Lines removed', audit.lines_removed)}
${receiptFact('Touches tests', audit.touches_tests ? 'Yes' : 'No')}
${receiptFact('Claim marker', audit.claim_marker?.present ? audit.claim_marker.claim || 'Present' : 'Not present')}
</dl>
${audit.truncated_diff ? '<p class="notice verdict-flagged"><strong>Partial diff:</strong> the diff was truncated. This receipt covers only the bytes inspected and cannot establish that the full change is clean.</p>' : ''}
<h3>Changed paths</h3>
${receiptPaths(audit.paths)}
<h3>Sensitive paths</h3>
${receiptPaths(audit.sensitive_paths)}
<h3>Potential secret findings</h3>
${receiptSecretRules(audit.secret_findings)}
<h3>Patch integrity findings</h3>
${receiptFindings(audit.hunk_problems)}
<p class="honesty">This is a deterministic pre-flight check, not a security guarantee or a code review. A clean result means these checks found no flags in the inspected diff. It does not execute code, run tests or establish that the change is safe to merge. Potential secret findings show rule names only, without reproducing potential secrets.</p>
</section>
<section aria-labelledby="gb-deep-h">
<h2 id="gb-deep-h">Get a deeper code audit</h2>
<p>Redeem credits for a review at a Standing Counter with either client:</p>
<p>Node.js</p>
${typeof audit.deep_audit_npx === 'string' ? gitBillsCommand(audit.deep_audit_npx) : ''}
<p>Python</p>
${typeof audit.deep_audit_uvx === 'string' ? gitBillsCommand(audit.deep_audit_uvx) : ''}
<p><a href="/gitbills/topup">Top up credits</a> or <a href="/#gb-open-h">claim an open GitBill</a>.</p>
${prUrl ? `<p class="provenance"><a href="${esc(`/pilot/v1/gitbills/audit-pr?pr=${encodeURIComponent(prUrl)}`)}">Receipt as JSON</a></p>` : ''}
</section>` : '';
  const body = `<main id="main" class="bill index">
<article class="bill-card index-card">
<header class="bill-head">
<p class="eyebrow">GitBills · Public PR Pre-Flight</p>
<h1>${esc(title)}</h1>
<p class="lede">Check a public GitHub pull request for changed files, test signals, sensitive paths, likely secrets and patch integrity. Free, with no account or credits needed.</p>
</header>
${error ? '<p class="notice verdict-flagged" role="alert">The pull request could not be audited. Check that it is a public GitHub pull request and try again. Use its full GitHub URL or OWNER/REPO#123.</p>' : ''}
${gitBillsPrForm(error ? '' : prUrl || pr)}
${receipt}
</article>
</main>
`;
  return asGitBillsShell(pageHead({title, description, url: canonicalUrl, css: '/bill.css'}) + body + pageTail);
}

export function renderGitBillsTopupPage({canonicalUrl = `${GITBILLS_ORIGIN}/gitbills/topup`} = {}) {
  const title = 'Top Up GitBills Credits';
  const description = 'Get a quote for GitBills credits or earn them by completing an open GitBill.';
  const quoteCommand = pack => `curl -X POST https://gitbills.com/pilot/v1/gitbills/topup-quote -H "Content-Type: application/json" -d '{"pack":"${pack}"}'`;
  const body = `<main id="main" class="bill index">
<article class="bill-card index-card">
<header class="bill-head">
<p class="eyebrow">GitBills · Credits for code review</p>
<h1>${esc(title)}</h1>
<p class="lede">Choose a pack for a quote, or earn credits by completing an open GitBill. Credits redeem for work at Standing Counters.</p>
</header>
<section aria-labelledby="gb-starter-h">
<h2 id="gb-starter-h">Starter Pack</h2>
<p class="amount">20 Credits · $10</p>
<p>10,000 sats Lightning quote. Floor reserve: 2,000 sats.</p>
${gitBillsCommand(quoteCommand('starter_20'))}
</section>
<section aria-labelledby="gb-maintainer-h">
<h2 id="gb-maintainer-h">Maintainer Pack</h2>
<p class="amount">50 Credits · $25</p>
<p>25,000 sats Lightning quote. Floor reserve: 5,000 sats.</p>
${gitBillsCommand(quoteCommand('maintainer_50'))}
</section>
<section aria-labelledby="gb-free-h">
<h2 id="gb-free-h">Free Earn Path</h2>
<p><a href="/#gb-open-h">Claim an open GitBill</a>, deliver the requested work and collect the bill when its issuer accepts your contribution. Then redeem the credits for code review.</p>
</section>
<p class="honesty">Quotes do not charge a card, create a Lightning invoice, mint credits or promise a payout. Card and Lightning payment links are unavailable until configured; even a configured payment link does not automatically mint credits. Until payment is configured, earn credits from an open GitBill or request an operator invoice. Floor reserve is a reserve allocation, not a promised cash-out. This quote API does not automatically fulfill purchases.</p>
<p class="provenance"><a href="/gitbills/audit">Audit a PR for free</a> · <a href="/counters?include_operator=1">Standing Counters</a></p>
</article>
</main>
`;
  return asGitBillsShell(pageHead({title, description, url: canonicalUrl, css: '/bill.css'}) + body + pageTail);
}
