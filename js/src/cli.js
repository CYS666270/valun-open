#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {Client, PAYOUT_PAID_STATES} from './client.js';
import {FileStore} from './file-store.js';

// The command runner accepts a client so applications can embed it and test without network access.
export async function runCli(argv, {client, out = console.log, err = console.error} = {}) {
  try {
    const args = [...argv], positional = [], opts = {};
    const flags = new Set(['--wait', '--json', '--allow-late']);
    const values = new Set(['--timeout', '--output', '-o', '--service', '--description', '--description-file', '--origin-deal', '--issuer', '--credits']);
    while (args.length) {
      const a = args.shift();
      if (flags.has(a)) opts[a] = true;
      else if (values.has(a)) { if (!args.length || args[0].startsWith('--')) throw new Error(`missing value for ${a}`); opts[a === '-o' ? '--output' : a] = args.shift(); }
      else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
      else positional.push(a);
    }
    const wait = !!opts['--wait'];
    const timeout = opts['--timeout'] === undefined ? (positional[0] === 'present' ? 180 : 120) : Number(opts['--timeout']);
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > 600) throw new Error('--timeout must be between 1 and 600');
    if (positional[0] === 'present' && opts['--output'] && !wait) throw new Error('--output requires --wait');
    let result, kind;
    if (positional[0] === 'present' && positional.length === 2) {
      if (!opts['--service'] || (!!opts['--description'] === !!opts['--description-file'])) throw new Error('present requires --service and one description');
      const description = opts['--description'] ?? fs.readFileSync(opts['--description-file'], 'utf8');
      result = await client.presentNote({issuer: positional[1], service: opts['--service'], description, originDealId: opts['--origin-deal'] ?? null, wait, timeoutS: timeout}); kind = 'present';
    } else if (positional[0] === 'accept-presentment' && positional.length === 2) {
      result = await client.acceptPresentment(positional[1], {allowLate: !!opts['--allow-late'], wait, timeoutS: timeout}); kind = 'accept';
    } else if (positional[0] === 'bill' && positional[1] === 'withdraw' && positional.length === 3) {
      result = await client.billWithdraw(positional[2]); kind = 'withdraw';
    } else if (positional[0] === 'gh' && positional[1] === 'accept-payout' && positional.length === 3) {
      const credits = opts['--credits'] === undefined ? null : Number(opts['--credits']);
      if (credits !== null && (!Number.isFinite(credits) || credits <= 0 || !Number.isSafeInteger(credits * client.scale))) throw new Error('invalid --credits');
      result = await client.acceptPayout(positional[2], {expectedIssuer: opts['--issuer'] ?? null, expectedAmount: credits === null ? null : credits * client.scale, wait, timeoutS: timeout}); kind = 'payout';
    } else throw new Error('unknown command or missing arguments');
    if (opts['--output'] && typeof result.delivery_content === 'string') fs.writeFileSync(opts['--output'], result.delivery_content, 'utf8');
    if (opts['--json']) out(JSON.stringify(result));
    else if (kind === 'withdraw') out(`Withdrawn: ${positional[2]} (${result.repo ?? result.bill?.repo ?? '?'}#${result.issue_number ?? result.bill?.issue_number ?? '?'})`);
    else if (kind === 'present' || kind === 'accept') {
      if (typeof result.delivery_content === 'string') out(result.delivery_content.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''));
      out(result.honored ? `Honored: ${result.presentment_id ?? positional[1]}` : `Presentment: ${result.state ?? 'open'}${result.timed_out ? ' (timed out)' : ''}`);
    } else {
      out(`Payout: ${result.status}`);
      if (result.timed_out) out('Timed out waiting for the transfer to complete; run again with --wait.');
      else if (wait && !PAYOUT_PAID_STATES.includes(result.status)) out('Waiting for owner approval or transfer; run again with --wait.');
    }
    if (wait && (kind === 'present' || kind === 'accept')) return result.honored ? 0 : 1;
    if (wait && kind === 'payout') return PAYOUT_PAID_STATES.includes(result.status) ? 0 : 1;
    return 0;
  } catch (e) {
    err(e.message);
    return e.code ? 1 : 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const profile = (process.env.VALUN_PROFILE || 'default').toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(profile)) { console.error('invalid profile'); process.exitCode = 2; }
  else {
    const home = process.env.VALUN_HOME || (process.platform === 'win32' ? path.join(process.env.APPDATA || os.homedir(), 'valun') : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'valun') : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'valun'));
    const store = new FileStore(path.join(home, 'profiles', `${profile}.json`));
    const client = new Client({store, server: store.state.server || process.env.VALUN_SERVER || 'https://valun.tech'});
    process.exitCode = await runCli(process.argv.slice(2), {client});
  }
}
