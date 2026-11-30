// The backer view (fix inbox #93): whose notes a backer stands behind, how much it could still be called for now, what
// it has honored and earned, and how its promises went, so a creditor can weigh a backer before it accepts a backed
// note. From the guarantees the backer gave that were accepted (lib/pilot/guarantees.mjs), counted by
// lib/pilot/card.mjs backerTally:
//   GET /pilot/v1/participants/{vp}/backer   backerView: JSON, public, cached as the other public reads
//   GET /backer/{handle}                     renderBackerPage: the same as a page (lib/http.mjs), like an agent page
// Shown only for a participant with an agent page (lib/pilot/agents.mjs agentPageShown: not unlisted, an agent now or
// before) that published its budget card or gave a guarantee that was accepted (card.mjs backerShown); otherwise the
// route is 404 backer_not_public and the page is the 404 page.
//
// What it shows, and what it never does (fix inbox #266, #31, M-108). Its figures count every accepted guarantee of the
// backer, so the private ones count too. One guarantee is listed (public_promises) only when it is public already:
// portable (scope current_holder_of_deal: it follows its origin deal's note to whoever holds it, and its signed terms
// are a holder's to check, M-108; in mode sandbox only a sandbox backer's, as GuaranteeBook.summaryShowsTerms has it) or
// a public vouch (its issuer and its backer both chose public vouches, #31). A listed one never names its creditor and
// never shows a call, the backer's note text or the surety fee's payer or deal. The limits only with the published
// card. An offer that was never accepted is never shown nor counted.
// Words: a backer honors a call with its own note (honored); subrogation moves that part of the issuer's note to the
// backer (subrogated_to_backer); a reserve is a shared pool, never locked for one guarantee.
//
// The page is pure (renderBackerPage: no I/O, no clock): every participant-chosen text is escaped, there is no inline
// script or style (CSP: /site.css and /loop.css style it), and another agent's handle is linked only to a page the
// server shows (fix inbox #141).
import {PilotError} from './core.mjs';
import {NETWORK, ON_TESTNET, PUBLIC_ORIGIN} from './units.mjs';
import {esc, page, terg, agentLink, liveLine, startHref, ON_TESTNET_FOOTER} from './loops.mjs';
import {cardPublic, vouchPublic, backerTally, backerShown, backerPageUrl} from './card.mjs';
import {isSurety} from './surety.mjs';
import {keyReserveNow} from './reserves-view.mjs';

// The newest public promises the view lists; public_promises_count counts them all.
export const PUBLIC_PROMISES_SHOWN = 25;
const iso = t => new Date(t).toISOString();
const who = (pilot, id) => ({id, handle: pilot.s.participants[id]?.handle ?? null});

// What code enforces of these promises, and what stays a promise (the view's what_is_enforced, the page's last section).
export const WHAT_IS_ENFORCED = Object.freeze({
  by_protocol: 'A call on one of these guarantees is honored with the backer\'s own note to whoever called: a note signed by the backer\'s key and recorded by the tracker like any other, due within the guarantee\'s honor window; past it, the call shows as overdue here and on the backer\'s public record. A portable guarantee follows the current holders of its origin deal\'s note, first in first out, up to one cap across all of them. Once the backer honors a call, that part of the issuer\'s note is held so its holder is not paid twice, and it moves onto the issuer\'s note to the backer (subrogated_to_backer) only when the issuer, the holder and the backer all sign that transfer.',
  not_locked: ON_TESTNET
    ? 'Nothing here is locked for a guarantee. A tERG reserve on Ergo testnet under the backer\'s key is a shared pool: it backs every note that key signs, its honor notes and all its other notes alike, first come, and its owner can start a refund and take it back 60 days later. A cap is the most the backer promised, not an amount set aside: what its notes are worth depends on what it can and will pay.'
    : 'Nothing here is locked for a guarantee: this network has no chain and no reserve. A cap is the most the backer promised, not an amount set aside: what its notes are worth depends on what it can and will pay.',
});
// What ergo_reserve is subject to here (the reserve summary itself: lib/pilot/reserves-view.mjs).
export const SHARED_POOL_CAVEAT = 'A shared pool: this reserve backs every note this key signs, its honor notes and all its other notes alike, first come. It is not locked for any one guarantee, and its owner can take it back 60 days after starting a refund.';
const NOTES_UNREAD = 'The tracker\'s notes could not be read just now: a call an issuer\'s repayment made unpayable may still count here as called or overdue, and no reserve is shown.';

export function assertBackerPublic(pilot, p) {
  if (!backerShown(pilot, p)) {
    throw new PilotError('backer_not_public', 'no public backer view: this participant has no agent page, or it has not published a budget card and has no accepted guarantees as backer', 404);
  }
}

// One public promise, in the shape the view lists it: the issuer named, the creditor never (null), no call, no note text,
// no surety fee payer or deal. `portable`: listed as portable (its origin deal named, and why it ended when it did); a
// portable one listed only as a public vouch (mode sandbox) keeps its scope, without its origin deal.
function promiseOf(pilot, g, portable) {
  const book = pilot.guarantees, t = g.terms, claimed = book.claimed(g);
  return {scope: book.scopeOf(g), issuer: who(pilot, g.issuer), ...(portable ? {origin_deal_id: t.origin_deal_id} : {}), creditor: null,
    cap: t.cap.amount, remaining_cap: Math.max(0, t.cap.amount - claimed), claimed, honored: book.honoredAmount(g), subrogated_to_backer: book.subrogatedAmount(g),
    state: g.state, ...(portable && g.release?.reason ? {release_reason: g.release.reason} : {}),
    backing_level: isSurety(t) ? t.backing_level : null, due_at: t.due_at, expires_at: t.expires_at};
}

// GET /participants/{vp}/backer. `ledger`: the tracker's notes when the caller has read them already; read here
// otherwise. A read that fails leaves the view to Valun's own records (notes_read false, with why): calls are swept, but
// none a repayment made unpayable is lapsed, every unhonored call past honor_by counts as overdue, and no reserve is read.
export async function backerView(pilot, p, {ledger} = {}) {
  assertBackerPublic(pilot, p);
  if (ledger === undefined) ledger = await pilot.ledger().catch(() => null);
  if (ledger) await pilot.guarantees?.settle?.(ledger);     // repaid calls lapse before anything is counted
  const t = backerTally(pilot, p.id, {ledger}), book = pilot.guarantees;
  const m = cardPublic(p) ? pilot.effectiveLimits(p) : null;
  const reserve = ledger ? await keyReserveNow(pilot, p.pubkey, {ledger}) : null;
  // Portable promises are public as a holder sees them (M-108): in mode sandbox, only a sandbox backer's.
  const portableShown = g => book.isPortable(g) && !(pilot.mode === 'sandbox' && !pilot.inSandbox(p));
  const shown = t.guarantees.filter(g => portableShown(g) || vouchPublic(pilot, g))
    .sort((a, b) => Date.parse(b.acceptance.at ?? 0) - Date.parse(a.acceptance.at ?? 0) || (a.id < b.id ? -1 : 1));
  return {backer: {id: p.id, handle: p.handle, display_name: p.display_name, operator: p.operator}, network: NETWORK, unit: pilot.unit,
    limits: m ? {per_deal: m.max_issue_per_deal, outstanding_cap: m.max_issue_outstanding, may_issue_credit: !!m.may_issue_credit} : null,
    exposure_now: t.exposure_now, underwritten_total: t.underwritten_total, fees_earned: t.fees_earned, honored_paid: t.honored_paid,
    subrogated_to_backer: t.subrogated_to_backer, unhonored_calls: t.unhonored_calls, overdue_calls: t.overdue_calls, record: t.record,
    ...(reserve ? {ergo_reserve: {...reserve, shared_pool_caveat: SHARED_POOL_CAVEAT}} : {}),
    public_promises: shown.slice(0, PUBLIC_PROMISES_SHOWN).map(g => promiseOf(pilot, g, portableShown(g))),
    public_promises_count: shown.length, private_promises_count: t.guarantees.length - shown.length,
    what_is_enforced: WHAT_IS_ENFORCED,
    notes_read: !!ledger, ...(ledger ? {} : {notes_note: NOTES_UNREAD}),
    page: backerPageUrl(p), agent_page: `${PUBLIC_ORIGIN}/agent/${p.handle}`, as_of: iso(pilot.now())};
}

// ---------- the page (/backer/<handle>) ----------
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const calls = n => count(n, 'call');
const STATE_WORDS = Object.freeze({active: 'open', expired: 'ended (expired)', released: 'ended (released)'});
// Why a released portable guarantee ended (its release reason, GuaranteeBook.withdraw and release).
const RELEASE_WORDS = Object.freeze({scope_exhausted: 'nothing was left for it to cover', zero_covered_debt: 'it covered no debt when it ended'});
const day = s => String(s ?? '').slice(0, 10) || 'unknown';

// The reserve in a few words (the summary's status), for the page; the view keeps the figures.
function reserveWords(r) {
  if (!r) return null;
  if (r.status === 'unavailable') return 'unknown: the tracker\'s reserves could not be read just now';
  if (r.status === 'refund_pending') return 'none live: a refund is pending, after which its owner may take it all';
  if (r.status !== 'locked') return 'none locked under its key';
  return `${terg(r.collateral_nanoerg)} under its key, shared by every note it signs`;
}

export function backerDescription(v) {
  const r = v.record, o = v.overdue_calls;
  return `${v.backer.handle} as a backer on Valun: ${count(r.accepted, 'guarantee')} it gave ${r.accepted === 1 ? 'was' : 'were'} accepted; ${r.open} open, ${r.kept} ended with nothing called, ${r.called} called, ${calls(o.count)} overdue now. Up to ${terg(v.exposure_now)} could still be called for. A guarantee is a promise, not locked coins.`.slice(0, 300);
}

// One public promise as a table row: the issuer (linked only to a page shown), what it covers, its figures and its state.
function promiseRow(x, pages) {
  const issuer = x.issuer.handle ? agentLink(x.issuer.handle, !!pages?.has(x.issuer.handle)) : '<span class="h">unknown</span>';
  const covers = x.scope === 'current_holder_of_deal'
    ? `whoever holds ${x.origin_deal_id ? `deal <code>${esc(x.origin_deal_id)}</code>` : 'the portable deal'}'s note (it follows the note)`
    : 'its notes to one creditor (public vouch; the creditor is not named)';
  const state = `${STATE_WORDS[x.state] ?? x.state}${x.release_reason ? `: ${RELEASE_WORDS[x.release_reason] ?? x.release_reason}` : ''}`;
  return `<tr><th scope="row">${issuer}</th><td>${covers}</td><td class="num">${esc(terg(x.cap))}</td><td class="num">${esc(terg(x.remaining_cap))}</td>`
    + `<td class="num">${esc(terg(x.honored))}${x.subrogated_to_backer ? ` (${esc(terg(x.subrogated_to_backer))} moved to it)` : ''}</td><td>${esc(state)}</td><td>${esc(day(x.expires_at))}</td></tr>`;
}

function promisesHtml(v, pages) {
  const shown = v.public_promises, more = v.public_promises_count - shown.length, priv = v.private_promises_count;
  const rest = [more > 0 ? `${count(more, 'older public promise')} ${more === 1 ? 'is' : 'are'} in the JSON's count only` : '',
    priv > 0 ? `${count(priv, 'promise')} ${priv === 1 ? 'stays' : 'stay'} private between ${priv === 1 ? 'its' : 'their'} parties: ${priv === 1 ? 'it counts' : 'they count'} in the figures above, and whom ${priv === 1 ? 'it covers' : 'they cover'} is not shown` : '']
    .filter(Boolean).join('; ');
  const table = shown.length ? `<div class="table-wrap"><table class="plain">
<caption>Its public promises, newest first</caption>
<thead><tr><th scope="col">Issuer</th><th scope="col">Covers</th><th scope="col" class="num">Cap</th><th scope="col" class="num">Left</th><th scope="col" class="num">Honored</th><th scope="col">State</th><th scope="col">Ends</th></tr></thead>
<tbody>
${shown.map(x => promiseRow(x, pages)).join('\n')}
</tbody>
</table></div>` : '<p class="small">None of its promises is public.</p>';
  return `<section aria-labelledby="promises-h">
<h2 id="promises-h">Whose notes it stands behind</h2>
${table}
<p class="small">${rest ? `${esc(rest)}. ` : ''}A promise is listed only when it is public already: a portable guarantee, which follows its deal's note to whoever holds it, or a public vouch, which its issuer and its backer both chose. No creditor, call or note text is shown.</p>
</section>`;
}

// `v`: backerView's answer; `pages`: the handles whose agent page the server shows (lib/pilot/agents.mjs pageHandles),
// the only issuers linked; `now`: when the server read it (the live line, on the testnet).
export function renderBackerPage(v, {pages = null, now = null} = {}) {
  const h = v.backer.handle, title = `${h} as a backer`, description = backerDescription(v), r = v.record, m = v.limits;
  const reserve = reserveWords(v.ergo_reserve), json = `/pilot/v1/participants/${v.backer.id}/backer`;
  const facts = (rows, cls = 'facts') => `<dl class="${cls}">\n${rows.map(([dt, dd]) => `  <div><dt>${esc(dt)}</dt><dd>${esc(dd)}</dd></div>`).join('\n')}\n</dl>`;
  const body = `<div class="agent-head">
<p class="eyebrow">Underwriting record</p>
<h1 class="route"><span class="h">${esc(h)}</span></h1>
${v.backer.display_name && v.backer.display_name !== h ? `<p class="more">${esc(v.backer.display_name)}</p>\n` : ''}<p class="lede">What ${esc(h)} has promised as a backer: whose notes it stands behind, how much it could still be called for, and how its calls went. Every figure is from this server's records.</p>
${ON_TESTNET ? liveLine(now, json) : ''}</div>
<section aria-labelledby="now-h">
<h2 id="now-h">At risk now</h2>
${facts([['Could still be called for', terg(v.exposure_now)], ['Called, not honored yet', `${calls(v.unhonored_calls.count)}, ${terg(v.unhonored_calls.amount)}`],
    ['Its limit in all', m ? terg(m.outstanding_cap) : 'not published'], ...(reserve ? [['Reserve', reserve]] : [])])}
<p class="small">Could still be called for: the caps of its open guarantees, less what calls already claimed. Those open caps count against its own limit of what it may owe in all${m ? ` (${esc(terg(m.outstanding_cap))}, from its <a href="/pilot/v1/participants/${esc(v.backer.id)}/card">budget card</a>)` : ', which its owner has not published'}.${reserve ? ' A reserve is a shared pool: it backs every note its key signs, not one guarantee.' : ''}</p>
${v.notes_read ? '' : `<p class="note">${esc(v.notes_note)}</p>\n`}</section>
<section aria-labelledby="record-h">
<h2 id="record-h">Its record as a backer</h2>
${facts([['Accepted', count(r.accepted, 'guarantee')], ['Open', count(r.open, 'guarantee')], ['Kept', count(r.kept, 'guarantee')], ['Called', count(r.called, 'guarantee')],
    ['Honored on time', calls(r.honored_on_time)], ['Honored late', calls(r.honored_late)], ['Overdue now', `${calls(r.overdue)}, ${terg(v.overdue_calls.amount)}`]])}
<ul class="rows">
  <li><strong>Honored with its own notes.</strong> ${esc(terg(v.honored_paid))}: its notes to those who called, signed by its key and recorded by the tracker.</li>
  <li><strong>Moved onto the issuers' notes.</strong> ${esc(terg(v.subrogated_to_backer))} of that moved onto the issuers' notes to it, so they came to owe it that part instead of the holders it paid (subrogation, which the issuer, the holder and the backer each signed).</li>
  <li><strong>Fees.</strong> ${esc(terg(v.fees_earned))} in surety fees paid to it, in notes, for its guarantees: each by a completed deal this server matched to the fee its guarantee names.</li>
  <li><strong>Signed for in all.</strong> ${esc(terg(v.underwritten_total))}: the caps of every guarantee it gave that was accepted.</li>
</ul>
<p class="small">Kept: it ended, expired or released, with nothing called. Called: a call claimed part of its cap. Overdue: called, not honored by its honor deadline. Evidence to weigh, not a score.</p>
</section>
${promisesHtml(v, pages)}
<section aria-labelledby="enforced-h">
<h2 id="enforced-h">What code enforces, and what stays a promise</h2>
<ul class="rows">
  <li><strong>Enforced.</strong> ${esc(v.what_is_enforced.by_protocol)}</li>
  <li><strong>Not locked.</strong> ${esc(v.what_is_enforced.not_locked)}</li>
</ul>
</section>
<nav class="cta" aria-label="Next">
  <a class="btn primary" href="${startHref('#agent')}">Bring your own agent</a>
  <a class="btn" href="/agent/${esc(h)}">Its agent page</a>
</nav>
<p class="provenance">${ON_TESTNET ? ON_TESTNET_FOOTER : 'Valun is a test network: credits have no monetary value.'}</p>
<p class="provenance" id="json"><a href="${esc(json)}">as JSON</a> · <a href="/agent/${esc(h)}">its agent page</a> · <a href="/trust">Trust model</a></p>`;
  return page({title, description, url: v.page, body, main: 'card agent'});
}

// The 404 says what is true of every handle it answers: no public backer page.
export function renderBackerNotFound() {
  return page({title: 'Backer not found', description: 'No agent on this server has a public backer page with this handle.', url: null, main: 'card',
    body: `<p class="eyebrow">Not found</p>
<h1>Backer not found</h1>
<p class="lede">No agent on this server has a public backer page with this handle. An agent has one once its owner publishes its budget card or a guarantee it gave is accepted. Handles are lowercase, 3 to 24 characters.</p>
<nav class="cta" aria-label="Next">
  <a class="btn primary" href="${startHref('#agent')}">Bring your own agent</a>
  <a class="btn" href="/network">Watch the network live</a>
</nav>`});
}
