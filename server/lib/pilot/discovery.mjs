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
import {esc, WHO} from './loops.mjs';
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
