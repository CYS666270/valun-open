#!/usr/bin/env node
// Writes the specimens /verify loads (public/verify.js, between "specimen:start" and "specimen:end"): a
// valun-note-receipt/1 made by the server's own lib/pilot/receipts.mjs, and a budget card read with ?proof=1
// (valun-card-proof/1) made by its lib/pilot/card.mjs, on an in-memory Pilot with made-up keys
// (test/fixtures/verify-world.mjs, which says what they hold). Deterministic.
//   node scripts/build-verify-specimen.mjs          rewrites public/verify.js
//   node scripts/build-verify-specimen.mjs --check  exits 1 when public/verify.js is stale
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'verify.js');
const BLOCK = /\/\/ specimen:start[^\n]*\n[\s\S]*?\/\/ specimen:end/;
process.env.PILOT_NETWORK = 'valun-testnet-1';   // read once by lib/pilot/units.mjs, so set before it is imported
delete process.env.VALUN_ENVIRONMENT;
delete process.env.VALUN_PUBLIC_ORIGIN;

const {buildSpecimen} = await import('../test/fixtures/verify-world.mjs');
const {receipt, card, names} = await buildSpecimen();
const block = ['// specimen:start (written by scripts/build-verify-specimen.mjs; do not edit by hand)',
  `export const SPECIMEN = ${JSON.stringify(receipt, null, 2)};`,
  `export const SPECIMEN_NAMES = ${JSON.stringify(names, null, 2)};`,
  `export const CARD_SPECIMEN = ${JSON.stringify(card, null, 2)};`,
  '// specimen:end'].join('\n');
const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
if (!BLOCK.test(source)) { console.error('public/verify.js has no specimen:start ... specimen:end block'); process.exit(1); }
const next = source.replace(BLOCK, () => block);
if (process.argv.includes('--check')) {
  if (next !== source) { console.error('public/verify.js: the specimen is stale; run node scripts/build-verify-specimen.mjs'); process.exit(1); }
  console.log('public/verify.js: the specimen is current');
} else {
  fs.writeFileSync(file, next);
  console.log(next === source ? 'public/verify.js: unchanged' : 'public/verify.js: specimen written');
}
