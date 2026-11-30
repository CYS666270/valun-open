// valun-mandate/1 on the server (fix inbox #54, Wave 26): the MandateBook (lib/pilot/mandates.mjs) wired into Pilot's
// deals, its tracker and its routes. core.mjs keeps one book, Pilot.mandates, saved in pilot-state.json (s.mandates_v1)
// and signing its records with the server's own record key (mandate-record-key.json beside the state; GET /info names
// its public key, mandate_record_pubkey).
//
// The one rule that matters most: an agent with a recorded mandate never acts outside it. Once a valun-mandate/1 is
// recorded for agent A (MandateBook.current(A) is not null), every deal A pays goes through the book, whatever its terms
// say:
//   - A proposes or counters as payer: its terms must name its current mandate (terms.mandate {mandate_id, category},
//     signed with the rest of the terms), else 403 mandate_exceeded rule terms.mandate; the book then checks the offer
//     (caps, period, scope, the offer's short life) and holds its room;
//   - the payee proposes or counters to A: no room is held (E31); terms that name a mandate must name A's current one;
//     terms that name none are read under A's current mandate when A accepts them;
//   - A accepts the payee's terms: the book checks it as a commitment of A's (scope.only_own_proposals refuses it
//     there, whether or not the terms name the mandate);
//   - the payee accepts A's offer: the book checks A's side again and binds the owner's cover (min_cover: the payee's
//     minimum, all or nothing) when the acceptance takes effect (held for an owner: when that owner approves);
//   - revoking or replacing the mandate (and recording the first one) withdraws A's open offers on the server too, so
//     nobody can accept them there either.
// Everything else that happens to a deal (declined, withdrawn, expired, cancelled, disputed, paid by transfer, its note
// recorded, its debt repaid on the tracker) reaches the book by reconciliation (syncBook): before every step the book
// decides and before every view of it, Pilot's records and the tracker are the source, and the book follows them.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {PilotError, residueTimestamp} from './core.mjs';
import {MandateBook, MANDATE_PROTOCOL, MANDATE_LIMITS, MANDATE_RULES, MANDATE_DEFAULTS, mandateStatements, mandateRecordKey, newRecordSecret, isRecordSecret,
  OFFLINE_MEANS} from './mandates.mjs';
import {statusClass} from './status.mjs';
import {appendEntries, edgeKey} from './journal.mjs';
import {BOUND_NOTE_MS, PRIOR_ACK} from './caps.mjs';
import {MAX_AGE_MS} from './novation.mjs';
import {ordinaryTimestamp} from '../basis.mjs';
import {NETWORK} from './units.mjs';
// Subrogation (fix inbox #139): subrogation.mjs imports this module too; each uses the other only inside functions.
import {proposeAfterHonor, subrogationView} from './subrogation.mjs';

export const RECORD_KEY_FILE = 'mandate-record-key.json';
const iso = t => new Date(t).toISOString();
const isInt = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const CALL_RE = /^vmc_[0-9a-f]{16}$/, DEAL_RE = /^vd_[0-9a-f]{16}$/;
const NOTE_CLOCK_WAIT_MS = 3000;
const OFFER_PHASE = new Set(['open', 'proposed_awaiting_owner', 'accepted_awaiting_owner']);

// ---------- the record key ----------
// The server's record key: MANDATE_RECORD_SECRET (64 lowercase hex) when set; else mandate-record-key.json in the
// store's directory ({pubkey, secret}, mode 0600, never in pilot-state.json), made once, atomically (written whole to a
// temporary file, then linked into place, which fails if another process made it first: then that one is read); else,
// for a store with no directory (tests), a key in memory. A file that is there but unreadable stops the server: a new key
// would leave every verifier that pinned the old one checking records against a key the server no longer has.
export function loadRecordKey(store, {env = process.env} = {}) {
  const fromEnv = env?.MANDATE_RECORD_SECRET;
  if (fromEnv !== undefined && fromEnv !== '') {
    if (!isRecordSecret(fromEnv)) throw new Error('MANDATE_RECORD_SECRET must be 64 lowercase hex, a secp256k1 scalar from 1 to n - 1');
    return {key: mandateRecordKey(fromEnv), source: 'env'};
  }
  const dir = typeof store?.dir === 'string' && store.dir ? store.dir : null;
  if (!dir) return {key: mandateRecordKey(newRecordSecret()), source: 'memory'};
  const file = path.join(dir, RECORD_KEY_FILE);
  const read = () => {
    let st;
    try { st = fs.lstatSync(file); } catch (e) { throw new Error(`${file}: the mandate record key cannot be inspected (${e.message})`); }
    if (!st.isFile()) throw new Error(`${file}: the mandate record key must be a regular file, not a symlink or directory`);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      try { fs.chmodSync(file, 0o600); } catch (e) { throw new Error(`${file}: permissions are broader than 0600 and could not be tightened (${e.message})`); }
    }
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file}: the mandate record key cannot be read (${e.message}); restore it, or move it away to make a new key (verifiers that pinned the old one must pin the new one)`); }
    if (!saved || !isRecordSecret(saved.secret)) throw new Error(`${file}: no valid secret in it`);
    const key = mandateRecordKey(saved.secret);
    if (saved.pubkey !== key.pubkey) throw new Error(`${file}: its pubkey is not its secret's`);
    return {key, source: 'file'};
  };
  let exists = false;
  try { fs.lstatSync(file); exists = true; } catch (e) { if (e?.code !== 'ENOENT') throw e; }
  if (exists) return read();
  const secret = newRecordSecret(), key = mandateRecordKey(secret);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({pubkey: key.pubkey, secret})}\n`, {mode: 0o600});
  try { fs.linkSync(tmp, file); }
  catch (e) { if (e?.code !== 'EEXIST') throw e; fs.rmSync(tmp, {force: true}); return read(); }
  fs.rmSync(tmp, {force: true});
  return {key, source: 'file'};
}

// ---------- the book ----------
// The server's book: its network, tracker and unit; participants' keys as registered now; Pilot's signature check
// (basis_core); what the agent owes or has promised outside the book (Pilot.issueExposure, less what the book counts
// itself: nothing twice); the guarantees' claims on the same debt and the tracker's debt (#19). Loaded from
// s.mandates_v1.
export function createMandateBook(pilot, serverKey, {maxAmount}) {
  const book = new MandateBook({
    network: NETWORK, trackerNftId: pilot.basis.nft, unit: pilot.unit, serverKey, maxAmount,
    keyOf: id => { const q = Object.hasOwn(pilot.s.participants, id) ? pilot.s.participants[id] : null; return q?.status === 'active' && q.pubkey ? q.pubkey : null; },
    now: () => pilot.now(),
    verify: (pubkey, messageHex, sig) => pilot.safeVerify(pubkey, messageHex, sig),
    externalExposure: async (agentId, {exclude = null} = {}) => {
      const p = pilot.s.participants[agentId];
      if (!p) return 0;
      const ledger = await pilot.ledger();
      const whole = pilot.issueExposure(p, ledger, {excludeDealId: exclude}).total;
      return Math.max(0, whole - book.heldBy(agentId, {exclude}));
    },
    otherClaims: async (agentId, creditorId) => {
      const ledger = await pilot.ledger();
      return {claims: pilot.guarantees?.guaranteeClaimsBetween?.(agentId, creditorId) ?? 0, owed: Math.max(0, owedOnPair(pilot, agentId, creditorId, ledger) - book.paidOnPair(agentId, creditorId))};
    },
  });
  book.loadJSON(pilot.s.mandates_v1 ?? null);
  return book;
}

// What issuer `a` owes holder `h` on the tracker: its notes on every key either has had (outstanding).
export function owedOnPair(pilot, a, h, ledger) {
  const A = pilot.s.participants[a], H = pilot.s.participants[h];
  if (!A || !H || !Array.isArray(ledger)) return 0;
  const ak = pilot.keysOf(A), hk = pilot.keysOf(H);
  return ledger.filter(l => ak.has(l.issuer_pubkey) && hk.has(l.recipient_pubkey)).reduce((x, l) => x + Math.max(0, l.outstanding), 0);
}

// ---------- reconciliation ----------
// The version of a deal's terms the book should hold while the deal is an offer: the payer's own counter-offer waiting
// for its owner (it holds the payer's room, as Pilot.exposure counts it), else the current version.
const liveVersion = (pilot, x) => (x.pending_counter && x.pending_counter.by === x.payer ? x.pending_counter : pilot.current(x));

// The book's deal for a version of a Pilot deal's terms, under mandate `mandateId`.
export function offerOf(pilot, t, termsHash, mandateId) {
  return {deal_id: t.deal_id, mandate_id: mandateId, payer: t.payer.id, payee: t.payee.id, payee_pubkey: t.payee.pubkey, proposer: t.proposer,
    price: t.price.amount, category: t.mandate?.category ?? null, offer_expires_at: iso(Date.parse(t.offer_expires_at)), deliver_by: iso(Date.parse(t.deliver_by)),
    ref: termsHash};
}

// Brings the book's deals to what Pilot's records say, and (with `ledger`, the tracker's notes) its debts to what the
// tracker says. Synchronous, as a sweep is; returns whether anything changed.
export function syncBook(pilot, {ledger = null} = {}) {
  const book = pilot.mandates;
  if (!book) return false;
  const before = book.changes;
  book.sweep();
  for (const d of [...book.deals.values()]) {
    if (d.state === 'ended' || d.state === 'repaid' || d.state === 'note_issued') continue;
    const x = Object.hasOwn(pilot.s.deals, d.deal_id) ? pilot.s.deals[d.deal_id] : null;
    if (!x) { book.syncEnd(d.deal_id, 'unknown_deal'); continue; }
    pilot.sweep(x);
    const st = x.status, cls = statusClass(st);
    if (st === 'note_issued') {
      if (book.syncNoteIssued(d.deal_id) === 'unexpected') pilot.log?.(`Pilot: ALARM: mandate book: deal ${d.deal_id}'s note is recorded, but the book never saw the deal agreed; it binds no owner cover`);
      continue;
    }
    if (!cls || cls.terminal) { book.syncEnd(d.deal_id, st); continue; }
    if (!cls.offer_phase || st === 'accepted_awaiting_owner') continue;
    // An open offer: an acceptance the book recorded did not stand, and the book holds the deal's live version.
    if (d.state === 'agreed') book.syncReopen(d.deal_id, 'acceptance_not_final');
    const v = liveVersion(pilot, x);
    if (v && v.terms_hash !== d.ref) {
      const fresh = offerOf(pilot, v.terms, v.terms_hash, d.mandate_id);
      if (fresh.proposer === fresh.payer) pilot.log?.(`Pilot: ALARM: mandate book: deal ${d.deal_id} version ${v.v} is the payer's, and the book never checked it; its room is held`);
      try { book.syncOffer(fresh); } catch (e) { if (!(e instanceof PilotError)) throw e; book.syncEnd(d.deal_id, 'unreadable_terms'); }
    }
  }
  if (Array.isArray(ledger)) {
    const {creditors, owners} = book.debtPairs();
    for (const {agent, creditor} of creditors) book.syncDebt(agent, creditor, owedOnPair(pilot, agent, creditor, ledger) - book.paidOnPair(agent, creditor));
    for (const {agent, owner} of owners) {
      const held = [...book.calls.values()].filter(c => c.state === 'honored' && book.deals.get(c.deal_id)?.payer === agent
        && book.mandates.get(c.mandate_id)?.body.owner.participant_id === owner).reduce((a, c) => a + Math.max(0, c.amount - (c.subrogated_amount ?? 0)), 0);
      book.syncOwnerDebt(agent, owner, owedOnPair(pilot, agent, owner, ledger) + held);
    }
  }
  return book.changes !== before;
}

// ---------- the deal steps ----------
// Pilot.propose and Pilot.counter (the lock held, the signature verified, the owner mandate checked, nothing changed
// yet): the book's step for the version `t` (terms hash `h`) proposed by `proposer`. Throws, with nothing recorded,
// when the payer's mandate refuses it. Returns the book's deal, or null for a payer with no mandate.
export async function offerStep(pilot, proposer, t, h, {replace = false} = {}) {
  const book = pilot.mandates;
  if (!book) return null;
  const payer = pilot.s.participants[t.payer.id], cur = book.current(payer.id), named = t.mandate ?? null;
  if (!cur) {
    if (named) throw new PilotError('invalid_terms', `terms.mandate names ${named.mandate_id}, but ${payer.handle} has no recorded valun-mandate/1: leave terms.mandate out`);
    return null;
  }
  const status = book.statusOf(book.mandateOf(cur.mandate_id));
  if (proposer.id === payer.id) {
    const extra = {rule: 'terms.mandate', source: 'valun-mandate/1', mandate_id: cur.mandate_id, mandate_status: status};
    if (!named) throw new PilotError('mandate_exceeded', `mandate: ${payer.handle} pays only under its valun-mandate/1 ${cur.mandate_id} (${status}), so its terms must name it: add terms.mandate {"mandate_id": "${cur.mandate_id}", "category": ...} and sign again`, 403, extra);
    if (named.mandate_id !== cur.mandate_id) throw new PilotError('mandate_exceeded', `mandate: terms.mandate names ${named.mandate_id}, but ${payer.handle}'s current valun-mandate/1 is ${cur.mandate_id} (${status}): name that one and sign again`, 403, {...extra, named: named.mandate_id});
  } else if (named && named.mandate_id !== cur.mandate_id) {
    throw new PilotError('invalid_terms', `terms.mandate names ${named.mandate_id}, but ${payer.handle}'s current valun-mandate/1 is ${cur.mandate_id} (${status}): name that one, or leave terms.mandate out`);
  }
  syncBook(pilot);
  const prev = book.deals.get(t.deal_id) ?? null;
  if (prev?.state === 'agreed') book.syncReopen(t.deal_id, 'countered');
  return book.propose(offerOf(pilot, t, h, cur.mandate_id), {replace: replace || !!prev});
}

// Pilot.accept and Pilot.decideApproval (the lock held, every other check passed, nothing changed yet): the book's step
// for `acceptor` accepting version `v` of deal `d`. `forms`: the acceptance takes effect now (else it waits for an
// owner, and only a dry run is made: the book's step comes when it takes effect). `minCover`: the payee's minimum owner
// cover. Throws, with nothing recorded, when the payer's mandate refuses it. Returns the book's deal or null.
export async function acceptStep(pilot, d, v, acceptor, {forms, minCover = 0} = {}) {
  const book = pilot.mandates;
  if (!book) return null;
  const payerId = d.payer, cur = book.current(payerId);
  let bd = book.deals.get(d.id) ?? null;
  if (!cur && !bd) {
    if (minCover) throw new PilotError('invalid_field', 'min_cover is for an offer under the payer\'s valun-mandate/1 with an owner cover; this deal is under none');
    return null;
  }
  syncBook(pilot);
  bd = book.deals.get(d.id) ?? null;
  const named = v.terms.mandate ?? null;
  if (v.by === payerId) {
    // The payee accepts the payer's offer: the book must hold that very offer (made under the payer's mandate).
    if (!bd || bd.state !== 'offered' || bd.ref !== v.terms_hash) {
      throw new PilotError('offer_not_authorized', `this offer was not made under ${pilot.s.participants[payerId]?.handle ?? payerId}'s current valun-mandate/1, under which alone it pays now; it cannot be accepted. Decline it, or wait for a new offer.`, 409,
        {mandate_id: cur?.mandate_id ?? null, mandate_status: cur ? book.statusOf(book.mandateOf(cur.mandate_id)) : null});
    }
    if (!forms) {
      const r = await book.checkAccept(d.id, {by: acceptor.id, min_cover: minCover});
      if (r.refusal) throw new PilotError(r.refusal.code, r.refusal.message, r.refusal.status, r.refusal.extra);
      return book.dealView(bd);
    }
    return book.accept(d.id, {by: acceptor.id, min_cover: minCover});
  }
  // The payer accepts the payee's terms: read under the mandate they name, else the payer's current one.
  if (minCover) throw new PilotError('invalid_field', 'min_cover is the payee\'s, when it accepts the payer\'s offer');
  const mandateId = named?.mandate_id ?? cur?.mandate_id;
  if (!bd || bd.state === 'ended' || bd.ref !== v.terms_hash || bd.mandate_id !== mandateId) {
    if (bd?.state === 'agreed') book.syncReopen(d.id, 'read_again');
    await book.propose(offerOf(pilot, v.terms, v.terms_hash, mandateId), {replace: true});
    bd = book.deals.get(d.id);
  }
  if (!forms) {
    const r = await book.check(offerOf(pilot, v.terms, v.terms_hash, mandateId));
    if (r.verdict === 'refused') throw new PilotError(r.code, `mandate: ${r.message}`, r.code === 'key_changed' ? 409 : 403, r.extra);
    return book.dealView(bd);
  }
  return book.accept(d.id, {by: acceptor.id, min_cover: 0});
}

// After a mandate was recorded (superseding, or replacing no mandate) or revoked: the agent's open offers the book ended,
// and its open offers on the server that the book does not hold under its new mandate, are withdrawn on the server
// (ended_reason mandate_superseded, mandate_revoked or mandate_recorded), so nobody can accept them there either. With
// the lock held; the caller saves. Returns the ids withdrawn.
export function withdrawAgentOffers(pilot, agentId, reason, {keepMandateId = null} = {}) {
  const book = pilot.mandates, out = [];
  for (const x of Object.values(pilot.s.deals)) {
    if (x.payer !== agentId) continue;
    pilot.sweep(x);
    const bd = book.deals.get(x.id) ?? null;
    if (keepMandateId && bd && bd.mandate_id === keepMandateId && bd.state !== 'ended') continue;
    if (withdrawPayerOffer(pilot, x, reason, bd?.mandate_id ?? null)) out.push(x.id);
  }
  return out;
}
function withdrawPayerOffer(pilot, x, reason, mandateId) {
  const at = iso(pilot.now());
  let changed = false;
  const pc = x.pending_counter;
  if (pc && pc.by === x.payer) {
    pc.state = `void_${reason}`;
    for (const a of Object.values(pilot.s.approvals)) if (a.deal_id === x.id && a.terms_hash === pc.terms_hash && a.state === 'pending') a.state = `void_${reason}`;
    x.superseded_counters = [...(x.superseded_counters || []), pc]; x.pending_counter = null;
    pilot.event(x, 'valun', 'counter_withdrawn', {version: pc.v, reason, ...(mandateId ? {mandate_id: mandateId} : {})}, x.payer);
    changed = true;
  }
  const cur = pilot.current(x);
  if (OFFER_PHASE.has(x.status) && cur.by === x.payer) {
    cur.state = 'withdrawn'; x.status = 'withdrawn'; pilot.voidPending(x, 'withdrawn');
    if (x.acceptance?.state === 'awaiting_owner') { x.acceptance.state = 'void_withdrawn'; x.acceptance.voided_at = at; }
    x.ended_reason = reason;
    pilot.event(x, 'valun', 'withdrawn', {version: cur.v, reason, ...(mandateId ? {mandate_id: mandateId} : {})}, cur.offered_at ? null : x.payer);
    changed = true;
  }
  if (changed) pilot.store.audit({type: 'deal.withdrawn_by_mandate', deal: x.id, reason, mandate_id: mandateId});
  return changed;
}

// ---------- the routes ----------
const mandatePublic = (pilot, id) => {
  const book = pilot.mandates, m = book.mandateOf(id);
  return {mandate: book.envelope(id), status: book.statusOf(m)};
};
// POST /pilot/v1/mandates: by the owner's participant or the agent's (either's token; the agent's owner token too).
export function recordMandate(pilot, who, body) {
  return pilot.serial(async () => {
    const b = body?.body;
    const parties = [b?.owner?.participant_id, b?.agent?.participant_id].filter(x => typeof x === 'string');
    if (!parties.includes(who.p.id)) throw new PilotError('not_party', 'a mandate is recorded by its owner\'s participant or by its agent (either one\'s token): this token is neither\'s', 403);
    syncBook(pilot);
    const before = typeof b?.agent?.participant_id === 'string' ? pilot.mandates.currentOf.get(b.agent.participant_id) ?? null : null;
    const env = await pilot.mandates.record(body);
    const agent = env.body.agent.participant_id;
    const withdrawn = withdrawAgentOffers(pilot, agent, before ? 'mandate_superseded' : 'mandate_recorded', {keepMandateId: env.mandate_id});
    pilot.save(); pilot.store.audit({type: 'mandate.recorded', mandate: env.mandate_id, agent, owner: env.body.owner.participant_id, by: who.p.id, withdrawn});
    return {...mandatePublic(pilot, env.mandate_id), room: await pilot.mandates.room(env.mandate_id), ...(withdrawn.length ? {withdrawn_offers: withdrawn} : {})};
  });
}
// POST /pilot/v1/mandates/{id}/revoke {revoked_at, signature}: by the owner's participant or the agent's.
export function revokeMandate(pilot, who, id, body) {
  return pilot.serial(async () => {
    const book = pilot.mandates, m = book.mandateOf(id), b = m.body;
    if (who.p.id !== b.owner.participant_id && who.p.id !== b.agent.participant_id) throw new PilotError('not_found', `unknown mandate ${id}`, 404);
    syncBook(pilot);
    const env = await book.revoke(id, {revoked_at: body?.revoked_at, signature: body?.signature});
    const withdrawn = book.currentOf.get(b.agent.participant_id) === id ? withdrawAgentOffers(pilot, b.agent.participant_id, 'mandate_revoked') : [];
    pilot.save(); pilot.store.audit({type: 'mandate.revoked', mandate: id, by: who.p.id, withdrawn});
    return {...mandatePublic(pilot, env.mandate_id), room: await book.room(id), ...(withdrawn.length ? {withdrawn_offers: withdrawn} : {})};
  });
}
// GET /pilot/v1/mandates/{id}: public. The envelope, its status, its room as the server counts it, whom it acts for.
export async function mandateView(pilot, id) {
  const book = pilot.mandates, m = book.mandateOf(id);
  syncBook(pilot, {ledger: await pilot.ledger()});
  return {...mandatePublic(pilot, id), room: await book.room(id), acts_for: m.body.owner.participant_id, mandate_record_pubkey: book.serverKey.pubkey,
    current: book.currentOf.get(m.body.agent.participant_id) === id, what_this_means: OFFLINE_MEANS};
}
// POST /pilot/v1/mandates/{id}/calls {deal_id, call_id, amount, signature}: the creditor (the deal's payee, its agent).
export function callCover(pilot, who, id, body) {
  return pilot.serial(async () => {
    const book = pilot.mandates;
    book.mandateOf(id);
    const dealId = body?.deal_id;
    if (typeof dealId !== 'string' || !DEAL_RE.test(dealId)) throw new PilotError('invalid_field', 'deal_id must be the deal the cover is bound to (vd_ + 16 hex)');
    const d = book.deals.get(dealId);
    if (!d || d.binding?.mandate_id !== id) throw new PilotError('not_found', `no owner cover of mandate ${id} is bound to deal ${dealId}`, 404);
    if (who.p.id !== d.payee) throw new PilotError('not_creditor', 'only the creditor the cover is bound to calls it', 403);
    if (who.role !== 'agent') throw new PilotError('agent_only', 'a call is signed by the creditor\'s agent key', 403);
    syncBook(pilot, {ledger: await pilot.ledger()});
    const call = await book.call(dealId, {by: who.p.id, call_id: body?.call_id, amount: body?.amount, signature: body?.signature});
    pilot.save(); pilot.store.audit({type: 'mandate.called', mandate: id, deal: dealId, call: call.call_id, amount: call.amount});
    return {call, mandate_id: id, room: await book.room(id)};
  });
}

// The owner honors a call with its own note to the creditor for the call's amount (as a guarantee's backer does,
// GuaranteeBook.noteTemplate and honor): the note's keys, and the checks a template and an honor share.
function honorParties(pilot, who, id, callId) {
  const book = pilot.mandates, m = book.mandateOf(id);
  if (typeof callId !== 'string' || !CALL_RE.test(callId)) throw new PilotError('not_found', `unknown call ${callId}`, 404);
  const c = book.calls.get(callId);
  if (!c || c.mandate_id !== id) throw new PilotError('not_found', `unknown call ${callId} of mandate ${id}`, 404);
  if (who.p.id !== m.body.owner.participant_id) throw new PilotError('not_backer', 'only the owner honors a call on its cover', 403);
  if (who.role !== 'agent') throw new PilotError('agent_only', 'notes are signed by the agent\'s key', 403);
  if (c.state === 'honored') throw new PilotError('already_honored', `call ${c.id} is honored already`, 409);
  if (c.state !== 'open') throw new PilotError('wrong_state', `call ${c.id} is ${c.state}: there is nothing to honor`, 409);
  const O = pilot.s.participants[m.body.owner.participant_id], C = pilot.s.participants[c.creditor];
  if (!O || O.status !== 'active' || !O.pubkey) throw new PilotError('no_key', 'the owner has no active registered agent key', 409);
  if (!C || C.status !== 'active' || !C.pubkey) throw new PilotError('creditor_no_key', 'the creditor has no active registered agent key right now; the honor note can be issued once a new key is enrolled', 409);
  const honoring = pilot.s.mandate_honors?.[callId];
  if (honoring?.state === 'issuing') throw new PilotError('pair_busy', 'this call\'s honor note is being recorded; try again in 60 s', 409, {retry_after_ms: 60000});
  return {m, c, O, C, issuer: O.pubkey, recipient: C.pubkey};
}
// An honor waits while the creditor collects what the agent owes it another way (a transfer of its note, a set-off being
// applied, a redemption that may still be spent: GuaranteeBook.assertDebtFree), and while another note is in flight on
// the owner -> creditor pair.
async function assertHonorable(pilot, c, issuer, recipient) {
  const book = pilot.mandates, d = book.deals.get(c.deal_id);
  await pilot.guarantees.assertDebtFree({issuer: d.payer, creditor: c.creditor, calls: []}, null);
  pilot.assertPairFree({id: null}, issuer, recipient);
  if (issuingOn(pilot, edgeKey(issuer, recipient), c.id)) throw new PilotError('pair_busy', 'another note for this key pair is being issued and the tracker has not confirmed it yet; try again in 60 s.', 409, {retry_after_ms: 60000});
  pilot.assertNoteEdgeFree(issuer, recipient);
}
// Whether an honor note other than call `exceptId`'s is being recorded on edge k (Pilot.pairHoldsNote asks it too).
export function issuingOn(pilot, k, exceptId = null) {
  return Object.entries(pilot.s.mandate_honors ?? {}).some(([id, h]) => id !== exceptId && h.state === 'issuing' && edgeKey(h.keys.issuer, h.keys.recipient) === k);
}
// GET /pilot/v1/mandates/{id}/calls/{call_id}/note-template[?bound=1][&prior=1]: the owner's honor note, as a deal's
// credit-note template.
export async function honorTemplate(pilot, who, id, callId, {wait = true, prior: withPrior = false, bound = false} = {}) {
  const {c, O, C, issuer, recipient} = honorParties(pilot, who, id, callId), k = edgeKey(issuer, recipient);
  await assertHonorable(pilot, c, issuer, recipient);
  if (bound && pilot.mode === 'off') throw new PilotError('feature_unavailable', 'bound notes are not enabled on this server; fetch the template without bound=1', 409);
  if (!bound && pilot.s.edges?.[k]?.novated) throw new PilotError('bound_note_required', 'a transfer or set-off changed this edge, so it takes bound notes only: fetch the template with bound=1', 409);
  const reserved = bound ? null : await pilot.reservedResidues();
  const cur = await pilot.basis.note(issuer, recipient);
  const priorTotal = Number(cur?.amount_collected ?? 0), total = priorTotal + c.amount, last = Number(cur?.timestamp ?? 0);
  let timestamp, ahead;
  if (bound) {
    const r = residueTimestamp(pilot.now(), BOUND_NOTE_MS, pilot.circulating ? Math.max(last, pilot.liveSetoffTimestamp(k)) : last);
    timestamp = r.timestamp; ahead = r.ahead_ms ?? 0;
  } else {
    timestamp = Math.max(pilot.now() - 1500, last + 1);
    if (reserved) timestamp = ordinaryTimestamp(timestamp);
    ahead = timestamp - pilot.now();
  }
  if (ahead > 0) {
    if (!wait || ahead > NOTE_CLOCK_WAIT_MS) throw new PilotError('note_timestamp_ahead', `a new note on this pair needs a timestamp ${bound ? `ending in ${BOUND_NOTE_MS} ms, ` : ''}after the pair's last note (timestamped ${last}); there is one in ${ahead} ms. Fetch the template again in ${Math.ceil(ahead / 1000)} s.`, 409, {retry_after_ms: ahead, last_note_timestamp: last});
    await new Promise(r => setTimeout(r, ahead + 5));
    return honorTemplate(pilot, who, id, callId, {wait: false, prior: withPrior, bound});
  }
  const {message_hex} = await pilot.noteMessage({issuer, recipient, total, timestamp});
  const out = {mandate_id: id, call_id: c.id, deal_id: c.deal_id, amount: c.amount, issuer_pubkey: issuer, recipient_pubkey: recipient,
    owner: {id: O.id, handle: O.handle}, creditor: {id: C.id, handle: C.handle}, honor_statement: mandateStatements.honor(id.slice(3), c.id, c.amount),
    prior_total: priorTotal, total, timestamp, tracker_nft_id: pilot.basis.nft, denomination: pilot.basis.denomination, message_hex};
  if (withPrior || bound) out.prior_note = cur ? {total: priorTotal, timestamp: cur.timestamp, signature: cur.signature} : null;
  if (bound) {
    out.prior_timestamp = cur ? cur.timestamp : 0;
    out.prior_message_hex = await pilot.messageHex({issuer, recipient, total: priorTotal, prior_timestamp: out.prior_timestamp, timestamp});
  }
  return out;
}
// POST /pilot/v1/mandates/{id}/calls/{call_id}/honor {amount, signature (mandate-honor/1), credit_note {total, timestamp,
// signature[, prior_total, prior_timestamp, prior_signature]}}: checked as a deal's note is at completion, written ahead
// (s.mandate_honors: issuing), sent to the tracker and read back. Recorded: the book records the honor (the creditor's
// claim on the agent for that part becomes the owner's; until the subrogation moves it on the tracker it is held on the
// creditor's note, Pilot.heldForBackers). Not recorded: failed, and the call stays open.
export function honorCall(pilot, who, id, callId, {amount, signature, credit_note: note} = {}) {
  return pilot.serial(async () => {
    pilot.assertTrackerWritable();
    const book = pilot.mandates;
    syncBook(pilot, {ledger: await pilot.ledger()});
    const {c, issuer, recipient} = honorParties(pilot, who, id, callId), k = edgeKey(issuer, recipient);
    if (amount !== c.amount) throw new PilotError('stale_amount', `call ${c.id} is for ${c.amount}, not ${amount}`, 409);
    await book.honorCheck(callId, {by: who.p.id, signature});
    await assertHonorable(pilot, c, issuer, recipient);
    const reserved = await pilot.reservedResidues();
    const bound = !!reserved?.includes(BOUND_NOTE_MS) && Number.isSafeInteger(note?.timestamp) && note.timestamp % 1000 === BOUND_NOTE_MS;
    const cur = await pilot.basis.note(issuer, recipient), prior = Number(cur?.amount_collected ?? 0), priorTs = cur ? cur.timestamp : 0;
    const stale = m => new PilotError('stale_note', `${m}; fetch a new note template${bound ? ' (bound=1)' : ''}`, 409);
    if (!note || typeof note !== 'object' || note.total !== prior + c.amount) throw stale(`the note total must be ${prior + c.amount} (tracker prior ${prior} + the call's ${c.amount})`);
    if (!isInt(note.timestamp, Number(cur?.timestamp ?? 0) + 1, pilot.now())) throw stale('the note timestamp must be after the pair\'s last note and not in the future');
    if (!bound && pilot.s.edges?.[k]?.novated) throw new PilotError('bound_note_required', 'a transfer or set-off changed this edge, so it takes bound notes only', 409);
    if (bound && note.timestamp < pilot.now() - MAX_AGE_MS) throw stale('a bound note more than one hour old can no longer be recorded by the tracker');
    if (reserved && !bound && reserved.includes(note.timestamp % 1000)) throw stale(`the note timestamp ends in ${note.timestamp % 1000} ms, which the tracker keeps for other operations`);
    if (bound && note.prior_total !== prior) throw stale(`a bound note's prior_total must be the pair's current total on the tracker, ${prior}`);
    if (bound && note.prior_timestamp != null && note.prior_timestamp !== priorTs) throw stale(`a bound note's prior_timestamp must be the timestamp of the pair's current note, ${priorTs} (0 for a pair with no note)`);
    const {message_hex} = await pilot.noteMessage({issuer, recipient, total: note.total, timestamp: note.timestamp});
    if (!(await pilot.safeVerify(issuer, message_hex, note.signature))) throw new PilotError('bad_signature', 'the note signature does not verify for the owner\'s key', 403);
    if (bound) {
      const ack = await pilot.messageHex({issuer, recipient, total: prior, prior_timestamp: priorTs, timestamp: note.timestamp});
      if (!(await pilot.safeVerify(issuer, ack, note.prior_signature)))
        throw new PilotError('bad_signature', `the prior acknowledgment (credit_note.prior_signature) does not verify: it must be the owner's signature over the prior acknowledgment ${PRIOR_ACK} of the pair's current note (total ${prior}, timestamp ${priorTs}) at the note's timestamp`, 403);
    }
    // A reconciliation while the tracker was read may have lapsed the call (the agent repaid): nothing is paid then.
    syncBook(pilot, {ledger: await pilot.ledger()});
    if (c.state !== 'open') throw new PilotError('wrong_state', `call ${c.id} is ${c.state} now; nothing to honor`, 409);
    const h = (pilot.s.mandate_honors ??= {})[callId] = {state: 'issuing', mandate_id: id, call_id: callId, amount: c.amount, signature, keys: {issuer, recipient}, prior_total: prior,
      note_prior: {total: prior, timestamp: cur?.timestamp ?? null, signature: cur?.signature ?? null},
      note: {total: note.total, timestamp: note.timestamp, signature: note.signature, message_hex, ...(bound ? {prior_signature: note.prior_signature} : {})}, signed_at: iso(pilot.now())};
    pilot.save();                                    // write-ahead: recover() finishes this after a crash
    await submitHonor(pilot, h);
    if (h.state !== 'recorded') throw new PilotError('honor_failed', `the tracker did not record the honor note (${h.error}); nothing was paid: sign a new note (GET .../note-template) and honor again`, 502, {call_id: callId});
    const x = subrogationCallOf(pilot, callId);
    return {call: book.callView(book.calls.get(callId)), honor: honorView(h), subrogation: x ? subrogationView(pilot, x.g, x.c, who.p.id) : null, mandate_id: id, room: await book.room(id)};
  });
}
// Sends an honor's note to the tracker (or, recovering, reads first whether it holds it already), records the outcome,
// and on a recorded note the honor in the book and the note in the edge journal (kind issue, ref the call id), all in
// one save. With the lock held.
async function submitHonor(pilot, h, {recovering = false} = {}) {
  const n = h.note, {issuer, recipient} = h.keys, book = pilot.mandates;
  const before = recovering ? await pilot.basis.note(issuer, recipient) : null;
  if (before?.signature !== n.signature && pilot.writeRefusal()) return h;
  let r = null;
  if (before?.signature !== n.signature) r = await pilot.basis.api('POST', '/notes', {issuer_pubkey: issuer, recipient_pubkey: recipient, amount: n.total, timestamp: n.timestamp,
    signature: n.signature, tracker_nft_id: pilot.basis.nft, denomination: pilot.basis.denomination,
    ...(n.prior_signature ? {prior_signature: n.prior_signature, prior_total: h.prior_total, prior_timestamp: h.note_prior?.timestamp ?? 0} : {})});
  const rb = await pilot.basis.note(issuer, recipient);
  const held = !!rb && rb.signature === n.signature && Number(rb.amount_collected) === n.total && rb.timestamp === n.timestamp;
  if (!held) {
    const code = typeof r?.json?.code === 'string' ? r.json.code : null;
    h.state = 'failed'; h.error = r ? `HTTP ${r.status}${code ? `, ${code}` : ''}` : 'the tracker does not hold the note';
  } else {
    h.state = 'recorded'; h.recorded_at = iso(pilot.now());
    h.tracker_note = {amount_collected: Number(rb.amount_collected), timestamp: rb.timestamp, signature: rb.signature, confirmation: rb.confirmation?.status ?? null};
    const [entry] = appendEntries(pilot, [{kind: 'issue', ref: h.call_id, issuer_pubkey: issuer, recipient_pubkey: recipient, delta: h.amount,
      total_after: Number(rb.amount_collected), timestamp: rb.timestamp, signature: rb.signature}]);
    h.journal_seq = entry.seq;
    const c = book.calls.get(h.call_id);
    if (c?.state === 'open') book.honorNow(h.call_id, {note: {total: n.total, timestamp: n.timestamp, issuer_pubkey: issuer, recipient_pubkey: recipient, journal_seq: entry.seq}});
    else pilot.log?.(`Pilot: ALARM: mandate honor note ${h.call_id} was recorded on the tracker, but its call is ${c?.state ?? 'unknown'}: the owner paid the creditor ${h.amount} that the book does not count`);
  }
  pilot.save(); pilot.store.audit({type: `mandate.honor_${h.state}`, mandate: h.mandate_id, call: h.call_id});
  if (held) {
    await pilot.clearingAfterIncrease([edgeKey(issuer, recipient)]);
    // Fix inbox #139: the paid part of the creditor's note is opened for the owner at once where the three can sign it
    // (never throws); else at a later consent poll (GET /consents: Pilot.proposeSubrogations).
    const x = subrogationCallOf(pilot, h.call_id);
    if (x && x.c.state === 'honored') await proposeAfterHonor(pilot, x.g, x.c);
  }
  return h;
}
// The subrogation (fix inbox #139, lib/pilot/subrogation.mjs) of an honored call: the owner takes over the part of the
// creditor's note it paid for, by a transfer of the agent's note from the creditor to the owner that the three sign.
// That module reads a call on an owner cover as a guarantee and its call: g {id: the mandate, mandate: true, issuer: the
// agent, backer: the owner, creditor}, c {id, state, amount, subrogated_amount, holder: the creditor, keys and note: the
// owner's honor note's}. A copy: what the subrogation changes reaches the book through syncSubrogated.
export function subrogationCallOf(pilot, callId) {
  const book = pilot.mandates, c = book?.calls.get(callId);
  if (!c) return null;
  const m = book.mandates.get(c.mandate_id), d = book.deals.get(c.deal_id), h = pilot.s.mandate_honors?.[callId];
  if (!m || !d) return null;
  return {g: {id: m.id, mandate: true, issuer: d.payer, backer: m.body.owner.participant_id, creditor: c.creditor},
    c: {id: c.id, state: c.state, amount: c.amount, subrogated_amount: c.subrogated_amount ?? 0, holder: c.creditor, honored_at: c.honored_ms ? iso(c.honored_ms) : null,
      keys: h?.state === 'recorded' ? {issuer: h.keys.issuer, recipient: h.keys.recipient} : null, note: h?.state === 'recorded' ? h.note : null}};
}
// The honored calls whose part is not moved to their owner yet, oldest first.
export function honoredForSubrogation(pilot) {
  return [...(pilot.mandates?.calls.values() ?? [])].filter(c => c.state === 'honored' && (c.subrogated_amount ?? 0) < c.amount)
    .sort((a, b) => (a.honored_ms ?? 0) - (b.honored_ms ?? 0) || (a.id < b.id ? -1 : 1)).map(c => subrogationCallOf(pilot, c.id)).filter(Boolean);
}

// Pilot.recover() (the lock held): every honor note left issuing is decided by read-back, or sent again.
export async function recoverHonors(pilot) {
  const out = [];
  for (const h of Object.values(pilot.s.mandate_honors ?? {})) if (h.state === 'issuing') out.push(`${h.call_id}:${(await submitHonor(pilot, h, {recovering: true})).state}`);
  return out;
}
const honorView = h => ({state: h.state, amount: h.amount, issuer_pubkey: h.keys.issuer, recipient_pubkey: h.keys.recipient, note: {total: h.note.total, timestamp: h.note.timestamp},
  ...(h.recorded_at ? {recorded_at: h.recorded_at} : {}), ...(h.error ? {error: h.error} : {})});

// ---------- views ----------
// The participant's mandate as its public record shows it: whom it acts for while its current mandate is active.
export function participantFields(pilot, p) {
  const book = pilot.mandates, env = book?.current(p.id) ?? null;
  if (!env) return {acts_for: null, active_mandate_id: null};
  const active = book.statusOf(book.mandateOf(env.mandate_id)) === 'active';
  return {acts_for: active ? env.body.owner.participant_id : null, active_mandate_id: active ? env.mandate_id : null};
}
// GET /me: the signed mandate the agent acts under (its current one, whatever its status: the envelope exactly as it
// verifies offline, its status beside it) and its room.
export async function meFields(pilot, p, ledger) {
  const book = pilot.mandates, env = book?.current(p.id) ?? null;
  if (!env) return {signed_mandate: null, mandate_status: null, mandate_room: null};
  syncBook(pilot, {ledger});
  return {signed_mandate: env, mandate_status: book.statusOf(book.mandateOf(env.mandate_id)), mandate_room: await book.room(env.mandate_id)};
}
// A deal under a mandate, in its views: the book's record of it, and the owner cover bound to it.
export function dealFields(pilot, d) {
  const book = pilot.mandates, bd = book?.deals.get(d.id);
  if (!bd) return {};
  const v = book.dealView(bd), m = book.mandates.get(bd.mandate_id);
  return {mandate: {mandate_id: bd.mandate_id, owner: m?.body.owner.participant_id ?? null, category: bd.category, state: v.state, holds_room: v.holds_room,
    ...(v.ended_reason ? {ended_reason: v.ended_reason} : {}), committed_at: v.committed_at, debt: v.debt},
  ...(v.binding ? {mandate_binding: v.binding} : {})};
}
// Whether p acts under a recorded valun-mandate/1 (its budget card is then public: a mandate is a public credential).
export const hasSignedMandate = (pilot, p) => !!p && !!pilot?.mandates?.current(p.id);
// The budget card's mandate parts.
export async function cardFields(pilot, p, ledger) {
  const f = await meFields(pilot, p, ledger);
  return f.signed_mandate ? f : {};
}

// The book's dry run for GET /participants/{payer}/check (lib/pilot/card.mjs): would the payer's mandate let it commit
// `amount` to `payee` at this step? {verdict allowed | refused, rule, ...} or null when the payer has no mandate.
// `proposer`: who proposes the terms (the payer, or the payee); `deal`: the offer under review (its own terms);
// `category`: the deal's category (a new deal's, when given). The offer's life is taken as the longest the mandate
// allows, so the check refuses only what the mandate refuses.
export async function checkStep(pilot, payer, {payee, amount, proposer, deal = null, category = null, deliverBy = null}) {
  const book = pilot.mandates, cur = book?.current(payer.id);
  if (!cur) return null;
  syncBook(pilot);
  const m = book.mandateOf(cur.mandate_id), ttl = m.body.scope.max_offer_ttl_seconds * 1000, now = pilot.now();
  let offer;
  if (deal) {
    const v = pilot.current(deal);
    offer = offerOf(pilot, v.terms, v.terms_hash, v.terms.mandate?.mandate_id ?? cur.mandate_id);
    if (Date.parse(offer.offer_expires_at) <= now) offer.offer_expires_at = iso(now + 1000);
    const bd = book.deals.get(deal.id);
    if (v.by === payer.id && bd?.state === 'offered' && bd.ref === v.terms_hash) {
      const r = await book.checkAccept(deal.id, {by: payee.id, min_cover: 0});
      return r.refusal ? {verdict: 'refused', code: r.refusal.code, rule: r.refusal.rule, message: r.refusal.message, extra: r.refusal.extra, checks: r.checks}
        : {verdict: 'allowed', checks: r.checks};
    }
  } else {
    const expires = iso(now + ttl), due = deliverBy !== null ? iso(Math.max(deliverBy, now + ttl)) : expires;
    offer = {deal_id: `vd_${crypto.randomBytes(8).toString('hex')}`, mandate_id: cur.mandate_id, payer: payer.id, payee: payee.id, payee_pubkey: payee.pubkey ?? '02'.padEnd(66, '0'),
      proposer, price: amount, category, offer_expires_at: expires, deliver_by: due};
  }
  try { return await book.check(offer); }
  catch (e) { if (e instanceof PilotError) return {verdict: 'refused', code: e.code, rule: e.extra?.rule ?? null, message: e.message, extra: e.extra ?? {}, checks: []}; throw e; }
}

// GET /info `mandates`: the protocol, what each key signs (the statements' source text, as `statements` gives the
// deal's), the bounds and defaults, the rules a refusal names.
export function mandatesInfo(pilot, sources) {
  return {protocol: MANDATE_PROTOCOL, record_pubkey: pilot.mandates.serverKey.pubkey, statements: sources(mandateStatements), limits: MANDATE_LIMITS, defaults: MANDATE_DEFAULTS,
    rules: MANDATE_RULES, routes: {record: 'POST /pilot/v1/mandates', read: 'GET /pilot/v1/mandates/{id}', revoke: 'POST /pilot/v1/mandates/{id}/revoke',
      call: 'POST /pilot/v1/mandates/{id}/calls', note_template: 'GET /pilot/v1/mandates/{id}/calls/{call_id}/note-template', honor: 'POST /pilot/v1/mandates/{id}/calls/{call_id}/honor'},
    deal_terms: 'A deal an agent with a recorded mandate pays names it in its terms: terms.mandate {mandate_id, category} (category null or lowercase letters, digits, _ and -). Terms without it hash as before.',
    what_this_means: OFFLINE_MEANS};
}
