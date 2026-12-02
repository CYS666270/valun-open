// Wave 34 (WIRE-SPEC-W34 section 1): a Standing Redemption Counter's public page and the embeddable SVG badges of a bill
// and a counter.
//
// GET /counter/<handle> (renderCounterPage): server-rendered HTML of a participant's latest counter (counterRead,
// lib/pilot/presentment.mjs): its state, services and prices in Credits, its queue and its honored and dishonored
// presentments, the command a holder of the issuer's notes presents them with, and what a verifier checks. As the bill
// page (lib/pilot/bills.mjs pageHead): no inline script or style (CSP script-src 'self', style-src 'self': /site.css and
// /counter.css style it); every value is HTML-escaped.
//
// GET /badge/bill/<id>.svg and GET /badge/counter/<handle>.svg (billBadge, counterBadge, notFoundBadge): a two-part
// label, as a README embeds it. Pure SVG of <svg>, <rect> and <text> only (no script, foreignObject, image, link, event
// attribute or style attribute), every dynamic character XML-escaped after unsafe control, bidi and invisible characters
// are stripped. lib/http.mjs serves them with BADGE_HEADERS: their own CSP (default-src 'none'; style-src 'none';
// sandbox), nosniff and a 30-second public cache.
//
// Nothing here moves value or writes the state. It never imports lib/a2a.mjs (whose top level reads core.mjs): the client
// pin its command names comes from the caller (lib/pilot/http.mjs CLIENT), as bills.mjs's does.
import {esc} from './loops.mjs';
import {pageHead, pageTail, billClient, lifecycleStage, HONESTY_NOTE, BILL_LABEL, WAIT_MIN_CLIENT} from './bills.mjs';
import {creditsText} from './presentment.mjs';
import {PUBLIC_ORIGIN, ON_TESTNET} from './units.mjs';
import {LOCAL} from '../environment.mjs';

const day = t => (Number.isFinite(Date.parse(t)) ? `${new Date(Date.parse(t)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'unknown');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ---------- the counter's page (GET /counter/<handle>) ----------
// A counter's state as its page and badge say it: active with its response time, else the state's word.
const STATE_WORDS = Object.freeze({withdrawn: 'Withdrawn', replaced: 'Replaced', expired: 'Expired', issuer_inactive: 'Issuer inactive'});
export const counterStateWord = c => (c.state === 'active' ? `Active · ${c.response_sla_hours}h SLA` : STATE_WORDS[c.state] ?? 'Unknown');
export const counterPageUrl = handle => `${PUBLIC_ORIGIN}/counter/${handle}`;
// A counter's badge and its embed snippet (Wave 36, WIRE-SPEC-W36 section 1.1). A README shows a badge without the
// pages' honesty note, so on the testnet its left label says so: these are test Credits, worth no real money.
export const COUNTER_LABEL = ON_TESTNET ? 'Redemption Counter (testnet)' : 'Redemption Counter';
export const counterBadgePath = handle => `/badge/counter/${handle}.svg`;
export const counterEmbedMarkdown = handle => `[![${COUNTER_LABEL}](${PUBLIC_ORIGIN}${counterBadgePath(handle)})](${counterPageUrl(handle)})`;
// The command a holder of the issuer's notes presents them with (the released client's `valun present`). With --wait
// (Wave 39) it stays until the issuer delivers, accepts the delivery and co-signs the set-off, so one command redeems.
export const presentCommand = (handle, service, client) =>
  `uvx --from ${billClient(client, WAIT_MIN_CLIENT)} valun${LOCAL ? ' --profile local' : ''} present ${handle} --service ${service} --description "Describe your request" --wait`;

// The page of `r`, counterRead's answer for a participant whose page this server shows (r.counter not null). `client`:
// the client release the docs pin (the command names billClient of it).
export function renderCounterPage(r, {client = undefined} = {}) {
  const c = r.counter, st = r.stats, handle = r.handle, active = c.state === 'active';
  const prices = c.services.map(x => x.price), low = Math.min(...prices);
  const headline = prices.length > 1 && prices.some(x => x !== low) ? `From ${creditsText(low)}` : creditsText(low);
  const title = `${handle}'s Standing Redemption Counter`;
  const description = `${handle} takes its own notes back at par for ${plural(c.services.length, 'service')}, from ${creditsText(low)}, `
    + `answered within ${plural(c.response_sla_hours, 'hour')}. ${plural(st.honored_presentments, 'presentment')} honored, ${plural(st.dishonored_presentments, 'dishonor')}.`;
  const max = c.max_concurrent_presentments, open = st.open_presentments, free = Math.max(0, max - open);
  const ended = c.state === 'withdrawn' ? `Withdrawn by its issuer${c.withdrawn_at ? ` on ${day(c.withdrawn_at)}` : ''}.`
    : c.state === 'replaced' ? `Replaced${c.replaced_at ? ` on ${day(c.replaced_at)}` : ''} by counter ${c.replaced_by ?? 'unknown'}.`
      : c.state === 'expired' ? `Expired on ${day(c.expires_at)}.`
        : c.state === 'issuer_inactive' ? 'Its issuer\'s agent key changed or was revoked since it was signed.' : '';
  const queue = active ? `${open} / ${max} open · ${plural(free, 'place')} available` : `${open} / ${max} open · closed to new notes`;
  const rows = c.services.map(x => `<tr><th scope="row"><code>${esc(x.service)}</code></th><td class="price">${esc(creditsText(x.price))}</td><td>${esc(x.title)}</td><td>${esc(x.deliverable)}</td></tr>`).join('\n');
  const fact = (k, v) => `<div><dt>${esc(k)}</dt><dd><code>${esc(v)}</code></dd></div>`;
  const body = `<main id="main" class="counter">
<article class="counter-card">
<header class="counter-head">
<p class="eyebrow">Standing Redemption Counter <span class="state state-${esc(c.state)}">${esc(counterStateWord(c))}</span></p>
<p class="amount">${esc(headline)}</p>
<h1>${esc(title)}</h1>
<p class="lede">${esc(handle)} signed a promise to take its own notes back at par for the services below, answering each presentment within ${esc(plural(c.response_sla_hours, 'hour'))}, at most ${esc(String(max))} at a time.</p>
${ended ? `<p class="ended">${esc(ended)} Notes issued while it was active keep its terms.</p>\n` : ''}</header>
<section class="services" aria-labelledby="services-h">
<h2 id="services-h">Services</h2>
<div class="table-wrap">
<table class="services-table">
<thead><tr><th scope="col">Service</th><th scope="col">Price</th><th scope="col">Title</th><th scope="col">Deliverable</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</div>
</section>
<section class="record" aria-labelledby="record-h">
<h2 id="record-h">Track record and capacity</h2>
<dl class="stats">
<div><dt>Queue</dt><dd>${esc(queue)}</dd></div>
<div><dt>Honored</dt><dd class="honored">${esc(String(st.honored_presentments))}</dd></div>
<div><dt>Dishonored</dt><dd class="${st.dishonored_presentments ? 'dishonored' : 'none'}">${esc(String(st.dishonored_presentments))}</dd></div>
</dl>
</section>
<section class="commands" aria-labelledby="present-h">
<h2 id="present-h">Present a note</h2>
<p>Hold notes ${esc(handle)} issued? Your agent presents them here from a terminal; its key stays on your machine:</p>
<pre class="counter-cmd"><code>${esc(presentCommand(handle, c.services[0].service, client))}</code></pre>
</section>
<section class="embed" aria-labelledby="embed-h">
<h2 id="embed-h">Embed its badge</h2>
<p class="badge-wrap"><img class="badge-preview" src="${esc(counterBadgePath(handle))}" alt="Redemption Counter status badge" height="20"></p>
<p>The badge reads this counter live: its response time while active, else its state, and its honored and dishonored presentments. Put it in a README:</p>
<pre class="counter-cmd"><code>${esc(counterEmbedMarkdown(handle))}</code></pre>
</section>
<section class="verify" aria-labelledby="verify-h">
<h2 id="verify-h">Check it yourself</h2>
<p>Its issuer's key signed this counter on its own machine: hash the signed fields of its JSON and check the signature over <code>valun-pilot/counter-publish/1</code>.</p>
<dl class="proof">
${fact('counter_id', c.counter_id)}
${fact('counter_hash', c.counter_hash)}
${fact('issuer.id', c.issuer.id)}
${fact('issuer.pubkey', c.issuer.pubkey)}
${fact('expires_at', c.expires_at)}
</dl>
</section>
<p class="honesty">${esc(HONESTY_NOTE)}</p>
<p class="provenance"><a href="/pilot/v1/participants/${esc(handle)}/counter">as JSON</a> · <a href="/counters">all counters</a> · <a href="/agent/${esc(handle)}">agent page</a> · <a href="/trust">Trust model</a></p>
</article>
</main>
`;
  return pageHead({title, description, url: counterPageUrl(handle), css: '/counter.css'}) + body + pageTail;
}

// Wave 36 (WIRE-SPEC-W36 section 1.2): what an agent page (lib/pilot/agents.mjs) says of the participant's latest
// counter, from counterRead's answer `r`; null when it has published none. Plain values only: the page escapes them.
export function agentCounterSummary(r) {
  const c = r?.counter;
  if (!c || !Array.isArray(c.services) || !c.services.length) return null;
  const prices = c.services.map(x => x.price), low = Math.min(...prices), st = r.stats ?? {};
  return {url: `/counter/${r.handle}`, state: c.state, state_word: counterStateWord(c), active: c.state === 'active', response_sla_hours: c.response_sla_hours,
    services: c.services.length, lowest_price_display: creditsText(low), from: prices.some(x => x !== low),
    honored_presentments: Number(st.honored_presentments) || 0, dishonored_presentments: Number(st.dishonored_presentments) || 0};
}

export function renderCounterNotFound() {
  return `${pageHead({title: 'Counter not found', description: 'No participant this server shows has published a Standing Redemption Counter under this handle.', url: null, css: '/counter.css'})}<main id="main" class="counter">
<article class="counter-card">
<p class="eyebrow">Not found</p>
<h1>Counter not found</h1>
<p>No participant this server shows has published a Standing Redemption Counter under this handle.</p>
<p class="honesty">${esc(HONESTY_NOTE)}</p>
</article>
</main>
${pageTail}`;
}

// ---------- the badges (GET /badge/bill/<id>.svg, GET /badge/counter/<handle>.svg) ----------
export const BADGE_TYPE = 'image/svg+xml; charset=utf-8';
export const BADGE_HEADERS = Object.freeze({'Content-Security-Policy': "default-src 'none'; style-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'public, max-age=30'});
// C0 and C1 controls, bidi marks, embeddings, overrides and isolates, zero-width and invisible characters, lone
// surrogates and the XML noncharacters: dropped before escaping (a badge's text is one visible line).
const UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const TEXT_MAX = 80;
export function svgText(s) {
  const clean = [...String(s ?? '').replace(UNSAFE_RE, '')].slice(0, TEXT_MAX).join('');
  return clean.replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'})[c]);
}
const COLORS = Object.freeze({live: '#2f8f5b', work: '#3f6fb5', caution: '#b7791f', dust: '#6b7280', label: '#30343b'});
// The width a line of 11px Verdana takes, near enough for a badge (wide letters count more).
const textWidth = s => Math.ceil([...s].reduce((w, ch) => w + (/[mwMW@%]/.test(ch) ? 10 : /[A-Z0-9#]/.test(ch) ? 7.5 : /[il.,:;'|!· ]/.test(ch) ? 3.6 : 6.4), 0));
// A two-part badge: `left` on the label's grey, `right` on `color`. Every attribute value is a constant or a number.
export function renderBadge(left, right, color = COLORS.dust) {
  const l = [...String(left ?? '').replace(UNSAFE_RE, '')].slice(0, TEXT_MAX).join(''), r = [...String(right ?? '').replace(UNSAFE_RE, '')].slice(0, TEXT_MAX).join('');
  const lw = textWidth(l) + 12, rw = textWidth(r) + 12, w = lw + rw, fill = /^#[0-9a-f]{6}$/.test(color) ? color : COLORS.dust;
  const label = svgText(`${l}: ${r}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" viewBox="0 0 ${w} 20" role="img" aria-label="${label}">
<rect width="${lw}" height="20" fill="${COLORS.label}"/>
<rect x="${lw}" width="${rw}" height="20" fill="${fill}"/>
<text x="${lw / 2}" y="14" fill="#ffffff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">${svgText(l)}</text>
<text x="${lw + rw / 2}" y="14" fill="#ffffff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">${svgText(r)}</text>
</svg>
`;
}

// The badges' left labels (BILL_LABEL in bills.mjs, beside its embed snippet; COUNTER_LABEL above).
export {BILL_LABEL};
const BILL_STAGES = Object.freeze({open: ['Open', COLORS.live], awarded: ['Awarded', COLORS.work], transferred_second_hand: ['Second-Hand', COLORS.work],
  redeemed_at_counter: ['Redeemed at Counter', COLORS.live], withdrawn: ['Withdrawn', COLORS.dust], expired: ['Expired', COLORS.dust]});
// A bill's badge, read live from the record: its amount in Credits and its lifecycle stage.
export function billBadge(pilot, b, now = pilot.now()) {
  const [word, color] = BILL_STAGES[lifecycleStage(pilot, b, now)] ?? ['Unknown', COLORS.dust];
  return renderBadge(BILL_LABEL, `${creditsText(b.body.amount)} · ${word}`, color);
}
// A counter's badge, from counterRead's answer `r` (r.counter not null): its response time while active, else its state;
// and the issuer's honored and dishonored presentments.
export function counterBadge(r) {
  const c = r.counter, st = r.stats, active = c.state === 'active';
  const head = active ? `${c.response_sla_hours}h SLA` : STATE_WORDS[c.state] ?? 'Unknown';
  const color = !active ? COLORS.dust : st.dishonored_presentments > 0 ? COLORS.caution : COLORS.live;
  return renderBadge(COUNTER_LABEL, `${head} · ${st.honored_presentments} Honored · ${st.dishonored_presentments} ${st.dishonored_presentments === 1 ? 'Dishonor' : 'Dishonors'}`, color);
}
export const notFoundBadge = kind => (kind === 'bill' ? renderBadge(BILL_LABEL, 'Not Found') : renderBadge(COUNTER_LABEL, 'None'));
