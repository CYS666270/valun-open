// The JavaScript half of the cross-language verifier parity gate (Wave 33): runCase(c) gives the JavaScript client's answer
// to one case of spec/vectors/wave33.json or spec/vectors/parity-findings/*.json (parity_runner.py gives the Python
// client's). check_parity.py runs both over every case and fails on any difference.
//
//   node spec/vectors/parity_runner.mjs FILE...   one JSON array of the answers, case by case (every case without FILEs)
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.join(ROOT, 'js', 'src');
const v = await import(pathToFileURL(path.join(SRC, 'index.js')).href);
const {verifyCardPacket} = await import(pathToFileURL(path.join(SRC, 'card.js')).href);
const pr = v.presentment, gh = v.gh;

export const FINDINGS = path.join(HERE, 'parity-findings');
export const WAVE33 = path.join(HERE, 'wave33.json');

/** [[where, case]] of every case: each parity-findings file (one case), and each case of wave33.json. */
export function loadCases(paths = null) {
  let files = paths;
  if (!files || files.length === 0) {
    files = fs.readdirSync(FINDINGS).filter(f => f.endsWith('.json')).sort().map(f => path.join(FINDINGS, f));
    if (fs.existsSync(WAVE33)) files.push(WAVE33);
  }
  const out = [];
  for (const p of files) {
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    const name = path.basename(p);
    if (doc !== null && typeof doc === 'object' && Array.isArray(doc.cases)) doc.cases.forEach((c, i) => out.push([`${name}: ${c.name ?? i}`, c]));
    else out.push([name, doc]);
  }
  return out;
}

const err = e => ({error: e?.code ?? e?.name ?? 'Error'});

function card(a) {
  const r = verifyCardPacket(a.card, a.options ?? {});
  const out = {valid: r.valid, code: r.code ?? null};
  if (r.valid && r.agent_attestation && typeof r.agent_attestation === 'object') out.signed_at = r.agent_attestation.signed_at ?? null;
  if (Object.hasOwn(r, 'signed_mandate') && !r.valid) out.signed_mandate_ok = r.signed_mandate.ok;
  return out;
}

function consent(a) {
  const r = v.novation.evaluateConsent(a.item, {...a.ctx, verify: () => false});
  return {ok: r.ok, code: r.code, reason: r.summary.reason};
}

function envelope(a) {
  try {
    return {parts: Object.keys(v.privateEnvelope.parse(a.envelope)).sort()};
  } catch (e) {
    return {error: e.code, message: e.message};
  }
}

function creditsFormat(a) {
  try {
    return {text: pr.formatCredits(a.value)};
  } catch (e) {
    return {error: e instanceof TypeError ? 'TypeError' : (e.code ?? e.name)};
  }
}

function creditsParse(a) {
  try {
    return {units: pr.parseCredits(a.value)};
  } catch (e) {
    return {error: e.code ?? e.name};
  }
}

async function gate(a) {
  const check = Object.hasOwn(a, 'bond_check') ? a.bond_check : null;
  let fn = null;
  if (check === 'raise') fn = () => { throw new Error('the check failed to run'); };
  else if (check !== null) fn = () => check;
  return gh.evaluatePrGate(a.pr, fn, undefined, a.min_bond ?? null);
}

const STATEMENTS = {
  counter_publish_statement: pr.counterPublishStatement, counter_withdraw_statement: pr.counterWithdrawStatement,
  presentment_open_statement: pr.presentmentOpenStatement, presentment_protest_statement: pr.presentmentProtestStatement,
  bill_post_statement: pr.billPostStatement, bill_award_statement: pr.billAwardStatement, bill_withdraw_statement: pr.billWithdrawStatement,
};

const KINDS = {
  receipt: a => v.verifyNoteReceipt(a.receipt, {nowMs: a.now_ms}),
  receipt_clocks: a => a.clocks.map(c => v.verifyNoteReceipt(a.receipt, {nowMs: c})),
  card,
  mandate_answer: a => ({fields: v.verifyMandateAnswer(a.text).answer_fields_not_checked ?? null}),
  contract: a => ({problem: v.novation.contractProblem(a.info)}),
  consent,
  forum_post: a => v.verifyPost(a.post),
  envelope_parse: envelope,
  credits_format: creditsFormat,
  credits_parse: creditsParse,
  statement: a => ({text: STATEMENTS[a.fn](...a.args)}),
  body_hash: a => ({hash: pr.bodyHash(a.body)}),
  verify_counter: a => pr.verifyCounter(a.counter, a.signature, a.expected_network ?? null),
  verify_presentment: a => pr.verifyPresentment(a.presentment, a.signature, a.expected_network ?? null, a.counter ?? null),
  verify_protest: a => pr.verifyProtest(a.protest, a.expected_network ?? null, a.presentment ?? null),
  verify_bill: a => pr.verifyBill(a.bill, a.signature ?? null, a.expected_network ?? null),
  claim_marker: a => gh.parseClaimMarker(a.text),
  bond_marker: a => gh.parseBondMarker(a.text),
  bounty_markdown: a => ({markdown: gh.renderBountyBillMarkdown(a.view, a.url ?? null)}),
  award_markdown: a => ({markdown: gh.renderAwardReceiptMarkdown(a.view, a.url ?? null)}),
  gate_markdown: a => ({markdown: gh.renderPrGateMarkdown(a.report)}),
  gate,
  // A null limit reaches the client (TypeError there, as in Python); only a missing limit defaults to 300.
  md_code: a => ({text: gh.mdCode(a.text, a.limit === undefined ? 300 : a.limit)}),
};

/** The JavaScript client's answer to case `c` (JSON-able), or {error} when it threw. */
export async function runCase(c) {
  let out;
  try {
    out = await KINDS[c.kind](c.args);
  } catch (e) {
    return err(e);
  }
  return JSON.parse(JSON.stringify(out));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cases = loadCases(process.argv.slice(2));
  const out = [];
  for (const [, c] of cases) out.push(await runCase(c));
  process.stdout.write(JSON.stringify(out));
}
