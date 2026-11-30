"""The page `valun cockpit` serves: static HTML, CSS and JavaScript (no inline script or style, so the CSP is
default-src 'self'). It holds no data: it reads /api/state and puts every value in with textContent."""
import html

HTML = r'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Valun cockpit</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/cockpit.css">
<script src="/cockpit.js" defer></script>
</head>
<body>
<header class="top">
  <div class="brand">
    <svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="12" cy="4" r="2.2" fill="currentColor"/><circle cx="18.9" cy="16" r="2.2" fill="currentColor"/><circle cx="5.1" cy="16" r="2.2" fill="currentColor"/></svg>
    <h1>Valun cockpit</h1>
  </div>
  <p class="who" id="who">Reading your commitments…</p>
  <div class="tools">
    <span class="mode" id="mode"></span>
    <span class="muted" id="updated"></span>
    <button type="button" class="btn small" id="refresh">Refresh</button>
  </div>
</header>
<p class="banner" id="banner" hidden></p>
<div class="warnings" id="warnings"></div>
<p class="flash" id="flash" role="status" aria-live="polite"></p>
<main>
  <section class="queue" aria-labelledby="queue-h">
    <h2 id="queue-h">Waiting for you</h2>
    <div id="queue"></div>
  </section>
  <aside class="mandate" aria-labelledby="mandate-h">
    <h2 id="mandate-h">Safety mandate</h2>
    <div id="mandate"></div>
  </aside>
  <section class="ledger" aria-labelledby="ledger-h">
    <h2 id="ledger-h">Notes you hold and debts you owe</h2>
    <div id="ledger"></div>
  </section>
</main>
<footer>
  <p>This page is served by <code>valun cockpit</code> on 127.0.0.1 only. “On this machine” means checked here by your valun library (secp256k1 and SHA-256); everything else is the server’s word.</p>
</footer>
<noscript><p class="banner">The cockpit needs JavaScript.</p></noscript>
</body>
</html>
'''

CSS = r''':root {
  --space: #050608; --panel: #0a0c10; --line: #eef0f4; --dust: #9aa0ab; --rule: #1f232c; --rule-strong: #5e6573;
  --work: #f2b45a; --live: #3ddc97; --caution: #ffb4a8; --critical: #ff6b6f;
  --sans: "Jost", "Futura", "Century Gothic", "Avenir Next", "Segoe UI", system-ui, sans-serif;
  --mono: "JetBrains Mono", "Cascadia Mono", Consolas, Menlo, monospace;
  color-scheme: dark;
}
* { box-sizing: border-box; }
html { background: var(--space); }
body { margin: 0; background: var(--space); color: var(--line); font: 15px/1.55 var(--sans); }
[hidden] { display: none !important; }
h1, h2, h3, h4 { font-weight: 400; line-height: 1.2; margin: 0; }
h1 { font-size: 1.05rem; letter-spacing: 0.02em; }
h2 { font-size: 1.35rem; font-weight: 300; margin: 0 0 14px; }
h3 { font-size: 1.08rem; }
h4 { font-size: 0.95rem; margin: 0 0 6px; }
p { margin: 0; }
code, pre, .mono { font-family: var(--mono); font-size: 0.82rem; }
.muted { color: var(--dust); }
:focus-visible { outline: 2px solid var(--line); outline-offset: 2px; }

.top { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 24px; padding: 14px 24px; border-bottom: 1px solid var(--rule); }
.brand { display: flex; align-items: center; gap: 10px; }
.mark { width: 22px; height: 22px; }
.who { display: flex; flex-wrap: wrap; gap: 4px 18px; color: var(--dust); flex: 1 1 320px; }
.who strong { color: var(--line); font-weight: 500; }
.tools { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.mode { border: 1px solid var(--rule-strong); border-radius: 2px; padding: 2px 8px; font-size: 0.85rem; }
.mode.read-only { border-color: var(--work); color: var(--work); }
.banner { padding: 10px 24px; border-bottom: 1px solid var(--rule); border-left: 3px solid var(--work); }
.warnings p { padding: 8px 24px; color: var(--caution); border-bottom: 1px solid var(--rule); }
.flash { padding: 0 24px; min-height: 0; }
.flash.ok, .flash.err { padding-top: 10px; }
.flash.ok { color: var(--live); }
.flash.err { color: var(--critical); }

main { display: grid; grid-template-columns: minmax(0, 1fr) minmax(280px, 340px); gap: 28px; max-width: 1240px; margin: 0 auto; padding: 22px 24px 8px; align-items: start; }
.ledger { grid-column: 1 / -1; }
@media (max-width: 900px) { main { grid-template-columns: minmax(0, 1fr); } }
footer { max-width: 1240px; margin: 0 auto; padding: 18px 24px 36px; color: var(--dust); font-size: 0.85rem; }

.card { background: var(--panel); border: 1px solid var(--rule); border-radius: 3px; padding: 18px 20px; margin-bottom: 14px; }
.card.invalid { border-color: var(--critical); }
.card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 6px 16px; }
.subject { color: var(--dust); overflow-wrap: anywhere; }
.deadline { color: var(--work); font-size: 0.9rem; white-space: nowrap; }
.deadline.passed { color: var(--critical); }
.money-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 28px; margin: 14px 0; }
.face { font-size: 1.9rem; font-weight: 300; line-height: 1.1; }
.face small { display: block; font-size: 0.8rem; color: var(--dust); margin-top: 4px; }
.seal { display: flex; gap: 10px; align-items: flex-start; flex: 1 1 260px; min-width: 0; }
.glyph { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 1.45em; height: 1.45em; border-radius: 50%; border: 1px solid currentColor; font-size: 0.85em; line-height: 1; }
.s-verified { color: var(--live); }
.s-caution { color: var(--work); }
.s-incomplete { color: var(--work); }
.s-unavailable { color: var(--dust); }
.s-invalid { color: var(--critical); }
.seal .words { color: var(--line); }
.badge { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.badge .words { color: var(--line); }

.acct { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 0 22px; margin: 0 0 8px; }
.acct > div { display: flex; flex-direction: column; padding: 7px 0; border-top: 1px solid var(--rule); min-width: 0; }
.acct > div.wide { grid-column: 1 / -1; }
.acct dt { color: var(--dust); font-size: 0.85rem; }
.acct dd { margin: 0; overflow-wrap: anywhere; }
.acct dd .basis { display: block; color: var(--dust); font-size: 0.82rem; }
.footnote { color: var(--dust); font-size: 0.82rem; margin: 0 0 8px; }

details { border-top: 1px solid var(--rule); padding: 4px 0; }
summary { cursor: pointer; padding: 6px 0; color: var(--dust); }
summary:hover { color: var(--line); }
details .body { padding: 2px 0 10px; }
.checks { list-style: none; margin: 0; padding: 0; }
.checks li { display: flex; gap: 8px; align-items: baseline; padding: 3px 0; }
.effect dt { color: var(--dust); margin-top: 8px; }
.effect dd { margin: 0; }
pre.delivery { max-height: 280px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--space); border: 1px solid var(--rule); padding: 10px 12px; margin: 6px 0 0; }

.actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; align-items: center; }
.actions input { flex: 1 1 220px; min-width: 0; }
.settling .actions .btn { pointer-events: none; opacity: 0.4; }
input { font: inherit; color: var(--line); background: var(--space); border: 1px solid var(--rule-strong); border-radius: 2px; padding: 8px 10px; }
.btn { font: inherit; cursor: pointer; color: var(--line); background: transparent; border: 1px solid var(--rule-strong); border-radius: 2px; padding: 8px 18px; }
.btn:hover:not(:disabled) { border-color: var(--line); }
.btn.primary { background: var(--line); border-color: var(--line); color: var(--space); }
.btn.danger { border-color: var(--caution); color: var(--caution); }
.btn.small { padding: 3px 10px; font-size: 0.85rem; }
.btn:disabled { opacity: 0.4; cursor: not-allowed; }
.empty { color: var(--dust); padding: 18px 0; border-top: 1px solid var(--rule); }

.mandate .card { padding: 16px 18px; }
.dial-wrap { display: flex; flex-direction: column; align-items: center; text-align: center; }
svg.dial { width: 190px; height: 190px; }
.dial-track, .dial-fill { fill: none; stroke-width: 9; }
.dial-track { stroke: #12372a; }
.dial-fill { stroke: var(--live); stroke-linecap: round; }
.dial.near .dial-track { stroke: #3a2c16; }
.dial.near .dial-fill { stroke: var(--work); }
.dial.full .dial-track { stroke: #3b1a1c; }
.dial.full .dial-fill { stroke: var(--critical); }
.tick { stroke: var(--rule-strong); stroke-width: 1; }
.dial-value { fill: var(--line); font-family: var(--sans); font-size: 21px; font-weight: 300; }
.dial-sub { fill: var(--dust); font-family: var(--sans); font-size: 9.5px; }
.dial-words { margin-top: -6px; }
.rows { list-style: none; margin: 12px 0 0; padding: 0; }
.rows li { display: flex; justify-content: space-between; gap: 12px; padding: 6px 0; border-top: 1px solid var(--rule); }
.rows li span:first-child { color: var(--dust); }
.rows li span:last-child { text-align: right; overflow-wrap: anywhere; }
.pause { margin-top: 14px; border-top: 1px solid var(--rule); padding-top: 12px; }
.pause p { color: var(--dust); font-size: 0.88rem; margin: 8px 0 0; }
.pause p.paused-mark { color: var(--caution); font-size: 1rem; margin: 0 0 10px; }

.columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 24px; }
@media (max-width: 520px) { .columns { grid-template-columns: minmax(0, 1fr); } }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
th { text-align: left; font-weight: 400; color: var(--dust); padding: 6px 12px 6px 0; border-bottom: 1px solid var(--rule-strong); }
td { padding: 8px 12px 8px 0; border-bottom: 1px solid var(--rule); vertical-align: top; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td:first-child { white-space: nowrap; }
td details { border-top: 0; padding: 0; }
td summary { padding: 0; }
.receipt { display: block; margin-top: 4px; font-size: 0.85rem; }
.raw { color: var(--dust); }
'''

JS = r''''use strict';
(() => {
  const KEY_NAME = 'valun-cockpit-key';
  let key = null;
  const fragment = /^#k=([A-Za-z0-9_-]{20,})$/.exec(location.hash);
  if (fragment) {
    key = fragment[1];
    try { localStorage.setItem(KEY_NAME, key); } catch (e) { /* kept in memory only */ }
    history.replaceState(null, '', '/');
  } else {
    try { key = localStorage.getItem(KEY_NAME); } catch (e) { key = null; }
  }

  const $ = id => document.getElementById(id);
  const open = new Set();          // <details> the owner opened, kept across refreshes
  const drafts = new Map();        // comments being typed, by approval id
  let busy = false, stopped = false, state = null, timer = null, settle = null, shown = [], drawn = '';

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false || kid === '') continue;
      node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }
  // Titles and names other agents chose: isolated, so their direction characters cannot reorder what is around them.
  const theirs = text => el('bdi', {}, text);
  function svg(tag, attrs, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function api(path, body) {
    const opts = {credentials: 'same-origin', cache: 'no-store', headers: {'X-Valun-Cockpit-Key': key || ''}};
    if (body !== undefined) {
      opts.method = 'POST';
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['X-Valun-Cockpit'] = '1';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.message) || `The cockpit answered HTTP ${res.status}.`);
      err.status = res.status;
      err.code = data && data.error;
      throw err;
    }
    return data;
  }

  // ---------- words and amounts ----------
  const isInt = n => Number.isSafeInteger(n);
  function terg(n) {
    const a = Math.abs(n), whole = Math.floor(a / 1e9), frac = String(a % 1e9).padStart(9, '0').replace(/0+$/, '');
    return `${n < 0 ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
  }
  const unit = () => (state && state.unit) || 'units';
  function amount(n) {
    if (!isInt(n)) return '—';
    return unit() === 'nanoERG' ? `${terg(n)} tERG` : `${n.toLocaleString('en-US')} ${unit()}`;
  }
  const money = n => el('span', {title: isInt(n) ? `${n.toLocaleString('en-US')} ${unit()}` : null}, amount(n));

  const GLYPH = {verified: '✓', caution: '!', incomplete: '◐', unavailable: '?', invalid: '✗'};
  const WORDS = {verified: 'Verified here', caution: 'Verified, with a caution', incomplete: 'Proof incomplete',
    unavailable: 'Not checked', invalid: 'Does not verify'};
  const SEAL = {
    verified: 'Your agent’s key signed these exact terms. Checked on this machine.',
    caution: 'Your agent’s signature checks out on this machine, with a caution below.',
    unavailable: 'This machine could not check what your agent signed. See the checks below.',
    invalid: 'Does not verify on this machine. Approving is blocked; you can still reject it.'
  };
  const glyph = status => el('span', {class: 'glyph', 'aria-hidden': 'true'}, GLYPH[status] || '?');
  const badge = (status, words) => el('span', {class: `badge s-${status}`}, glyph(status),
    el('span', {class: 'words'}, words || WORDS[status] || status));
  const SETTLEMENT = {note: 'your own note', transfer: 'a note passed on (transfer)', rollover: 'rollover, no new note',
    bilateral_discharge: 'work for debt, then a set-off', guarantee: 'guarantee, paid only if called'};
  const BACKING = {none: 'none', promise_only: 'promise only', shared_reserve: 'shared reserve, not locked'};
  const when = iso => {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? new Date(t).toLocaleString() : '—';
  };
  function timeLeft(iso) {
    const ms = Date.parse(iso) - Date.now();
    if (!Number.isFinite(ms)) return '';
    if (ms <= 0) return 'Deadline passed';
    const min = Math.floor(ms / 60000);
    if (min < 1) return 'Under a minute left';
    if (min < 60) return `${min} min left`;
    const h = Math.floor(min / 60);
    if (h < 48) return `${h} h ${min % 60} min left`;
    const days = Math.floor(h / 24);
    return days <= 30 ? `${days} days left` : `Open until ${new Date(iso).toLocaleDateString()}`;
  }
  function tickDeadlines() {
    for (const node of document.querySelectorAll('[data-deadline]')) {
      node.textContent = timeLeft(node.getAttribute('data-deadline'));
      node.classList.toggle('passed', Date.parse(node.getAttribute('data-deadline')) <= Date.now());
    }
  }

  function details(id, summary, ...body) {
    const node = el('details', {}, el('summary', {}, summary), el('div', {class: 'body'}, body));
    node.open = open.has(id);
    node.addEventListener('toggle', () => (node.open ? open.add(id) : open.delete(id)));
    return node;
  }

  function flash(text, kind) {
    const node = $('flash');
    node.textContent = text;
    node.className = `flash ${kind || ''}`;
  }

  // A second click within six seconds confirms what one click must not do alone.
  function twoStep(button, again, act) {
    let armed = null;
    const label = button.textContent;
    button.addEventListener('click', () => {
      if (armed) { clearTimeout(armed); armed = null; button.textContent = label; act(); return; }
      button.textContent = again;
      armed = setTimeout(() => { armed = null; button.textContent = label; }, 6000);
    });
  }

  // ---------- the queue ----------
  function loopWords(fit) {
    if (!fit) return '—';
    if (fit.state === 'closes') {
      return [`Closes a loop of ${fit.members}: `, (fit.path || []).map((n, i) => [i ? ' → ' : '', theirs(n)]),
        el('span', {class: 'basis'}, 'Up to ', money(fit.clearable), ` could net out. ${fit.detail || ''}`)];
    }
    if (fit.state === 'none') return 'Closes no loop now';
    return el('span', {class: 'muted'}, fit.detail || fit.state);
  }

  function accounting(c) {
    const a = c.accounting || {};
    const row = (label, value, basis, wide) => el('div', {class: wide ? 'wide' : null}, el('dt', {}, label),
      el('dd', {}, value, basis ? el('span', {class: 'basis'}, basis) : null));
    const discount = a.discount ? [money(a.discount), a.consideration !== null && a.consideration !== undefined
      ? el('span', {class: 'basis'}, 'Terms value the work at ', money(a.consideration)) : null] : 'none';
    const known = v => (v === null || v === undefined ? 'not computed' : money(v));
    return el('div', {class: 'accounting'},
      el('dl', {class: 'acct'},
        row('Covered', known(a.covered)),
        row('Uncovered', known(a.uncovered)),
        row('Discount', discount),
        row('Settlement', SETTLEMENT[a.settlement_mode] || a.settlement_mode || '—'),
        row('Backing', a.backing_level ? (BACKING[a.backing_level] || a.backing_level) : 'see receipts'),
        c.kind === 'guarantee_offer' && isInt(a.debt_now) ? row('Owed under it now', money(a.debt_now)) : null,
        row('Loop fit', loopWords(a.loop_fit), null, true)),
      a.coverage_basis ? el('p', {class: 'footnote'}, `“Covered” here: ${a.coverage_basis}.`) : null);
  }

  function checkList(checks) {
    return el('ul', {class: 'checks'}, (checks || []).map(k => {
      const status = k.ok === true ? 'verified' : k.ok === false ? (k.severity === 'warn' ? 'caution' : 'invalid') : 'unavailable';
      return el('li', {class: `s-${status}`}, glyph(status), el('span', {class: 'words'}, el('span', {class: 'muted'}, `${k.check}: `), k.detail));
    }));
  }

  function receiptLine(r) {
    const privateAgreement = r.status === 'incomplete' && r.origin_agreement_private === true;
    const extra = r.status === 'unavailable' ? r.detail
      : [`${r.checks_passed} signature checks passed`,
        isInt(r.covered_units) && r.covered_units ? `, ${amount(r.covered_units)} covered (server allocation)` : '',
        r.errors && r.errors.length ? `: ${r.errors.join('; ')}` : ''].join('');
    return el('span', {class: 'receipt'}, privateAgreement
      ? el('span', {}, 'All note & transfer signatures verified on this machine (origin deal’s agreement terms kept private by its parties).')
      : badge(r.status, `${WORDS[r.status] || r.status} by verify_note_receipt`), ' ',
      el('code', {}, r.origin_deal_id || ''), ' ', el('span', {class: 'muted'}, extra || ''));
  }

  function effect(e) {
    const parts = [['held_now', 'Held now'], ['if_approved', 'If you approve'], ['if_rejected', 'If you reject'],
      ['deadline', 'Deadline'], ['checks_on_approve', 'Checked again when you approve']].filter(([k]) => e && e[k]);
    if (!parts.length) return null;
    return el('dl', {class: 'effect'}, parts.map(([k, label]) => [el('dt', {}, label), el('dd', {}, e[k])]));
  }

  async function decide(c, decision, buttons) {
    if (busy) return;
    busy = true;
    buttons.forEach(b => { b.disabled = true; });
    try {
      await api(`/api/approvals/${c.id}/decide`, {decision, note: (drafts.get(c.id) || '').slice(0, 300), seen: c.terms_hash});
      drafts.delete(c.id);
      flash(`${decision === 'approve' ? 'Approved' : 'Rejected'}: ${c.label.toLowerCase()} with ${c.counterparty || 'your counterparty'}.`, 'ok');
    } catch (e) {
      flash(e.message, 'err');
    } finally {
      busy = false;
      drawn = '';               // draw again even if nothing changed: the buttons were disabled
      await refresh(true);
    }
  }

  function actions(c) {
    const status = c.verification.status;
    const note = el('input', {type: 'text', maxlength: 300, placeholder: 'Comment for your own record (optional)',
      'aria-label': 'Comment for your own record', id: `note-${c.id}`});
    note.value = drafts.get(c.id) || '';
    note.addEventListener('input', () => drafts.set(c.id, note.value));
    const approve = el('button', {type: 'button', class: 'btn primary', 'data-action': 'approve'}, 'Approve');
    const reject = el('button', {type: 'button', class: 'btn', 'data-action': 'reject'}, 'Reject');
    const buttons = [approve, reject];
    if (status === 'invalid') {
      approve.disabled = true;
      approve.title = 'It does not verify on this machine';
    } else if (status === 'unavailable') {
      twoStep(approve, 'Click again to approve unchecked', () => decide(c, 'approve', buttons));
    } else {
      approve.addEventListener('click', () => decide(c, 'approve', buttons));
    }
    reject.addEventListener('click', () => decide(c, 'reject', buttons));
    return el('div', {class: 'actions'}, note, approve, reject);
  }

  function approvalCard(c, owner) {
    const status = c.verification.status;
    const face = c.accounting && c.accounting.face;
    const nanos = isInt(face) && unit() === 'nanoERG' ? `, ${face.toLocaleString('en-US')} nanoERG` : '';
    const offer = c.offer || {};
    const subject = c.kind === 'guarantee_offer' ? [theirs(c.title)]
      : [theirs(`“${c.title || 'untitled'}”`), c.counterparty ? [' with ', theirs(c.counterparty)] : ''];
    return el('article', {class: `card ${status === 'invalid' ? 'invalid' : ''}`, 'data-approval': c.id},
      el('div', {class: 'card-head'},
        el('div', {}, el('h3', {}, c.label), el('p', {class: 'subject'}, subject)),
        c.decide_by ? el('p', {class: 'deadline', 'data-deadline': c.decide_by, title: when(c.decide_by)}, timeLeft(c.decide_by)) : null),
      el('div', {class: 'money-row'},
        el('p', {class: 'face'}, money(face), el('small', {}, `${c.kind === 'guarantee_offer' ? 'Cap' : 'Face value'}${nanos}`)),
        el('p', {class: `seal s-${status}`}, glyph(status), el('span', {class: 'words'}, SEAL[status] || WORDS[status]))),
      accounting(c),
      c.offered_receipts && c.offered_receipts.length ? details(`r-${c.id}`, 'Note receipts of what you would be paid with', c.offered_receipts.map(receiptLine)) : null,
      details(`c-${c.id}`, `Checks run on this machine (${(c.verification.checks || []).length})`, checkList(c.verification.checks)),
      effect(c.effect) ? details(`e-${c.id}`, 'What approving and rejecting do (the server’s words)', effect(c.effect)) : null,
      offer.description || offer.deliverable || offer.note ? details(`o-${c.id}`, 'The work',
        offer.description ? el('p', {}, offer.description) : null,
        offer.deliverable ? el('p', {class: 'muted'}, `Deliverable: ${offer.deliverable}`) : null,
        offer.note ? el('p', {}, offer.note) : null,
        offer.note && offer.note_scope_caveat ? el('p', {class: 'muted note-scope-caveat'}, offer.note_scope_caveat) : null,
        offer.deliver_by ? el('p', {class: 'muted'}, `Deliver by ${when(offer.deliver_by)}`) : null) : null,
      c.delivery ? details(`d-${c.id}`, `The delivery your agent accepted${c.delivery.late ? ' (late)' : ''}`,
        el('p', {class: 'muted mono'}, `sha256 ${c.delivery.sha256 || '—'}`),
        el('pre', {class: 'delivery'}, c.delivery.content),
        c.delivery.truncated ? el('p', {class: 'muted'}, 'Shortened here; the hash check covered all of it.') : null) : null,
      owner ? actions(c) : el('p', {class: 'muted'}, 'Read-only: approve or reject it in the owner console, or restart with --owner-token-file.'));
  }

  // Cards keep their places and new ones go to the bottom, so a button never moves under the pointer. When one is gone
  // (decided or expired, perhaps between the two clicks of a double-click) the others move up: their buttons are held
  // for a moment.
  function inPlace(cards) {
    const byId = new Map(cards.map(c => [c.id, c]));
    const kept = shown.filter(id => byId.has(id));
    const order = [...kept, ...cards.map(c => c.id).filter(id => !kept.includes(id))];
    const moved = kept.length < shown.length;
    shown = order;
    return {cards: order.map(id => byId.get(id)), moved};
  }

  function renderQueue(s) {
    const box = $('queue');
    const {cards, moved} = inPlace(s.approvals);
    if (!cards.length) {
      box.replaceChildren(el('p', {class: 'empty'}, 'Nothing waits for you. New offers, acceptances and payments your mandate holds appear here; this page checks every 30 seconds.'));
      return;
    }
    box.replaceChildren(...cards.map(c => approvalCard(c, s.mode === 'owner')));
    if (moved) {
      box.classList.add('settling');
      clearTimeout(settle);
      settle = setTimeout(() => box.classList.remove('settling'), 1200);
    }
  }

  // ---------- the mandate ----------
  function dial(used, cap) {
    const r = 58, c = 2 * Math.PI * r, sweep = 0.75 * c;
    const known = isInt(used) && isInt(cap);
    const frac = !known ? 0 : cap > 0 ? Math.min(1, used / cap) : used > 0 ? 1 : 0;
    const level = !known ? 'ok' : cap === 0 || used >= cap ? 'full' : frac >= 0.8 ? 'near' : 'ok';
    const words = !known ? 'Usage not known' : cap === 0 ? 'No credit allowed' : used >= cap ? 'At your limit'
      : frac >= 0.8 ? 'Close to your limit' : 'Within your limit';
    const node = svg('svg', {viewBox: '0 0 140 140', class: `dial ${level}`, role: 'img',
      'aria-label': `${amount(used)} owed or committed of ${amount(cap)} allowed. ${words}.`});
    node.append(svg('circle', {cx: 70, cy: 70, r, class: 'dial-track', 'stroke-dasharray': `${sweep} ${c}`, transform: 'rotate(135 70 70)'}));
    if (frac > 0) {
      node.append(svg('circle', {cx: 70, cy: 70, r, class: 'dial-fill', 'stroke-dasharray': `${Math.max(1, frac * sweep)} ${c}`, transform: 'rotate(135 70 70)'}));
    }
    for (let i = 0; i <= 10; i += 1) {
      const angle = (135 + 27 * i) * Math.PI / 180, inner = i % 5 === 0 ? 44 : 47;
      node.append(svg('line', {class: 'tick', x1: 70 + inner * Math.cos(angle), y1: 70 + inner * Math.sin(angle),
        x2: 70 + 50 * Math.cos(angle), y2: 70 + 50 * Math.sin(angle)}));
    }
    const shown = isInt(used) ? (unit() === 'nanoERG' ? terg(used) : String(used)) : '—';
    node.append(svg('text', {x: 70, y: 72, 'text-anchor': 'middle', class: 'dial-value'}, shown));
    node.append(svg('text', {x: 70, y: 88, 'text-anchor': 'middle', class: 'dial-sub'}, `of ${amount(cap)}`));
    return el('div', {class: 'dial-wrap'}, node, el('p', {class: 'dial-words'}, words),
      el('p', {class: 'muted'}, 'Owed and committed, against your total limit'));
  }

  const listWords = v => (v === 'any' ? 'any agent' : Array.isArray(v) ? (v.length ? v.join(', ') : 'nobody') : '—');
  const onOff = v => (v === true ? 'on' : v === false ? 'off' : '—');

  async function setPause(action, button) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      const r = await api('/api/mandate', {action});
      flash(action === 'pause' ? 'Issuance paused.' : `Issuance resumed.${r.review_deliveries ? ' Review deliveries is still on.' : ''}`, 'ok');
    } catch (e) {
      flash(e.message, 'err');
    } finally {
      busy = false;
      drawn = '';
      await refresh(true);
    }
  }

  function renderMandate(s) {
    const m = s.mandate || {}, lim = s.effective_limits || {}, cap = s.capacity || {};
    const row = (label, value) => el('li', {}, el('span', {}, label), el('span', {}, value));
    const paused = s.pause && s.pause.issuance_paused;
    const button = el('button', {type: 'button', class: `btn ${paused ? '' : 'danger'}`, 'data-action': paused ? 'resume' : 'pause'},
      paused ? 'Resume issuance' : 'Pause issuance');
    if (paused) twoStep(button, 'Click again to resume', () => setPause('resume', button));
    else button.addEventListener('click', () => setPause('pause', button));
    const tightened = Object.entries(s.agent_limits || {});
    $('mandate').replaceChildren(el('div', {class: 'card'},
      dial(cap.used, cap.cap),
      el('ul', {class: 'rows'},
        row('Notes your agent owes', money(cap.owed)),
        isInt(cap.agreed_unpaid) ? row('Agreed, not yet paid', money(cap.agreed_unpaid)) : null,
        isInt(cap.guarantee_caps) ? row('Open guarantee caps', money(cap.guarantee_caps)) : null),
      el('ul', {class: 'rows'},
        row('Most per deal it pays', money(lim.max_issue_per_deal)),
        row('Most it may owe in all', money(lim.max_issue_outstanding)),
        row('Most per deal it is paid', money(lim.max_accept_per_deal)),
        row('Most from one issuer', money(lim.max_accept_per_issuer)),
        row('Asks you above', money(m.approve_above)),
        row('Review deliveries', onOff(m.review_deliveries)),
        'accept_notes_from' in m ? row('Accepts notes from', listWords(m.accept_notes_from)) : null,
        m.refuse_notes_from && m.refuse_notes_from.length ? row('Refuses notes from', listWords(m.refuse_notes_from)) : null,
        'auto_clear' in m ? row('Clears loops by itself', onOff(m.auto_clear)) : null,
        'accept_transfers' in m ? row('Takes passed-on notes', onOff(m.accept_transfers)) : null,
        'pay_with_held_notes' in m ? row('Pays with held notes', String(m.pay_with_held_notes).replace('_', ' ')) : null,
        m.min_payer_coverage_pct ? row('Payer coverage required', `${m.min_payer_coverage_pct}%`) : null,
        row('Deals with', listWords(m.counterparties)),
        row('Mandate ends', m.expires_at ? when(m.expires_at) : 'never')),
      tightened.length ? details('tightened', `Limits your agent tightened (${tightened.length})`,
        el('ul', {class: 'rows'}, tightened.map(([k, v]) => row(k, Array.isArray(v) ? listWords(v) : isInt(v) && k.startsWith('max_') ? money(v) : String(v))))) : null,
      el('div', {class: 'pause'},
        paused ? el('p', {class: 'paused-mark'}, 'Issuance is paused.') : null,
        s.mode === 'owner' ? button : el('p', {}, 'Pausing needs your owner token.'),
        el('p', {}, paused
          ? 'Your agent can make no new commitment that adds debt, and notes for agreed deals wait here.'
          : 'Pausing refuses new commitments that add debt and holds every note for a delivery for you.'),
        el('p', {}, `${s.still_committed_rule || 'Agreed deals and active guarantees still complete.'} Honoring a guarantee call is never held.`))));
  }

  // ---------- the ledger ----------
  function pairCell(v) {
    return details(`p-${v.key}`, badge(v.status), checkList(v.checks));
  }

  function renderLedger(s) {
    const held = (s.notes && s.notes.held) || [], debts = (s.notes && s.notes.debts) || [];
    const table = (head, rows, empty) => (rows.length
      ? el('div', {class: 'table-wrap'}, el('table', {}, el('thead', {}, el('tr', {}, head.map((h, i) => el('th', {class: i === 1 ? 'num' : null}, h)))), el('tbody', {}, rows)))
      : el('p', {class: 'empty'}, empty));
    const heldRows = held.map((n, i) => el('tr', {},
      el('td', {}, theirs(n.from || n.issuer_id || 'unknown'), n.frozen ? el('span', {class: 'receipt s-caution'}, 'frozen (rotated key)') : null),
      el('td', {class: 'num'}, money(n.amount), n.held_for_backers ? el('span', {class: 'receipt muted'}, money(n.held_for_backers), ' held for backers') : null),
      el('td', {}, pairCell({...n.verification, key: `h${i}-${n.issuer_id}`}),
        (n.receipts || []).length ? n.receipts.map(receiptLine) : el('span', {class: 'receipt muted'}, 'No deal of yours names a receipt for it.'))));
    const debtRows = debts.map((n, i) => el('tr', {},
      el('td', {}, theirs(n.to || n.recipient_id || 'unknown')),
      el('td', {class: 'num'}, money(n.amount)),
      el('td', {}, pairCell({...n.verification, key: `o${i}-${n.recipient_id}`}),
        n.confirmation ? el('span', {class: 'receipt muted'}, `tracker: ${n.confirmation}`) : null)));
    $('ledger').replaceChildren(el('div', {class: 'columns'},
      el('div', {}, el('h4', {}, 'Held: promises to you'), table(['From', 'Amount', 'Checked here'], heldRows, 'You hold no notes.')),
      el('div', {}, el('h4', {}, 'Owed: your promises'), table(['To', 'Amount', 'Your signature'], debtRows, 'You owe no notes.'))));
  }

  // ---------- refresh ----------
  // Redrawn only when something changed: clock readings alone leave the page (and its buttons) as they are.
  const changes = s => JSON.stringify(s, (k, v) => (k === 'generated_at' || k === 'last_seen' || k === 'limitations' ? undefined : v));

  function render(s) {
    state = s;
    $('updated').textContent = `Read ${new Date(s.generated_at).toLocaleTimeString()}`;
    const now = changes(s);
    if (now === drawn) { tickDeadlines(); return; }
    drawn = now;
    const p = s.participant || {};
    $('who').replaceChildren(el('strong', {}, p.handle || p.id || 'unknown'), el('span', {}, `profile ${s.profile}`),
      el('span', {}, s.server), el('span', {}, s.network));
    const mode = $('mode');
    mode.textContent = s.mode === 'owner' ? 'Owner' : 'Read-only';
    mode.className = `mode ${s.mode === 'owner' ? '' : 'read-only'}`;
    const banner = $('banner');
    banner.hidden = !s.notice;
    banner.replaceChildren(s.notice || '', s.read_only_reason ? el('span', {class: 'muted'}, ` (${s.read_only_reason})`) : '');
    $('warnings').replaceChildren(...(s.warnings || []).map(w => el('p', {}, w)));
    $('queue-h').textContent = s.approvals.length ? `Waiting for you (${s.approvals.length})` : 'Waiting for you';
    renderQueue(s);
    renderMandate(s);
    renderLedger(s);
    tickDeadlines();
  }

  function stop(message) {
    stopped = true;
    if (timer) clearInterval(timer);
    flash(message, 'err');
  }

  async function refresh(force) {
    if (stopped || (busy && !force)) return;
    const focused = document.activeElement;
    if (!force && focused && focused.tagName === 'INPUT') return;   // never pull the field away while typing
    try {
      render(await api('/api/state'));
    } catch (e) {
      if (e.status === 401 || e.code === 'no_page_key') stop(e.message);
      else {
        $('updated').textContent = 'Could not refresh';
        flash(e.status ? e.message : 'The cockpit is not answering. Is `valun cockpit` still running?', 'err');
      }
    }
  }

  if (!key) {
    stop('This page has no key. Open the one-time link that `valun cockpit` printed (start it again for a new one).');
    return;
  }
  $('refresh').addEventListener('click', () => refresh(true));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(false); });
  timer = setInterval(() => { if (!document.hidden) refresh(false); }, 30000);
  setInterval(tickDeadlines, 5000);
  refresh(true);
})();
'''

FAVICON = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#050608"/>'
           '<circle cx="12" cy="12" r="7" fill="none" stroke="#eef0f4" stroke-width="1.4"/>'
           '<circle cx="12" cy="5" r="2.4" fill="#3ddc97"/><circle cx="18" cy="15.5" r="2.4" fill="#eef0f4"/>'
           '<circle cx="6" cy="15.5" r="2.4" fill="#eef0f4"/></svg>')

ASSETS = {
    '/': (HTML.encode('utf-8'), 'text/html; charset=utf-8'),
    '/cockpit.css': (CSS.encode('utf-8'), 'text/css; charset=utf-8'),
    '/cockpit.js': (JS.encode('utf-8'), 'text/javascript; charset=utf-8'),
    '/favicon.svg': (FAVICON.encode('utf-8'), 'image/svg+xml'),
}


def refusal(message):
    """The plain page of a refused request (no style: a signed-out browser gets no other file)."""
    return ('<!doctype html><html lang="en"><meta charset="utf-8"><title>Valun cockpit</title>'
            f'<h1>Valun cockpit</h1><p>{html.escape(message)}</p></html>').encode('utf-8')
