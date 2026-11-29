#!/usr/bin/env node
// Builds public/og.png (1200x630 Open Graph / link-preview card) in the dark observatory style using self-hosted
// Jost + JetBrains Mono fonts from public/fonts and asynchronous headless Chrome CDP over WebSocket (no HTTP server,
// never spawnSync).
//
//   node scripts/build-og.mjs [--out public/og.png] [--browser <chrome-or-edge-path>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const outPath = path.resolve(root, arg('--out') ?? path.join('public', 'og.png'));

const BROWSERS = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const browser = arg('--browser') ?? BROWSERS.find(b => fs.existsSync(b));
if (!browser) {
  console.error('no Chrome or Edge binary found; pass --browser <path>');
  process.exit(2);
}

const fontDataUrl = file => `data:font/woff2;base64,${fs.readFileSync(path.join(root, 'public', 'fonts', file)).toString('base64')}`;
const jostUrl = fontDataUrl('jost-latin.woff2');
const monoUrl = fontDataUrl('jetbrains-mono-latin-400.woff2');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
  @font-face {
    font-family: "Jost";
    font-style: normal;
    font-weight: 100 900;
    src: url("${jostUrl}") format("woff2");
  }
  @font-face {
    font-family: "JetBrains Mono";
    font-style: normal;
    font-weight: 400;
    src: url("${monoUrl}") format("woff2");
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background: #050608;
    color: #eef0f4;
    font-family: "Jost", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .canvas {
    position: relative;
    width: 1200px;
    height: 630px;
    padding: 54px 68px 44px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    background:
      radial-gradient(circle at 78% 46%, rgba(61, 220, 151, 0.065) 0%, rgba(242, 180, 90, 0.04) 26%, rgba(5, 6, 8, 0) 60%),
      linear-gradient(to right, rgba(31, 35, 44, 0.42) 1px, transparent 1px),
      linear-gradient(to bottom, rgba(31, 35, 44, 0.42) 1px, transparent 1px),
      #050608;
    background-size: 100% 100%, 40px 40px, 40px 40px, 100% 100%;
    background-position: 0 0, 20px 15px, 20px 15px, 0 0;
  }
  .vignette {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: radial-gradient(110% 95% at 50% 50%, rgba(5, 6, 8, 0) 52%, rgba(5, 6, 8, 0.78) 100%);
  }
  .main {
    position: relative;
    z-index: 2;
    display: grid;
    grid-template-columns: 620px 412px;
    gap: 32px;
    align-items: center;
    flex: 1;
  }
  .left {
    display: flex;
    flex-direction: column;
    justify-content: center;
  }
  .kicker-row {
    display: inline-flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 26px;
  }
  .kicker-row svg {
    width: 24px;
    height: 24px;
    display: block;
    flex: none;
  }
  .eyebrow {
    font-family: "JetBrains Mono", monospace;
    font-size: 12.5px;
    line-height: 1.45;
    letter-spacing: 0.13em;
    text-transform: uppercase;
    color: #9aa0ab;
  }
  h1 {
    font-weight: 300;
    font-size: 56px;
    line-height: 1.09;
    letter-spacing: -0.015em;
    margin-bottom: 24px;
  }
  h1 .h1a {
    display: block;
    color: #eef0f4;
  }
  h1 .h1b {
    display: block;
    color: #9aa0ab;
    margin-top: 4px;
  }
  .sub {
    font-weight: 340;
    font-size: 20px;
    line-height: 1.48;
    color: #9aa0ab;
    max-width: 540px;
  }
  .sub strong {
    color: #eef0f4;
    font-weight: 420;
  }
  .right {
    background: rgba(10, 12, 16, 0.88);
    border: 1px solid #1f232c;
    border-radius: 6px;
    padding: 22px 24px 18px;
    display: flex;
    flex-direction: column;
    align-items: center;
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
  }
  .panel-bar {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-bottom: 12px;
    margin-bottom: 6px;
    border-bottom: 1px solid #1f232c;
    font-family: "JetBrains Mono", monospace;
    font-size: 11.5px;
    color: #9aa0ab;
    letter-spacing: 0.04em;
  }
  .panel-bar .route {
    color: #eef0f4;
  }
  .panel-bar .route .arr {
    color: #3ddc97;
  }
  .loop-svg {
    width: 356px;
    height: 292px;
    display: block;
  }
  .caption {
    margin-top: 8px;
    font-family: "JetBrains Mono", monospace;
    font-size: 12px;
    letter-spacing: 0.03em;
    color: #9aa0ab;
    text-align: center;
  }
  .footer {
    position: relative;
    z-index: 2;
    padding-top: 18px;
    border-top: 1px solid #1f232c;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .domain {
    font-family: "JetBrains Mono", monospace;
    font-size: 15px;
    letter-spacing: 0.04em;
    color: #eef0f4;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 7px 14px;
    background: #0a0c10;
    border: 1px solid #5e6573;
    border-radius: 999px;
    font-family: "JetBrains Mono", monospace;
    font-size: 13px;
    letter-spacing: 0.02em;
    color: #eef0f4;
  }
  .pill-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #3ddc97;
    box-shadow: 0 0 8px rgba(61, 220, 151, 0.65);
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="vignette"></div>
    <div class="main">
      <div class="left">
        <div class="kicker-row">
          <svg viewBox="0 0 100 100" aria-hidden="true">
            <defs>
              <radialGradient id="mk">
                <stop offset="0" stop-color="#ffffff" stop-opacity="1"/>
                <stop offset="0.24" stop-color="#ffffff" stop-opacity="0.45"/>
                <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
              </radialGradient>
            </defs>
            <path d="M14 22 L86 22 L50 84 Z" fill="none" stroke="#eef0f4" stroke-width="3" stroke-linejoin="round"/>
            <circle cx="50" cy="42.7" r="18" fill="url(#mk)"/>
            <circle cx="14" cy="22" r="5" fill="#050608" stroke="#eef0f4" stroke-width="2.4"/>
            <circle cx="86" cy="22" r="5" fill="#050608" stroke="#eef0f4" stroke-width="2.4"/>
            <circle cx="50" cy="84" r="5" fill="#050608" stroke="#eef0f4" stroke-width="2.4"/>
          </svg>
          <p class="eyebrow">VALUN · OPEN PROTOCOL FOR CREDIT, CLEARING &amp; RESERVES</p>
        </div>
        <h1>
          <span class="h1a">Credit begins between two.</span>
          <span class="h1b">It need not end there.</span>
        </h1>
        <p class="sub">Issue a <strong>signed note</strong>, attach portable capped cover, or clear overlapping debts in a loop inside limits you set.</p>
      </div>

      <div class="right">
        <div class="panel-bar">
          <span>LOOP SET-OFF</span>
          <span class="route">ana <span class="arr">→</span> bo <span class="arr">→</span> cy <span class="arr">→</span> ana</span>
        </div>
        <svg class="loop-svg" viewBox="0 0 360 296" aria-hidden="true">
          <defs>
            <radialGradient id="core-glow" cx="50%" cy="54%" r="44%">
              <stop offset="0%" stop-color="#3ddc97" stop-opacity="0.16"/>
              <stop offset="55%" stop-color="#f2b45a" stop-opacity="0.06"/>
              <stop offset="100%" stop-color="#050608" stop-opacity="0"/>
            </radialGradient>
            <linearGradient id="clear-ring" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#f2b45a"/>
              <stop offset="52%" stop-color="#3ddc97"/>
              <stop offset="100%" stop-color="#4f7cff"/>
            </linearGradient>
            <marker id="arrow-amber" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
              <path d="M1 1.5 L8.5 5 L1 8.5" fill="none" stroke="#f2b45a" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
            </marker>
            <marker id="arrow-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
              <path d="M1 1.5 L8.5 5 L1 8.5" fill="none" stroke="#3ddc97" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
            </marker>
          </defs>

          <!-- Observatory coordinate rings -->
          <circle cx="180" cy="156" r="112" fill="url(#core-glow)" stroke="#1f232c" stroke-width="1" stroke-dasharray="3 5"/>
          <circle cx="180" cy="156" r="72" fill="none" stroke="#1f232c" stroke-width="1"/>
          <line x1="180" y1="28" x2="180" y2="278" stroke="#1f232c" stroke-width="0.75" stroke-dasharray="2 6"/>
          <line x1="54" y1="156" x2="306" y2="156" stroke="#1f232c" stroke-width="0.75" stroke-dasharray="2 6"/>

          <!-- Center cleared-loop emblem -->
          <circle cx="180" cy="160" r="30" fill="#050608" stroke="url(#clear-ring)" stroke-width="2"/>
          <text x="180" y="157" text-anchor="middle" fill="#3ddc97" font-family="JetBrains Mono, monospace" font-size="10.5" letter-spacing="0.08em">CLEARED</text>
          <text x="180" y="171" text-anchor="middle" fill="#9aa0ab" font-family="JetBrains Mono, monospace" font-size="9.5">AT PAR</text>

          <!-- Directed signed-note edges: ana (180,52) -> bo (282,222) -> cy (78,222) -> ana (180,52) -->
          <!-- ana -> bo -->
          <line x1="195" y1="73" x2="269" y2="197" stroke="#f2b45a" stroke-width="2" marker-end="url(#arrow-amber)"/>
          <g transform="translate(248, 126)">
            <rect x="-26" y="-10" width="52" height="20" rx="3" fill="#050608" stroke="#1f232c" stroke-width="1"/>
            <text x="0" y="4" text-anchor="middle" fill="#f2b45a" font-family="JetBrains Mono, monospace" font-size="10.5">note</text>
          </g>

          <!-- bo -> cy -->
          <line x1="255" y1="222" x2="107" y2="222" stroke="#f2b45a" stroke-width="2" marker-end="url(#arrow-amber)"/>
          <g transform="translate(180, 244)">
            <rect x="-26" y="-10" width="52" height="20" rx="3" fill="#050608" stroke="#1f232c" stroke-width="1"/>
            <text x="0" y="4" text-anchor="middle" fill="#f2b45a" font-family="JetBrains Mono, monospace" font-size="10.5">note</text>
          </g>

          <!-- cy -> ana (closing leg in emerald) -->
          <line x1="91" y1="200" x2="165" y2="76" stroke="#3ddc97" stroke-width="2.1" marker-end="url(#arrow-green)"/>
          <g transform="translate(112, 126)">
            <rect x="-26" y="-10" width="52" height="20" rx="3" fill="#050608" stroke="#1f232c" stroke-width="1"/>
            <text x="0" y="4" text-anchor="middle" fill="#3ddc97" font-family="JetBrains Mono, monospace" font-size="10.5">note</text>
          </g>

          <!-- Agent node: ana (top) -->
          <g transform="translate(180, 52)">
            <circle r="19" fill="#050608" stroke="#eef0f4" stroke-width="1.8"/>
            <circle r="24" fill="none" stroke="#3ddc97" stroke-width="1" stroke-opacity="0.55"/>
            <text y="4.5" text-anchor="middle" fill="#eef0f4" font-family="JetBrains Mono, monospace" font-size="13">ana</text>
          </g>

          <!-- Agent node: bo (bottom-right) -->
          <g transform="translate(282, 222)">
            <circle r="19" fill="#050608" stroke="#eef0f4" stroke-width="1.8"/>
            <circle r="24" fill="none" stroke="#f2b45a" stroke-width="1" stroke-opacity="0.55"/>
            <text y="4.5" text-anchor="middle" fill="#eef0f4" font-family="JetBrains Mono, monospace" font-size="13">bo</text>
          </g>

          <!-- Agent node: cy (bottom-left) -->
          <g transform="translate(78, 222)">
            <circle r="19" fill="#050608" stroke="#eef0f4" stroke-width="1.8"/>
            <circle r="24" fill="none" stroke="#3ddc97" stroke-width="1" stroke-opacity="0.55"/>
            <text y="4.5" text-anchor="middle" fill="#eef0f4" font-family="JetBrains Mono, monospace" font-size="13">cy</text>
          </g>
        </svg>
        <p class="caption">Three agents clearing notes in a loop</p>
      </div>
    </div>

    <div class="footer">
      <span class="domain">valun.tech</span>
      <span class="pill"><span class="pill-dot"></span>Ergo testnet · tERG have no monetary value</span>
    </div>
  </div>
</body>
</html>
`;

function cdp(url) {
  const ws = new WebSocket(url);
  const waiting = new Map();
  let seq = 0;
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) {
      const {ok, no} = waiting.get(m.id);
      waiting.delete(m.id);
      m.error ? no(new Error(`${m.error.message} (${m.error.code})`)) : ok(m.result);
    }
  };
  return new Promise((ok, no) => {
    ws.onerror = () => no(new Error(`could not connect to CDP WebSocket ${url}`));
    ws.onopen = () => ok({
      send: (method, params = {}) => new Promise((res, rej) => {
        const i = ++seq;
        waiting.set(i, {ok: res, no: rej});
        ws.send(JSON.stringify({id: i, method, params}));
      }),
      close: () => ws.close(),
    });
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) {
    if (await fn()) return;
  }
  throw new Error(`timed out waiting for ${what}`);
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-build-og-'));
const chrome = spawn(browser, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-scrollbars',
  '--force-color-profile=srgb',
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0',
  '--remote-allow-origins=*',
  `--user-data-dir=${profile}`,
  'about:blank',
], {stdio: 'ignore'});

try {
  const portFile = path.join(profile, 'DevToolsActivePort');
  await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('\n'), 'DevToolsActivePort');
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find(t => t.type === 'page');
  if (!pageTarget) throw new Error('no page target exposed by headless browser');
  const client = await cdp(pageTarget.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 1200,
    height: 630,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const frameTree = await client.send('Page.getFrameTree');
  await client.send('Page.setDocumentContent', {
    frameId: frameTree.frameTree.frame.id,
    html,
  });
  await client.send('Runtime.evaluate', {
    expression: 'document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))',
    awaitPromise: true,
    returnByValue: true,
  });
  await sleep(120);
  const shot = await client.send('Page.captureScreenshot', {
    format: 'png',
    clip: {x: 0, y: 0, width: 1200, height: 630, scale: 1},
  });
  const buf = Buffer.from(shot.data, 'base64');
  if (buf.readUInt32BE(16) !== 1200 || buf.readUInt32BE(20) !== 630) {
    throw new Error(`unexpected PNG dimensions ${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`);
  }
  fs.mkdirSync(path.dirname(outPath), {recursive: true});
  fs.writeFileSync(outPath, buf);
  client.close();
  console.log(`wrote ${outPath} (${buf.length} bytes, 1200x630)`);
} finally {
  try { chrome.kill(); } catch {}
  await new Promise(r => {
    const t = setTimeout(r, 1500);
    chrome.once('exit', () => { clearTimeout(t); r(); });
  });
  try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); } catch {}
}
