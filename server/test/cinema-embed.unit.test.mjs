// The film on the landing (public/home.html #film, "AT PAR"): the section under the CSP, its five act pills and their
// times, the evidence line, the transcript held to the film's captions, the media as served (the video streamed with byte
// ranges), and home.js's pills. No tracker. Run: node --test test/cinema-embed.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {readBody, runNetworkPage, cssRules} from './network-dom.mjs';
import {settle} from './console-dom.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const pub = f => fs.readFileSync(path.join(publicDir, f), 'utf8').replace(/\r\n/g, '\n');
const {createHandler, byteRange} = await import('../lib/http.mjs');
const {actAt} = await import(pathToFileURL(path.join(publicDir, 'home.js')).href);
const html = pub('home.html');
const film = /<section class="section film-section" id="film" aria-labelledby="film-h">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
const transcript = /<details class="film-transcript" id="film-transcript">[\s\S]*?<\/details>/.exec(film)?.[0] ?? '';
const SEEKS = [...film.matchAll(/data-seek="([^"]+)"/g)].map(m => Number(m[1]));
const LENGTH = 168.277;   // seconds: the master is 10,096 frames at 60 fps

// The published copy (valun-open's server/) has no public/media (scripts/ops/sync-open.py PRIVATE_PATHS: binary files,
// which its text patch cannot carry) and no scripts/ops: the tests of the media skip there. Anywhere else they need it.
const hasMedia = fs.existsSync(path.join(publicDir, 'media'));
function needsMedia(t) {
  if (hasMedia) return true;
  if (fs.existsSync(path.join(root, 'scripts', 'ops'))) assert.fail('public/media is missing');
  t.skip('this copy of the app carries no public/media');
  return false;
}
const media = f => fs.readFileSync(path.join(publicDir, 'media', f));

let server, base;
const listen = async dir => {
  const s = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: dir}));
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return s;
};
before(async () => { server = await listen(publicDir); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { server.closeAllConnections(); server.close(); });
const raw = (method, route, headers = {}, at = base) => new Promise((resolve, reject) => {
  const r = http.request(at + route, {method, headers, agent: false}, res => {
    const chunks = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks)}));
    res.on('error', reject);
  });
  r.on('error', reject); r.end();
});

test('/home: the film section between the hero and the worked example, with its player, and nothing the CSP would block', async () => {
  const r = await raw('GET', '/home');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-security-policy'], /default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'/);
  assert.equal(r.body.toString('utf8').replace(/\r\n/g, '\n'), html);
  assert.ok(film, 'the film section');
  const at = html.indexOf(film);
  assert.ok(html.indexOf('<section class="hero"') < at && at < html.indexOf('<section id="how"'), 'right below the hero, before the worked example');
  assert.equal(html.slice(html.indexOf('</figure>\n</section>') + '</figure>\n</section>'.length, at).trim(), '', 'nothing between the hero and it');
  for (const s of ['<p class="eyebrow">A Valun short film · 2:48</p>', '<h2 id="film-h">AT PAR</h2>',
    '<p class="film-sub">What makes a private promise useful to someone who does not know its issuer?</p>']) assert.ok(film.includes(s), s);
  const video = /<video ([^>]*)>([\s\S]*?)<\/video>/.exec(film);
  for (const a of ['id="at-par-video"', 'controls', 'preload="none"', 'poster="/media/at-par-poster.jpg"', 'playsinline']) assert.match(video[1], new RegExp(`(^| )${a}( |$)`), a);
  assert.doesNotMatch(video[1], /\b(?:autoplay|loop|muted)\b/, 'it plays only when asked, once');
  assert.ok(video[2].includes('<source src="/media/at-par.mp4" type="video/mp4">'));
  assert.ok(video[2].includes('<track kind="captions" src="/media/at-par.vtt" srclang="en" label="English">'));
  assert.doesNotMatch(video[2], /<track[^>]*\bdefault\b/, 'captions are the viewer\'s to turn on: the film carries its own on-screen words');
  // The CSP (script-src 'self', style-src 'self'): no inline style, script or handler anywhere on the page.
  assert.doesNotMatch(html, /<style\b|\sstyle=|\son[a-z]+=|javascript:/i);
  for (const [tag] of html.matchAll(/<script\b[^>]*>/g)) assert.match(tag, /\ssrc="\//, tag);
  assert.doesNotMatch(film, /<script\b|https?:/i, 'no script and nothing from outside in the section');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
});

test('the act pills: five buttons below the picture, hidden until the script runs, at the film\'s act times in order', () => {
  const row = /<div class="film-chapters" id="film-chapters" role="group" aria-label="Film chapters" hidden>([\s\S]*?)<\/div>/.exec(film);
  assert.ok(row, 'the pill row');
  assert.ok(film.indexOf('</video>') < film.indexOf(row[0]), 'below the picture, never over it');
  const pills = [...row[1].matchAll(/<button type="button" class="film-chapter" data-seek="([^"]+)" aria-label="([^"]+)">([^<]+)<\/button>/g)];
  assert.deepEqual(pills.map(m => [m[3], m[2]]), [['I · Capacity', 'Play Act I: Capacity'], ['II · Clearing', 'Play Act II: Clearing'],
    ['III · The Bitcoin question', 'Play Act III: The Bitcoin question'], ['IV · A covered note', 'Play Act IV: A covered note'], ['V · The horizon', 'Play Act V: The horizon']]);
  assert.equal((row[1].match(/<button\b/g) ?? []).length, 5);
  for (let i = 1; i < SEEKS.length; i++) assert.ok(SEEKS[i] > SEEKS[i - 1], `${SEEKS}: in order`);
  assert.ok(SEEKS[0] === 0 && SEEKS.at(-1) < LENGTH, `${SEEKS}`);
  // The act boundaries of the 168.28 s master (the studio's timeline.json: frames 0, 1608, 4127, 5765 and 8673 at
  // 60 fps), each rounded up to the millisecond, so a seek lands on the act's first frame and never the one before.
  assert.deepEqual(SEEKS, [0, 1608, 4127, 5765, 8673].map(f => Math.ceil(f / 60 * 1000) / 1000));
});

test('the evidence line is always shown, under the pills, word for word', () => {
  const line = 'Evidence boundary: portable-cover work runs on Ergo testnet (tERG test coins, no monetary value). The Act IV Bitcoin and Lightning reserve-bridge walkthrough is a local regtest demonstration, not mainnet settlement.';
  assert.ok(film.includes(`<p class="note film-evidence">${line}</p>`));
  const at = film.indexOf(line);
  assert.ok(film.indexOf('id="film-chapters"') < at && at < film.indexOf('<details'), 'under the pills, outside anything folded');
  assert.doesNotMatch(line, /trustless|risk-free|guaranteed|final settlement/i);
});

test('the transcript: folded, all five acts, and every spoken line is a caption of the film, in its own act', t => {
  assert.ok(transcript, 'a <details class="film-transcript">');
  assert.doesNotMatch(transcript.slice(0, transcript.indexOf('>')), /\bopen\b/, 'folded');
  const acts = transcript.split('<h3>').slice(1).map(part => ({title: part.slice(0, part.indexOf('</h3>')),
    lines: [...part.matchAll(/<p class="film-line">([^<]*)<\/p>/g)].map(m => m[1]), scenes: (part.match(/<p class="film-scene">On screen[^<]*<\/p>/g) ?? []).length}));
  assert.deepEqual(acts.map(a => a.title), ['I · Capacity', 'II · Clearing', 'III · The Bitcoin question', 'IV · A covered note', 'V · The horizon']);
  assert.deepEqual(acts.map(a => [a.lines.length, a.scenes]), [[6, 1], [10, 1], [5, 1], [12, 1], [5, 1]], '38 lines, and what each act shows');
  assert.equal((html.match(/class="film-line"/g) ?? []).length, 38, 'no quoted line outside the transcript');
  if (!needsMedia(t)) return;
  // test/close-the-loop.test.mjs leaves the quoted lines out of the page's copy rules: they are held to the captions here.
  const vtt = pub('media/at-par.vtt');
  assert.ok(vtt.startsWith('WEBVTT\n\n'), 'WebVTT');
  const time = s => { const [h, m, sec] = s.split(':'); return h * 3600 + m * 60 + Number(sec); };
  const cues = vtt.trim().split('\n\n').slice(1).map(block => {
    const lines = block.split('\n'), i = lines.findIndex(l => l.includes('-->'));
    const timing = /^(\d\d:\d\d:\d\d\.\d{3}) --> (\d\d:\d\d:\d\d\.\d{3})$/.exec(lines[i]);
    assert.ok(timing, `a WebVTT timing (a "." before the milliseconds): ${lines[i]}`);
    return {from: time(timing[1]), to: time(timing[2]), text: lines.slice(i + 1).join(' ')};
  });
  assert.equal(cues.length, 38);
  cues.forEach((c, i) => assert.ok(c.from < c.to && c.to <= LENGTH && (i === 0 || c.from >= cues[i - 1].to), `cue ${i + 1}: in order`));
  // An act's lines are the captions that begin within it: so the pills' times and the transcript agree.
  assert.deepEqual(acts.map(a => a.lines), SEEKS.map((from, i) => cues.filter(c => c.from >= from && c.from < (SEEKS[i + 1] ?? Infinity)).map(c => c.text)));
});

test('the film\'s styles: a 16:9 frame, 44 px pills that scroll sideways, the current act underlined, nothing over the picture', () => {
  const rules = cssRules(pub('home.css')), rule = s => Object.assign({}, ...rules.filter(r => r.selector === s && !r.media).map(r => r.decls));
  assert.equal(rule('.film-frame video')['aspect-ratio'], '16 / 9');
  assert.equal(rule('.film-chapter')['min-height'], '44px');
  assert.equal(rule('.film-chapters')['overflow-x'], 'auto');
  assert.equal(rule('.film-chapters[hidden]').display, 'none', 'display: flex would otherwise show the hidden row');
  assert.equal(rule('.film-chapter[aria-current="true"]')['text-decoration'], 'underline', 'not by color alone');
  for (const r of rules.filter(x => x.selector.startsWith('.film'))) assert.equal(r.decls.position, undefined, `${r.selector}: nothing is laid over the film`);
});

test('the media as served: the poster and captions, and the video whole with its length, GET and HEAD alike', async t => {
  if (!needsMedia(t)) return;
  const file = media('at-par.mp4'), sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const get = await raw('GET', '/media/at-par.mp4');
  assert.equal(get.status, 200);
  for (const [k, v] of Object.entries({'content-type': 'video/mp4', 'content-length': String(file.length), 'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff'})) assert.equal(get.headers[k], v, k);
  assert.equal(get.headers['transfer-encoding'], undefined);
  assert.match(get.headers['content-security-policy'], /media-src 'self'/);
  assert.equal(get.headers['content-range'], undefined);
  assert.equal(sha(get.body), sha(file), 'the file\'s own bytes');
  const head = await raw('HEAD', '/media/at-par.mp4');
  assert.deepEqual([head.status, head.body.length, head.headers['content-length'], head.headers['accept-ranges'], head.headers['content-type']],
    [200, 0, String(file.length), 'bytes', 'video/mp4']);
  const vtt = await raw('GET', '/media/at-par.vtt');
  assert.deepEqual([vtt.status, vtt.headers['content-type']], [200, 'text/vtt; charset=utf-8']);
  assert.ok(vtt.body.toString('utf8').startsWith('WEBVTT'));
  const poster = await raw('GET', '/media/at-par-poster.jpg');
  assert.deepEqual([poster.status, poster.headers['content-type']], [200, 'image/jpeg']);
  assert.equal(poster.body.subarray(0, 3).toString('hex'), 'ffd8ff', 'a JPEG');
  assert.ok(poster.body.length < 180_000, `${poster.body.length} bytes`);
  assert.equal((await raw('POST', '/media/at-par.mp4')).status, 404);
});

test('byte ranges: 206 with the part asked for, 416 past the end or backwards, the whole file where Range is ignored', async t => {
  assert.deepEqual([byteRange(undefined, 100), byteRange('bytes=0-9', 100), byteRange('bytes=90-', 100), byteRange('bytes=-10', 100), byteRange('bytes=-500', 100), byteRange('bytes=50-5000', 100)],
    [null, {start: 0, end: 9}, {start: 90, end: 99}, {start: 90, end: 99}, {start: 0, end: 99}, {start: 50, end: 99}]);
  for (const bad of ['bytes=100-', 'bytes=5-2', 'bytes=-0', 'bytes=-', 'bytes=', 'bytes=a-b', 'bytes=1.5-2']) assert.equal(byteRange(bad, 100), false, bad);
  for (const ignored of ['items=0-1', 'bytes=0-1,5-6', '0-1']) assert.equal(byteRange(ignored, 100), null, ignored);
  if (!needsMedia(t)) return;
  const file = media('at-par.mp4'), size = file.length;
  const first = await raw('GET', '/media/at-par.mp4', {range: 'bytes=0-1023'});
  assert.deepEqual([first.status, first.headers['content-range'], first.headers['content-length'], first.headers['accept-ranges'], first.headers['content-type'], first.body.length],
    [206, `bytes 0-1023/${size}`, '1024', 'bytes', 'video/mp4', 1024]);
  assert.ok(first.body.equals(file.subarray(0, 1024)));
  assert.equal(first.body.toString('latin1', 4, 8), 'ftyp');
  for (const [range, from, to] of [[`bytes=${size - 700}-`, size - 700, size - 1], ['bytes=-500', size - 500, size - 1], ['bytes=100000-299999', 100000, 299999],
    [`bytes=${size - 1}-${size + 99}`, size - 1, size - 1]]) {
    const r = await raw('GET', '/media/at-par.mp4', {range});
    assert.deepEqual([r.status, r.headers['content-range'], Number(r.headers['content-length'])], [206, `bytes ${from}-${to}/${size}`, to - from + 1], range);
    assert.ok(r.body.equals(file.subarray(from, to + 1)), range);
  }
  for (const range of ['bytes=999999999-', `bytes=${size}-`, 'bytes=10-5', 'bytes=x-']) {
    const r = await raw('GET', '/media/at-par.mp4', {range});
    assert.deepEqual([r.status, r.headers['content-range'], r.headers['content-length'], r.body.length, r.headers['cache-control']], [416, `bytes */${size}`, '0', 0, 'no-store'], range);
  }
  // Ignored: a list of ranges, an If-Range (no validator is sent, so none can match), and any Range on a HEAD.
  for (const headers of [{range: 'bytes=0-1,4-5'}, {range: 'bytes=0-1', 'if-range': '"x"'}]) {
    const r = await raw('GET', '/media/at-par.mp4', headers);
    assert.deepEqual([r.status, r.body.length], [200, size], JSON.stringify(headers));
  }
  const head = await raw('HEAD', '/media/at-par.mp4', {range: 'bytes=0-1023'});
  assert.deepEqual([head.status, head.headers['content-length'], head.headers['content-range'], head.body.length], [200, String(size), undefined, 0]);
});

test('a viewer who leaves in the middle of the film is no error, and the server goes on', async t => {
  if (!needsMedia(t)) return;
  const logged = t.mock.method(console, 'error', () => {});
  await new Promise((resolve, reject) => {
    const r = http.get(`${base}/media/at-par.mp4`, {agent: false}, res => res.once('data', () => { r.destroy(); resolve(); }));
    r.on('error', reject);
  });
  await new Promise(r => setTimeout(r, 100));
  assert.equal((await raw('GET', '/media/at-par.mp4', {range: 'bytes=0-9'})).status, 206);
  assert.equal(logged.mock.callCount(), 0);
});

test('a copy of the app without the media answers 404 for it, not an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-no-media-'));
  const s = await listen(dir);
  try {
    for (const route of ['/media/at-par.mp4', '/media/at-par-poster.jpg', '/media/at-par.vtt']) for (const method of ['GET', 'HEAD'])
      assert.equal((await raw(method, route, {}, `http://127.0.0.1:${s.address().port}`)).status, 404, `${method} ${route}`);
  } finally { s.closeAllConnections(); s.close(); fs.rmSync(dir, {recursive: true, force: true}); }
});

test('the file: 1920 x 1080, 168.3 s, at most 16 MB, and its index before its data, so it plays as it arrives', t => {
  if (!needsMedia(t)) return;
  const file = media('at-par.mp4');
  assert.ok(file.length <= 16_000_000, `${file.length} bytes`);
  // The MP4's boxes (ISO/IEC 14496-12): a 4-byte length and a 4-byte type, nested.
  const boxes = (from, to) => {
    const out = [];
    for (let i = from; i + 8 <= to;) { const n = file.readUInt32BE(i); assert.ok(n >= 8, 'a box with a 32-bit length'); out.push({type: file.toString('latin1', i + 4, i + 8), body: i + 8, end: i + n}); i += n; }
    return out;
  };
  const top = boxes(0, file.length), order = top.map(b => b.type);
  assert.equal(order[0], 'ftyp');
  assert.ok(order.indexOf('moov') < order.indexOf('mdat'), `${order}: faststart`);
  const moov = top.find(b => b.type === 'moov'), inner = boxes(moov.body, moov.end), mvhd = inner.find(b => b.type === 'mvhd');
  assert.equal(file[mvhd.body], 0, 'a version 0 movie header');
  const seconds = file.readUInt32BE(mvhd.body + 16) / file.readUInt32BE(mvhd.body + 12);
  assert.ok(Math.abs(seconds - 168.3) < 0.1, `${seconds} s`);
  const sizes = inner.filter(b => b.type === 'trak').map(b => boxes(b.body, b.end).find(x => x.type === 'tkhd'))
    .map(h => [file.readUInt32BE(h.end - 8) / 65536, file.readUInt32BE(h.end - 4) / 65536]);
  assert.deepEqual(sizes, [[1920, 1080], [0, 0]], 'one picture track, one sound track');
});

// The page and home.js as a browser starts them (test/network-dom.mjs), with a player that only remembers what it is told.
function openPage({readyState = 1} = {}) {
  const body = readBody(pub('home.html')), $ = id => body.all('*').find(e => e.id === id);
  $('sky').getContext = () => null;
  const video = $('at-par-video'), played = [], loads = [];
  Object.assign(video, {currentTime: 0, readyState, play: () => { played.push(video.currentTime); return Promise.resolve(); }, load: () => { loads.push(video.currentTime); video.currentTime = 0; }});
  runNetworkPage(pub('home.js'), body, async () => ({ok: false, status: 404, json: async () => ({})}));
  const pills = $('film-chapters').querySelectorAll('button');
  const current = () => pills.map(p => p.getAttribute('aria-current'));
  const at = time => { video.currentTime = time; video.dispatch('timeupdate'); return current().indexOf('true'); };
  return {body, $, video, pills, played, loads, current, at};
}

test('home.js: a pill seeks to its act and plays; the act playing is marked aria-current, and no other', async () => {
  const {$, video, pills, played, current, at} = openPage();
  await settle();
  assert.equal($('film-chapters').hidden, false, 'the script shows the pills');
  assert.deepEqual(current(), [null, null, null, null, null], 'nothing marked before the film is played');
  for (const i of [3, 1, 4, 0, 2]) {
    pills[i].click();
    assert.equal(video.currentTime, SEEKS[i], `pill ${i + 1}`);
    assert.equal(played.at(-1), SEEKS[i], 'and plays from there');
    assert.deepEqual(current(), pills.map((_, j) => (j === i ? 'true' : null)), `act ${i + 1} alone`);
  }
  assert.equal(played.length, 5);
  // As the film plays (or the reader drags its own bar), the mark follows across each boundary.
  assert.deepEqual([0, 12, 26.7, 26.8, 68.7, 68.784, 96, 96.084, 144.4, 144.55, LENGTH].map(at), [0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
  assert.equal(pills.filter(p => p.getAttribute('aria-current') !== null).length, 1);
  // A player that lands a few milliseconds short of the time it was sent to is in that act.
  assert.deepEqual([actAt(SEEKS, 68.783), actAt(SEEKS, 68.7), actAt(SEEKS, -1), actAt(SEEKS, NaN)], [2, 1, -1, -1]);
});

test('home.js: before anything is loaded the time is set again once it is; a film that cannot load says so, with a retry and the transcript', async () => {
  const early = openPage({readyState: 0});
  await settle();
  early.pills[2].click();
  early.video.currentTime = 0;                       // a browser that dropped the time set before it had the film
  early.video.dispatch('loadedmetadata');
  assert.equal(early.video.currentTime, SEEKS[2]);

  const {$, video, played, loads} = openPage();
  await settle();
  const fallback = $('film-fallback');
  assert.equal(fallback.hidden, true);
  assert.match(fallback.textContent, /The film didn't load\. Try again Read the transcript/);
  video.querySelector('source').dispatch('error');   // the file could not be loaded
  assert.equal(fallback.hidden, false);
  video.currentTime = 40;
  $('film-retry').click();
  assert.deepEqual([fallback.hidden, loads.length, video.currentTime, played.at(-1)], [true, 1, 40, 40], 'loaded again, from where it was');
  video.dispatch('error');                           // the load broke while it played
  assert.equal(fallback.hidden, false);
  video.dispatch('playing');
  assert.equal(fallback.hidden, true);
  assert.notEqual($('film-transcript').open, true);
  $('film-transcript-link').click();
  assert.equal($('film-transcript').open, true, 'the link opens the transcript');
});
