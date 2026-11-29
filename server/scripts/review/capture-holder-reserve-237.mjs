#!/usr/bin/env node
// Fix inbox #237 review: captures the actual deal page (/pilot#owner/deal/<id>: public/pilot.html, pilot.js, pilot.css,
// served by the real routes of a real Pilot) as holder-d's owner sees it, in a real headless Chrome (or Edge), at desktop
// and phone widths, for four consecutive renders fed with #238's tracker answers (test/holder-reserve-world.mjs and
// test/fixtures/holder-reserve-238.json):
//   1  read 1: the node reachable: 16,000,000 owed, 0 collectable, checked at block height 2277;
//   2  read 2: the node unreachable: 16,000,000 owed, collectable unknown (node_unreachable), no height;
//   3  read 3: the node reachable again: 16,000,000 owed, 0 collectable, checked at block height 2278;
//   4  an older tracker: the same note with no confirmation.reserve: collectable unknown (not_reported).
// FIXTURE-BACKED: the tracker is a stub that answers with those recorded answers; the deal's own records are synthetic.
// Every capture says so in a banner above the page, and every file name starts with fixture-backed-.
// Each render is a full page load. The script reads what each render shows (its badges, its summary, its note card's three
// rows) and checks the three answers; it exits 1 if one is wrong. It writes the PNGs, report.json (each render's text,
// each check, each file's sha256) and SHA256SUMS to --out. Nothing leaves this machine: the server and the browser listen
// on 127.0.0.1 only.
//
//   node scripts/review/capture-holder-reserve-237.mjs --out <dir> [--browser <chrome.exe or msedge.exe>]
process.env.PILOT_NETWORK = 'valun-testnet-1';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const out = arg('--out');
if (!out) { console.error('usage: capture-holder-reserve-237.mjs --out <dir> [--browser <path>]'); process.exit(2); }
const BROWSERS = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
const browser = arg('--browser') ?? BROWSERS.find(b => fs.existsSync(b));
if (!browser) { console.error('no Chrome or Edge found: pass --browser'); process.exit(2); }

const {holderReserveWorld, FIXTURE, root} = await import('../../test/holder-reserve-world.mjs');
const git = (...a) => spawnSync('git', a, {cwd: root, encoding: 'utf8'}).stdout.trim();
const commit = git('rev-parse', 'HEAD'), dirty = git('status', '--porcelain').length > 0;
const version = spawnSync(browser, ['--version'], {encoding: 'utf8'}).stdout.trim() || path.basename(browser);

const RENDERS = [
  {n: 1, use: 'read1', label: 'read 1 of 3: the node reachable', expect: {owed: 16_000_000, collect: '0@2277'}},
  {n: 2, use: 'read2', label: 'read 2 of 3: the node unreachable', expect: {owed: 16_000_000, collect: 'unknown:node_unreachable'}},
  {n: 3, use: 'read3', label: 'read 3 of 3: the node reachable again', expect: {owed: 16_000_000, collect: '0@2278'}},
  {n: 4, use: 'older', label: 'an older tracker: no confirmation.reserve', expect: {owed: 16_000_000, collect: 'unknown:not_reported'}},
];
const WIDTHS = [{name: 'desktop', width: 1440, height: 900, scale: 1, mobile: false}, {name: 'phone', width: 390, height: 844, scale: 2, mobile: true}];

// A minimal DevTools protocol client.
function cdp(url) {
  const ws = new WebSocket(url), waiting = new Map(), handlers = [];
  let id = 0;
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { const {ok, no} = waiting.get(m.id); waiting.delete(m.id); m.error ? no(new Error(`${m.error.message} (${m.error.code})`)) : ok(m.result); }
    else if (m.method) for (const h of handlers) h(m);
  };
  return new Promise((ok, no) => {
    ws.onerror = () => no(new Error(`could not connect to ${url}`));
    ws.onopen = () => ok({
      send: (method, params = {}) => new Promise((res, rej) => { const i = ++id; waiting.set(i, {ok: res, no: rej}); ws.send(JSON.stringify({id: i, method, params})); }),
      once: method => new Promise(res => { const h = m => { if (m.method === method) { handlers.splice(handlers.indexOf(h), 1); res(m.params); } }; handlers.push(h); }),
      close: () => ws.close(),
    });
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return;
  throw new Error(`timed out waiting for ${what}`);
}

fs.mkdirSync(out, {recursive: true});
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-capture-237-'));
const chrome = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--force-color-profile=srgb',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--remote-allow-origins=*', `--user-data-dir=${profile}`, 'about:blank'], {stdio: 'ignore'});
const w = await holderReserveWorld();
const report = {what: 'Fix inbox #237 review candidate: the deal page as holder-d sees it, fed with #238\'s tracker answers. FIXTURE-BACKED.',
  commit, tree_dirty: dirty, browser: version, fixture: 'test/fixtures/holder-reserve-238.json', fixture_source: FIXTURE.source, deal: w.deal, renders: [], files: {}};
let failed = 0;
try {
  const portFile = path.join(profile, 'DevToolsActivePort');
  await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('\n'), 'the browser\'s DevTools port');
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
  const c = await cdp(target.webSocketDebuggerUrl);
  await c.send('Page.enable'); await c.send('Runtime.enable');
  const evaluate = async expression => {
    const r = await c.send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  };
  const load = async url => { const loaded = c.once('Page.loadEventFired'); await c.send('Page.navigate', {url}); await loaded; };
  // Sign in as holder-d's owner the way the page keeps it: sessionStorage, this tab only.
  await load(`${w.base}/pilot#owner`);
  await evaluate(`sessionStorage.setItem('valun-pilot-owner-token', ${JSON.stringify(w.tokens['holder-d'])}), true`);
  let load_n = 0;
  for (const size of WIDTHS) {
    await c.send('Emulation.setDeviceMetricsOverride', {width: size.width, height: size.height, deviceScaleFactor: size.scale, mobile: size.mobile});
    for (const r of RENDERS) {
      w.use(r.use);
      await load(`${w.base}/pilot?render=${++load_n}#owner/deal/${w.deal}`);
      await until(() => evaluate(`!!(document.querySelector('#deal-view .who-owes') && document.querySelector('#payment-card') && document.querySelector('#deal-view .dtitle'))`), `render ${r.n} (${size.name})`);
      await evaluate('document.fonts.ready.then(() => true)'); await sleep(400);
      const seen = await evaluate(`(() => {
        const t = e => (e ? e.innerText.replace(/\\s+/g, ' ').trim() : null);
        const rows = {};
        for (const dt of document.querySelectorAll('#payment-card dt')) { const k = t(dt); if (/^(Owed to|Collectable now|Set aside for)/.test(k)) rows[k] = t(dt.nextElementSibling); }
        const basis = [...document.querySelectorAll('#deal-view ul.labels li')].map(t).find(s => /note issued: the payer-signed note is held by/.test(s)) ?? null;
        return {title: t(document.querySelector('#deal-view .dtitle h2')), badges: [...document.querySelectorAll('#deal-view .dtitle .status')].map(t),
          summary: t(document.querySelector('#deal-view .who-owes')), rows, how_to_read_tracker_line: basis, page: t(document.querySelector('#deal-view'))};
      })()`);
      // The checks: the badge, the summary and the note card give the same answer, the expected one; nothing else does.
      const owedOf = s => { const m = /([\d,]+) nanoERG/.exec(s ?? ''); return m ? Number(m[1].replace(/,/g, '')) : null; };
      const collectOf = s => { let m;
        if (!s) return null;
        if ((m = /^0 nanoERG \(0 tERG\) through \S+ shared reserve, checked at block height (\d+)\./.exec(s)) || (m = /: 0 nanoERG \(0 tERG\), checked at block height (\d+)/.exec(s))) return `0@${m[1]}`;
        if ((m = /unknown(?::|, because) [^[]*\[([a-z_]+)\]/.exec(s))) return `unknown:${m[1]}`;
        return `unparsed: ${s.slice(0, 80)}`; };
      const badge = seen.badges.find(b => b.startsWith('collectable now:')) ?? null;
      const badgeCollect = badge === 'collectable now: unknown' ? 'unknown' : (/^collectable now: 0 nanoERG \(block (\d+)\)$/.exec(badge ?? '') ?? [])[1] ? `0@${/\(block (\d+)\)/.exec(badge)[1]}` : badge;
      const summaryCollect = collectOf((/Collectable now through \S+ shared reserve: .*$/.exec(seen.summary) ?? [null])[0]);
      const checks = {
        status_badge: seen.badges.includes('note issued (partly redeemed, the rest outstanding)'),
        collect_badge: badgeCollect === (r.expect.collect.startsWith('unknown') ? 'unknown' : r.expect.collect),
        summary_owed: /still owes holder-d \(you\) 16,000,000 nanoERG/.test(seen.summary ?? ''),
        summary_collect: summaryCollect === r.expect.collect,
        card_owed: owedOf(seen.rows['Owed to you']) === r.expect.owed,
        card_collect: collectOf(seen.rows['Collectable now']) === r.expect.collect,
        card_set_aside: /^0 nanoERG \(0 tERG\)\. /.test(seen.rows['Set aside for you alone'] ?? ''),
        how_to_read_owed: /issuer-a still owes holder-d 16000000 nanoERG \(0\.016 tERG\) of this deal's 30000000 nanoERG/.test(seen.how_to_read_tracker_line ?? ''),
        nothing_redeemable: !/redeemable/i.test(seen.page),
        claim_not_collectable: !/collect[a-z ]*(?::| through[^.]*:)? (?:up to )?16,000,000/i.test(seen.page),
        no_stale_height: r.expect.collect.startsWith('unknown') ? !/block height|\(block \d/.test(seen.page) : !new RegExp(`block height (?!${r.expect.collect.split('@')[1]}\\b)\\d+`).test(seen.page),
      };
      const ok = Object.values(checks).every(Boolean);
      if (!ok) failed++;
      // The banner: above the page, pushing it down, never over it.
      const banner = `FIXTURE-BACKED CAPTURE · fix inbox #237 review candidate, valun-app ${commit.slice(0, 12)}${dirty ? ' + uncommitted changes' : ''} (local, not deployed) · `
        + `the tracker's answers are #238's (Basis, run-20261125-162157, D's claim on A): ${r.label} · the deal's own records are synthetic · not the live testnet`;
      await evaluate(`(() => { const b = document.createElement('div'); b.id = 'fixture-banner'; b.textContent = ${JSON.stringify(banner)};
        Object.assign(b.style, {background: '#fff4c2', color: '#3d2f00', border: '2px dashed #8a6d00', font: '600 13px/1.45 ui-monospace, Menlo, Consolas, monospace',
          padding: '8px 12px', margin: '0', whiteSpace: 'normal', overflowWrap: 'anywhere'});
        document.body.prepend(b); return true; })()`);
      await sleep(150);
      const files = [];
      const save = (kind, data) => {
        const name = `fixture-backed-237-${size.name}-render${r.n}-${r.use}-${kind}.png`, buf = Buffer.from(data, 'base64');
        fs.writeFileSync(path.join(out, name), buf);
        report.files[name] = crypto.createHash('sha256').update(buf).digest('hex');
        files.push(name);
      };
      for (const [kind, full] of [['full', true], ['first-screen', false]]) {
        const m = await c.send('Page.getLayoutMetrics');
        const h = full ? Math.ceil(m.cssContentSize.height) : size.height;
        save(kind, (await c.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: full, clip: {x: 0, y: 0, width: size.width, height: h, scale: 1}})).data);
      }
      // Two parts of the same page at full size: the deal's header (its title, badges and summary) and its note card. Each
      // carries the same label, as a first line inside it, taken out again once captured.
      for (const [kind, selector] of [['header', '#deal-view > .card'], ['note-card', '#payment-card']]) {
        const rect = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}), b = document.createElement('div'); b.id = 'fixture-crop-banner';
          b.textContent = ${JSON.stringify(`FIXTURE-BACKED · #237 candidate ${commit.slice(0, 12)}${dirty ? '+' : ''} · #238's tracker answer: ${r.label} · the deal's own records are synthetic`)};
          Object.assign(b.style, {background: '#fff4c2', color: '#3d2f00', border: '2px dashed #8a6d00', font: '600 12px/1.4 ui-monospace, Menlo, Consolas, monospace',
            padding: '4px 8px', margin: '0 0 10px 0', overflowWrap: 'anywhere'});
          e.prepend(b); const q = e.getBoundingClientRect();
          return {x: Math.max(0, q.left + scrollX - 8), y: Math.max(0, q.top + scrollY - 8), width: Math.min(document.documentElement.scrollWidth, q.width + 16), height: q.height + 16}; })()`);
        save(kind, (await c.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: true, clip: {...rect, scale: 1}})).data);
        await evaluate(`document.getElementById('fixture-crop-banner').remove(), true`);
      }
      report.renders.push({width: size.name, viewport: `${size.width}x${size.height} @${size.scale}x`, render: r.n, tracker_answer: r.use, label: r.label, expect: r.expect,
        seen: {...seen, page: undefined}, checks, ok, files});
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${size.name} render ${r.n} (${r.use}): badges ${JSON.stringify(seen.badges)} | collectable ${JSON.stringify(seen.rows['Collectable now'])}`);
      if (!ok) console.log('     ', JSON.stringify(checks));
    }
  }
  c.close();
} finally {
  w.close();
  chrome.kill();
  await sleep(500);
  try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}); } catch { /* the browser may still hold a file */ }
}
report.result = failed ? `${failed} of ${report.renders.length} renders FAILED a check` : `all ${report.renders.length} renders pass every check`;
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1) + '\n');
fs.writeFileSync(path.join(out, 'SHA256SUMS'), Object.entries(report.files).map(([f, h]) => `${h}  ${f}`).join('\n') + '\n');
console.log(report.result, '->', out);
process.exit(failed ? 1 : 0);
