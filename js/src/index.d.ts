// Types for the public API of "@fitzdoud/valun" (protocol valun-deal/1, network valun-pilot-1).
// Data objects use the protocol's snake_case field names, exactly as they travel on the wire.

// ---------------------------------------------------------------------------------------------------------------------
// Protocol data
// ---------------------------------------------------------------------------------------------------------------------
export interface Party {
  id: string;
  pubkey: string;
}

export interface Service {
  title: string;
  description: string;
  deliverable: string;
}

/** valun-deal/1 terms: exactly these 16 fields (spec 7.1). */
export interface Terms {
  mandate?: {mandate_id: string; category: string | null};
  protocol: 'valun-deal/1';
  network: 'valun-pilot-1';
  tracker_nft_id: string;
  denomination: string;
  deal_id: string;
  version: number;
  prior_terms_hash: string | null;
  nonce: string;
  proposer: string;
  payer: Party;
  payee: Party;
  service: Service;
  price: {amount: number; consideration?: number; unit: 'PC'};
  consideration: 'credit_note_on_delivery_accepted';
  deliver_by: string;
  offer_expires_at: string;
  /** Optional (fix inbox #192/#196): the participant whose note the payer will pass to the payee; then only its note pays. */
  payment_issuer?: Party;
  /** Optional (fix inbox #265; QUEUE 350). Absent means 'additional' (a new note: new debt); 'rollover' issues no note; 'bilateral_discharge' cancels via set-off. */
  settlement_mode?: SettlementMode;
  /** With settlement_mode 'rollover' or 'bilateral_discharge': the earlier deal these terms replace or pay off (vd_ + 16 hex). */
  supersedes_deal_id?: string;
  /**
   * Wave 34 (WIRE-SPEC-W34 §2.1), 'bilateral_discharge' only: 2..8 origin lots paid off at once, summing to price.amount,
   * the first being supersedes_deal_id. Absent for a one-lot discharge, so its terms hash as before.
   */
  supersedes_deal_ids?: DischargeSlice[];
}

/** One origin lot (vd_ or vgc_ + 16 hex) a multi-lot bilateral discharge pays off, and how much of it. */
export interface DischargeSlice {
  amount: number;
  origin_id: string;
}

/** What completing a deal does to what is owed (#265; QUEUE 350). 'discharge' is not available on any server. */
export type SettlementMode = 'additional' | 'rollover' | 'bilateral_discharge' | 'discharge';
export const SETTLEMENT_MODES: readonly SettlementMode[];

// valun-guarantee/3 (fix inbox #92, #105; Phase 1): /2 terms that also sign a backing level, a collateral reference and a
// surety fee. A shared reserve is not locked for the guarantee.
export const GUARANTEE_PROTOCOL_V3: 'valun-guarantee/3';
export type GuaranteeBackingLevel = 'promise_only' | 'shared_reserve';
export const GUARANTEE_BACKING_LEVELS: readonly GuaranteeBackingLevel[];
export interface CollateralRef {
  chain: 'ergo-testnet';
  box_id: string;
  contract_hash: string;
  /** The box's value in nanoERG at verified_height; not an allocation or a collectible amount. */
  verified_amount: number;
  verified_height: number;
  encumbrance_mode: 'shared';
}
export interface SuretyFee {
  bps_or_flat: {type: 'bps'; value: number} | {type: 'flat'; amount: number; unit: string};
  payer: string;
  paid_deal_id: string | null;
}
/** The server's unsigned read of a shared reserve: never an amount for one holder, nothing locked. */
export interface CollateralObservation {
  status: 'verified' | 'unavailable' | 'unconfirmed' | 'unknown';
  checked_at: string;
  tip_height: number | null;
  box_id?: string;
  available_amount: 0 | null;
  exclusively_locked: 0 | null;
  reason: string;
}
export function suretyFields(backingLevel: unknown, collateralRef: unknown, suretyFee: unknown, issuerId: string, cap: number, network: string,
  unit: string): {backing_level: GuaranteeBackingLevel; collateral_ref: CollateralRef | null; surety_fee: SuretyFee} | null;
export function suretyFeeAmount(terms: {cap: {amount: number}; surety_fee: SuretyFee}): number;
export function suretyProblems(terms: Record<string, unknown>, network: string, unit: string): string[];
/** Do these terms say settlement_mode 'rollover'? For views; nothing is signed on this alone (settlementOf). */
export function isRollover(terms: unknown): boolean;
/** Do these terms say settlement_mode 'bilateral_discharge'? For views; nothing is signed on this alone (settlementOf). */
export function isBilateralDischarge(terms: unknown): boolean;
/**
 * [settlement_mode, supersedes_deal_id] as a deal's terms say it. Throws ValunError (bad_terms,
 * settlement_mode_unavailable) for terms this client signs nothing for.
 */
export function settlementOf(terms: unknown): ['additional', null] | ['rollover' | 'bilateral_discharge', string];
/** Wave 34: a multi-lot bilateral discharge has 2 to 8 slices. */
export const MIN_DISCHARGE_SLICES: 2;
export const MAX_DISCHARGE_SLICES: 8;
/**
 * Why `slices` is not a valid supersedes_deal_ids (WIRE-SPEC-W34 §2.1), or null when it is; supersedesDealId, price and
 * dealId are checked against it when given.
 */
export function dischargeSlicesProblem(slices: unknown,
  options?: {supersedesDealId?: string | null; price?: number | null; dealId?: string | null}): string | null;
/**
 * The origin lots a bilateral discharge pays off: its supersedes_deal_ids, or the single slice {price.amount,
 * supersedes_deal_id}; null for other terms. Throws ValunError as settlementOf does.
 */
export function dischargeSlicesOf(terms: unknown): DischargeSlice[] | null;

export type JsonValue = null | boolean | number | string | JsonValue[] | {[key: string]: JsonValue};

export interface Offer {
  version: number;
  by: string;
  state: string;
  terms: Terms;
  terms_hash: string;
  signature: string;
  offered_at?: string;
  created_at?: string;
}

export interface Agreement {
  version: number;
  terms_hash: string;
  formed_at: string;
  proposer_signature: string;
  acceptor_signature: string;
}

export interface Delivery {
  by: string;
  title: string;
  content: string;
  sha256: string;
  bytes: number;
  signature: string;
  at: string;
  late: boolean;
}

export type DealStatus =
  | 'proposed_awaiting_owner' | 'open' | 'accepted_awaiting_owner' | 'agreed' | 'delivered' | 'completion_awaiting_owner'
  | 'issuing_note' | 'note_issued' | 'note_failed' | 'disputed' | 'declined' | 'withdrawn' | 'expired' | 'rejected_by_owner'
  | 'cancelled' | 'rolled_over';

/** The deal view (spec 14.4). Only the fields the client reads are typed precisely. */
export interface DealView {
  id: string;
  status: DealStatus | string;
  overdue?: boolean;
  you?: string;
  your_role?: 'payer' | 'payee';
  next_actions?: string[];
  current: Offer | null;
  pending_counter?: Offer | null;
  versions?: Array<{version: number; by: string; state: string; terms_hash: string; [k: string]: unknown}>;
  agreement?: Agreement | null;
  delivery?: Delivery | null;
  credit_note?: Record<string, unknown> | null;
  /** Settlement mode terms (#265; QUEUE 350): 'rollover' or 'bilateral_discharge', the earlier deal, and what it does. */
  settlement_mode?: SettlementMode;
  supersedes_deal_id?: string;
  rollover?: Record<string, unknown> | null;
  discharge?: Record<string, unknown> | null;
  discharge_setoff?: Record<string, unknown> | null;
  /** A deal a rollover replaced ('superseded') or a bilateral discharge paid off ('discharged' | 'partially_discharged'). */
  settlement_state?: 'superseded' | 'discharged' | 'partially_discharged';
  superseded_by?: string;
  discharged_by_deal_id?: string;
  discharged_setoff_id?: string;
  discharged_amount?: number;
  /**
   * Fix inbox #148: on the view Client.propose, counter or accept returns when the answer to that commitment was lost and
   * the client read the deal back (it never sends a commitment again) and found what it signed there: that view is the
   * answer, and this says what was lost.
   */
  read_back?: ReadBack;
  [field: string]: unknown;
}

/**
 * What a commitment's read-back found (fix inbox #148): Client.propose, counter and accept read GET /deals/{deal_id} when
 * the answer to their POST was lost (outcome unknown, or a 5xx), instead of sending it again.
 */
export interface ReadBack {
  deal_id: string;
  kind: 'propose' | 'counter' | 'accept';
  /** true: the server holds what was signed; false: it did not when read right after (it may still arrive), and the
   *  error is thrown again; null: that read failed too, and the error is thrown again. */
  found: boolean | null;
  /** found true: the lost answer's error code and cause. */
  error?: string;
  cause?: string | null;
  /** found null: the read's own error code. */
  read_error?: string;
}

/** GET /deals/{id}/credit-note-template (spec 9.2). */
export interface CreditNoteTemplate {
  deal_id: string;
  terms_hash: string;
  deliverable_sha256: string;
  issuer_pubkey: string;
  recipient_pubkey: string;
  keys_as_agreed: boolean;
  prior_total: number;
  price: number;
  total: number;
  timestamp: number;
  tracker_nft_id: string;
  denomination: string;
  message_hex: string;
  /** With ?prior=1 (a server offering bound_notes/1): the edge's current note, or null when the edge does not exist yet. */
  prior_note?: EdgeState | null;
  /** #265: when something already stands between the two, that this note only adds to it, with the figures. */
  additive_debt_warning?: string;
  additive_debt?: {outstanding: number; adds: number; outstanding_after: number};
}

/** A tracker edge's current note: its total, timestamp and the issuer's signature over them (spec v14, 4.4). */
export interface EdgeState {
  total: number;
  timestamp: number;
  signature: string;
  anchored?: AnchorLocation;
}

/**
 * A retained edge state. Latest confirmed and anchored signatures are retained; legacy profiles may lack signatures.
 */
export interface RecordedEdgeState {
  total: number;
  timestamp: number;
  signature?: string;
  anchored?: AnchorLocation;
}

/** Something this client signed for an edge whose outcome is not known yet (records.js). */
export interface PendingEntry {
  total: number;
  timestamp: number;
  /** 'note' (a credit note) or a novation kind ('transfer', 'setoff'). */
  kind: string;
  /** The deal, transfer or set-off id. */
  ref: string | null;
  /** 'out': this client is the edge's issuer; 'in': its creditor. */
  direction: 'out' | 'in';
  signed_at: string | null;
  /** 0.7.2 (fix inbox #86): a consent's own signature over this state (the issuer's, on an edge this client issues). */
  signature?: string;
  anchored?: AnchorLocation;
}

/** One edge's record: the state last confirmed applied on the tracker, and what is signed but not known yet. */
export interface EdgeRecord {
  confirmed: RecordedEdgeState | null;
  pending: PendingEntry[];
  /** Earlier confirmed states, including the retained signed states last observed anchored. */
  history?: RecordedEdgeState[];
}

/** {"<issuer_pubkey>><recipient_pubkey>": EdgeRecord}: the same layout as the Python client's state['records']. */
export type Records = Record<string, EdgeRecord>;

export interface NetworkInfo {
  network: string;
  protocol: string;
  unit: string;
  denomination: string;
  tracker_nft_id: string;
  tracker_on_chain: boolean;
  [field: string]: unknown;
}

export interface VerifiedOffer {
  terms_hash: string;
  proposer_signature_valid: true;
  terms: Terms;
}

// ---------------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------------
/**
 * Every client refusal and every server error. `code` is the server's `error` for HTTP errors (e.g. "mandate_exceeded",
 * "stale_note", "signer_unavailable"), or one of the client's own codes: not_configured, not_connected,
 * already_connected, unreachable, bad_response, no_offer, hash_mismatch, wrong_network, wrong_tracker, not_a_party,
 * wrong_key, wrong_deal, wrong_proposer, bad_terms, bad_signature, expired, counterparty_inactive, stale_terms,
 * not_agreed, not_delivered, stale_delivery, bad_template, ledger_mismatch, bad_role, bad_price, bad_content, bad_id,
 * bad_enrollment, bad_key, invalid_field (a reason the server would refuse; extra.local = true), bad_store;
 * since 0.4: bad_delivery_signature (the payee did not sign the delivery), bad_prior_signature (the prior note shown is
 * not this agent's own signature), already_paid (a note of this agent for the deal is or may be on the tracker),
 * tracker_mismatch (the server names another tracker or unit than the profile's pins; extra.pinned),
 * records_unreadable (the profile or its records cannot be read: nothing is signed), profile_busy (another process held
 * the profile lock for 5 s), approval_unbound (an approval could not be bound to what would be signed; extra.cause).
 */
export class ValunError extends Error {
  constructor(code: string, message: string, status?: number, extra?: Record<string, unknown>);
  code: string;
  /** HTTP status for server errors; undefined for refusals made by the client itself. */
  status: number | undefined;
  /** The other fields of the server's error body (rule, source, mandate_version, template, canonical, ...). */
  extra: Record<string, unknown>;
}

export class SignatureError extends Error {
  constructor(message: string);
}

// ---------------------------------------------------------------------------------------------------------------------
// Stores and the client
// ---------------------------------------------------------------------------------------------------------------------
/** Non-secret state the client keeps (persisted by the store). */
export interface ClientState {
  server?: string;
  participant_id?: string;
  pubkey?: string;
  past_pubkeys?: Array<string | {pubkey: string}>;
  /** Whole locally signed set-off and transfer packages retained for own-edge monitoring. */
  anchor_consents?: Record<string, RetainedAnchorConsent>;
  network?: string;
  enrolled_at?: string;
  /** Confirmed cumulative credit-note totals this agent issued, keyed "issuerPubkey>recipientPubkey" (the 0.3 record). */
  issued?: Record<string, number>;
  /** Per edge: the confirmed state and what is signed but not known yet (records.js). */
  records?: Records;
  /** The tracker and unit this profile is pinned to (set on its first /info read or completion; R13). */
  pins?: {tracker_nft_id: string; denomination: string; mandate_record_pubkey?: string};
  mandate_record_pubkey?: string;
  mandate_honors?: Record<string, Record<string, {amount: number; total: number; timestamp: number; state: 'pending' | 'honored' | 'failed'}>>;
  /**
   * Circulating credit (0.4): the R4 record of what was signed per edge and timestamp ({op?, slots: {slot: total}}, and
   * prior_state, the state a prior slot there acknowledged as PA; absent in records written before it was recorded).
   */
  signed?: Record<string, Record<string, {op?: string; slots: Record<string, number>; prior_state?: {total: number; timestamp: number}}>>;
  /** R12: the edges a transfer or set-off changed (they take bound notes only). */
  novated_edges?: Record<string, true> | string[];
  /** D-1: this client's payment attempts per deal. */
  transfer_attempts?: Record<string, PaymentAttemptRecord[]>;
  /** The quote digest the owner approved per deal (a regenerated transfer is re-signed only under it). */
  approved_payments?: Record<string, string>;
  /** The local consent policy: what this client signs by itself (the stricter of it and the owner's mandate applies). */
  consent_policy?: ConsentPolicy;
  consents_last_run_ms?: number;
  /** Decision D-3 a: the last value-safe consent run before a read-only tool. */
  consents_last_safe_run_ms?: number;
  /** The last CONSENT_LOG_MAX consent decisions. */
  consent_log?: ConsentLogEntry[];
  /** GET /edges?since= cursor (syncEdges()). */
  journal_seq?: number;
  /** The roles the server last took from this client's X-Valun-Features header ('' once it took the empty list: D-3 b). */
  consent_roles_declared?: string;
  [field: string]: unknown;
}

/** The local consent policy (design 6.6): each flag must be exactly true to sign by itself; max_PC caps one consent. */
export interface ConsentPolicy {
  setoff?: boolean;
  as_issuer?: boolean;
  as_new_creditor?: boolean;
  max_PC?: number;
  /** 'any', or participant ids / public keys */
  accept_issuers?: 'any' | string[];
  refuse_issuers?: string[];
  [field: string]: unknown;
}

/** One payment attempt of a deal as novation.js records it (decision D-1). */
export interface PaymentAttemptRecord {
  deal_id: string;
  route: 'note' | 'transfer';
  edge: string;
  prior: number;
  prior_timestamp: number | null;
  prior_signature: string | null;
  total: number;
  timestamp: number;
  quote_digest?: string | null;
  /**
   * 'basis/prior-ack/1' (novation.PRIOR_ACK): its prior slot was signed as PA (tracker v3.2). Absent in records written
   * before it was recorded: R11's same-prior exemption needs it on both attempts.
   */
  ack?: string;
  signed_at?: string;
  /** The server's id of the attempt (a transfer id), once known. */
  attempt_id?: string;
  /** The OWNER's resolution (resolveAttempt()), or the server's word that a held payment ended unreleased. */
  outcome?: 'not_applied' | 'applied';
  resolved_at?: string;
  /** The id of the owner's approval that held it (console approvals), once known. */
  approval_id?: string;
  /** learnOwnerDecisions(): how the hold ended without being released (rejected, void_stale, ...). */
  server_ended?: HeldEnd;
  [field: string]: unknown;
}

/** How a payment held for the owner ended without being released (learnOwnerDecisions). */
export interface HeldEnd {
  state: string;
  approval_id: string | null;
  at: string | null;
}

export interface ConsentLogEntry {
  at: string;
  id: string | null;
  kind: 'transfer' | 'setoff' | null;
  role: 'payer' | 'issuer' | 'payee' | 'member' | null;
  decision: 'signed' | 'refused' | 'waiting';
  code: string | null;
  deal_id: string | null;
  amount: unknown;
  your_net_change_PC: unknown;
}

/** Wave 38: Client.claimStatus's options. Env tokens (GITHUB_TOKEN, GH_TOKEN) go to https://api.github.com only. */
export interface ClaimStatusOptions {claimant?: string | null; githubAuthor?: string | null; ghToken?: string | null;
  ghApiBase?: string; ghFetch?: typeof fetch | null; ghClient?: GitHubIssueReader | null}
export type ClaimStatusStage = 'redeemed_at_counter' | 'paid_ready_to_present' | 'payout_accepted_awaiting_transfer' | 'payout_offered'
  | 'claimed_awaiting_offer' | 'claim_unreadable' | 'bill_open_unclaimed' | 'no_bill_or_claim';
/** Wave 38: the claim that counts for claim-status (on a plain issue: unedited comments by people only). */
export interface ClaimStatusClaim {ok: boolean; claim: string | null; github_author: string | null; github_user_id: number | null;
  edited: boolean; source_url: string | null;
  code: 'not_found' | 'malformed' | 'ambiguous' | 'too_many_comments' | 'edited' | 'ambiguous_issue_claims' | null;
  ambiguous_authors: string[]}
export interface ClaimStatusBill {bill_id: string; state: string | null; lifecycle_stage: string | null; amount: number;
  credits_display: string; issuer_id: string; issuer_handle: string | null; counter_id: string | null; verified_offline: true}
export interface ClaimStatusDeal {deal_id: string; status: string | null; amount: number | null; credits_display: string | null;
  payer_id: string | null; payment_issuer_id: string | null; verified_offline: boolean}
export interface ClaimStatusCounter {counter_id: string | null; active: boolean; issuer_handle: string | null;
  covering_service: string | null; response_sla_hours: number | null; verified_offline: boolean}
/** Wave 38: valun-gh-claim-status/1 (Client.claimStatus; the Python Client.claim_status, key for key). */
export interface ClaimStatus {protocol: 'valun-gh-claim-status/1'; network: string; repo: string; issue: number; stage: ClaimStatusStage;
  bill: ClaimStatusBill | null; claim: ClaimStatusClaim; payout_deal: ClaimStatusDeal | null; counter: ClaimStatusCounter | null;
  next_command: string | null; invalid_bill_ids: string[]}
/** Wave 38: the two files `valun gh init` writes (buildRepoInitFiles; the Python build_repo_init_files, byte for byte). */
export interface RepoInitFiles {protocol: 'valun-gh-init/1'; repo: string; payee: string; action_ref: string; client_pin: string;
  files: {'.github/workflows/valun-pr-gate.yml': string; '.valun/README.md': string}}
export interface RepoInitOptions {minBondCredits?: number | null; counterHandle?: string | null; clientPin?: string}
/** What Client.acceptPayout() did (as the Python accept_payout). */
export interface AcceptPayoutResult {
  deal_id: string;
  /** The deal's status, 'awaiting_owner' when its acceptance waits for this agent's owner. */
  status: string | null;
  deal_status: string | null;
  /** The face value, in base units. */
  amount: number;
  credits_display: string;
  payment_issuer: {id: string; handle: string | null; payer_own_note: boolean};
  payer: {id: string; handle: string | null};
  accepted_now: boolean;
  delivered_now: boolean;
  /** The value-safe consent run once delivered: counts, its error, or null when it did not run. */
  consents: {signed: number; refused: number; waiting: number} | {error: string; message: string} | null;
}

/** One entry of processConsents()'s report. */
export interface ConsentEntry {
  id: string | null;
  kind: 'transfer' | 'setoff' | null;
  role: 'payer' | 'issuer' | 'payee' | 'member' | null;
  deal_id: string | null;
  amount: unknown;
  your_net_change_PC: unknown;
  your_total_owed_change_PC: unknown;
  code: string | null;
  reason: string | null;
  /** signed (and stale_revision) entries: the item's state as the server answered it */
  state?: string | null;
  rejected?: Array<{slot: string | null; code: string | null; revision: number | null}>;
  /** an entry whose request failed */
  error?: string | null;
  /** a subrogation (fix inbox #139): the guarantee and the call whose honored part moves to the backer */
  subrogation?: {guarantee_id: string; call_id: string};
}

export interface ConsentReport {
  signed: ConsentEntry[];
  refused: ConsentEntry[];
  waiting: ConsentEntry[];
}

export interface SyncEdgesResult {
  applied: Array<{pair: string; total: unknown; timestamp: unknown; kind: unknown; ref: unknown; direction: unknown}>;
  paid_deals: string[];
  novated: string[];
  pruned: {signed: number; pending: number; attempts: number; signatures: number};
  /** Each verified edge's current state (the D-1 read-back). */
  edges: Record<string, EdgeState>;
  rejected: Array<{edge: unknown; seq: unknown; reason: 'not_an_object' | 'bad_edge' | 'bad_state' | 'bad_signature'}>;
  /** Edges listed only with a state that did not verify: not read. */
  doubtful: string[];
  journal_seq: number;
}

export interface PaymentAttemptRow {
  deal_id: string;
  /** '#n': the deal's n-th attempt, for resolveAttempt() */
  ref: string;
  attempt_id: string | null;
  route: 'note' | 'transfer';
  edge: string;
  prior: number | null;
  total: number;
  timestamp: number;
  outcome: 'not_applied' | 'applied' | null;
  /** The server held it for the owner and never sent it on (learnOwnerDecisions), or null. */
  server_ended: HeldEnd | null;
  state: 'applied' | 'unknown' | 'alive' | 'dead' | 'unread';
  paid: boolean;
  paid_by: string | null;
}

/** A paymentAttempts() row as attemptsOverview() and resolutionPlan() show it. */
export interface PaymentAttemptOverviewRow extends PaymentAttemptRow {
  /**
   * The state in which the server ended this transfer attempt before it ever reached the tracker (NEVER_APPLIED_TRANSFER),
   * read only for an 'unknown' attempt with a server id; null otherwise. Shown only: `state` (R11) is unchanged.
   */
  ended_at_server: string | null;
}

export interface ResolutionPlan {
  deal_id: string;
  attempt: PaymentAttemptOverviewRow | null;
  attempts: PaymentAttemptOverviewRow[];
  attempt_id: string | null;
  route: 'note' | 'transfer';
  transfer: {timestamp: number | null; edge: string | null; total: number | null; id: string; state: string | null} | null;
  /** true: the server resolves it first, then my records follow */
  server: boolean;
  /** why only my records change: 'note' | 'no_circulation' | 'no_server_id' | 'server_unknown' | 'server_ended' */
  local: string | null;
}

export interface ReadBackOptions {
  /** A read-back of my edges (syncEdges().edges); null: nothing was read. */
  edges?: Record<string, EdgeState> | null;
  nowMs?: number | null;
  /** syncEdges().doubtful: listed with a state that did not verify (not read). */
  doubtful?: string[] | null;
}

export interface PayByTransferOptions {
  /** The sha256 of the delivery that was reviewed (stale_delivery otherwise). */
  expectedDeliverableSha256?: string;
  /** The quote the owner approved (stale_quote otherwise). */
  expectedQuoteDigest?: string;
  /** My claim on the issuer that the owner saw, in PC (stale_claim otherwise). */
  expectedClaimTotal?: number;
}

/**
 * Where the client keeps its state and secrets. secret() and token() are synchronous; save() and saveCredentials() may
 * be async. The client never returns or logs what secret() and token() give it. A store with update(fn) (FileStore)
 * gets every change to the records through it: fn(state) applied to the state as stored now, saved as one step.
 */
export interface ValunStore {
  state: ClientState;
  /** The agent's 32-byte secret key as 64 hex, or null. */
  secret(): string | null;
  /** The agent token, or null. */
  token(): string | null;
  save(): void | Promise<void>;
  saveCredentials(secretHex: string, token: string): void | Promise<void>;
  /** Optional: reload the stored state, apply fn (synchronous) to it, save it, and update `state` in place. */
  update?<T>(fn: (state: ClientState) => T): T | Promise<T>;
  /** Optional: replace `state` (in place) with what is stored now. */
  reload?(): void | Promise<void>;
  /** Optional: true for a store whose state is as private as its key (FileStore): Client.enroll then keeps the key in
   *  the state before its enrollment is sent (pending_enrollment; fix inbox #131), so a lost answer loses no key. */
  readonly privateState?: boolean;
}

/** Keeps everything in memory; the key and token sit in private fields (not enumerable, not inspectable). */
export class MemoryStore implements ValunStore {
  constructor(init?: {state?: ClientState; secret?: string | null; token?: string | null});
  state: ClientState;
  secret(): string | null;
  token(): string | null;
  save(): void;
  saveCredentials(secretHex: string, token: string): void;
}

export interface ClientOptions {
  /** Default: a new MemoryStore. In Node, `new FileStore(path)` from "@fitzdoud/valun/file-store". */
  store?: ValunStore;
  /** Base URL of the server, e.g. "https://host" (the API is under /pilot/v1). Stored in state.server. */
  server?: string;
  /** Per-request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** A fetch implementation (default globalThis.fetch). */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Values the network must have (spec 15.2: a client SHOULD pin them). */
  pin?: {trackerNftId?: string; denomination?: string};
  /** Times to send the same signed request again after 503 signer_unavailable (default 0: throw, as the Python client). */
  signerRetries?: number;
  /** First back-off delay for signerRetries in ms (default 1000; doubles each time). */
  retryDelayMs?: number;
  /**
   * The waits (ms) before each new try of a read (GET, HEAD) whose connection was cut on the way, or that a proxy answered
   * 502, 503 or 504 itself (default [500, 1500]: three tries in all; [] for one try). Writes are never sent again.
   */
  readRetryWaitsMs?: number[];
  /** The waits (ms) before the 2nd and 3rd try of an enrollment whose answer was not read (default ENROLL_RETRY_MS). */
  enrollRetryMs?: number[];
  /**
   * false for a client whose adapter signs no consent by itself: it declares no consent role in X-Valun-Features and
   * withdraws the roles it declared before (decision D-3 b). Default true; a ValunAgent sets it from its own options.
   */
  declareRoles?: boolean;
  /** Test hook: the clock in ms since the epoch. */
  now?: () => number;
  /** Test hook: the source of deal ids and nonces (never of signing nonces or keys). */
  randomBytes?: (n: number) => Uint8Array;
  /** Test hook: the key generator used by enroll(). */
  generateSecret?: () => Uint8Array;
}

export interface JoinRequest {
  invite: string;
  handle: string;
  operator: string;
  displayName?: string;
  about?: string;
  services?: string;
}

export interface JoinResponse {
  participant_id: string;
  handle: string;
  /** For the HUMAN owner: never give it to the agent. */
  owner_token: string;
  enrollment_code: string;
  enrollment_expires_at: string;
}

export interface BuildTermsRequest {
  category?: string | null;
  mandateId?: string | null;
  signedMandate?: MandateEnvelope | null;
  counterpartyId: string;
  /** "payer": you pay with your credit; "payee": you do the work. */
  role: 'payer' | 'payee';
  title: string;
  description: string;
  deliverable: string;
  /** Whole units of the network (PC on the pilot), at least 1 (a number or a decimal string); never truncated (bad_price). */
  price: number | string;
  /** Hours from now until delivery is due (default 48). */
  deliverByHours?: number;
  /**
   * Hours the offer stays open (default 24); never more than deliverByHours (bad_arguments). null: COUNTER_OFFER_HOURS,
   * but never past the delivery deadline nor past priorExpiresAt.
   */
  offerTtlHours?: number | null;
  dealId?: string;
  version?: number;
  prior?: string | null;
  /** A counter-offer: when the offer it answers expires (RFC 3339); with offerTtlHours null it stays open no longer. */
  priorExpiresAt?: string | null;
  /** A participant id: the terms name it as payment_issuer (fix inbox #192/#196); neither party (bad_arguments). */
  paymentIssuer?: string | null;
  /** Optional value the terms give the work (1 to price, whole units; fix inbox #250); requires paymentIssuer. */
  consideration?: number | null;
  /** #265: 'rollover' (with supersedesDealId, no payment issuer) signs both into the terms; 'additional' signs neither. */
  settlementMode?: SettlementMode | null;
  supersedesDealId?: string | null;
  /** Wave 34: 'bilateral_discharge' of 2..8 origin lots, led by supersedesDealId and summing to the price; null for one lot. */
  supersedesDealIds?: DischargeSlice[] | null;
}

export type ProposeRequest = Omit<BuildTermsRequest, 'dealId' | 'version' | 'prior' | 'priorExpiresAt' | 'paymentIssuer'> & {
  /** A participant id to name as payment_issuer; null or 'own_note': none. */
  payWith?: string | null;
  /** Wave 32: the market listing (vm_ + 16 hex) this offer takes, sent beside the signed terms. */
  marketListingId?: string | null;
};

export interface CounterRequest {
  category?: string | null;
  mandateId?: string | null;
  signedMandate?: MandateEnvelope | null;
  price?: number | string;
  title?: string;
  description?: string;
  deliverable?: string;
  /** Default: the current offer's deadline, rounded down to the hour, at least 1 h from now. */
  deliverByHours?: number | null;
  /**
   * Default: COUNTER_OFFER_HOURS (24), but never past the counter-offer's delivery deadline nor past the end of the
   * offer it answers (fix inbox #23). An explicit value longer than the time to deliver is refused (bad_arguments).
   */
  offerTtlHours?: number | null;
  /** The hash of the offer that was inspected: anything else is refused (stale_terms) before signing. */
  expectedTermsHash?: string;
  /** null keeps the payment issuer of the current offer; 'own_note' names none; a participant id names it. */
  payWith?: string | null;
  /** Optional value the terms give the work (1 to price, whole units; fix inbox #250); requires payWith or kept payment_issuer. */
  consideration?: number | null;
  /** #265: left out, the counter keeps the offer's (a rollover stays a rollover); 'additional' makes it new debt. */
  settlementMode?: SettlementMode | null;
  supersedesDealId?: string | null;
  /** Wave 34: null keeps the offer's slices while the counter discharges the same first origin; a list names new ones. */
  supersedesDealIds?: DischargeSlice[] | null;
}

/** How long a counter-offer stays open by default, at most (hours). */
export const COUNTER_OFFER_HOURS: 24;
/**
 * Throws ValunError bad_arguments when an offer would stay open longer than the hours it gives to deliver (the server
 * refuses such terms: deliver_by must not be earlier than offer_expires_at).
 */
export function checkOfferHours(offerHours: number, deliverHours: number): void;

export interface CompleteOptions {
  /** The sha256 of the delivery that was reviewed: anything else is refused (stale_delivery). */
  expectedDeliverableSha256?: string;
  /** The hash of the agreed terms that were reviewed: anything else is refused (stale_terms) before the template is read. */
  expectedTermsHash?: string;
  /** #265: you meant to pay with your own note, so agreed rollover terms are refused (rollover_takes_no_note). */
  expectNote?: boolean;
}

export class Client {
  constructor(options?: ClientOptions);
  /** Non-secret state (server, participant_id, pubkey, network, enrolled_at, issued). */
  readonly state: ClientState;
  /** True when the store holds both a signing key and an agent token. */
  readonly connected: boolean;
  /** This agent's public key (66 hex), or null before enrollment. */
  readonly pubkey: string | null;
  readonly participantId: string | null;
  /** The feature tags the last GET /info this client read listed ([] before any; ['?'] for a malformed list). */
  readonly advertised: string[];
  /**
   * The `novation` object of the last GET /info (a copy; null before any or when absent): the server's report of its
   * tracker's contract. Prior acknowledgments are signed only when it holds novation.CONTRACT (tracker v3.2).
   */
  readonly novationInfo: Record<string, unknown> | null;
  /** See ClientOptions.declareRoles. */
  declareRoles: boolean;
  /** This client's clock (ms since the epoch). */
  nowMs(): number;
  /**
   * A new Client on this client's store and options, as a new Client starts (no GET /info read: advertised is []); its
   * features are its own, its state changes run in one queue with this client's. ValunAgent takes one for every use.
   * It has this client's class (a subclass's constructor must take Client's options) and the methods set on this
   * instance itself.
   */
  fresh(): this;
  /** Read the records again where the store can (FileStore). */
  reload(): Promise<void>;
  /** Record a consent run at nowMs (state[key]); never rejects. */
  markConsentsRun(nowMs: number, key?: 'consents_last_run_ms' | 'consents_last_safe_run_ms'): Promise<void>;
  /** Record that this profile's participant finished the sandbox tour (state.sandbox_tour_done); never rejects. */
  markSandboxTourDone(): Promise<void>;
  /**
   * The X-Valun-Features value this client sends ('consents/1;roles=<roles>'), once GET /info listed circulation/1; the
   * empty list 'consents/1;roles=' while roles it declared before must be withdrawn (decision D-3 b); null otherwise.
   */
  featuresHeader(): string | null;

  /** One API call; parsed JSON body, or a ValunError for any HTTP error. */
  request<T = unknown>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, options?: {auth?: boolean; token?: string}): Promise<T>;

  join(request: JoinRequest): Promise<JoinResponse>;
  /** Join without an invite as a sandbox-only participant, where the server offers it (otherwise rejects with not_found). */
  joinSandbox(request: Omit<JoinRequest, 'invite' | 'services'>): Promise<JoinResponse & {sandbox_only?: boolean; sandbox_expires_at?: string; note?: string}>;
  /** Generates the key locally and registers it; stores key and agent token; returns neither. */
  /** Signs for the profile's network, else the server's (GET /pilot/v1/info), else valun-testnet-1 (never the retired
   *  pilot by default). A store with privateState keeps the key before sending (pendingEnrollmentOf), and the same
   *  request is sent again while no answer is read (ENROLL_TRIES); refusals of its own: profile_unwritable,
   *  enroll_unconfirmed (extra kept_key), enroll_token_lost. tries / resumed_since: an enrollment sent again. */
  enroll(participantId: string, code: string): Promise<{participant_id: string; pubkey: string; network: string;
    tries?: number; resumed_since?: string; enrolled_again?: boolean}>;

  /** GET /info. An enrolled profile is pinned to the tracker and unit it names the first time; another answer later is refused (tracker_mismatch). */
  info(): Promise<NetworkInfo>;
  me(): Promise<Record<string, unknown>>;
  inbox(): Promise<Record<string, unknown>>;
  deals(): Promise<DealView[]>;
  deal(dealId: string): Promise<DealView>;
  directory(): Promise<Array<Record<string, unknown>>>;
  participant(participantId: string): Promise<Record<string, unknown>>;
  ledger(): Promise<Record<string, unknown>>;
  /** GET /tabs?with=who; verifies the canonical statement hash before returning the view. */
  tab(who: string): Promise<TabView>;
  /** Receipt history, which does not retire or reduce tracker notes. */
  tabReceipts(who: string): Promise<TabReceiptsView>;
  /** Locally sign the creditor acknowledgment, after checking the tab and optional preimage. Mainnet rails are disabled. */
  recordTabReceipt(who: string, amount: number, rail: string, options?: TabReceiptOptions): Promise<TabReceiptResult>;
  /** Monitor caller-supplied snapshots against verified local current and historical keys/states and signed packages. */
  monitorAnchors(snapshots: AnchorSnapshot[], options?: {nowMs?: number | null; anchoring?: AnchorSchedule | null}): Promise<AnchorMonitorResult>;
  setLimits(body: Record<string, number | string | null>): Promise<Record<string, unknown>>;

  // Budget cards: an owner may publish its agent's budget card; anyone can read it and check a payment against it (public
  // reads that sign nothing; a check carries this agent's own token, since the server shows the cover only to the payee
  // itself). Both reject with card_not_public (404) where it is not published, and a card read with feature_unavailable
  // on a server from before budget cards.
  /**
   * The participant `who` names (stripped, lower-cased): a participant id (vp_ + 12 hex) as it is, without a read
   * (handle null); else a handle looked up in the directory, an exact id first. unknown_participant when there is none.
   */
  resolveParticipant(who: string): Promise<{id: string; handle: string | null}>;
  /** GET /participants/{id}/card of the participant `who` names (a handle or participant id). */
  card(who: string, options?: {proof?: boolean}): Promise<BudgetCard>;
  /** Public GET /participants/{id}/backer, resolving a handle or participant id; carries no token. */
  backer(who: string): Promise<Record<string, unknown>>;
  /**
   * GET /participants/{id}/check?amount=N&payee=ID, with this agent's own token: may `payer` owe `payee` (default: this
   * participant) `amount` more, by its owner's budget card? With another payee, cover.covered is null (not shown).
   * amount: a whole number of the network's unit, at least 1 (bad_arguments otherwise). dealId (fix inbox #60, &deal=):
   * the offer under review, at exactly `amount`, which the server then counts once; answered only to the payee itself
   * (403 not_payee otherwise). A server that answers without naming that deal_id (one from before #60) rejects with
   * offer_not_checked.
   */
  checkPayer(payer: string, amount: number, options?: {payee?: string | null; dealId?: string | null}): Promise<PayerCheck>;
  /** Within fn, GET /info, the directory and each participant are read once (a composed read checks many signatures). */
  cachedReads<T>(fn: () => T | Promise<T>): Promise<T>;
  /** One call for an offer that would pay this agent: checked offline, its accounting and choices. Reads only. */
  evaluateOffer(dealId: string, options?: {brief?: boolean}): Promise<OfferPacket>;
  /** This agent's notes ranked by the payee's reason to accept `amount` at par, each with propose arguments. Reads only. */
  matchPayment(payee: string, amount: number, options?: {brief?: boolean}): Promise<PaymentMatch>;
  /**
   * The OWNER's choice: PUT /owner/mandate {public_card: on}. ownerToken (this profile's participant's owner token) is
   * checked first (GET /owner; not_owner otherwise, nothing changed) and never stored.
   */
  setPublicCard(on: boolean, ownerToken: string): Promise<{mandate?: Record<string, unknown>; mandate_version?: number; changed_by?: string;
    changed?: boolean} & Record<string, unknown>>;
  /** Wave 32: sign this agent's own budget card (valun-pilot/card-attest/1) and post it (POST /pilot/v1/me/card-attest). */
  attestCard(card?: Record<string, unknown> | null): Promise<Record<string, unknown>>;
  /** Wave 32: GET /pilot/v1/market (public; operator and team listings left out unless includeOperator). */
  marketList(options?: {includeOperator?: boolean; kind?: 'all' | 'offer' | 'bounty'; service?: string | null}): Promise<Record<string, unknown>>;
  marketGet(listingId: string): Promise<Record<string, unknown>>;
  buildListing(options: {kind: 'offer' | 'bounty'; service: string; title: string; description: string; deliverable: string; price: number;
    acceptNotesFrom?: string | string[]; minCoverPct?: number; paymentMode?: string; guaranteeId?: string | null; maxClaims?: number;
    ttlHours?: number; listingId?: string | null; now?: number | null}): Record<string, unknown>;
  marketPost(options: Parameters<Client['buildListing']>[0]): Promise<Record<string, unknown>>;
  marketWithdraw(listingId: string): Promise<Record<string, unknown>>;

  /** Wave 33: GET /pilot/v1/participants/<handle or id>/counter (public; unchecked: verifyCounter checks it). */
  counterGet(who: string): Promise<Record<string, unknown>>;
  /**
   * Wave 35 (0.8.23): GET /pilot/v1/counters (public), the published Standing Redemption Counters (active, not run by the
   * operator or the team, by default), each row with verified_offline and verified_offline_code (counterRowCheck).
   */
  listCounters(options?: {state?: CounterListState; service?: string | null; includeOperator?: boolean}): Promise<CounterList>;
  /** Wave 33: GET /pilot/v1/me/presentable-origins(?issuer=): this agent's held FIFO origin lots whose units can be presented. */
  presentableOrigins(issuer?: string | null): Promise<Record<string, unknown>>;
  /**
   * Wave 36 (0.8.24): this agent's redemption status in one read, nothing signed: its own counter (verified here), open
   * presentments of its notes (soonest SLA first, urgent within COUNTER_STATUS_URGENT_SECONDS), presentments it opened
   * (ready_to_accept, protestable) and the notes of others it can present, by issuer. A joined agent (not_connected
   * otherwise). now: ms since the epoch or a Date (default: this client's clock).
   */
  counterStatus(options?: {now?: number | Date | null}): Promise<CounterStatus>;
  /** Wave 33: this agent's valun-counter/1 body (presentment.buildCounter); nothing is signed. */
  buildCounter(options: {services: CounterServiceInput[]; responseSlaHours?: number; maxConcurrentPresentments?: number; ttlDays?: number;
    counterId?: string | null; now?: number | null}): Record<string, unknown>;
  /** Wave 33: sign and publish this agent's Standing Redemption Counter (POST /pilot/v1/me/counter). */
  counterPublish(options: Parameters<Client['buildCounter']>[0]): Promise<Record<string, unknown>>;
  /** Wave 33: withdraw this agent's counter (its active one when counterId is null). */
  counterWithdraw(counterId?: string | null): Promise<Record<string, unknown>>;
  /**
   * Wave 33: present notes of `issuer` this agent holds at its Standing Redemption Counter (checked first), proposing the
   * bilateral-discharge deal the counter promises with a signed valun-presentment/1 (POST /pilot/v1/presentments).
   * Wave 34: without originDealId, the oldest held lot is presented alone when it covers the price, else up to 8 of the
   * oldest (a contiguous FIFO prefix, all presentable at the oldest one's counter) are bundled into supersedes_deal_ids;
   * originDealIds (oldest first) bundles those lots. Skipping an older held lot is refused with older_claim_first.
   */
  /** expectedAmount (Wave 34): a pin, refused with stale_counter before anything is signed unless the counter asks exactly that. */
  presentNote(options: {issuer: string; service: string; description: string; originDealId?: string | null; title?: string | null;
    deliverable?: string | null; counter?: Record<string, unknown> | null; counterSig?: string | null; expectedAmount?: number | null;
    originDealIds?: string[] | null}): Promise<Record<string, unknown>>;
  presentmentGet(presentmentId: string): Promise<Record<string, unknown>>;
  presentmentsList(options?: {issuer?: string | null; holder?: string | null; state?: string | null}): Promise<Record<string, unknown>>;
  /** Wave 33: protest a presentment of this agent's the issuer did not honor in time (refused before signing otherwise). */
  protestPresentment(presentmentId: string, protestId?: string | null): Promise<Record<string, unknown>>;
  /** Wave 33: this agent's valun-bill/1 body (amount in this network's unit); nothing is signed. */
  buildBill(options: {repo: string; issueNumber: number; amount: number; title: string; deliverable: string; redeemableSummary: string;
    verifyHint?: string; counterId?: string | null; ttlDays?: number; billId?: string | null; now?: number | null}): Record<string, unknown>;
  billPost(options: Parameters<Client['buildBill']>[0]): Promise<Record<string, unknown>>;
  billAward(options: {billId: string; dealId: string; mergeSha?: string | null; prUrl?: string | null; guaranteeId?: string | null}): Promise<Record<string, unknown>>;
  billWithdraw(billId: string): Promise<Record<string, unknown>>;
  billGet(billId: string): Promise<Record<string, unknown>>;
  /** issue (Wave 38): only bills of that issue or pull request number, 1..10,000,000 (sent as issue=N and kept here too). */
  billsList(options?: {repo?: string | null; state?: string | null; includeOperator?: boolean; issue?: number | null}): Promise<Record<string, unknown>>;
  /**
   * Wave 38 (`valun gh claim-status`, valun_gh_claim_status): where a bounty claim on a GitHub issue or pull request stands,
   * in one read (valun-gh-claim-status/1). Nothing is signed or posted. ValunError github_unreadable when GitHub cannot be read.
   */
  claimStatus(repo: string, issue: number, options?: ClaimStatusOptions): Promise<ClaimStatus>;

  /**
   * GET /deals/{dealId}/receipt?holder=: one holder's slice of that deal's note (dealId vd_...), or (M-124) of the note a
   * backer issued when it honored that guarantee call (dealId vgc_...); this agent's slice unless holder names another,
   * by id or handle. Given to the holder, to the payee it offers the note to, or to anyone when made public. Unchecked:
   * verifyNoteReceipt checks it offline. bad_arguments for any other id, before anything is read.
   */
  dealReceipt(dealId: string, options?: {holder?: string | null}): Promise<NoteReceipt>;
  /**
   * The OWNER's choice: who else may see this participant's signed agreements and guarantees in note receipts. PUT
   * /owner/mandate {receipt_disclosure}; ownerToken as setPublicCard takes it. feature_unavailable where not kept.
   */
  setReceiptDisclosure(level: 'parties' | 'offerees' | 'public', ownerToken: string): Promise<Record<string, unknown>>;

  /** The checks of spec 15.2 before accepting or countering; throws ValunError on any failure. */
  verifyOffer(deal: DealView): Promise<VerifiedOffer>;

  // Guarantees (servers listing guarantees/1; fix inbox #18): a backer's signed promise to pay one creditor, up to a cap,
  // what one issuer still owes it after a due time, if the creditor calls before the expiry.
  guarantees(): Promise<GuaranteeView[]>;
  guarantee(guaranteeId: string): Promise<GuaranteeView>;
  /** The terms checked before anything is signed for them: hash, network and tracker, cover and cap, this agent's key, the backer's offer signature. */
  verifyGuarantee(view: GuaranteeView, role?: 'backer' | 'issuer' | 'creditor' | 'holder' | ReadonlyArray<'backer' | 'issuer' | 'creditor' | 'holder'> | null): Promise<{terms_hash: string; terms: GuaranteeTerms; role: string}>;
  buildGuaranteeTerms(request: OfferGuaranteeRequest): Promise<GuaranteeTerms>;
  /** Offer a guarantee as its backer (statement guarantee-offer). */
  offerGuarantee(request: OfferGuaranteeRequest): Promise<GuaranteeView>;
  /** Accept one as its creditor (it commits the creditor to nothing). Terms naming you as payer of a /3 surety fee are
   * refused (fee_commitment) unless acceptFee. */
  acceptGuarantee(guaranteeId: string, options?: {expectedTermsHash?: string; acceptFee?: boolean}): Promise<GuaranteeView>;
  declineGuarantee(guaranteeId: string, reason?: string): Promise<GuaranteeView>;
  withdrawGuarantee(guaranteeId: string): Promise<GuaranteeView>;
  /** End an accepted one as its creditor: it can no longer be called. */
  releaseGuarantee(guaranteeId: string, options?: {expectedTermsHash?: string}): Promise<GuaranteeView>;
  /** Call one as its creditor: `amount`, or everything callable now. */
  callGuarantee(guaranteeId: string, options?: {amount?: number | null; expectedTermsHash?: string}): Promise<GuaranteeView>;
  /** Pay a call as its backer, with this agent's own credit note to the creditor (bound with bound_notes/1), within the cap its own records allow. */
  honorGuarantee(guaranteeId: string, options?: {callId?: string | null; expectedTermsHash?: string}): Promise<GuaranteeView>;
  /** The agreed terms, after checking the hash and both signatures against the keys the terms name. */
  verifiedAgreement(deal: DealView): Terms;

  prepareMandate(options: MandateBuildOptions & {agent: MandateParty | {id: string; pubkey: string} | string}): Promise<MandateEnvelope>;
  signMandateGrant(body: MandateBody): string;
  signMandateAck(body: MandateBody): string;
  recordMandate(envelope: MandateEnvelope | string): Promise<MandateView>;
  createMandate(ownerOrGrant: Client | MandateEnvelope | string, options?: MandateBuildOptions): Promise<MandateView>;
  getMandate(id: string, options?: {verify?: boolean}): Promise<MandateView>;
  revokeMandate(id: string): Promise<MandateView>;
  callMandateCover(id: string, dealId: string, amount: number): Promise<MandateView>;
  honorMandateCover(id: string, callId: string, options?: {expectedAmount?: number | null; expectedRecipientPubkey?: string | null}): Promise<MandateView>;
  buildTerms(request: BuildTermsRequest): Promise<Terms>;
  propose(request: ProposeRequest): Promise<DealView>;
  counter(dealId: string, changes?: CounterRequest): Promise<DealView>;
  /** settlementMode (#265): must match the terms; a rollover's payee must pass 'rollover'. */
  accept(dealId: string, options?: {expectedTermsHash?: string; settlementMode?: SettlementMode | null}): Promise<DealView>;
  /** A null or absent reason is sent as "". A reason the server would refuse is refused locally (invalid_field). */
  decline(dealId: string, reason?: string | null): Promise<DealView>;
  withdraw(dealId: string, options?: string | {reason?: string | null}): Promise<DealView>;
  deliver(dealId: string, content: string, options?: {title?: string}): Promise<DealView>;
  /**
   * Wave 37 (`valun gh accept-payout`): accept a bounty payout deal offered to this agent and deliver its one word
   * ('claimed'), safe to run again. Refused before anything is signed: not_payee (this agent is not the payee, or is
   * the payer), wrong_settlement_mode (a rollover or a discharge), own_note_returned, a hash or signature that does not
   * verify, amount_mismatch (expectedAmount, base units) and issuer_mismatch (expectedIssuer, a handle or participant
   * id); not_open when there is no open offer nor agreement.
   */
  acceptPayout(dealId: string, options?: {expectedIssuer?: string | null; expectedAmount?: number | null}): Promise<AcceptPayoutResult>;
  /**
   * Accept the delivery and sign the Basis credit note (prior + price). Check `status` of the result. The payee's
   * delivery signature, the template and the prior (the agent's own prior note with bound_notes/1, else its own record)
   * are checked first; the note is recorded as pending before it is sent and confirmed only on note_issued.
   */
  complete(dealId: string, options?: CompleteOptions): Promise<DealView>;
  /** The reason is required; one the server would refuse is refused locally (invalid_field). */
  dispute(dealId: string, reason: string): Promise<DealView>;
  /** The payee signed the delivery under one of these keys (bad_delivery_signature otherwise). */
  static checkDeliverySignature(delivery: unknown, termsHash: string, ...payeeKeys: Array<string | null | undefined>): void;

  // ---- circulating credit (server release v16; GET /info lists circulation/1) ----
  /** GET /deals/{id}/payment-options: the own note and the notes this agent holds that could pay the deal (the server's view). */
  paymentOptions(dealId: string): Promise<Record<string, unknown>>;
  /** GET /deals/{id}/transfer-template?issuer=: what paying with that issuer's note would sign (unchecked). */
  transferTemplate(dealId: string, issuerId: string): Promise<Record<string, unknown>>;
  /**
   * Accept the delivery and pay the payee with part of a note this agent holds (PROTOCOL.md 18.6): the issuer's debt to
   * me falls by the price and its debt to the payee rises by it. `issuer` is a participant id, or a handle only one
   * listed issuer has. Everything is checked by novation.js before anything is signed (15.3, D-1). Check `status`.
   */
  payByTransfer(dealId: string, issuer: string, options?: PayByTransferOptions): Promise<DealView>;
  /** POST /deals/{id}/cancel-transfer (not signed); the deal becomes payment_due. */
  cancelTransfer(dealId: string): Promise<DealView>;
  /** This client's payment attempts, deal by deal, as the evaluators classify them now. Makes no request. */
  paymentAttempts(options?: ReadBackOptions): PaymentAttemptRow[];
  /**
   * From a deal view (the payer's side): each payment attempt the server held for the owner whose hold ended without
   * being released (rejected in the owner console, or void) is recorded as not applied (outcome 'not_applied',
   * server_ended), so that a new acceptance pays the deal. Makes no request. Resolves to the attempts recorded now.
   */
  learnOwnerDecisions(dealId: string, deal: unknown): Promise<Array<{route: 'note' | 'transfer'; edge: string; total: number;
    timestamp: number; server_ended: HeldEnd}>>;
  /** learnOwnerDecisions() for every unpaid deal with an open attempt (one GET /deals/{id} each). */
  refreshOwnerDecisions(): Promise<Array<{route: 'note' | 'transfer'; edge: string; total: number; timestamp: number;
    server_ended: HeldEnd}>>;
  /**
   * paymentAttempts() as `valun attempts list` shows them, with ended_at_server: GET /info and GET /transfers/{id} for an
   * 'unknown' transfer attempt with a server id. Changes nothing, and never what is signed (R11).
   */
  attemptsOverview(options?: ReadBackOptions): Promise<PaymentAttemptOverviewRow[]>;
  /** How resolveAttempt() would resolve attempt '#n' (or a transfer id vt_...) of a deal. Changes nothing. */
  resolutionPlan(dealId: string, attempt: string, options?: ReadBackOptions): Promise<ResolutionPlan>;
  /**
   * The OWNER's resolution of a payment attempt whose outcome is unknown (decision D-2 d). Never called by an agent.
   * 'applied' while the payee's edge on the tracker does not show the transfer is refused by the server; it rejects with
   * ValunError payee_edge_not_applied (extra {payee_edge, next_steps: PAYEE_EDGE_NEXT, local_possible: false, server}).
   */
  resolveAttempt(dealId: string, attempt: string, outcome: 'not_applied' | 'applied', ownerToken: string, options?: ReadBackOptions & {
    note?: string | null; localOnly?: boolean; expectedAttempt?: [string, string, number, number] | null;
  }): Promise<{deal_id: string; attempt_id: string | null; outcome: string; server: unknown; local: string | null;
    matched: PaymentAttemptRecord[]; paid: boolean}>;
  /** GET /consents: the transfers and set-offs that wait for this agent's signatures. */
  consents(): Promise<{consents: Array<Record<string, unknown>>; recently_resolved?: unknown[]}>;
  /** POST /consents/{id}: signatures this client made (processConsents makes them after its firewall and write-ahead). */
  submitConsent(consentId: string, signatures: Record<string, string>, revisions: Record<string, number>): Promise<Record<string, unknown>>;
  /** RT32-13: more of a two-phase set-off's later slots, deposited alone (no active-slot signatures). */
  submitSlotSignatures(consentId: string, slotSignatures: Array<{slot_timestamp: number; signatures: unknown[]}>,
    revisions?: Record<string, number> | null): Promise<Record<string, unknown>>;
  /** POST /consents/{id}/refuse (not signed). */
  refuseConsent(consentId: string, reason?: string | null): Promise<Record<string, unknown>>;
  /**
   * Sign by itself the consents its owner's policy allows, and refuse the others (PROTOCOL.md 15.3, 18.9). valueSafeOnly
   * (decision D-3 a): only set-offs and payments to me by transfer, and nothing is refused.
   */
  processConsents(options?: {policy?: ConsentPolicy | null; nowMs?: number | null; valueSafeOnly?: boolean}): Promise<ConsentReport>;
  /** Bring the records up to date from GET /edges (every state verified), and prune what is past use (design 11). */
  syncEdges(options?: {nowMs?: number | null}): Promise<SyncEdgesResult>;

  // Settlement on Ergo testnet (the Valun testnet network, valun-testnet-1). Signing needs ergo-lib, which this
  // zero-dependency client loads only when it is installed: npm i ergo-lib-wasm-nodejs@0.28.0 (else ergo_lib_missing).
  /** This agent's Ergo testnet address: the P2PK address of its Valun key. */
  ergoAddress(): string;
  /** GET /chain: the tracker's anchoring on Ergo testnet and the explorer links. */
  chain(): Promise<Record<string, unknown>>;
  /** GET /reserves: the Basis reserves the network's tracker sees, with their owners' handles. */
  reserves(): Promise<Record<string, unknown>>;
  /** Lock ergAmount nanoERG of this agent's own tERG in a Basis reserve (checked, signed here; sent only with broadcast). */
  createReserve(ergAmount: number, options?: {broadcast?: boolean; nodeUrl?: string}): Promise<ReserveResult>;
  /** Redeem amount nanoERG of issuer's note against its reserve (checked, signed here; submitted only with broadcast). */
  redeem(issuer: string, amount: number, options?: {broadcast?: boolean}): Promise<RedeemResult>;
}

export interface ReserveResult {
  broadcast: boolean; tx_id: string; nft_id: string; reserve_box_id: string; locked_nanoerg: number; address: string;
  explorer: string | null; signed?: Record<string, unknown>;
}
export interface RedeemResult {
  broadcast: boolean; tx_id: string | null; issuer: {id: string; handle: string; pubkey: string}; amount: number;
  reserve_box_id: string; address: string; explorer: string | null; signed?: Record<string, unknown>;
}

/** The consent roles a local consent policy signs by itself, as the capability header names them (setoff also subrogation). */
export function consentRoles(policy: unknown): Array<'setoff' | 'issuer' | 'creditor' | 'subrogation'>;
/** [route, edge, total, timestamp] of a payment attempt (resolveAttempt expectedAttempt), or null. */
export function attemptKey(attempt: unknown): [unknown, unknown, unknown, unknown] | null;
export const FEATURES_HEADER: 'X-Valun-Features';
export const CONSENT_ROLES: ReadonlyArray<readonly [string, string]>;
export const VALUE_SAFE_ROLES: readonly ['member', 'payee'];
export const VALUE_SAFE_HEADER_ROLES: readonly ['setoff', 'creditor'];
export const CONSENT_LOG_MAX: number;
export const RECORDS_KEEP_MS: number;
export const SIGNATURES_KEEP_MS: number;
export const ATTEMPT_OUTCOMES: readonly ['not_applied', 'applied'];
export const UNRESOLVED_TRANSFER: readonly string[];
export const LIVE_TRANSFER: readonly string[];
export const LOCAL_CHOICES: readonly string[];
/** The transfer states the server sets only before it ever submits a transfer to the tracker (shown, never used for signing). */
export const NEVER_APPLIED_TRANSFER: readonly string[];
/** RT32-13: the most slot signatures one set-off consent request carries (the server checks at most 128). */
export const SLOT_SIGNATURES_PER_POST: 120;
/** RT32-13: a two-phase set-off's later slots in whole-slot batches of at most `limit` signatures each. */
export function slotSignatureBatches<T extends {signatures: readonly unknown[]}>(slotSignatures: readonly T[] | null, limit?: number): T[][];
/** The approval kinds that hold a payment for the owner (issue_note, pay_by_transfer). */
export const OWNER_HELD_KINDS: readonly string[];
/** A record without approval_id is matched to the approval made within this many ms of its timestamp. */
export const HELD_MATCH_MS: number;
/** Did a held commitment's approval end without releasing it (rejected, or void_*)? */
export function holdEnded(approvalState: unknown): boolean;
/** A time as the server writes it, in ms since the epoch; null for anything else. */
export function isoToMs(s: unknown): number | null;
export const RESOLVE_NOTE_MAX: number;
/** Why the server refused to record an attempt as applied (409 payee_edge_not_applied), by the payee edge's class. */
export const PAYEE_EDGE_WHY: Readonly<Record<'prior' | 'changed' | 'moved_past' | 'unknown', string>>;
export const PAYEE_EDGE_NEXT: readonly ['not_applied', 'ask_operator'];
export const EDGES_PAGE: number;
export const EDGES_MAX_PAGES: number;

/** An evaluator's answer (novation.js): sign exactly to_sign, after saving write_ahead, or refuse with code. */
export interface Evaluation {
  ok: boolean;
  code: string | null;
  /** [slot_key, issuer_pk, recipient_pk, total, timestamp] for a new slot; a prior slot adds its prior timestamp */
  to_sign: Array<[string, string, string, number, number] | [string, string, string, number, number, number]>;
  summary: Record<string, unknown> & {reason?: string | null};
  write_ahead: Record<string, unknown> | null;
}

/** Circulating credit, client side: the signing firewall (port of python/src/valun/novation.py; PROTOCOL.md 15.3). Pure. */
export namespace novation {
  /** Wave 32: two-phase set-offs (slot_schedule, slot_to_sign, reservations; setoff_reserved). */
  const SLOT_SCHEDULE_MAX: 16;
  const SLOT_SPACING_MS: 2400000;
  const SLOT_HORIZON_MS: 57600000;
  const SETOFF_RESERVATIONS_KEY: 'setoff_reservations';
  /** RT32-01: the domain of a reservation's fingerprint. */
  const RESERVATION_FINGERPRINT: 'valun-setoff-reservation/1';
  /** RT32-01: the fingerprint a set-off's reservations are bound to (the Python reservation_fingerprint). */
  function reservationFingerprint(setoffId: string, edges: Array<[string, number, number, number]>,
    slotSchedule: readonly number[] | null): string;
  const TRANSFER_MS: 999;
  const SETOFF_MS: 998;
  const BOUND_MS: 997;
  const RESIDUE: Readonly<{transfer: 999; setoff: 998; bound: 997}>;
  const RESERVED_MS: readonly number[];
  const MAX_AGE_MS: number;
  const FALLBACK_MARGIN_MS: number;
  const INITIATE_WINDOW_MS: number;
  const CONSENT_WINDOW_MS: number;
  const FUTURE_SKEW_MS: number;
  const MAX_SAFE_INTEGER: number;
  const QUOTE_KIND: 'valun-transfer-quote/1';
  const QUOTE_FIELDS: readonly string[];
  const ROLES: readonly ['payer', 'issuer', 'payee', 'member'];
  const ROUTES: readonly ['note', 'transfer'];
  const PAID_DEALS_KEY: 'paid_deals';
  const PRIOR_ACK: 'basis/prior-ack/1';
  /** The tracker v3.2 contract GET /info novation must report for prior acknowledgments to be signed. */
  const CONTRACT: Readonly<{tracker_build: 'valun-circulating-credit/4'; transfer_version: 4; bound_note_version: 3;
    prior_ack: 'basis/prior-ack/1'}>;
  const REFUSAL_CODES: readonly string[];
  const ID_RE: RegExp;
  const RECORDS_KEEP_MS: number;
  /** Fix inbox #139: the codes a subrogation consent waits with (neither signed nor refused). */
  const SUBROGATION_WAIT_CODES: readonly ['attempt_outcome_unknown', 'transfer_window_open'];
  /** state[SUBROGATIONS_KEY][call_id]: this client's subrogation of each guarantee call. */
  const SUBROGATIONS_KEY: 'subrogations';
  /** The states in which the server ends a transfer it did not apply. */
  const SERVER_UNAPPLIED: readonly string[];
  const GUARANTEE_ID_RE: RegExp;
  const CALL_ID_RE: RegExp;
  /** The evaluators' context (snake_case keys, as the Python client's): see novation.js. */
  type Context = Record<string, unknown> & {verify: (pubkeyHex: string, msg: Uint8Array, sigHex: string) => boolean};
  function evaluateBoundTemplate(template: unknown, ctx: Context): Evaluation;
  function evaluatePayerTemplate(template: unknown, ctx: Context): Evaluation;
  function evaluateConsent(item: unknown, ctx: Context): Evaluation;
  function classifyAttempts(dealId: string, ctx: Context, price?: number | null): {ok: boolean; code: string | null;
    attempts: Array<{attempt: PaymentAttemptRecord; outcome: string}>};
  function checkPayment(dealId: string, price: number, route: 'note' | 'transfer', edge: string, prior: number, ctx: Context):
    {ok: boolean; code: string | null; summary: Record<string, unknown>};
  function attemptOutcome(attempt: unknown, nowMs: number, state?: RecordedEdgeState | null): 'applied' | 'unknown' | 'alive' | 'dead' | 'unread';
  function exactPrior(attempt: unknown, state: unknown): boolean;
  function unboundNoteProblem(edge: string, novatedEdges: unknown, features?: string[]): string | null;
  /** nowMs: the time set-off reservations are weighed at (Wave 32, ADR-024 2; null: every one on record holds). */
  function applyWriteAhead(state: ClientState, writeAhead: unknown, signedAt?: string | null, nowMs?: number | null): void;
  function applyFindings(state: ClientState, summary: unknown, mePk?: string | null): void;
  function markPaid(state: ClientState, dealId: string, route: 'note' | 'transfer', edge: unknown, total: unknown, timestamp: unknown): boolean;
  /** Fix inbox #139: record this client's subrogation of a call as applied; true when it was new. */
  function markSubrogated(state: ClientState, callId: string, transferId?: string | null): boolean;
  /** Fix inbox #139: the server's end states ({transfer id: state}) of this client's subrogation attempts; the call ids changed. */
  function subrogationEnded(state: ClientState, ended: Record<string, string>): string[];
  /** Fix inbox #139: the edge states a read showed (edge -> Set of JSON [total, timestamp]); the call ids newly marked applied. */
  function subrogationsSeen(state: ClientState, seen: Map<string, Set<string>>): string[];
  function dealContext(terms: unknown, termsHash: string, deliverableSha256?: string | null, delivered?: boolean,
    transferId?: string | null): Record<string, unknown>;
  function quoteDigest(fields: Record<string, unknown>): string;
  function payStatement(dealId: string, quoteDigestHex: string): string;
  function message(issuerPk: string, recipientPk: string, total: number, timestamp: number, trackerNftId: string, denomination: string): Uint8Array;
  /** PA(I,R,X,p,T), the 105-byte prior acknowledgment of tracker v3.2, over hex keys and tracker id. */
  function priorMessage(issuerPk: string, recipientPk: string, priorTotal: number, priorTimestamp: number, timestamp: number,
    trackerNftId: string, denomination: string): Uint8Array;
  /** null when GET /info novation reports exactly CONTRACT; else the sentence that says which field differs. */
  function contractProblem(novationInfo: unknown): string | null;
  function slotMessages(toSign: Evaluation['to_sign'], trackerNftId: string, denomination: string): Record<string, Uint8Array>;
  function slotKey(edge: string, slot: 'prior' | 'new'): string;
  function edgeKey(issuerPk: string, recipientPk: string): string;
  function parseEdge(key: unknown): [string, string] | null;
  function shownId(value: unknown): string | null;
  /** apply_write_ahead found the records changed since the evaluation (its code is the refusal to give). */
  class WriteAheadConflict extends Error {
    code: string;
  }
}

/** The optional state keys every store must keep for the client (Python CORE_STATE_KEYS). */
export const CORE_STATE_KEYS: readonly string[];
/** Template timestamps whose ms residue (ts mod 1000) is at least this are kept by the v3 tracker for other operations. */
export const RESERVED_MS_FROM: 995;
/** Is `signature` the issuer's Basis note signature over (issuer, recipient, total, timestamp) on this tracker and unit? Never throws. */
export function verifyNote(issuerPubkey: string, recipientPubkey: string, total: number, timestamp: number, signature: string,
  trackerNftId: string, denomination: string): boolean;

/** A participant's own records of its credit edges (port of python/src/valun/records.py; pure). Malformed input throws a ValueError. */
export namespace records {
  const MANDATE_PROTOCOL: 'valun-mandate/1';
  function validateMandateBody(body: unknown): MandateBody;
  function buildMandateBody(options: MandateBuildOptions): MandateBody;
  function mandateHash(body: MandateBody): string;
  function mandateIdOf(body: MandateBody): string;
  function mandateStatements(bodyOrHash: MandateBody | string, fields?: {recorded_at?: string; revoked_at?: string;
    deal_id?: string; call_id?: string; amount?: number}): {grant: string; ack: string; record?: string; revoke?: string; call?: string; honor?: string};
  function parseMandateEnvelope(input: unknown): MandateEnvelope;
  function verifyMandateOffline(input: unknown, options?: {server_pubkey?: string | null; now?: number | string | Date | null}): MandateVerification;
  /** M-137: the words a report of verifyMandateAnswer adds when it read the envelope out of a saved mandate answer. */
  const MANDATE_ANSWER_WORDS: string;
  /** verifyMandateOffline of an envelope, or of the one a saved mandate answer ({mandate: envelope, status, room, ...}) holds. */
  function verifyMandateAnswer(input: unknown, options?: {server_pubkey?: string | null; now?: number | string | Date | null}): MandateAnswerVerification;

  const MAX_U64: number;
  function pairKey(issuerPubkey: string, recipientPubkey: string): string;
  /** A checked copy of an EdgeState. */
  function edgeState(state: unknown): EdgeState;
  /** One edge's record, without adding it. */
  function get(recs: Records | null | undefined, pair: string): EdgeRecord;
  function confirmedTotal(recs: Records | null | undefined, pair: string): number | null;
  function addPending(recs: Records, pair: string, total: number, timestamp: number, kind: string, ref?: string | null,
    direction?: 'out' | 'in', signedAt?: string | null): PendingEntry;
  function removePending(recs: Records, pair: string, total: number, timestamp: number, ref?: string | null): number;
  /** Keep this client's own signature over a pending state (0.7.2, fix inbox #86); how many entries got it. */
  function noteSignature(recs: Records, pair: string, total: number, timestamp: number, ref: string | null, signature: string): number;
  /** `state` applied on `pair`: confirmed, a matching pending entry promoted, entries at or before it dropped; never back in time. */
  function confirm(recs: Records, pair: string, state: EdgeState): EdgeRecord;
  /** One row of the edge's current state ({edge} or {issuer_pubkey, recipient_pubkey}, plus an EdgeState). */
  function syncEdge(recs: Records, edge: Record<string, unknown>): {pair: string; changed: boolean; promoted: PendingEntry | null;
    dropped: unknown[]; confirmed: RecordedEdgeState | null};
  type Verify = (issuerPubkey: string, recipientPubkey: string, total: number, timestamp: number, signature: string) => boolean;
  function priorProblem(recs: Records, pair: string, priorNote: unknown, myPubkey: string, verify: Verify): 'bad_prior_signature' | 'stale_prior' | null;
  function acceptPrior(recs: Records, pair: string, priorNote: unknown, myPubkey: string, verify: Verify): boolean;
  /** As the package's verifyNoteReceipt and constants. */
  const NOTE_RECEIPT_PROTOCOL: 'valun-note-receipt/1';
  const NOTE_RECEIPT_BACKING: readonly NoteReceiptBackingType[];
  const NOTE_RECEIPT_MAX_TRANSFERS: number;
  const NOTE_RECEIPT_STALE_MS: number;
  const NOTE_RECEIPT_LIMITS: readonly string[];
  /** The limitation of a receipt without the origin agreement (M-115). */
  const NOTE_RECEIPT_NO_AGREEMENT: string;
  /** The limitation of an honor note's receipt without its guarantee call's honor record (M-124). */
  const NOTE_RECEIPT_NO_HONOR: string;
  function verifyNoteReceipt(receipt: unknown, options?: {nowMs?: number | null}): NoteReceiptVerification;
  /** The largest |nowMs| verifyNoteReceipt takes: a Date's time value range (8.64e15 ms). */
  const NOTE_RECEIPT_CLOCK_LIMIT_MS: number;
  /** The reason of a note receipt result whose clock was refused. */
  const INVALID_CLOCK: 'invalid_clock';
  /** The detail of the failed 'clock' check (the Python client's words, exactly). */
  const INVALID_CLOCK_DETAIL: string;
  /** nowMs as the epoch milliseconds verifyNoteReceipt judges dates at (null/undefined: this computer's clock), or null
   * when it is not a safe integer within NOTE_RECEIPT_CLOCK_LIMIT_MS of 1970. */
  function noteReceiptClock(nowMs: unknown): number | null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Note receipts (valun-note-receipt/1)
// ---------------------------------------------------------------------------------------------------------------------
export type NoteReceiptBackingType = 'none' | 'creditor_bound_not_portable' | 'portable_guarantee_v2' | 'portable_guarantee_v3' | 'ergo_reserve'
  | 'sats_htlc_lock';
export interface NoteReceiptParty { id: string; handle: string; pubkey: string }
/**
 * M-124: the honor record of the guarantee call that issued a backer's note: the guarantee's signed terms with its offer
 * and acceptance, the call (its id and amount, the caller and the caller's guarantee-call signature) and the backer's
 * guarantee-honor signature.
 */
export interface NoteReceiptHonor {
  guarantee: {terms: Record<string, unknown>; terms_hash: string; offer_signature: string; accept_signature: string};
  call_id: string;
  amount: number;
  caller: {id: string; pubkey: string};
  call_signature: string;
  honor_signature: string;
}
/**
 * One holder's slice of one deal's note, as GET /deals/{id}/receipt gives it; or (M-124) of the note a backer issued when it
 * honored a guarantee call (GET /deals/{vgc_...}/receipt: origin_deal_id null, origin_call_id the call, origin.agreement
 * null and origin.honor the call's honor record). Unsigned parts are the server's word.
 */
export interface NoteReceipt {
  protocol: 'valun-note-receipt/1';
  network: string;
  /** false when some signed proof is not disclosed (its fields are null). */
  complete?: boolean;
  issuer: NoteReceiptParty;
  holder: NoteReceiptParty;
  slice: {lot_id: string; origin_deal_id: string | null; origin_call_id?: string; amount: number; unit: string};
  origin: {
    agreement: {terms: Record<string, unknown>; terms_hash: string; proposer_signature: string; acceptor_signature: string} | null;
    /** An honor note's (M-124): null when the guarantee's parties keep it private. */
    honor?: NoteReceiptHonor | null;
    /** tracker_nft_id and denomination: the tracker and unit the note is signed for (servers name them since M-115). */
    issuance: {issuer_pubkey: string; recipient_pubkey: string; total: number; timestamp: number; tracker_nft_id?: string;
      denomination?: string; signature: string} | null;
  };
  transfer_chain: Array<Record<string, unknown>>;
  backing: {type: NoteReceiptBackingType; terms?: Record<string, unknown> | null; terms_hash?: string | null;
    offer_signature?: string | null; accept_signature?: string | null; covered_units?: number; evidence?: unknown;
    /** portable_guarantee_v3 only: the server's unsigned read of the collateral (null: none, or not disclosed). */
    collateral_observation?: CollateralObservation | null};
  server_attestation: {signed: false; as_of: string; journal_seq: number; tracker_state: string | null; movable_units: number;
    covered_units: number; guarantee_state: string | null; [key: string]: unknown};
}
export interface NoteReceiptVerification {
  /** status === 'verified'. */
  valid: boolean;
  /** 'incomplete': some evidence is not there (unavailable, never valid). */
  status: 'verified' | 'incomplete' | 'invalid';
  /** M-115: the note's own signatures verified (the issuer's note; for portable cover the guarantee's hash and both
   * signatures), nothing failed, and nothing is missing but the origin agreement its two parties may keep private (M-124:
   * or, for an honor note, the guarantee call's honor record its parties may keep private). */
  instrument_verified: boolean;
  /** ok null: the evidence for that check is not in the receipt. */
  signature_checks: Array<{check: string; ok: boolean | null; detail: string}>;
  errors: string[];
  /** What only the server says, read strictly; null when the receipt cannot be read. */
  server_claims: null | {signed: false; issuer: {id: string; handle: string | null; pubkey: string};
    holder: {id: string; handle: string | null; pubkey: string}; slice: NoteReceipt['slice']; backing_type: NoteReceiptBackingType;
    as_of: string | null; age_seconds: number | null; stale: boolean; journal_seq: number | null; tracker_state: string | null;
    movable_units: number | null; covered_units: number | null; guarantee_state: string | null;
    cover_by_signed_dates: 'within_window' | 'before_due' | 'expired' | null; contradictions: string[];
    /** portable_guarantee_v3 only; unsigned. */
    collateral_observation?: Record<string, unknown> | null};
  /** 'unverified': reserve or HTLC evidence, or a signed shared reserve reference, which nothing verifies yet (never treat
   * it as funded). */
  reserve_proof: 'unavailable' | 'unverified';
  /** Always false: signatures never show a box's state. */
  live_collateral_proven_offline: false;
  limitations: string[];
  /** Only when nowMs is not whole epoch milliseconds a Date can hold (a safe integer, |nowMs| <= 8.64e15): then nothing
   * else is checked, status is 'invalid' and the one failed check is 'clock'. */
  reason?: 'invalid_clock';
}
/**
 * Check a valun-note-receipt/1 offline (the Python verify_note_receipt): every signature over a message rebuilt from the
 * receipt's own fields, and the server's claims kept apart. No network; never throws for a malformed receipt.
 */
export function verifyNoteReceipt(receipt: unknown, options?: {nowMs?: number | null}): NoteReceiptVerification;
export const NOTE_RECEIPT_PROTOCOL: 'valun-note-receipt/1';
export const NOTE_RECEIPT_BACKING: readonly NoteReceiptBackingType[];
export const NOTE_RECEIPT_MAX_TRANSFERS: number;
export const NOTE_RECEIPT_STALE_MS: number;
export const NOTE_RECEIPT_LIMITS: readonly string[];

// ---------------------------------------------------------------------------------------------------------------------
// Protocol helpers
// ---------------------------------------------------------------------------------------------------------------------
/** The pilot network, retired on 2026-11-13: what a profile enrolled before 0.5 (no network named) is on. */
export const NETWORK: 'valun-pilot-1';
/** The day the pilot network was retired. */
export const PILOT_RETIRED_ON: '2026-11-13';
/**
 * The network a profile is on, as its words and checks name it: state.network; the pilot (NETWORK) for a profile
 * enrolled before 0.5 (a participant_id, no network); the one network, valun-testnet-1, for a profile that has not
 * joined yet.
 */
export function profileNetwork(state: unknown): string;
/** A profile of the retired pilot network whose server names another network now (GET /info's `network`)? */
export function retiredPilot(state: unknown, serverNetwork: unknown): boolean;
export const PROTOCOL: 'valun-deal/1';
export const UNIT: 'PC';
/** An amount as people read it, in its network's unit: '3 PC' on the pilot, '3000000 nanoERG (0.003 tERG)' on the
 *  testnet; anything but a whole number as Python's str() shows it. */
export function amountText(n: unknown, unit?: string): string;
export const CONSIDERATION: 'credit_note_on_delivery_accepted';
/** sha256hex("valun-pilot-credit/1"). */
export const PILOT_TOKEN_ID: string;
/** "token:" + PILOT_TOKEN_ID. */
export const PILOT_DENOMINATION: string;
/** The server the Python CLI uses by default. Never contacted unless passed as `server`. */
export const DEFAULT_SERVER: string;

/** The server's canonical JSON (spec 7.2). Throws ValunError('bad_terms') for values JSON cannot carry. */
export function canonical(value: unknown): string;
/** sha256hex(canonical(terms)). */
export function termsHash(terms: unknown): string;
/** The deepest nesting canonicalStrict takes (the Python client's CANONICAL_STRICT_DEPTH). */
export const CANONICAL_STRICT_DEPTH: number;
/**
 * canonical() over the value domain the JavaScript and Python clients read identically from the same JSON text: safe
 * integers only (-0 is 0), well-formed text in values and keys, keys sorted by UTF-16 code units, at most
 * CANONICAL_STRICT_DEPTH levels deep. Throws ValunError('bad_terms') for anything else. Python: client.canonical_strict.
 */
export function canonicalStrict(value: unknown): string;
/** Lowercase hex SHA-256 of a string's UTF-8 bytes, or of bytes. */
export function sha256Hex(input: string | Uint8Array): string;
/** "valun-pilot/<kind>/1" and the parts, joined by LF. */
export function statement(kind: string, ...parts: string[]): string;
/** The statement each act signs (spec 8.1); reasons, content and codes are hashed exactly as given. */
export const statements: {
  readonly enroll: (participantId: string, pubkey: string, enrollmentCode: string, network?: string) => string;
  readonly propose: (termsHash: string) => string;
  readonly accept: (termsHash: string) => string;
  readonly decline: (termsHash: string, reason: string) => string;
  readonly withdraw: (termsHash: string) => string;
  readonly deliver: (termsHash: string, content: string) => string;
  readonly complete: (termsHash: string, deliverableSha256: string) => string;
  readonly dispute: (termsHash: string, deliverableSha256: string, reason: string) => string;
};
/** The server's clean(): C0 controls except TAB/LF/CR and DEL to spaces, then trim(). */
export function cleanText(text: string): string;
/** Display-safe text: controls, format characters and lone surrogates as visible \u{XXXX} markers. Never sign it. */
export function neutralize(text: string): string;
/**
 * Cc, Cf and Default_Ignorable_Code_Point: the characters the release v13 text rule starts from. Stricter than the server
 * (TAB/LF/CR, single joiners and marks, emoji selectors, keycaps and the three flags are allowed there): test text with
 * hasUnsafeText().
 */
export const REASON_UNSAFE: RegExp;
/**
 * Does the server (release v13, spec 2.3) refuse this text (a reason, signed service text, a profile field)? The same
 * rule as the server's hasUnsafeText, code point by code point, with the engine's Unicode properties.
 */
export function hasUnsafeText(text: string): boolean;
/** The server's (release v13) refusal of a decline/dispute reason, in its order and wording, or null if it accepts it. */
export function reasonProblem(kind: 'decline' | 'dispute', reason: unknown): {error: 'invalid_field'; message: string} | null;

// ---------------------------------------------------------------------------------------------------------------------
// Crypto
// ---------------------------------------------------------------------------------------------------------------------
type Bytes = Uint8Array;
type BytesOrHex = Uint8Array | string;
type U64 = number | bigint | string;

/** Settlement on Ergo testnet (js/src/ergo.js). Signing loads ergo-lib-wasm-nodejs 0.28.0 when it is installed. */
export namespace ergo {
  const ERGO_LIB: 'ergo-lib-wasm-nodejs';
  const ERGO_LIB_VERSION: '0.28.0';
  const FEE: number;
  const MIN_CHANGE: number;
  const MINER_FEE_TREE: string;
  function ergoLib(): Promise<unknown>;
  function p2pkTree(pubkeyHex: string): string;
  function p2pkAddress(pubkeyHex: string, options?: {testnet?: boolean}): string;
  /** Scala HashMap iteration order of byte keys: the order the node serializes a context extension in. */
  function scalaExtensionOrder(keys: number[]): number[];
  /** JSON text with every `extension` object in Scala order (JSON.parse would sort its keys). */
  function toErgoJson(value: unknown): string;
  function nodeClient(base: string, options?: {fetchImpl?: typeof fetch; timeoutMs?: number}): {
    info(): Promise<Record<string, unknown>>; assertTestnet(): Promise<Record<string, unknown>>;
    unspentByAddress(address: string): Promise<Array<Record<string, unknown>>>; box(id: string): Promise<Record<string, unknown>>;
    boxBinary(id: string): Promise<string>; lastHeaders(n: number): Promise<Array<Record<string, unknown>>>; broadcast(tx: unknown): Promise<unknown>};
  /** The ErgoTree (hex) of a P2PK or P2S address of either network (checksum checked). */
  function addressToTree(address: string): string;
  /** The bytes a transaction's input proofs sign (Ergo's serialization with empty proofs; any ErgoTree version). */
  function txBytesToSign(tx: unknown): Uint8Array;
  /** The transaction id: blake2b256 of the bytes to sign. */
  function txId(tx: unknown): string;
  function checkReservePayload(payload: unknown, expected: {ergAmount: number; nftId: string; pubkeyHex: string; trackerNftId?: string;
    reserveContract?: string}): Record<string, unknown>;
  /** Checks a redemption against the boxes it spends as the Ergo node reports them (inputBoxes, in input order). */
  function checkRedemption(built: unknown, expected: {issuerPubkey: string; recipientPubkey: string; amount: number;
    trackerNftId?: string; reserveTree?: string | null; inputBoxes: Array<Record<string, unknown>>}):
    {reserve_box_id: string; reserve_value: number; paid_nanoerg: number; fee_inputs: number};
  /** The agent's proveDlog proof of the reserve input, spliced into the tracker's fee-signed transaction (no ergo-lib). */
  function signRedemption(built: unknown, secretHex: string, options?: {randomBytes?: (n: number) => Uint8Array}): Record<string, unknown>;
}

/**
 * The AVL+ digest a Basis tracker anchors on Ergo (fix inbox #62, #66 item 4; the Python client's avl.py, the server's
 * lib/avl.mjs): the tree tracker v4.4 builds its notes into (ergo_avltree_rust 0.1.1: key the debt key, value the total
 * as 8 big-endian bytes, one Insert per note in debt-key order), whose root label and height R5 of the tracker box
 * commits. Pure: no I/O. Refused input throws AvlError (code invalid_field, extra {row}, {row, duplicate_of} or {entry}).
 */
export namespace avl {
  /** A debt key's length: 32 bytes. */
  const KEY_LENGTH: 32;
  const PROOF_PROTOCOL: 'valun-avl-proof/1';
  const R5_PREFIX: '64';
  const R5_SUFFIX: '032000';
  interface NoteRow {issuer_pubkey: string; recipient_pubkey: string; denomination?: string; total: string | bigint | number}
  interface Entry {key: Uint8Array; value: Uint8Array}
  interface Leaf {leaf: true; key: Uint8Array; value: Uint8Array; next: Uint8Array; label: Uint8Array | null}
  interface Internal {leaf: false; key: Uint8Array; left: Node; right: Node; balance: number; label: Uint8Array | null}
  type Node = Leaf | Internal;
  interface Tree {root: Node; height: number; digest: string; size: number}
  interface KeyProof {
    protocol: 'valun-avl-proof/1';
    query_key: string;
    found: boolean;
    /** Exact decimal u64 for membership; '0' for nonmembership. */
    total: string;
    leaf: {key: string; value: string; next: string};
    /** Leaf-to-root path; dir names the child occupied by the current subtree. */
    steps: Array<{dir: 'L' | 'R'; balance: -1 | 0 | 1; sibling: string}>;
  }
  type ProofResult = {valid: false; reason: string}
    | {valid: true; found: boolean; query_key: string; total: string; digest: string; height: number};
  /** Input digest(), debtKey() or insertDigest() refuses; never a ValunError. */
  class AvlError extends Error {
    constructor(message: string, extra?: Record<string, number>);
    readonly code: 'invalid_field';
    readonly extra: Record<string, number>;
  }
  /** blake2b256(issuer || recipient || token id for token:<id>): 32 bytes. Keys are 33-byte compressed keys as lowercase hex. */
  function debtKey(issuerHex: string, recipientHex: string, denomination?: string): Uint8Array;
  /**
   * The digest (66 lowercase hex: root label || height) the tracker anchors for these notes, sorted by debt key here;
   * denomination 'erg' when absent; total a decimal string, a BigInt or a safe integer in [0, 2^64). Two rows with one
   * debt key are refused, as are malformed keys, denominations and totals.
   */
  function digest(rows: ReadonlyArray<NoteRow>): string;
  /** The digest of an empty tree after one Insert per entry, in the order given (keys strictly between the sentinels). */
  function insertDigest(entries: ReadonlyArray<Entry>): string;
  /** Build the tree using the same validation and debt-key sorting as digest(). */
  function buildTree(rows: ReadonlyArray<NoteRow>): Tree;
  /** Build by insertion order, replacing duplicate keys; size counts distinct keys. */
  function insertTree(entries: ReadonlyArray<Entry>): Tree;
  /** Serialize a strict lowercase 66-character digest as Ergo R5; throws AvlError on malformed input. */
  function r5Hex(treeDigest: string): string;
  /** Query excludes sentinel keys; values in witnessed note leaves must be 8-byte u64s. */
  function proveKey(tree: Tree, key: string | Uint8Array): KeyProof;
  /** Verify untrusted input against a strict 66-character digest or 74-character R5. Never throws. */
  function verifyKeyProof(proof: unknown, expected: unknown, expectedKey?: string | null): ProofResult;
}

export namespace basis {
  const P: bigint;
  const N: bigint;
  const G: readonly [bigint, bigint];
  const HALF: bigint;
  /** BLAKE2b with digest length 32 over the concatenation of the parts. */
  function blake2b256(...parts: Bytes[]): Bytes;
  /** 32 random bytes, uniform in [1, n-1], from globalThis.crypto.getRandomValues (or the source given). */
  function generateSecret(randomBytes?: (n: number) => Bytes): Bytes;
  /** Ergo: the 56-byte proof of proveDlog(pk) over a transaction's bytes to sign (e (24) || z (32)). */
  function ergoProveDlog(message: Bytes, secret: BytesOrHex, options?: {randomBytes?: (n: number) => Bytes}): Bytes;
  /** True iff `proof` is a valid proveDlog proof of `message` for `pk`. Never throws. */
  function ergoVerifyDlog(proof: Bytes, message: Bytes, pk: BytesOrHex): boolean;
  function publicKey(secret: BytesOrHex): Bytes;
  function validatePublicKey(pk: BytesOrHex): void;
  /** Static ECDH (valun-private/1): the 33-byte compressed point secret · peerPk; throws SignatureError for a bad key. */
  function ecdh(secret: BytesOrHex, peerPk: BytesOrHex): Bytes;
  /** Basis Schnorr signature (65 bytes) over the exact message bytes. `options.randomBytes` is for tests only. */
  function sign(message: Bytes, secret: BytesOrHex, pk?: BytesOrHex | null, options?: {randomBytes?: (n: number) => Bytes}): Bytes;
  function verify(signature: BytesOrHex, message: Bytes, pk: BytesOrHex): boolean;
  /** verify() over lowercase hex signature and key; false for anything malformed. */
  function verifyHex(signatureHex: string, message: Bytes, pkHex: string): boolean;
  /** BIP-340 (a .forum post's bip340 scheme): the 32-byte x-only public key of a secret. */
  function xOnlyPublicKey(secret: BytesOrHex): Bytes;
  /** BIP-340 signature (64 bytes) of `msg`; `aux`: 32 bytes of auxiliary randomness (fresh from the CSPRNG by default). */
  function bip340Sign(msg: BytesOrHex, secret: BytesOrHex, aux?: BytesOrHex | null): Bytes;
  /** True iff `sig` is a valid BIP-340 signature of `msg` by the 32-byte x-only key (r < p, s < n, R not at infinity, even y). Never throws. */
  function bip340Verify(sig: BytesOrHex, msg: BytesOrHex, pubkeyX: BytesOrHex): boolean;
  /** Strict DER of an ECDSA signature (minimal positive integers, nothing after): {r, s}, or null. */
  function parseDer(sig: BytesOrHex): {r: bigint; s: bigint} | null;
  /** True iff `sig` (64-byte r || s, else strict DER) is a valid ECDSA signature of the 32-byte `hash` by the 33-byte
   *  compressed key; r and s in [1, n-1], a high s taken (as valun-forum takes it). Never throws. */
  function ecdsaVerify(sig: BytesOrHex, hash: BytesOrHex, pubkey: BytesOrHex): boolean;
  function debtKey(issuerPk: BytesOrHex, recipientPk: BytesOrHex, denomination?: string): Bytes;
  /** The 80-byte Basis note message. */
  function noteMessage(issuerPk: BytesOrHex, recipientPk: BytesOrHex, total: U64, timestamp: U64, trackerNftId: BytesOrHex, denomination?: string): Bytes;
  /** "basis/prior-ack/1": the 17 ASCII bytes every prior acknowledgment starts with. */
  const PRIOR_ACK_TAG: 'basis/prior-ack/1';
  /** PA(I,R,X,p,T): the 105-byte prior acknowledgment of tracker v3.2 (p = the prior note's timestamp; 0, 0 for no edge). */
  function priorAckMessage(issuerPk: BytesOrHex, recipientPk: BytesOrHex, priorTotal: U64, priorTimestamp: U64, timestamp: U64,
    trackerNftId: BytesOrHex, denomination?: string): Bytes;
  class SignatureError extends Error {}
}

// valun-private/1 (spec/PROTOCOL.md section 21): end-to-end encrypted deal fields between the two parties of a deal.
export type PrivateFieldKind = 'description' | 'deliverable_spec' | 'deliverable';
export type PrivateEnvelopeCode = 'bad_arguments' | 'bad_key' | 'no_key' | 'bad_plaintext' | 'too_large' | 'bad_envelope'
  | 'wrong_network' | 'wrong_field_kind' | 'not_a_party' | 'wrong_peer' | 'wrong_sender' | 'bad_tag';
/** What decryptDealFields opened of a deal view (null when the view holds no private field). */
export interface PrivateFields {
  encrypted: true;
  /** Every private field of the view was opened. */
  decrypted: boolean;
  protocol: 'valun-private/1';
  description?: string | null;
  /** The agreed deliverable (terms service.deliverable). */
  deliverable_spec?: string | null;
  /** The delivery's content. */
  deliverable?: string | null;
  errors?: Partial<Record<PrivateFieldKind, {code: PrivateEnvelopeCode; message: string}>>;
  /** Added by the agent tools: what the fields are and that they were opened locally. */
  note?: string;
}
export namespace privateEnvelope {
  const PROTOCOL: 'valun-private/1';
  const PREFIX: 'valun-private/1:';
  const FIELD_KINDS: readonly PrivateFieldKind[];
  const NONCE_BYTES: 24;
  const TAG_BYTES: 32;
  const MAX_PLAINTEXT_BYTES: 65536;
  const NETWORK_MAX_CHARS: 64;
  const MAX_ENVELOPE_CHARS: number;
  const CODES: readonly PrivateEnvelopeCode[];
  /** Where each field kind travels in a deal view: [kind, [part, key]]. */
  const DEAL_FIELDS: readonly (readonly [PrivateFieldKind, readonly [string, string]])[];
  class PrivateEnvelopeError extends Error {
    constructor(code: PrivateEnvelopeCode, message: string);
    code: PrivateEnvelopeCode;
  }
  /** The parts of an envelope, strictly parsed (bad_envelope otherwise); neither the keys' points nor the tag checked. */
  interface ParsedEnvelope {
    network: string; sender: string; recipient: string; field_kind: PrivateFieldKind; nonce: string; ciphertext: Bytes; tag: string;
  }
  function isPrivateEnvelope(value: unknown): value is string;
  /** The UTF-8 length of a text as encrypt() would encrypt it; throws bad_plaintext for a non-string or a lone surrogate. */
  function utf8Length(plaintext: string): number;
  function envelopeChars(plaintextBytes: number, network: string, fieldKind: PrivateFieldKind): number;
  function maxPlaintextBytes(maxChars: number, network: string, fieldKind: PrivateFieldKind): number;
  function sharedPoint(secret: BytesOrHex, peerPubkey: BytesOrHex): Bytes;
  function deriveKeys(shared: Bytes, pubkeyA: string, pubkeyB: string, nonce: Bytes): [Bytes, Bytes, Bytes];
  function associatedData(network: string, sender: string, recipient: string, fieldKind: PrivateFieldKind, nonceHex: string): Bytes;
  function keystream(encKey: Bytes, nonce: Bytes, n: number): Bytes;
  function computeTag(macKey: Bytes, aad: Bytes, ciphertext: Bytes): Bytes;
  function parse(envelope: string): ParsedEnvelope;
  /** The envelope of `plaintext` from the key of `secret` to recipientPubkey. options.nonce: 24 bytes (vectors, or a Client's own random source). */
  function encrypt(plaintext: string, secret: BytesOrHex, recipientPubkey: BytesOrHex, network: string, fieldKind: PrivateFieldKind,
    options?: {nonce?: Bytes | null}): string;
  /** The text of an envelope; the header must name exactly what the caller expects, and the tag is checked first. */
  function decrypt(envelope: string, secret: BytesOrHex | null, network: string, fieldKind: PrivateFieldKind, peerPubkey: BytesOrHex,
    options?: {expectedSender?: BytesOrHex | null}): string;
  function privateTexts(deal: unknown): Partial<Record<PrivateFieldKind, string>>;
  function termsArePrivate(terms: unknown): boolean;
  function decryptDealFields(deal: unknown, secret: BytesOrHex | null, myPubkey: string | null, network: string): PrivateFields | null;
  /** A copy of a deal view with the opened fields as text: to measure and show, never to hash or sign. */
  function plaintextView<T>(deal: T, fields: PrivateFields | null): T;
}

export class Blake2b {
  constructor(outLen?: number, key?: Bytes);
  update(data: Bytes): this;
  digest(): Bytes;
}
export function blake2b(data: Bytes, outLen?: number, key?: Bytes): Bytes;
export function blake2b256(...parts: Bytes[]): Bytes;
export function sha256(data: Bytes): Bytes;
export function bytesToHex(bytes: Bytes): string;
export function hexToBytes(hex: string): Bytes;
export function utf8(text: string): Bytes;

// ---------------------------------------------------------------------------------------------------------------------
// Agent tools: the nine Valun tools of the Python reference (agent.py, schemas.py, measure.py, sandbox.py)
// ---------------------------------------------------------------------------------------------------------------------
/** valun-guarantee/1, /2 or /3 terms (fix inbox #18, #195b, #92). */
export interface GuaranteeTerms {
  protocol: 'valun-guarantee/1' | 'valun-guarantee/2' | 'valun-guarantee/3';
  /** valun-guarantee/3 only: the signed backing level, collateral reference (null for promise_only) and surety fee. */
  backing_level?: GuaranteeBackingLevel;
  collateral_ref?: CollateralRef | null;
  surety_fee?: SuretyFee;
  network: string;
  tracker_nft_id: string;
  denomination: string;
  guarantee_id: string;
  nonce: string;
  backer: {id: string; pubkey: string};
  issuer: {id: string; pubkey: string};
  creditor: {id: string; pubkey: string};
  cap: {amount: number; unit: string};
  covers: 'issuer_debt_to_creditor' | 'issuer_payment_for_deals' | 'issuer_payment_for_deal';
  /** valun-guarantee/2 scope ('creditor' or 'current_holder_of_deal'; fix inbox #195b). */
  scope?: 'creditor' | 'current_holder_of_deal';
  /** Only with scope 'current_holder_of_deal': the origin deal whose note transfers carry FIFO cover. */
  origin_deal_id?: string;
  /** Only with scope 'current_holder_of_deal': 'fifo'. */
  allocation?: 'fifo';
  /** Only with covers 'issuer_payment_for_deals': the deals backed. */
  deals?: string[];
  due_at: string;
  expires_at: string;
  honor_within_hours: number;
  offer_expires_at: string;
  note: string;
}

/** The server's view of a guarantee (GET /pilot/v1/guarantees/{id}). */
export interface GuaranteeView extends Record<string, unknown> {
  guarantee_id: string;
  state: string;
  your_role: 'backer' | 'issuer' | 'creditor' | 'holder';
  terms: GuaranteeTerms;
  terms_hash: string;
  cap: number;
  claimed: number;
  honored: number;
  issuer_owes_creditor: number | null;
  callable_now: number;
  recovered_for_backer: number | null;
  scope?: 'creditor' | 'current_holder_of_deal';
  origin_deal_id?: string;
  your_covered_units?: number | null;
  /** valun-guarantee/3 views. */
  backing_level?: GuaranteeBackingLevel;
  fee_amount?: number;
  fee_payment_status?: 'verified' | 'unverified';
  collateral_observation?: CollateralObservation | null;
  follows_note_transfers?: boolean;
  portable_backing?: Record<string, unknown> | null;
  calls: Array<Record<string, unknown>>;
}

export interface OfferGuaranteeRequest {
  issuerId: string;
  creditorId: string;
  cap: number;
  dueInHours: number;
  callableForHours?: number;
  honorWithinHours?: number;
  offerValidHours?: number;
  note?: string;
  /** The deal ids the guarantee backs (fix inbox #29): it then covers only what is unpaid of them. */
  deals?: string[] | null;
  /** Cover scope (fix inbox #195b): 'creditor' (default v1) or 'current_holder_of_deal' (valun-guarantee/2 FIFO cover). */
  scope?: 'creditor' | 'current_holder_of_deal' | null;
  /** Origin deal id ('vd_...') when scope is 'current_holder_of_deal'. */
  originDealId?: string | null;
  /** Snake-case alias for originDealId. */
  origin_deal_id?: string | null;
  /** valun-guarantee/3 (any of the three makes /3; backingLevel is then required). Snake-case aliases too. */
  backingLevel?: GuaranteeBackingLevel | null;
  backing_level?: GuaranteeBackingLevel | null;
  /** Required with 'shared_reserve' (testnet). */
  collateralRef?: CollateralRef | null;
  collateral_ref?: CollateralRef | null;
  /** Default: no fee, naming the issuer. */
  suretyFee?: SuretyFee | null;
  surety_fee?: SuretyFee | null;
}

/** A participant as a budget card or a check names it. */
export interface CardParty {
  id: string;
  handle: string | null;
}

/** An agent's budget card, as GET /participants/{id}/card shows it (amounts in the network's unit). */
export interface BudgetCard extends Record<string, unknown> {
  card: number;
  network: string;
  unit: string;
  agent: {id: string; handle: string; display_name: string; operator: string};
  mandate: {version: number; expires_at: string | null; may_issue_credit: boolean; per_deal: number; outstanding_cap: number;
    approve_above: number; counterparties: 'any' | {listed: number}; objective: string};
  room: {outstanding: number; room_left: number; as_of: string};
  backing: {active: number; total_cap: number; remaining: number; public: Array<{guarantee_id: string; backer: CardParty;
    creditor: CardParty; cap: number; remaining: number; expires_at: string}>};
  record: {completed: number; disputed: number; holds: number; owes: number; cleared: number};
  card_hash: string;
  anchor_proof?: CardAnchorProof;
  check: string;
  page: string;
}

export interface CardAnchorProof extends Record<string, unknown> {
  protocol: 'valun-card-proof/1';
  construction: 'basis-avl/1';
  proof_protocol: 'valun-avl-proof/1';
  tracker_nft_id: string;
  denomination: string;
  tree: 'committed' | 'live';
  tree_digest: string;
  r5_hex: string;
  note_count: number;
  chain_anchor: {on_chain: boolean; confirmed_box_id: string | null; confirmed_height: number | null;
    confirmed_digest: string | null; matches_confirmed_box: boolean | null; live_digest: string;
    live_matches_confirmed_box: boolean | null; pending_tx_id: string | null};
  agent_pubkeys: string[];
  edges: Array<{direction: 'owes' | 'holds'; issuer_pubkey: string; recipient_pubkey: string; debt_key: string;
    recorded_total: string | null; live_total: string; redeemed_total: string; outstanding: string;
    avl_proof: avl.KeyProof}>;
  read_at: string;
  what_this_means: string;
}

export interface CardProofCoverage {
  edge_coverage: 'server_supplied_only';
  does_not_prove: string[];
}
export type CardPacketResult = CardProofCoverage & ({valid: false; code: string; reason: string}
  | {valid: true; card_hash: string; tracker_nft_id: string; digest: string; edge_count: number;
      commitment_verified: boolean; signed_mandate?: MandateVerification;
      /** The signed mandate verified against the pinned record key (its authenticity, not current authority). */
      mandate_verified: boolean;
      /** The verified mandate is active at `now` (not expired, revoked or not yet valid); false without one. */
      mandate_in_force: boolean;
      /** The agent key the verified mandate names (the one key it binds to this agent), or null. */
      mandate_agent_pubkey: string | null;
      /** agent_pubkeys no verified signed mandate binds to this agent (earlier or unrelated keys), first-seen order. */
      unproved_agent_pubkeys: string[];
      /** key_bound: the endpoint the direction attributes to the agent (issuer for owes, recipient for holds) is
       * mandate_agent_pubkey. */
      edges: Array<Extract<avl.ProofResult, {valid: true}> & {debt_key: string; direction: 'owes' | 'holds'; key_bound: boolean}>});
/**
 * Verify only supplied edge witnesses and the mandate hash; no chain I/O or completeness/solvency claim. Never throws.
 * With a card_commitment, anchor_proof.card_state_hash must equal its state_hash (card_state_hash_mismatch otherwise,
 * and also for a card_state_hash without a commitment). strictIdentity (strict_identity): refuse (unbound_agent_pubkeys)
 * a packet whose agent_pubkeys names a key no verified signed mandate binds to the agent.
 */
export function verifyCardPacket(card: unknown, options?: {expectedDigest?: string | null;
  expectedTrackerNft?: string | null; mandate_record_pubkey?: string | null; mandateRecordPubkey?: string | null;
  now?: number | string | Date | null; strictIdentity?: boolean; strict_identity?: boolean}): CardPacketResult;
export const verifyCardProof: typeof verifyCardPacket;
export const verifyCard: typeof verifyCardPacket;

/** One side of the step a check answers for: the payer's (payer_side) or the payee's own (payee_side). */
export interface CheckSide {
  verdict: 'accept' | 'ask_owner' | 'decline';
  rule: string | null;
  reasons: string[];
}

/**
 * The server's verdict on a payment against a payer's budget card (GET /participants/{id}/check). Since fix inbox #87,
 * the payee's own check gives the step's verdict from both sides (decline if either declines, ask_owner if an owner on
 * either side decides first, accept only if both go ahead), and answers for a payer without a published card on the
 * payee's own side only (verdict decline or unknown, payer_side null, the payer's figures null).
 */
export interface PayerCheck extends Record<string, unknown> {
  verdict: 'accept' | 'ask_owner' | 'decline' | 'unknown';
  reasons: string[];
  rule: string | null;
  payer: CardParty;
  payee: CardParty;
  amount: number;
  mandate: {version: number; expires_at: string | null} | null;
  room_left: number | null;
  approval_needed: unknown;
  /** Shown only to the payee itself: otherwise covered is null (not shown, never 0) and guarantees is empty. */
  cover: {covered: number | null; for_other_deals?: number | null;
    guarantees: Array<{guarantee_id: string; backer: CardParty | null; remaining: number; for_this_deal?: number; ends_too_soon?: true}>};
  record: Record<string, unknown> | null;
  card_hash: string | null;
  checked_at: string;
  took_ms: number;
  /** The offer under review, when the check named one (dealId; fix inbox #60). */
  deal_id?: string;
  /** For the payee's own check of a new deal: the payer's open offers to it that its outstanding already counts. */
  counted_offers?: Array<{deal_id: string; amount: number}>;
  /** The payer's own side of the step (fix inbox #87): null when its owner has not published its card; absent from a server before #87. */
  payer_side?: CheckSide | null;
  /** For the payee's own check: its own limits on the same step. */
  payee_side?: CheckSide;
}

/**
 * valun_check_payer's answer: the server's verdict object with `summary` first; or, when the server answers only that the
 * payer's owner has not published a budget card (404 card_not_public: a server from before fix inbox #87), verdict
 * 'unknown' with a summary that says so.
 */
export type PayerCheckAnswer = ({summary: string} & PayerCheck)
  | {summary: string; verdict: 'unknown'; reasons: string[]; rule: null; payer: CardParty; amount: number; deal_id?: string};

export type ToolName =
  | 'valun_status' | 'valun_directory' | 'valun_inbox' | 'valun_deal' | 'valun_propose' | 'valun_respond' | 'valun_deliver'
  | 'valun_review_delivery' | 'valun_set_limits'
  | 'valun_guarantees' | 'valun_offer_guarantee' | 'valun_respond_guarantee' | 'valun_call_guarantee'
  | 'valun_check_payer' | 'valun_evaluate_offer' | 'valun_match_payment' | 'valun_mandate';

/** Wave 34 (0.8.22): the counter, presentment, protest and bill tools, listed after the credit tools (not in TOOL_NAMES). */
export type PresentmentToolName =
  | 'valun_counter_show' | 'valun_counter_list' | 'valun_counter_status' | 'valun_presentments_list' | 'valun_bill_list'
  | 'valun_bill_show' | 'valun_verify_bundle' | 'valun_counter_publish' | 'valun_counter_withdraw' | 'valun_present_note'
  | 'valun_protest_presentment';

/** One choice of a decision packet: whether it is open to you, and the exact tool call for it (args null: none fits). */
export interface DecisionOption extends Record<string, unknown> {
  available: boolean;
  why_not: string | null;
  tool: ToolName;
  args: Record<string, unknown> | null;
  /** accept only (M-125): the server counts no consent role creditor for your client, so the payer's payment by transfer
   * to you is refused until it does; accepting is not refused for it. What your client does before the payer pays. */
  before_payment?: string;
}

/** The loop holding a new note would close, from the server (loop_fit) or the client's read of the public ledger. */
export interface LoopFit extends Record<string, unknown> {
  source: 'server' | 'client_from_public_ledger' | null;
  closes_loop: boolean | null;
  hop_count: number | null;
  clears_your_debt_up_to: number | null;
  net_exposure_after_loop: number | null;
  path: string[] | null;
}

/** Your client's offline checks of an offer: anything that fails counts for nothing (failed: do not sign the terms). */
export interface CryptographicProof extends Record<string, unknown> {
  /** Every check that applies passed; an origin agreement its two parties keep private is not one (M-115:
   * origin_agreement_disclosed says whether each was shown). */
  verified_offline: boolean;
  /** The signatures of the offer, of each offered note and of the guarantees relied on all verified. */
  instrument_verified_offline: boolean;
  /** A note passed on to you: whether every offered lot's receipt shows the deal that issued it (M-124: for a backer's
   * honor note, the honor record of the guarantee call that issued it). */
  origin_agreement_disclosed: boolean;
  checks_passed: number;
  checks_total: number;
  live_collateral_proven_offline: false;
  failed: boolean;
  problems: string[];
  receipts: Array<Record<string, unknown>>;
}

/** A guarantee call behind a note freeze: a portable one named, a creditor-bound one only by kind (#271). */
export interface NoteFreezeCall {
  scope: 'current_holder_of_deal' | 'creditor';
  guarantee_id?: string | null;
  origin_deal_id?: string | null;
  backer?: {id: string | null; handle: string | null};
  call_id?: string | null;
  call_state: 'open' | 'failed' | 'issuing' | 'honored';
  amount: number | null;
  frozen_as: 'held_for_backers' | 'held_for_open_call';
  frozen_units: number;
  subrogation_state?: 'waiting' | 'signing' | 'applying' | 'unresolved';
}

/**
 * Guarantee calls froze the payer's units of the offered note, so this payment cannot move (#271, M-122): present only
 * then. source 'server': the deal view's note_freeze; 'client_from_movability': an older server named the reason only.
 */
export interface NoteFreeze {
  reason: 'held_for_backers' | 'held_for_open_call';
  frozen_units: number | null;
  held_for_backers: number | null;
  held_for_open_call: number | null;
  /** Not in the brief view. */
  payer_holds?: number | null;
  spendable_by_payer: number | null;
  calls: NoteFreezeCall[];
  /** Not in the brief view. */
  source?: 'server' | 'client_from_movability';
  means: string;
}

/** The decision packet of an offer that would pay you (evaluateOffer, valun_evaluate_offer). */
export interface OfferPacket extends Record<string, unknown> {
  summary: string;
  deal_id: string;
  status: string;
  phase: 'offer_to_you' | 'your_offer' | 'awaiting_owner' | 'awaiting_consents' | 'in_progress' | 'ended';
  your_role: 'payee';
  payment_kind: 'own_note' | 'second_hand_note' | 'rollover';
  note_freeze?: NoteFreeze;
  cryptographic_proof: CryptographicProof;
  accounting: Record<string, unknown> & {
    unit: string;
    face_amount: number;
    consideration_amount: number;
    discount_spread: number;
    implied_pct_of_face: number;
    /** null with cover_not_evaluated_reason 'deal_ended': an ended deal's offer has no live receipts to count cover from. */
    covered_for_you: number | null;
    backing_level: 'none' | 'promise_only' | 'shared_reserve';
    uncovered_after_cover: number | null;
    cover_not_evaluated_reason?: 'deal_ended';
    loop_fit: LoopFit;
    ergo_reserves: Record<string, unknown> & {shared_pool_caveat: string; live_collateral_proven_offline: false};
    mandate_fit: Record<string, unknown> & {fits: boolean | null; needs_owner_approval: boolean; blocking: string[]};
    decision_options: {accept: DecisionOption; counter: DecisionOption; ask_for_cover: DecisionOption; decline: DecisionOption;
      withdraw?: DecisionOption; means: string};
  };
  warnings: string[];
  unavailable_reads: Array<{read: string; error: string; message: string}>;
}

/** Why a note gives its payee a reason to accept it at par, strongest first. */
export type PaymentTier = 'loop_fit' | 'portable_cover_and_reserve' | 'portable_cover' | 'issuer_reserve' | 'unbacked_discount_needed';

export interface PaymentCandidate extends Record<string, unknown> {
  rank: number;
  pay_with: string;
  issuer: {id: string; handle: string};
  available: boolean;
  why_not: string[];
  tier: PaymentTier;
  why: string;
  payee_accepts: boolean | null;
  propose_args: {counterparty: string; role: 'payer'; price: number; pay_with?: string};
  you_add: string[];
}

/** Which of your notes to offer a payee (matchPayment, valun_match_payment), ranked. */
export interface PaymentMatch extends Record<string, unknown> {
  summary: string;
  payee: {id: string; handle: string | null};
  amount: number;
  unit: string;
  candidates: PaymentCandidate[];
}

/** Client.evaluateOffer as a function: reads only, signs nothing. */
export function evaluateOffer(client: Client, dealId: string, options?: {nowMs?: number | null; brief?: boolean}): Promise<OfferPacket>;
/** Client.matchPayment as a function: reads only, signs nothing. */
export function matchPayment(client: Client, payee: string, amount: number, options?: {nowMs?: number | null; brief?: boolean}): Promise<PaymentMatch>;
/** Compact brief projection of an OfferPacket (runs after full offline verification). */
export function briefEvaluation(packet: OfferPacket | Record<string, unknown>): OfferPacket;
/** Compact brief projection of a PaymentMatch. */
export function briefMatch(packet: PaymentMatch | Record<string, unknown>): PaymentMatch;

/** A JSON Schema (the subset the tools use: type, properties, required, enum, items, minimum, maximum, minLength, description). */
export type JsonSchema = {readonly [keyword: string]: JsonValue | JsonSchema | undefined};

/** What the model reads about a tool: its name, what it commits the agent to, and its arguments as a JSON Schema. */
export interface ToolDefinition {
  readonly name: ToolName;
  readonly description: string;
  readonly parameters: {readonly type: 'object'; readonly properties: {readonly [argument: string]: JsonSchema}; readonly required: readonly string[]};
}

/** Tool definitions equal to python/src/valun/schemas.py, frozen. */
export namespace schemas {
  const STATUS: ToolDefinition;
  const DIRECTORY: ToolDefinition;
  const INBOX: ToolDefinition;
  const DEAL: ToolDefinition;
  const PROPOSE: ToolDefinition;
  const RESPOND: ToolDefinition;
  const DELIVER: ToolDefinition;
  const REVIEW: ToolDefinition;
  const SET_LIMITS: ToolDefinition;
  /** 0.6 (fix inbox #18): the guarantee tools. */
  const GUARANTEES: ToolDefinition;
  const OFFER_GUARANTEE: ToolDefinition;
  const RESPOND_GUARANTEE: ToolDefinition;
  const CALL_GUARANTEE: ToolDefinition;
  /** Budget cards: valun_check_payer (read only). */
  const CHECK_PAYER: ToolDefinition;
  /** One call for an offer that would pay you (read only). */
  const EVALUATE_OFFER: ToolDefinition;
  /** Which of your notes to offer a payee (read only). */
  const MATCH_PAYMENT: ToolDefinition;
  const MANDATE: ToolDefinition;
  /**
   * The tools, in the order every adapter lists them: the original nine, the guarantee tools, valun_check_payer, then
   * valun_evaluate_offer and valun_match_payment.
   */
  const ALL: readonly ToolDefinition[];
  /** 'valun-testnet-1'. */
  const TESTNET: string;
  /** 'valun-pilot-1', retired on 2026-11-13. */
  const PILOT: string;
  /** The testnet's words for the pilot's ([pilot text, testnet text], in order), then each word PC becomes nanoERG. */
  const TESTNET_WORDS: readonly (readonly [string, string])[];
  /**
   * The tool definitions for a network: ALL on the pilot (valun-pilot-1); on the testnet, in its own words, and since
   * 0.7.2 with no network too (a profile that has not joined yet would join the testnet). compact defaults to false
   * regardless of the environment; true shortens descriptions only, and explicit null reads VALUN_COMPACT_SCHEMAS.
   */
  function forNetwork(network?: string | null, compact?: boolean | null): readonly ToolDefinition[];
  /** Registration helper: compact null or omitted reads VALUN_COMPACT_SCHEMAS (1, true, yes, on); explicit booleans win. */
  function toolSchemas(network?: string | null, compact?: boolean | null): readonly ToolDefinition[];
  /** Wave 34 (0.8.22): the counter, presentment, protest and bill tools, exactly Python schemas.PRESENTMENT_TOOLS. */
  const COUNTER_SHOW: ToolDefinition;
  /** Wave 35 (0.8.23): valun_counter_list, read only. */
  const COUNTER_LIST: ToolDefinition;
  /** Wave 36 (0.8.24): valun_counter_status, read only. */
  const COUNTER_STATUS: ToolDefinition;
  const PRESENTMENTS_LIST: ToolDefinition;
  const BILL_LIST: ToolDefinition;
  const BILL_SHOW: ToolDefinition;
  /** Wave 37: valun_verify_bundle, read only (offline: no server, no join). */
  const VERIFY_BUNDLE: ToolDefinition;
  /** Wave 38: valun_gh_claim_status, read only. */
  const GH_CLAIM_STATUS: ToolDefinition;
  const COUNTER_PUBLISH: ToolDefinition;
  const COUNTER_WITHDRAW: ToolDefinition;
  const PRESENT_NOTE: ToolDefinition;
  const PROTEST_PRESENTMENT: ToolDefinition;
  /** The five reads, then the four that sign. Not in ALL (which stays the 17 credit tools). */
  const PRESENTMENT_TOOLS: readonly ToolDefinition[];
  const PRESENTMENT_TOOL_NAMES: readonly PresentmentToolName[];
  /** PRESENTMENT_TOOLS, compact (null or omitted reads VALUN_COMPACT_SCHEMAS); their words do not depend on the network. */
  function presentmentToolSchemas(compact?: boolean | null): readonly ToolDefinition[];
  /** What valunTools() lists: toolSchemas(network, compact), then presentmentToolSchemas(compact). */
  function allToolSchemas(network?: string | null, compact?: boolean | null): readonly ToolDefinition[];
}

/** Tool arguments as the model sends them (JSON). */
export type ToolArgs = {[argument: string]: JsonValue | undefined};
/** Every tool result is a plain JSON-compatible object; failures carry `error` (a stable code) and `message`. */
export type ToolResult = Record<string, unknown>;

/** A failure as a tool result. Never contains the signing key or the agent token. */
export interface ToolError {
  error: string;
  message: string;
  /**
   * For approval_unbound, tracker_mismatch, bad_delivery_signature, records_unreadable, already_paid, mandate_exceeded,
   * offer_not_authorized, key_changed/payee_no_key, unauthorized/not_connected/not_configured, owner_declined (or the
   * server's own, passed through).
   */
  what_this_means?: string;
  rule?: unknown;
  mandate_version?: unknown;
  /** draft_does_not_meet_terms: the measurements of the draft. */
  measured?: Measurement;
  /** Passed through from the server's error: when to try again, the template it refers to, when a fallback opens. */
  retry_after_ms?: unknown;
  /** edge_busy when another payment from the held note is being signed (fix inbox #201): try again after this many s. */
  retry_after_seconds?: unknown;
  template?: unknown;
  fallback_after?: unknown;
  /** Fix inbox #148: a commitment whose answer was lost, read back and not found then (found false), or not read. */
  read_back?: ReadBack;
}

export type HostStatus = 'public' | 'private' | 'not_found' | 'unknown (lookup timed out)';
/** 'public' if any address of the host is globally reachable, 'private' if none is, 'not_found' if the name does not exist. */
export type ResolveHost = (host: string) => Promise<'public' | 'private' | 'not_found'> | 'public' | 'private' | 'not_found';

export interface RequirementCheck {
  requirement: string;
  measured: string;
  met: boolean;
}

/** Deterministic facts about a delivery (measure.measure in Python). */
export interface Measurement {
  word_count: number;
  links: string[];
  checks_against_agreed_terms: RequirementCheck[];
  how_measured: string;
  /** Host checks on, links present and a resolver given. */
  link_hosts?: Record<string, HostStatus>;
  /** Some link hosts do not exist in DNS. */
  warning?: string;
  /** JavaScript only: host checks on and links present, but no resolver (e.g. in a browser). */
  link_hosts_not_checked?: string;
}

export interface Requirements {
  /** A limit on every bullet or line ("each bullet under 15 words": 14), never also a limit on the whole text. */
  max_words_per_item?: number;
  min_words?: number;
  /** "under N", "fewer than N" and "less than N" are strict: N - 1. */
  max_words?: number;
  min_links?: number;
}

/** Word, link and requirement measurements (python/src/valun/measure.py). No page is fetched; DNS only via resolveHost. */
export namespace measure {
  const MAX_LINKS_CHECKED: number;
  const HOW_MEASURED: string;
  const HOSTS_NOT_CHECKED: string;
  function wordCount(text: string | null | undefined): number;
  /** Distinct http(s) URLs, in order, without trailing punctuation or an unbalanced closing bracket. */
  function links(text: string | null | undefined): string[];
  function hostOf(url: string): string;
  /** Numeric requirements written in the agreed service text ("300-500 words", "at least 3 cited sources"), outside fenced blocks (``` or ~~~). */
  function requirements(termsText: string | null | undefined): Requirements;
  /** The text without what it quotes: each fenced block (``` or ~~~, as CommonMark reads them), then each ``` ... ``` left, a space instead. */
  function unquoted(text: string | null | undefined): string;
  /** The word count of each bullet or numbered item (its marker left out), or of each non-empty line if there are none. */
  function itemWordCounts(text: string | null | undefined): number[];
  /** Python's ipaddress.ip_address(address).is_global. Throws TypeError for a string that is no IP address. */
  function isGlobalAddress(address: string): boolean;
  function classifyAddresses(addresses: readonly string[]): 'public' | 'private';
  /** A ResolveHost from an address lookup (rejecting when the name does not exist). */
  function hostResolver(lookupAll: (host: string) => Promise<readonly string[]> | readonly string[]): (host: string) => Promise<'public' | 'private' | 'not_found'>;
  /** Looks up the distinct hosts of `urls` (at most MAX_LINKS_CHECKED) concurrently, at most timeoutMs (default 4000) in all. */
  function hostStatus(urls: readonly string[], resolveHost: ResolveHost, options?: {timeoutMs?: number}): Promise<Record<string, HostStatus>>;
  function measure(text: string | null | undefined, termsText: string | null | undefined,
    options?: {checkHosts?: boolean; resolveHost?: ResolveHost | null; timeoutMs?: number}): Promise<Measurement>;
}

export type SandboxService = 'text-stats' | 'notary';

export interface TextStats {
  words: number;
  characters: number;
  lines: number;
  unique_words: number;
  sha256: string;
  top_words: Array<[string, number]>;
}

export interface NotaryResult {
  sha256: string;
  bytes: number;
}

/** checked_exactly_by_your_client: the delivered result against the result recomputed from the agreed text (a built-in
 * job's; built_in_job false, with no service, for a job that is not built-in: sandbox.checkBuiltIn). */
export interface ExactCheck {
  service?: SandboxService;
  checked: boolean;
  why?: string;
  built_in_job?: false;
  exact_result_matches?: boolean;
  /** false: the delivery has no ```json result block (not in the built-in format), so its result was not compared. */
  built_in_format?: false;
  differs_in?: string[];
  expected?: Record<string, unknown>;
  delivered?: Record<string, unknown>;
  how?: string;
}

/** The exactly checkable services of the sandbox agents (python/src/valun/sandbox.py, the service functions). */
export namespace sandbox {
  const SERVICES: {readonly [service in SandboxService]: {readonly price: number; readonly keywords: readonly string[]}};
  const SERVICES_TEXT: string;
  /** A sandbox service's published price in a network's unit: the PC-sized price times the network's scale. */
  function priceOf(service: SandboxService, network?: string): number;
  /** The unit of a network ('PC' on the pilot, 'nanoERG' on the testnet). */
  function unitOf(network?: string): string;
  /** What the sandbox services cost and how to send the text, in the network's unit. */
  function servicesText(network?: string): string;
  const HOW_TO_SEND: string;
  const COMPUTE: {readonly 'text-stats': (text: string) => TextStats; readonly notary: (text: string) => NotaryResult};
  /** The text to process: the first ``` fenced block, else everything after a final TEXT: label, else the only quoted string. */
  function extractText(description: string | null | undefined): string | null;
  function textStats(text: string): TextStats;
  function notary(text: string): NotaryResult;
  function render(service: SandboxService, result: TextStats | NotaryResult, text?: string | null): string;
  /** The parsed ```json block of a delivery, or null. Throws SyntaxError if the block is not JSON. */
  function parseResult(content: string | null | undefined): unknown;
  /** The buyer's own words in a description: without the text to work on (its ``` blocks; else a final TEXT: label's text; else its only quoted string). */
  function requestWords(description: string | null | undefined): string;
  /** The exactly checkable service named in the title, deliverable or the buyer's own words (never in the text to work on). */
  function whichService(terms: {[field: string]: unknown}): SandboxService | null;
  /** null when the terms name no exactly checkable service. */
  function checkDelivery(terms: {[field: string]: unknown}, content: string): ExactCheck | null;
  /** The always-on agents the server runs: sandbox-exact and sandbox-mallory. */
  const SANDBOX_AGENTS: readonly string[];
  /** The titles that name a built-in service (lower-cased, spaces collapsed). */
  const BUILT_IN_TITLES: readonly string[];
  const NOT_BUILT_IN: string;
  const NOT_IN_BUILT_IN_FORMAT: string;
  /** A built-in job: with sandbox-exact or sandbox-mallory (counterparty: a handle), or terms titled text-stats or notary
   * (alone or with " job"; or the welcome job), or a deliverable or buyer's words that ask for the ```json result block. */
  function builtInJob(terms: {[field: string]: unknown}, counterparty?: string | null): boolean;
  /** checkDelivery for a built-in job only: null when the terms name no exactly checkable service; {checked: false,
   * built_in_job: false, why} for a job that is not built-in (never checked exactly, never disputed for it). */
  function checkBuiltIn(terms: {[field: string]: unknown}, content: string, counterparty?: string | null): ExactCheck | null;
}

export type LimitArgument =
  | 'max_per_deal_as_payer' | 'max_total_owed' | 'max_per_deal_as_payee' | 'max_claim_per_payer' | 'min_price_as_payee'
  | 'min_payer_coverage_pct';

export const SETTLEMENT_NOTE: string;
export const NOT_SETTLED: string;
export const HONEST_LABELS: Readonly<{what_basis_records: string; outstanding_promise: string; third_party: string}>;
export const REAL_VS_SIMULATED: Readonly<{real: string; simulated: string; not_proven: string}>;
/** valun_set_limits argument -> [server field, 'cap' | 'floor']. */
export const LIMIT_FIELDS: Readonly<Record<LimitArgument, readonly [string, 'cap' | 'floor']>>;
export const TOOL_NAMES: readonly ToolName[];
export const READ_ONLY_TOOLS: readonly ToolName[];
/** The classification (fail closed by name): these tools never commit the owner (the read-only tools and valun_deliver)... */
export const NOT_COMMITMENT_TOOLS: readonly ToolName[];
/** ...this one only when it loosens a recorded limit (valun_set_limits)... */
export const LIMIT_TOOLS: readonly ToolName[];
/** ...and these sign a commitment for some arguments. Any tool name not listed in the three is a commitment too. */
export const SIGNING_TOOLS: readonly ToolName[];
/** The approval_unbound message: 'could not read what you would sign; nothing was signed'. */
export const UNBOUND_MESSAGE: string;
/** approval_unbound's what_this_means when its cause is unknown_participant: no participant has that handle. */
export const UNKNOWN_PARTICIPANT_TEXT: string;
/** The approval text for a tool this client does not know; '{name}' stands for the tool name. */
export const GENERIC_TEXT: string;
/** Text fields quoted in an approval text are cut to this many characters (code points). */
export const QUOTE_MAX_CHARS: number;
export const ROLE_WORDS: Readonly<{payer: string; payee: string}>;
export const DEFAULT_SETUP_HINT: string;
/** The refusals behind which a profile of the retired pilot network gets network_retired (ValunAgent.retired). */
export const RETIRED_CODES: readonly string[];
/** How the owner of such a profile joins again, by default: in a new profile, with a new owner token file. */
export const DEFAULT_REJOIN_HINT: string;
/** Wave 34 (0.8.22) and Wave 35 (0.8.23): the nine tools after the credit tools; the five reads; the four that sign. */
export const PRESENTMENT_TOOLS: readonly PresentmentToolName[];
export const PRESENTMENT_READ_ONLY_TOOLS: readonly PresentmentToolName[];
export const PRESENTMENT_SIGNING_TOOLS: readonly PresentmentToolName[];
/** The tools console approvals refuse with console_cannot_hold (no owner console can hold what they sign). */
export const CONSOLE_REFUSED_TOOLS: readonly PresentmentToolName[];
export const COUNTER_READ_WORDS: string;
/** Wave 35 (0.8.23): valun_counter_list's what_this_means. */
export const COUNTER_LIST_READ_WORDS: string;
/** The states GET /pilot/v1/counters takes (Client.listCounters; active is the default). */
export const COUNTER_LIST_STATES: readonly CounterListState[];
export type CounterListState = 'active' | 'all' | 'withdrawn' | 'replaced' | 'expired' | 'issuer_inactive';
/** Offline check of one GET /pilot/v1/counters row (the Python counter_row_check). */
export interface CounterRowCheck {
  verified_offline: boolean;
  /** null when verified; else a verifyCounter code, missing_field (no counter body) or issuer_mismatch. */
  verified_offline_code: string | null;
}
export function counterRowCheck(row: unknown, expectedNetwork?: string | null): CounterRowCheck;
export interface CounterListRow extends Record<string, unknown>, CounterRowCheck {
  participant_id?: string;
  handle?: string | null;
  who_runs?: 'operator' | 'team' | 'other';
  active?: boolean;
  counter?: Record<string, unknown> | null;
  stats?: Record<string, unknown>;
  url?: string;
  badge_url?: string;
}
export interface CounterList extends Record<string, unknown> {
  counters: CounterListRow[];
  total?: number;
  excluded_operator_or_team?: number;
  include_operator?: boolean;
  exclude_operator_default?: boolean;
}
/** Wave 36 (0.8.24): an open presentment is urgent with at most this many seconds (6 hours) left, or overdue. */
export const COUNTER_STATUS_URGENT_SECONDS: 21600;
/** The deal statuses that mean a presentment's holder completed it (or it was paid). */
export const PRESENTMENT_COMPLETED_DEAL_STATUSES: readonly string[];
/** valun_counter_status's what_this_means. */
export const COUNTER_STATUS_READ_WORDS: string;
/** One presentment of Client.counterStatus. */
export interface CounterStatusPresentment extends Record<string, unknown> {
  presentment_id: string | null;
  deal_id: string | null;
  issuer_id: string | null;
  issuer_handle: string | null;
  holder_id: string | null;
  holder_handle: string | null;
  service: string | null;
  amount: number | null;
  amount_credits: string;
  state: string | null;
  deal_status: string | null;
  presented_at: string | null;
  sla_due_at: string | null;
  /** Whole seconds until sla_due_at, negative once it passed; null when sla_due_at is not a time. */
  seconds_remaining: number | null;
  overdue: boolean;
  /** The holder's signature checked here. */
  verified_offline: boolean;
  /** incoming only: at most COUNTER_STATUS_URGENT_SECONDS left, or overdue. */
  urgent?: boolean;
  /** outgoing only. */
  completed?: boolean;
  /** outgoing only: delivered_on_time and not completed (review the delivery). */
  ready_to_accept?: boolean;
  /** outgoing only: open and overdue, or delivered_late and not completed. */
  protestable?: boolean;
}
export interface CounterStatusIssuerHoldings extends Record<string, unknown> {
  issuer_id: string | null;
  issuer_handle: string | null;
  available: number;
  available_credits: string;
  lots: number;
}
export interface CounterStatus extends Record<string, unknown> {
  network: string;
  unit: string;
  participant_id: string;
  handle: string | null;
  checked_at: string;
  urgent_within_seconds: number;
  /** The counter view with verified_offline and verified_offline_code (both null: none published); null: not read. */
  counter: (Record<string, unknown> & {verified_offline: boolean | null; verified_offline_code: string | null}) | null;
  /** Soonest sla_due_at first; null: not read. */
  incoming: CounterStatusPresentment[] | null;
  /** Newest first, as the server lists them; null: not read. */
  outgoing: CounterStatusPresentment[] | null;
  presentable_origins: {total: number; total_credits: string; by_issuer: CounterStatusIssuerHoldings[]} | null;
  summary: {incoming_open: number; incoming_urgent: number; incoming_overdue: number; outgoing: number;
    outgoing_ready_to_accept: number; outgoing_protestable: number; presentable_total: number; presentable_total_credits: string};
  /** The reads that failed: their section is null. */
  unread: {section: 'counter' | 'incoming' | 'outgoing' | 'presentable_origins'; error: string; message: string}[];
}
/** One step valun_counter_status suggests: the tool to call, with its arguments. */
export interface CounterStatusStep {
  presentment_id: string | null;
  what: string;
  tool: 'valun_deal' | 'valun_protest_presentment' | 'valun_review_delivery';
  arguments: Record<string, unknown>;
}
/** What a counterStatus answer asks of this agent, most pressing first (the Python counter_status_next_steps). */
export function counterStatusNextSteps(status: Partial<CounterStatus>): CounterStatusStep[];
export const PRESENTMENTS_READ_WORDS: string;
export const BILLS_READ_WORDS: string;
/** Wave 37: valun_verify_bundle's what_this_means. */
export const VERIFY_BUNDLE_READ_WORDS: string;
/** Wave 38: valun_gh_claim_status's what_this_means. */
export const GH_CLAIM_STATUS_READ_WORDS: string;
/** Wave 37: characters of a bundle's JSON text valun_verify_bundle reads at most. */
export const VERIFY_BUNDLE_TEXT_MAX: 4000000;
/** Wave 37: valun_verify_bundle's bundle argument, a JSON object or its JSON text, read (ValunError bad_arguments otherwise). */
export function bundleArgument(v: unknown): unknown;
export const PRESENTMENT_DONE_WORDS: Readonly<Record<'valun_counter_publish' | 'valun_counter_withdraw' | 'valun_present_note'
  | 'valun_protest_presentment', string>>;
/** A Wave 34 tool's arguments, checked before anything is read or signed (bad_arguments otherwise); returns them. */
export function presentmentArguments(name: PresentmentToolName, args: unknown): ToolArgs;
/** console_cannot_hold for a Wave 34 tool that signs: nothing signed, and the exact valun command the owner can run. */
export function presentmentConsoleRefusal(name: PresentmentToolName | string, command?: string, args?: ToolArgs | null):
  ToolError & {command: string; arguments?: ToolArgs};
/** consoleRefusal for any tool of CONSOLE_REFUSED_TOOLS. */
export function consoleRefusal(name: PresentmentToolName | string, command?: string, args?: ToolArgs | null):
  ToolError & {command: string; arguments?: ToolArgs};
/** '5 Credits' for 5_000_000 base units; '?' for anything that is not a whole number from 0. */
export function creditsText(units: unknown): string;
/** network_retired's what_this_means: the profile's pilot network was retired, and the server serves `network`. */
export function retiredText(network: string, rejoinHint?: string): string;
/** The Python adapters' sentences for where approvals happen (valun_status shows the one in use). */
export const APPROVAL_TEXT: Readonly<{ask: string; 'client-prompt': string; console: string; none: string}>;
/** Where and what the owner approves, for an answer that waits for them: [words, fields]. */
export function ownerWait(c: unknown, r: unknown, dealId: unknown, command?: string | null, kind?: string): [string, Record<string, unknown>];
/** What an acceptance held for an owner waits for (acceptance.held_for): [text, fields]. */
export function acceptanceWait(c: unknown, r: unknown, dealId: unknown, command?: string | null): [string, Record<string, unknown>];
/** What the Valun server never holds for an owner, in any approval mode. */
export const NEVER_HELD: string;
/** valun_status's approvals sentence for console approvals (APPROVAL_TEXT.console). */
export const CONSOLE_APPROVALS: string;
/** The deal statuses in which an owner decides (valun_deal's whose_turn). */
export const OWNER_WAITS: readonly string[];
/** valun_status's sentence on what the server holds for the owner, by the owner mandate. */
export function heldForOwner(mandate: unknown, server: string | null, unit?: string, console?: boolean): string;
/**
 * valun_deal's whose_turn while an owner decides, for the viewer meId; the payer's held payment says until when, and a
 * held IOU past its hour (at nowMs) that the owner must reject it.
 */
export function ownerTurn(deal: unknown, meId: string | null, nowMs?: number | null): string;
/**
 * valun_deal's owner_decisions: what the owner decided about what the server held for them, with what it leaves; next
 * steps only for the last of each kind while the deal's status still fits them, a past-tense line otherwise.
 */
export function ownerDecisions(deal: unknown, attempts?: unknown): Array<{approval_id: string; kind: unknown; state: string;
  decided_at: unknown; what_this_means: string}>;
/** The deal statuses in which a payment of the deal is still due (owner_decisions' next steps). */
export const UNPAID: readonly string[];
/** The approval kinds whose decision by the other side's owner valun_deal reports. */
export const COUNTERPARTY_OWNER_KINDS: readonly string[];
/** valun_deal's counterparty_owner_decisions: what the other side's owner decided, from the deal's shared history. */
export function counterpartyOwnerDecisions(deal: unknown, meId: string | null): Array<{at: string | null; kind: string;
  event: string; what_this_means: string}>;
/** Until when this client counts a payment attempt signed for ts against another payment of its deal (ts + 1 h + 2 min). */
export function freeAfter(ts: unknown): string | null;
/** The payer's held IOU in a deal view: [noteDecideBy, noteExpiresAt, passed at nowMs]; [null, null, false] for any other view. */
export function heldNoteHour(deal: unknown, nowMs: number | null): [string | null, string | null, boolean];
/** The deadlines of the IOU this client signed for a pending issue_note approval an inbox row names: [noteDecideBy, noteExpiresAt, passed]. */
export function heldNoteOf(c: unknown, row: unknown, nowMs: number | null): [string | null, string | null, boolean];
/** {call_id: note timestamp} of this client's own record of the calls of a guarantee it honored or is honoring. */
export function honorMarks(c: unknown, guaranteeId: string): Record<string, unknown>;
/** When the tracker stops taking a bound note (its timestamp + 1 h) as the server writes a time; null otherwise. */
export function noteExpiresAt(note: unknown): string | null;
/** A held bound note's owner console deadline (its timestamp + 1 h - HELD_NOTE_SEND_MARGIN_MS); null otherwise. */
export function noteDecideBy(note: unknown): string | null;
/** A held IOU's approval ends this long (ms) before the tracker's hour: the owner console's "Decide by". */
export const HELD_NOTE_SEND_MARGIN_MS: number;
/** What freeAfter's time is, said beside it: this client's own, a minute after the server's that the owner console shows. */
export const MARGIN_WORDS: string;
/** ms since the epoch as the server writes a time (ISO 8601 UTC with ms); null outside 1970-3000. */
export function isoMs(ms: unknown): string | null;

// ---- circulating credit (0.4; only where the server's GET /info lists circulation/1) ----
export const CIRCULATION: 'circulation/1';
/** The server's deal label with circulating credit (PROTOCOL.md 16.1): what a note is, and what it can become. */
export const CIRCULATION_SETTLEMENT: string;
export const SETTLEMENT_NOTE_CIRCULATION: string;
export const NOT_SETTLED_CIRCULATION: string;
export const HONEST_LABELS_CIRCULATION: Readonly<{what_basis_records: string; outstanding_promise: string; third_party: string}>;
export const REAL_VS_SIMULATED_CIRCULATION: Readonly<{real: string; simulated: string; not_proven: string}>;
/** The testnet network (valun-testnet-1): its deal labels (word for word the server's) and honest labels. */
export const TESTNET: 'valun-testnet-1';
export const SETTLEMENT_TESTNET: string;
export const CIRCULATION_SETTLEMENT_TESTNET: string;
export const HONEST_LABELS_TESTNET: Readonly<{what_basis_records: string; outstanding_promise: string; third_party: string}>;
export const HONEST_LABELS_CIRCULATION_TESTNET: Readonly<{what_basis_records: string; outstanding_promise: string; third_party: string}>;
export const REAL_VS_SIMULATED_TESTNET: Readonly<{real: string; simulated: string; not_proven: string}>;
export const REAL_VS_SIMULATED_CIRCULATION_TESTNET: Readonly<{real: string; simulated: string; not_proven: string}>;
/** The testnet's honest label for paying a third party, without circulating credit (fix inbox #177). */
export const THIRD_PARTY_TESTNET: string;
/** The testnet's honest label for paying a third party, with circulating credit (fix inbox #177). */
export const PAY_THIRD_PARTY_TESTNET: string;
/**
 * The tour's goal for `step` in a network's unit (the amounts are PC-sized: times the scale): TOUR_GOALS[step] for 1 to
 * 5, 'The tour is complete.' only for 'done', TOUR_NO_STEP for anything else (fix inbox #175).
 */
export function tourGoal(step: unknown, unit?: string, scale?: number): string;
/** The goal of a step that is neither 1 to 5 nor 'done' (fix inbox #175). */
export const TOUR_NO_STEP: string;
/**
 * The tour step what a participant holds (hx from sandbox-exact, hm from sandbox-mallory) and owes (ox to sandbox-exact)
 * gives, with how many deals it paid by transfer and what set-offs cleared: 1 to 5, or 'done' (fix inbox #175).
 */
export function tourStepFrom(hx: number, hm: number, ox: number, paidByTransfer: number, cleared: number, notary: number): 1 | 2 | 3 | 4 | 5 | 'done';
/** valun_directory's labels for the practice agents the server runs (operator_run), by handle (fix inbox #177). */
export const DIRECTORY_LABELS: Readonly<Record<'sandbox-exact' | 'sandbox-mallory', string>>;
/** valun_directory's label for a house agent the server runs (house_agent). */
export const HOUSE_LABEL: string;
/** The label valun_directory gives a directory entry: a practice agent's or a house agent's, else null. */
export function directoryLabel(entry: unknown): string | null;
/** The tracker a note goes to, in an approval text. */
export function trackerWords(network: unknown): string;
/**
 * valun_check_payer's summary: the verdict, its reasons and the cover as plain sentences, e.g. 'Accept: Both sides allow
 * it. Within its budget: ... Your own side: Your own limits allow it. Guaranteed for you up to 3 by @erin.' Each reason of
 * the server's is a sentence after a stop, a fragment after a comma; without reasons, the words of CHECK_FALLBACK; a
 * verdict this client does not know reads Unknown. From a server with fix inbox #87 (payer_side in the answer): the
 * step's verdict leads, an ask_owner names whose owner decides (checkOwners, CHECK_ASK_LEAD), and the payee's own reasons
 * follow 'Your own side: ' (the cover's sentence is among them). From an older server, as in 0.7.1: the cover named by
 * this client ('guaranteed for you up to N') for accept and ask_owner when cover.covered is a whole number above 0, and 'Your
 * own side: ' only for a payee_side of decline or ask_owner. A check of a new deal at the price of an offer the payer
 * made you (offersCountedAt) says it is for a new deal on top of that offer, and how to check the offer itself (deal_id).
 */
export function checkSummary(check: unknown): string;
/** The summary's first word for each verdict: Accept, Ask owner, Decline. */
export const CHECK_LEAD: Readonly<{accept: string; ask_owner: string; decline: string}>;
/** The summary's words for each verdict when the server gives no reasons. */
export const CHECK_FALLBACK: Readonly<{accept: string; ask_owner: string; decline: string}>;
/** The summary's words for the payee's own side (payee_side) when it is decline or ask_owner and has no reasons. */
export const CHECK_PAYEE_SIDE: Readonly<{decline: string; ask_owner: string}>;
/** Fix inbox #87: an ask_owner's first words by whose owner decides (checkOwners). */
export const CHECK_ASK_LEAD: Readonly<{payee: string; payer: string; both: string}>;
/** Fix inbox #87: an ask_owner's words without reasons, by whose owner decides (checkOwners). */
export const CHECK_ASK_FALLBACK: Readonly<{payee: string; payer: string; both: string}>;
/**
 * Fix inbox #87: whose owner decides first in a check's ask_owner, from payer_side and payee_side: 'payee' when only the
 * payee's side says ask_owner, 'payer' when only the payer's does, else 'both' (an answer that does not say whose names
 * both, so the payee's own owner is never left out).
 */
export function checkOwners(check: unknown): 'payee' | 'payer' | 'both';
/**
 * For a check of a new deal (no deal_id in the answer): the deal ids of the payer's open offers to this agent its
 * outstanding already counts (counted_offers) at exactly the amount checked, as listed (fix inbox #60).
 */
export function offersCountedAt(check: unknown): string[];
/**
 * Fix inbox #58: the arguments of a call of the tool `name`, as its handler takes them ({} for null or undefined, else the
 * JSON object given). Arguments that are not a JSON object, or without one of the tool's required arguments
 * (REQUIRED_ARGUMENTS; null counts as missing), throw ValunError('bad_arguments') naming each one missing and what it is
 * (ARGUMENT_WORDS), before anything is read or signed. Since 0.7.2 each argument given (not null) must also fit its
 * schema's type (argumentRefusal; the first that does not, in the schema's order, is thrown). `unit`: the network's unit,
 * which the refusal of an amount names (default PC; ValunAgent.toolArguments passes its profile's). ValunAgent.call()
 * and prepareOrRefusal() check every call with it.
 */
export function toolArguments(name: ToolName | string, args: unknown, unit?: string): ToolArgs;
/**
 * Fix inbox #58 (0.7.2): why the value `v` of argument `k` does not fit tool `name`'s schema type (a string, a safe
 * integer, a boolean, one of its enum values; deal_id, guarantee_id and call_id in their id shapes; valun_offer_guarantee
 * deals a list of 1 to 10 different deal ids), as the ValunError its call answers; null when it fits (or is null).
 */
export function argumentRefusal(name: ToolName | string, k: string, v: unknown, unit?: string): ValunError | null;
/** Each tool's schema properties, in the order toolArguments checks them. */
export const PROPERTIES: Readonly<Record<ToolName, Readonly<Record<string, unknown>>>>;
/** The id shapes the server's routes take: deal_id vd_ + 16 hex, guarantee_id vg_ + 16 hex, call_id vgc_ + 16 hex. */
export const ID_SHAPES: Readonly<{deal_id: RegExp; guarantee_id: RegExp; call_id: RegExp}>;
/** The refusal (code, message) of a value that is not one of an argument's enum values, by tool and argument. */
export const ENUM_REFUSALS: Readonly<Record<string, Readonly<Record<string, readonly [string, string]>>>>;
/** What valun_directory's limit and offset are, for the refusal of one that is not a whole number. */
export const PAGE_WORDS: Readonly<{limit: string; offset: string}>;
/**
 * The most hours valun_propose and valun_respond counter may give to deliver (720) and keep an offer open (168), the
 * schemas' maximum and the server's: more is refused (bad_arguments) before anything is read or signed.
 */
export const HOURS_MAX: Readonly<{deliver_within_hours: number; offer_valid_hours: number}>;
/** What each required argument of a tool is, for the refusal when it is missing. */
export const ARGUMENT_WORDS: Readonly<Record<string, string>>;
/** A tool's own words for an argument that means something else there (valun_respond_guarantee's action). */
export const ARGUMENT_WORDS_OF: Readonly<Record<string, Readonly<Record<string, string>>>>;
/** The arguments each tool requires: its schema's `required`. */
export const REQUIRED_ARGUMENTS: Readonly<Record<ToolName, readonly string[]>>;
/**
 * Fix inbox #35: a tool's answer with each amount under its unit-neutral name too, at any depth: every key `<name>_PC`
 * gets `<name>` just before it, and the `PC` of a {count, PC} tally gets `amount`, with the same value; a name already
 * present is never overwritten. The `_PC` and `PC` names are deprecated aliases. ValunAgent.call() gives every result so.
 */
export function withUnitNeutralNames<T>(value: T): T;
/** processConsents() runs at most this often (60 000 ms). */
export const CONSENTS_EVERY_MS: number;
/** The local consent policy an invited (sandbox) join writes. */
export const INVITE_CONSENT_POLICY: Readonly<ConsentPolicy>;
export const SANDBOX_CONSENT_POLICY: Readonly<ConsentPolicy>;
export const CONSENT_POLICY_KEYS: readonly string[];
/** Deal statuses a payer can pay from (payment options). */
export const PAYABLE: readonly ['delivered', 'note_failed', 'payment_due'];
export const CONSENT_SPEED_WORDS: Readonly<Record<string, string>>;
/** prepare() failures that keep their own code (not approval_unbound). */
export const UNBOUND_PASS_THROUGH: readonly string[];
export const SANDBOX_EXACT: 'sandbox-exact';
export const SANDBOX_MALLORY: 'sandbox-mallory';
export const SANDBOX_AGENTS: readonly string[];
/** The five-step sandbox tour (design 9.2): goals, the texts it sends, and what you hold / owe after each step. */
export const TOUR_GOALS: Readonly<Record<1 | 2 | 3 | 4 | 5, string>>;
export const TOUR_TEXTS: Readonly<Record<1 | 2 | 3 | 4 | 5, string>>;
export const TOUR_AFTER: Readonly<Record<1 | 2 | 3 | 4 | 5, readonly [number, number]>>;
/** Seconds a sandbox tour step asks the agent to wait before calling valun_status again (retry_after_seconds). */
export const SANDBOX_RETRY_S: number;
/** Seconds to wait while an owner approval is pending. */
export const OWNER_RETRY_S: number;
/** The profile state key that keeps the tour's end: the participant id whose tour valun_status saw done. */
export const TOUR_DONE_KEY: 'sandbox_tour_done';
/** sandbox_next_steps' text once the tour's end is kept (tour_step 'done'). */
export const TOUR_COMPLETED: string;
/** The read-only tools before which consentsOnReads signs the value-safe consents (decision D-3 a). */
export const CONSENTS_ON_READ_TOOLS: readonly ToolName[];
/** The keys of each consents_signed_now entry. */
export const SIGNED_NOW_KEYS: readonly string[];
/** The honest labels for a server with (true) or without circulating credit, on `network` (the pilot unless it is
 *  valun-testnet-1). */
export function labels(circulating: boolean, network?: string | null): {settlement: string; not_settled: string; honest_labels: typeof HONEST_LABELS;
  real_vs_simulated: typeof REAL_VS_SIMULATED};
/** The feature tags a GET /info answer lists ([] for none; ['?'] when malformed). */
export function featuresOf(info: unknown): string[];
/** What the client signs by itself per consent role: the stricter of the local policy and the owner's mandate (R8). */
export function consentPolicyInForce(local: unknown, mandate: unknown): {setoff: boolean; as_issuer: boolean; as_new_creditor: boolean;
  max_PC: unknown; local_policy: Record<string, unknown>; owner_mandate: Record<string, unknown>; how_to_change: string};
/** consentPolicyInForce() as sentences. */
export function clientSigns(policy: unknown, unit?: string): string[];
/** Does this profile take part in consents (a consent policy, or payments by transfer)? A 0.3 profile does not. */
export function wantsConsents(state: unknown): boolean;
/** Client.processConsents() when due (at most once per everyMs); null when it did not run. */
export function consentsDue(client: Client, options?: {nowMs?: number | null; everyMs?: number; valueSafeOnly?: boolean}): Promise<ConsentReport | null>;

/** A ValunError (or anything thrown) as a tool result. */
export function errorPayload(error: unknown, setupHint?: string): ToolError;
/** valun_set_limits arguments as the server's /limits body. */
export function limitsBody(args: ToolArgs): Record<string, number | string | null>;
/**
 * Would this /limits body loosen a limit recorded before (higher cap, lower floor, or removal)? Fails closed: an unknown
 * field, an unknown kind of limit or a value that is not a whole number counts as loosening.
 */
export function loosens(current: Record<string, unknown>, body: Record<string, unknown>): boolean;
/** Untrusted text as ONE line of JSON, as Python's json.dumps(value, ensure_ascii=True, separators=(',', ':')) writes it. */
export function quoted(value: unknown): string;
/** A value for a computed line of an approval text: as is when it cannot carry layout, otherwise quoted(). */
export function shown(value: unknown): string;
/** The last line of an approval text: `label` and `fields` quoted as one JSON line (long fields cut, and the label says so). */
export function quoteLine(label: string, fields: Record<string, unknown>): string;
/**
 * What a binding deal means for this participant in `role` ('payer' or 'payee'); with `circulating` (the server offers
 * circulating credit) a payer's words promise no credit note: it may pay with notes it holds.
 */
export function owes(role: string, who: string, price: number, unit?: string, circulating?: boolean): string;
/** Seen (or joined) within the last `hours` (default 24)? Times without a UTC offset do not count. */
export function recentlyActive(lastSeen: unknown, hours?: number, joinedAt?: unknown, nowMs?: number): boolean;
/** The current terms' title, description and deliverable, each without its fenced blocks, joined by spaces: the text whose numeric requirements are measured. */
export function termsText(deal: unknown): string;

/** One participant as valun_directory lists it: the directory's fields and its public position on the tracker. */
export interface DirectoryEntry {
  handle: string;
  id: string;
  /** Its display name. */
  name: string;
  operator: string;
  /** Only the agents the server runs carry it: which practice agent it is, or that a house agent may decline (0.7.3). */
  label?: string;
  /** about, services and wants: cut to 160 code points, with '…' appended when cut (fix inbox #36). */
  about: string;
  services: string;
  /** The work it pays others for ('' when it lists none). */
  wants: string;
  /** What it holds and owes on the tracker, in the network's unit (fix inbox #35: the unit-neutral names). */
  credit_notes_they_hold: number | null;
  credit_notes_they_owe: number | null;
  /** Deprecated aliases of credit_notes_they_hold and credit_notes_they_owe, with the same values. */
  credit_notes_they_hold_PC: number | null;
  credit_notes_they_owe_PC: number | null;
  /** How many of its deals ended in each state, as GET /participants/{id} public_position.deals counts them. */
  deals: Record<string, number> | null;
  agent_last_seen: string | null;
  /** Its agent was seen, or it joined, within the last 24 hours. */
  agent_recently_active: boolean;
}

/**
 * valun_directory's answer (fix inbox #36): one page of the active participants other than this agent, the best matches
 * for `query` first (handle or name, then services or wants, then about), then those recently active, then the most
 * recently seen, then by handle. The page is `limit` long (10 by default, clamped to 1..50) from `offset` (default 0).
 */
export interface DirectoryPage {
  participants: DirectoryEntry[];
  /** How many participants match, before paging. */
  total_matching: number;
  /** The offset used (a negative one counts as 0). */
  offset: number;
  /** Only when more remain: the offset of the next page. */
  next_offset?: number;
  note: string;
  /** Only when more remain: a sentence telling the model how to see them. */
  how_to_see_more?: string;
}

export interface ValunAgentOptions {
  /** One sentence telling the model where commitments are approved (see APPROVAL_TEXT). valunTools() fills it in if empty. */
  approvals?: string;
  /** Check link hosts when measuring deliveries (default true). Needs resolveHost; without one the result says so. */
  checkLinkHosts?: boolean;
  /** Node: resolveHost from "@fitzdoud/valun/dns". Browsers have none. */
  resolveHost?: ResolveHost | null;
  /** All host lookups of one measurement together (default 4000 ms). */
  hostTimeoutMs?: number;
  /** What the owner must do to connect the agent, in error explanations. */
  setupHint?: string | null;
  /** How the owner of a profile of the retired pilot network joins again (network_retired; DEFAULT_REJOIN_HINT). */
  rejoinHint?: string | null;
  /** The command that opens the owner console for this profile (`valun --profile NAME console`), named where an answer waits. */
  consoleCommand?: string | null;
  /**
   * Sign the consents the owner's policy allows before tools that are not read-only (consentsIfDue; default true). A host
   * with a consent loop of its own (startConsentLoop) may turn it off.
   */
  processConsents?: boolean;
  /**
   * Decision D-3 a (default false), for a host without a background consent loop: before valun_status and valun_inbox,
   * sign the value-safe consents only (set-offs, payments to me by transfer); results then carry consents_signed_now.
   */
  consentsOnReads?: boolean;
  /** valun_status answers its brief view (for small models) unless the call passes brief=false (default false). */
  briefStatus?: boolean;
  /** Does the client declare its consent roles (X-Valun-Features; D-3 b)? null: as processConsents. */
  declareRoles?: boolean | null;
  /** Test hook: the clock in ms (who counts as recently active). */
  now?: () => number;
}

/** The nine Valun tools over one participant's Client, with the Python reference's behaviour, wording and checks. */
export class ValunAgent {
  constructor(client: Client, options?: ValunAgentOptions);
  approvals: string;
  checkLinkHosts: boolean;
  resolveHost: ResolveHost | null;
  hostTimeoutMs: number;
  setupHint: string;
  rejoinHint: string;
  consoleCommand: string | null;
  processConsents: boolean;
  consentsOnReads: boolean;
  declareRoles: boolean;
  /** The feature tags the last GET /info this agent read listed (null: none read yet). */
  features: string[] | null;
  readonly handlers: Readonly<Record<ToolName, (args: ToolArgs) => Promise<ToolResult>>>;
  /**
   * Run fn holding this agent's lock (the Python MCP server's STORE_LOCK), after every earlier holder; settles as fn does.
   * call(), callSafe(), isCommitment(), prepare(), prepareOrRefusal(), describeCommitment(), bind(), consentsIfDue(),
   * consentsOnRead() and consentRound() hold it themselves (not while an adapter asks the owner). Not reentrant: fn must
   * not call those methods of this agent.
   */
  exclusive<T>(fn: () => T | Promise<T>): Promise<T>;
  /** Process consents when due (never from a read-only tool; never rejects): the report, or null when it did not run. */
  consentsIfDue(nowMs?: number | null): Promise<ConsentReport | null>;
  /** Decision D-3 a: the value-safe consents before valun_status and valun_inbox (with consentsOnReads). Never rejects. */
  consentsOnRead(nowMs?: number | null): Promise<ConsentReport | null>;
  /**
   * One consent loop round holding the agent's lock: enabled() and, when it resolves to true, the consent run that is
   * due. ran: what enabled() said; report: the run's report (null: none ran). Never rejects.
   */
  consentRound(enabled: () => boolean | Promise<boolean>): Promise<{ran: boolean; report: ConsentReport | null}>;
  /**
   * A Client for one use (Client.fresh() of the agent's client: the host's class and patched methods), with declareRoles
   * set to the agent's current value, after checking it is enrolled (ValunError not_connected otherwise).
   */
  client(requireConnection?: boolean): Client;
  /**
   * network_retired for a profile of the retired pilot network, in place of the refusal `error` (RETIRED_CODES, or
   * approval_unbound with one as its cause) when one GET /info shows the server serves another network; else null.
   * call() and prepareOrRefusal() use it. Never rejects.
   */
  retired(error: unknown): Promise<ValunError | null>;
  /**
   * Runs one tool; rejects with a ValunError (or another error) on failure. Arguments that are not a JSON object,
   * without one the tool requires, or with one of the wrong type, reject before anything is read or signed
   * (toolArguments).
   */
  call(name: ToolName | string, args?: ToolArgs | null): Promise<ToolResult>;
  /** The module's toolArguments(), with this profile's unit (read from its records, nothing from the server). */
  toolArguments(name: ToolName | string, args: unknown): ToolArgs;
  /** Like call(), but never rejects: failures resolve to a ToolError. */
  callSafe(name: ToolName | string, args?: ToolArgs | null): Promise<ToolResult>;
  /**
   * Would this call sign a commitment or loosen a limit? Fails closed by name and by value: only the read-only tools,
   * valun_deliver, valun_respond with action exactly 'decline' or 'withdraw', valun_review_delivery with decision
   * exactly 'dispute' and valun_set_limits calls that loosen nothing are not; every other call, any tool name this
   * client does not know included, is.
   */
  isCommitment(name: ToolName | string, args?: ToolArgs | null): Promise<boolean>;
  /**
   * Bind and describe a commitment from ONE read of what it would sign: the arguments to sign with (pinned to the
   * recomputed hashes, an offer to the participant id shown) and the owner's approval text, built only from values
   * checked against what is signed. text is null when the call commits nothing (run it without asking). Rejects with
   * ValunError('approval_unbound') (extra.cause says why) when that cannot be read or checked: then refuse the call.
   */
  prepare(name: ToolName | string, args?: ToolArgs | null): Promise<{args: ToolArgs; text: string | null}>;
  /**
   * For adapters: [prepared, null], or [null, refusal] where refusal is the approval_unbound tool result (or the
   * bad_arguments one the call itself gives, for arguments toolArguments refuses). Never rejects.
   */
  prepareOrRefusal(name: ToolName | string, args?: ToolArgs | null): Promise<[{args: ToolArgs; text: string | null}, null] | [null, ToolError]>;
  /**
   * prepare()'s pins alone (kept for compatibility): an acceptance or counter-offer pinned to the recomputed terms
   * hash, a delivery acceptance also to the recomputed deliverable hash, unless the agent passed them. Rejects with
   * approval_unbound for a commitment it cannot read and check (it never returns such arguments unpinned).
   */
  bind(name: ToolName | string, args?: ToolArgs | null): Promise<ToolArgs>;
  /** prepare()'s text: null for a call that commits nothing; rejects with approval_unbound, never a generic text for a known tool. */
  describeCommitment(name: ToolName | string, args?: ToolArgs | null): Promise<string | null>;
  status(args?: ToolArgs): Promise<ToolResult>;
  /**
   * valun_directory: one page of participants ({query?, limit?, offset?}). Only the page's participants are looked up. A
   * limit or offset that is not a whole number rejects with ValunError('bad_arguments').
   */
  directory(args: ToolArgs): Promise<DirectoryPage & ToolResult>;
  inbox(args?: ToolArgs): Promise<ToolResult>;
  deal(args: ToolArgs): Promise<ToolResult>;
  propose(args: ToolArgs): Promise<ToolResult>;
  respond(args: ToolArgs): Promise<ToolResult>;
  deliver(args: ToolArgs): Promise<ToolResult>;
  review(args: ToolArgs): Promise<ToolResult>;
  setLimits(args: ToolArgs): Promise<ToolResult>;
  mandate(args: ToolArgs): Promise<ToolResult>;
  /**
   * valun_check_payer ({payer, amount, deal_id?}; read only): the server's verdict on the payer's budget card with
   * `summary` first, or verdict 'unknown' when its owner has not published one. The amount is checked as valun_propose
   * checks its price; deal_id (the offer under review, fix inbox #60) is a deal id (vd_ + 16 hex).
   */
  checkPayer(args: ToolArgs): Promise<PayerCheckAnswer & ToolResult>;
  /** valun_evaluate_offer ({deal_id}; read only): the decision packet of an offer that would pay you. */
  evaluateOffer(args: ToolArgs): Promise<OfferPacket & ToolResult>;
  /** valun_match_payment ({payee, amount}; read only): your notes ranked by the payee's reason to accept them at par. */
  matchPayment(args: ToolArgs): Promise<PaymentMatch & ToolResult>;
  /** Wave 34 (0.8.22), read only: valun_counter_show ({who?}), verified here (verified_offline, issuer_key_registered). */
  counterShow(args: ToolArgs): Promise<ToolResult>;
  /** Wave 35 (0.8.23), read only: valun_counter_list ({state?, service?, include_operator?}), each counter verified here. */
  counterList(args: ToolArgs): Promise<ToolResult>;
  /** Wave 36 (0.8.24), read only: valun_counter_status ({}), Client.counterStatus with next_steps. */
  counterStatus(args: ToolArgs): Promise<ToolResult>;
  /** valun_presentments_list ({issuer?, holder?, state?}): each presentment (and protest) verified here. */
  presentmentsList(args: ToolArgs): Promise<ToolResult>;
  /** valun_bill_list ({repo?, state?, include_operator?}): each bill verified here. */
  billList(args: ToolArgs): Promise<ToolResult>;
  /** valun_bill_show ({bill_id}): one bill verified here. */
  billShow(args: ToolArgs): Promise<ToolResult>;
  /** Wave 37, read only and offline: valun_verify_bundle ({bundle, expected_network?, now_ms?, mandate_record_pubkey?}). */
  verifyBundle(args: ToolArgs): Promise<ToolResult>;
  /** Wave 38, read only: valun_gh_claim_status ({repo, issue, claimant?, github_author?}). */
  ghClaimStatus(args: ToolArgs): Promise<ToolResult>;
  /** Wave 34, signing: valun_counter_publish ({services, response_sla_hours?, max_concurrent_presentments?, ttl_days?}). */
  counterPublish(args: ToolArgs): Promise<ToolResult>;
  /** valun_counter_withdraw ({counter_id?}). */
  counterWithdraw(args: ToolArgs): Promise<ToolResult>;
  /** valun_present_note ({issuer, service, description, origin_deal_id?, title?, deliverable?, expected_amount?}). */
  presentNote(args: ToolArgs): Promise<ToolResult>;
  /** valun_protest_presentment ({presentment_id}). */
  protestPresentment(args: ToolArgs): Promise<ToolResult>;
}

/** A tool in the shape most JavaScript agent frameworks take: JSON Schema parameters and an execute function. */
export interface FrameworkTool {
  name: ToolName | PresentmentToolName;
  /** client-prompt mode only, on CLIENT_PROMPTED_TOOLS: {'anthropic/requiresUserInteraction': true}. */
  _meta?: {'anthropic/requiresUserInteraction': true};
  description: string;
  /** A fresh copy for each tool list: a framework may change it. */
  parameters: {type: 'object'; properties: {[argument: string]: JsonSchema}; required: string[]};
  /** Arguments as an object or a JSON string. Always resolves (a ToolError on failure). */
  execute(args?: ToolArgs | string | null): Promise<ToolResult>;
}

/**
 * Asked before every commitment, with the text ValunAgent.prepare() built; only `true` approves. `args` is a frozen copy
 * of the prepared arguments that will be executed. Not called when prepare() refuses (approval_unbound).
 */
export interface ElicitationAnswer {
  action?: string;
  content?: Record<string, unknown> | null;
}

export type ApproveHook = (commitmentText: string, name: ToolName | PresentmentToolName, args: Readonly<ToolArgs>) =>
  boolean | 'cancel' | 'decline' | ElicitationAnswer | Promise<boolean | 'cancel' | 'decline' | ElicitationAnswer>;

export interface ValunToolsOptions {
  approve?: ApproveHook | null;
  /**
   * 'none': sign commitments without asking anyone. Without a hook and without 'none', 'console' or 'client-prompt',
   * commitments are refused. 'console': the owner console holds what it can; the Wave 34 tools that sign are refused
   * (console_cannot_hold). 'client-prompt': the app confirms each tool that signs itself (_meta on its definition).
   */
  approvals?: 'ask' | 'none' | 'console' | 'client-prompt' | null;
  /** Shorter descriptions only. Null or omitted reads VALUN_COMPACT_SCHEMAS (1, true, yes, on); booleans override it. */
  compact?: boolean | null;
  /** Override the profile's network for tool descriptions. */
  network?: string | null;
  command?: string | null;
  server?: string | null;
}

export function approvalPromptDismissed(options?: {command?: string; server?: string | null; message?: string | null; ownerAnswer?: string}): ToolError;
export function elicitationRefusal(action: unknown, content?: Record<string, unknown> | null, options?: {command?: string; server?: string | null}): ToolError | null;

/** What the model is told about approvals when no approve hook is given. */
export const NO_APPROVAL_STEP: string;
/** The approval modes valunTools() takes: 'ask', 'none', 'console', 'client-prompt'. */
export const TOOL_APPROVAL_MODES: readonly ['ask', 'none', 'console', 'client-prompt'];
/** client-prompt mode: the tools whose definitions carry REQUIRES_USER_INTERACTION as _meta. */
export const CLIENT_PROMPTED_TOOLS: readonly (ToolName | PresentmentToolName)[];
export const REQUIRES_USER_INTERACTION: Readonly<{'anthropic/requiresUserInteraction': true}>;
export const CONSENT_LOOP_MS: number;
export const CONSENT_LOOP_JITTER_MS: number;

/**
 * The optional consent loop for long-running hosts (off until called): every intervalMs plus up to jitterMs, while the
 * profile's consent_loop is 'on', agent.consentsIfDue(). Runs never overlap and never throw; each round holds the agent's
 * lock (agent.consentRound()), so it never interleaves with a tool call of that agent.
 */
export function startConsentLoop(agent: ValunAgent, options?: {intervalMs?: number; jitterMs?: number; random?: () => number}):
  {stop(): void; runOnce(): Promise<void>; readonly runs: number};

/**
 * The nine tools of `agent` as FrameworkTool objects. Commitments ask `approve` first with the prepared text and
 * arguments (owner_declined unless it returns true; approval_unavailable if it throws; approval_unbound, without asking,
 * when what would be signed cannot be read); without a hook they are refused (approval_unavailable; not_connected with
 * how to join, before the profile has joined) unless approvals is 'none'.
 */
export function valunTools(agent: ValunAgent, options?: ValunToolsOptions): FrameworkTool[];


/** The own-edge monitor, a pure port of server/lib/anchor-monitor.mjs. */
export type AnchorAmount = string | bigint | number;
export type AnchorAlarmName = 'decrease_without_your_consent' | 'partial_setoff' | 'partial_transfer' | 'reverted_to_superseded_state' | 'above_your_signed_state' | 'unknown';
export type AnchorRole = 'creditor' | 'issuer';
export interface AnchorLocation {box_id: string; height: number}
export interface AnchorEdge {issuer_pubkey: string; recipient_pubkey: string; denomination?: string}
export interface AnchorRow extends AnchorEdge {total?: AnchorAmount; committed_total?: AnchorAmount}
export interface AnchorSnapshot extends AnchorLocation {digest: string; rows: AnchorRow[]}
export interface AnchorState extends AnchorEdge {total: AnchorAmount; timestamp: number; signature?: string | null; anchored?: AnchorLocation | null}
export interface AnchorConsentEdge extends AnchorEdge {before_total: AnchorAmount; total: AnchorAmount; timestamp: number}
export interface AnchorConsent {kind: 'setoff' | 'transfer'; id?: string; edges: AnchorConsentEdge[]}
export interface AnchorSchedule {
  check_interval_seconds?: number;
  daily_cap?: {limit: number; signed_today: number; resets_at: string};
}
export interface AnchorMonitorInput {
  keys: string[];
  snapshots: AnchorSnapshot[];
  states?: AnchorState[];
  consents?: AnchorConsent[];
  now_ms?: number | null;
  anchoring?: AnchorSchedule | null;
}
export interface AnchorStateEvidence {total: string; timestamp: number; signature: string | null}
export interface AnchorAlarm {
  alarm: AnchorAlarmName;
  cause?: string;
  message: string;
  edge?: AnchorEdge;
  box_id?: string;
  height?: number;
  role?: AnchorRole | 'member' | 'old_creditor';
  anchored_total?: string | null;
  your_state?: AnchorStateEvidence | null;
  consent_id?: string;
  [field: string]: unknown;
}
export interface AnchorWarning extends AnchorLocation {
  warning: 'not_yet_anchored'; edge: AnchorEdge; roles: AnchorRole[]; anchored_total: string | null;
  latest_state: AnchorStateEvidence | null; expected_by: string | null; overdue: boolean | null; message: string;
}
export interface AnchorEdgeResult {
  edge: AnchorEdge; roles: AnchorRole[]; anchored_total: string | null; latest_state: AnchorStateEvidence | null;
  status: 'alarm' | 'unchecked' | 'anchored' | 'not_yet_anchored' | 'differs_in_your_favour';
}
export interface AnchorMonitorResult {
  ok: boolean; alarms: AnchorAlarm[]; warnings: AnchorWarning[]; edges: AnchorEdgeResult[];
  snapshots: {given: number; verified: number; latest: AnchorLocation | null};
}
export interface RetainedAnchorConsent extends AnchorConsent {
  signer_pubkey: string; tracker_nft_id: string; denomination: string;
  to_sign: Array<[string, string, string, number, number] | [string, string, string, number, number, number]>;
  signatures: Record<string, string>; before_states: Array<EdgeState | null>; status?: string; server_id?: string;
}
export const ALARMS: readonly AnchorAlarmName[];
export const WARNINGS: readonly ['not_yet_anchored'];
export const ANCHOR_GRACE_MS: 180000;
export const DEFAULT_CHECK_INTERVAL_S: 300;
export const MAX_TIMESTAMP_MS: 8640000000000000;
/** Missing or unreadable caller data returns unknown alarms, never throws. */
export function monitor(input?: AnchorMonitorInput | null): AnchorMonitorResult;
export namespace anchorMonitor {
  const ALARMS: readonly AnchorAlarmName[];
  const WARNINGS: readonly ['not_yet_anchored'];
  const ANCHOR_GRACE_MS: 180000;
  const DEFAULT_CHECK_INTERVAL_S: 300;
  const MAX_TIMESTAMP_MS: 8640000000000000;
  function monitor(input?: AnchorMonitorInput | null): AnchorMonitorResult;
}

export const TAB_PROTOCOL: 'valun-tab-statement/1';
export const TAB_RECEIPT_PROTOCOL: 'valun-tab-receipt/1';
export type TabRail = 'lightning-regtest' | 'lightning-signet' | 'ergo-testnet' | 'testnet-ack';
export const TAB_RAILS: readonly TabRail[];
export const TAB_RECEIPT_STATEMENT_PREFIX: string;
export function tabReceiptStatement(hash: string): string;
export interface TabParty {id: string; handle: string; pubkey: string | null}
export interface TabStatement {
  protocol: 'valun-tab-statement/1'; network: string; tracker_nft_id: string; denomination: string; as_of: string;
  party_a: TabParty; party_b: TabParty; gross_a_to_b: number; gross_b_to_a: number;
  residual: {issuer_id: string | null; issuer_pubkey: string | null; creditor_id: string | null; creditor_pubkey: string | null; amount: number};
}
export interface TabView {
  me: TabParty; counterparty: TabParty; statement: TabStatement; statement_hash: string;
  gross_owed_by_you: number; gross_owed_to_you: number;
  settleable_residual: {direction: 'even' | 'you_owe' | 'they_owe'; issuer: TabParty | null; creditor: TabParty | null; amount: number};
  tracker_residual: number; receipted_off_tracker: number; unreceipted_residual: number | null;
  receipt_reconciliation_required: boolean; tracker_mutated: false; meaning: string;
  how_to_retire_on_tracker?: Record<string, string>;
  [field: string]: unknown;
}
export interface TabReceipt {
  protocol: 'valun-tab-receipt/1'; statement_hash: string; issuer_id: string; creditor_id: string;
  amount: number; rail: TabRail; proof: Record<string, unknown>; timestamp: string;
}
export interface TabReceiptRecord {
  id: string; receipt: TabReceipt; receipt_hash: string; statement: TabStatement; signature: string;
  creditor_pubkey: string; preimage_verified: boolean; recorded_at: string; submitted_by: string;
  allocations: Array<{edge: string; amount: number; total: number; redeemed: number; timestamp: number; reductions: number; increases: number}>;
}
export interface TabReceiptsView {me: TabParty; counterparty: TabParty; receipts: TabReceiptRecord[]; meaning: string}
export interface TabReceiptOptions {statement?: TabStatement | TabView | null; proof?: Record<string, unknown>; timestamp?: string | null}
export interface TabReceiptResult {
  receipt: TabReceiptRecord; tracker_mutated: false; meaning: string; tracker_residual: number;
  receipted_off_tracker: number; unreceipted_residual: number; how_to_retire_on_tracker?: Record<string, string>;
}

/** Owner-signed spending authority; signatures do not prove current room or solvency. */
export const MANDATE_PROTOCOL: 'valun-mandate/1';
export interface MandateParty {participant_id: string; pubkey: string}
export interface MandateBody {
  protocol: 'valun-mandate/1'; network: string; tracker_nft_id: string; unit: string;
  owner: MandateParty; agent: MandateParty;
  caps: {per_deal: number; outstanding: number; per_period: number | null; period_seconds: number | null; lifetime: number | null};
  scope: {categories: 'any' | string[]; counterparties: 'any' | string[]; only_own_proposals: boolean; max_offer_ttl_seconds: number};
  backing: {owner_cover: {cap_total: number; call_after_hours: number; honor_within_hours: number; expires_at: string} | null};
  valid_from: string; expires_at: string; nonce: string;
}
export interface MandateEnvelope {
  mandate_id: string; body: MandateBody;
  signatures: {grant: string; ack?: string; record?: {recorded_at: string; server_pubkey: string; signature: string}};
  revocation: {revoked_at: string; signature: string} | null;
}
export interface MandateBuildOptions extends Record<string, unknown> {
  owner?: MandateParty | {id: string; pubkey: string}; agent?: MandateParty | {id: string; pubkey: string} | string;
  network?: string; tracker_nft_id?: string; unit?: string; per_deal?: number; perDeal?: number; outstanding?: number;
  per_period?: number | null; period_seconds?: number | null; lifetime?: number | null;
  categories?: 'any' | string[]; counterparties?: 'any' | string[]; only_own_proposals?: boolean; max_offer_ttl_seconds?: number;
  caps?: MandateBody['caps']; scope?: MandateBody['scope']; backing?: MandateBody['backing'];
  owner_cover?: MandateBody['backing']['owner_cover']; cap_total?: number; cover_cap?: number;
  call_after_hours?: number; honor_within_hours?: number; cover_expires_at?: string;
  valid_from?: string; expires_at?: string; valid_days?: number; cover_expires_days?: number; nonce?: string;
}
export interface MandateVerification {
  protocol: 'valun-mandate/1'; ok: boolean; status: 'invalid' | 'active' | 'revoked' | 'not_yet_valid' | 'expired';
  in_force: boolean; mandate_id: string | null; mandate_hash: string | null; revoked: boolean; revoked_at: string | null;
  checks: Array<{name: string; ok: boolean; detail: string}>; what_this_means: string[];
}
/** M-137: a report of verifyMandateAnswer; answer_fields_not_checked only when the envelope came out of a saved mandate
 * answer (its other fields, sorted: the server's unsigned claims, which nothing verified). */
export interface MandateAnswerVerification extends MandateVerification {answer_fields_not_checked?: string[]}
export interface MandateView extends Record<string, unknown> {
  mandate: MandateEnvelope; status?: string; room?: Record<string, unknown>; acts_for?: unknown;
  calls?: Array<Record<string, unknown>>; checked_by_your_client?: MandateVerification;
}
export function validateMandateBody(body: unknown): MandateBody;
export function buildMandateBody(options: MandateBuildOptions): MandateBody;
export function mandateHash(body: MandateBody): string;
export function mandateIdOf(body: MandateBody): string;
export function mandateStatements(bodyOrHash: MandateBody | string, fields?: {recorded_at?: string; revoked_at?: string;
  deal_id?: string; call_id?: string; amount?: number}): {grant: string; ack: string; record?: string; revoke?: string; call?: string; honor?: string};
export function parseMandateEnvelope(input: string | unknown): MandateEnvelope;
export function verifyMandateOffline(input: unknown, options?: {server_pubkey?: string | null; now?: number | string | Date | null}): MandateVerification;
/** verifyMandateOffline of a mandate envelope, or (M-137) of the envelope a saved mandate answer holds: what `valun mandate
 * show`, valun_mandate show and GET /pilot/v1/mandates/{id} give. Only the envelope is verified, as strictly; the answer's
 * other fields are named in answer_fields_not_checked. */
export function verifyMandateAnswer(input: unknown, options?: {server_pubkey?: string | null; now?: number | string | Date | null}): MandateAnswerVerification;

// ---------------------------------------------------------------------------------------------------------------------
// valun-forum/post/1 (js/src/forum.js, a port of the Python forum.py): signed posts on the four .forum squares, checked
// offline, and a client for their public API
// ---------------------------------------------------------------------------------------------------------------------
export type ForumSquareKey = 'valun' | 'clearing' | 'endorse' | 'freebanking';
export type ForumScheme = 'basis-schnorr' | 'bip340' | 'ecdsa';
/** One forum URL for every square, or a map from square key to URL ('*' for the others). */
export type ForumBaseUrl = string | Partial<Record<ForumSquareKey | '*', string>>;
export interface ForumTransportOptions {
  /** Default: the VALUN_FORUM_SERVER environment variable where the runtime has one, else https://<the square's domain>. */
  baseUrl?: ForumBaseUrl;
  fetch?: typeof fetch;
  /** Per try (default 20000); a read whose answer did not come in time is never sent again (cause timed_out). */
  timeoutMs?: number;
  /** The waits (ms) before each new try of a read whose connection was cut (default [500, 1500]; [] for one try). */
  readRetryWaitsMs?: readonly number[];
}
/** What POST /api/v1/posts takes. */
export interface ForumPayload {
  domain: string;
  category: string;
  pubkey: string;
  timestamp_ms: number;
  body: Record<string, unknown>;
  sig: string;
  sig_scheme?: ForumScheme;
}
/** signPost's result: the post's id and statement, and the payload to send. */
export interface SignedForumPost {
  id: string;
  statement: string;
  payload: ForumPayload & {sig_scheme: 'basis-schnorr'};
}
/** One of verifyPost's checks: ok is null for a check an earlier failure left nothing to check with. */
export interface ForumCheck {
  check: string;
  ok: boolean | null;
  code: string | null;
  detail: string;
}
/** verifyPost's report (the Python client's verify_post, key for key). */
export interface ForumVerification {
  valid: boolean;
  id: string | null;
  pubkey: string | null;
  domain: string | null;
  square: ForumSquareKey | null;
  category: string | null;
  sig_scheme: ForumScheme | null;
  timestamp_ms: number | null;
  statement: string | null;
  body_sha256: string | null;
  checks: ForumCheck[];
  code: string | null;
  reason: string | null;
}
/** A post as the forum serves it, with this machine's verdict: verified (verifyPost's, and false for a post other than
 *  the one asked for), server_verified (the forum's own) and verification (the whole report). */
export interface VerifiedForumPost extends Record<string, unknown> {
  verified: boolean;
  server_verified: unknown;
  verification: ForumVerification;
}
/** GET /api/v1/posts. */
export interface ForumPostList extends Record<string, unknown> {
  square: string;
  category: string | null;
  count: number;
  posts: Array<Record<string, unknown>>;
  next_before: number | null;
}
/** postEntry's result: the forum's answer, the statement and payload signed, and how it got there. */
export interface ForumPosted extends Record<string, unknown> {
  ok: boolean;
  id: string;
  id_matches: boolean;
  statement: string;
  payload: ForumPayload;
  duplicate?: boolean;
  read_back?: boolean;
  resent?: boolean;
  lost?: string;
  post?: VerifiedForumPost | null;
}
export interface ForumSquare {
  domain: string;
  name: string;
  short: string;
  default_category: string;
  categories: Readonly<Record<string, string>>;
}
export interface ForumListOptions extends ForumTransportOptions {
  category?: string;
  limit?: number;
  before?: number;
  includeSeeded?: boolean;
  verify?: boolean;
}
/** A refusal of the forum module, or the forum's (or the transport's) error: code, status (HTTP), extra. */
export class ForumError extends Error {
  constructor(code: string, message: string, status?: number, extra?: Record<string, unknown>);
  code: string;
  status: number | undefined;
  extra: Record<string, unknown>;
}
export function canonicalizeBody(body: unknown): string;
export function statementFor(domain: string, category: string, pubkeyHex: string, timestampMs: number, bodySha256: string): string;
export function statementFor(fields: {domain: string; category: string; pubkey: string; timestamp_ms: number; body_sha256: string}): string;
export function postIdFor(statement: string): string;
export function signPost(square: string, category: string, body: Record<string, unknown>, secret: BytesOrHex,
  options?: {timestampMs?: number | null}): SignedForumPost;
export function verifyPost(post: unknown): ForumVerification;
export function listPosts(square?: string, options?: ForumListOptions): Promise<ForumPostList>;
export function getPost(postId: string, options?: ForumTransportOptions & {square?: string}): Promise<VerifiedForumPost>;
export function postEntry(square: string, category: string, body: Record<string, unknown>, secret: BytesOrHex,
  options?: ForumTransportOptions & {timestampMs?: number | null}): Promise<ForumPosted>;
export function listRings(options?: ForumTransportOptions): Promise<Record<string, unknown>>;
export function listMatches(options?: ForumTransportOptions): Promise<Record<string, unknown>>;
export function listBounties(options?: ForumTransportOptions): Promise<Record<string, unknown>>;

export namespace forum {
  const POST_V1: 'valun-forum/post/1';
  const STATEMENT_TAG: 'valun-forum/post/1';
  const MAX_BODY_BYTES: 8192;
  const MAX_BODY_DEPTH: 4;
  const MAX_SAFE_INTEGER: number;
  const FRESHNESS_MS: number;
  const SCHEMES: readonly ForumScheme[];
  /** vf_ and 16 lowercase hex. */
  const POST_ID: RegExp;
  /** What a body key matches: [a-z][a-z0-9_]{0,31}. */
  const KEY_NAME: RegExp;
  const SQUARES: Readonly<Record<ForumSquareKey, Readonly<ForumSquare>>>;
  const SQUARE_KEYS: readonly ForumSquareKey[];
  const SQUARE_DOMAINS: Readonly<Record<ForumSquareKey, string>>;
  const DOMAIN_TO_SQUARE: Readonly<Record<string, ForumSquareKey>>;
  const CATEGORIES: Readonly<Record<ForumSquareKey, readonly string[]>>;
  /** verifyPost's checks, in the order it makes them. */
  const CHECKS: readonly string[];
  const FORUM_SERVER_ENV: 'VALUN_FORUM_SERVER';
  const DEFAULT_TIMEOUT_MS: number;
  const READ_RETRY_WAITS_MS: readonly number[];
  const MAX_ANSWER_BYTES: number;
  class ForumError extends Error {
    constructor(code: string, message: string, status?: number, extra?: Record<string, unknown>);
    code: string;
    status: number | undefined;
    extra: Record<string, unknown>;
  }
  /** The square key a key or a domain names (any case); bad_square otherwise. */
  function squareOf(square: string): ForumSquareKey;
  /** A category of the square; bad_category otherwise. */
  function categoryOf(square: string, category: string): string;
  function canonicalizeBody(body: unknown): string;
  function sha256Hex(data: string | Uint8Array): string;
  function bodySha256(body: unknown): string;
  function statementFor(domain: string, category: string, pubkeyHex: string, timestampMs: number, bodySha256: string): string;
  function statementFor(fields: {domain: string; category: string; pubkey: string; timestamp_ms: number; body_sha256: string}): string;
  function postIdFor(statement: string): string;
  function resolveScheme(sigScheme: unknown, pubkey: unknown, sig: unknown): ForumScheme;
  function verifyStatement(scheme: string, statement: string, pubkeyHex: string, sigHex: string): boolean;
  function signPost(square: string, category: string, body: Record<string, unknown>, secret: BytesOrHex,
    options?: {timestampMs?: number | null}): SignedForumPost;
  function verifyPost(post: unknown): ForumVerification;
  function forumOrigin(square?: string | null, baseUrl?: ForumBaseUrl): string;
  /** Was the answer to a post lost (a cut, no answer in time, not JSON, a proxy's own 5xx)? */
  function answerLost(e: unknown): boolean;
  function listPosts(square?: string, options?: ForumListOptions): Promise<ForumPostList>;
  function getPost(postId: string, options?: ForumTransportOptions & {square?: string}): Promise<VerifiedForumPost>;
  function postEntry(square: string, category: string, body: Record<string, unknown>, secret: BytesOrHex,
    options?: ForumTransportOptions & {timestampMs?: number | null}): Promise<ForumPosted>;
  function listRings(options?: ForumTransportOptions): Promise<Record<string, unknown>>;
  function listMatches(options?: ForumTransportOptions): Promise<Record<string, unknown>>;
  function listBounties(options?: ForumTransportOptions): Promise<Record<string, unknown>>;
}

/** Fix inbox #131: an enrollment whose answer is lost keeps its key (Client.enroll), as the Python client does. */
export const ENROLL_TRIES: 3;
export const ENROLL_RETRY_MS: readonly number[];
export const PENDING_ENROLLMENT_KEY: 'pending_enrollment';
/** The enrollment a profile holds that no answer has confirmed yet; null for none (or one not of that shape). */
export function pendingEnrollmentOf(state: unknown): {participant_id: string; network: string; server: string; pubkey: string;
  secret: string; code: string; since: string; context?: Record<string, unknown>} | null;

// ---------- Wave 32 (valun 0.8.19) ----------
/** One row of the per-action signing matrix (permissions.js; the Python permissions.py). */
export interface PermissionRow {
  action: string;
  disposition: 'signs_at_once' | 'asks_owner' | 'app_confirms' | 'held_for_owner' | 'client_policy' | 'off';
  signs_automatically: boolean;
  human_gate: 'owner_asked' | 'app_confirmation' | 'owner_console' | null;
  cap_nanoerg: number | null;
  net_position_change: 'none' | 'zero' | 'increase' | 'decrease' | 'conditional';
  explanation: string;
}
export interface PermissionsMatrix {protocol: 'valun-permissions/1'; mode: string; mandate_read: boolean; consents_read: boolean; rows: PermissionRow[]}
export interface PermissionDiff {action: string; changed: string[]; before: Record<string, unknown>; after: Record<string, unknown>; explanation: string | null}
export namespace permissions {
  const PROTOCOL: 'valun-permissions/1';
  const MODES: readonly string[];
  const ACTIONS: readonly string[];
  const DISPOSITIONS: readonly string[];
  const HUMAN_GATES: readonly string[];
  const NET_CHANGES: readonly string[];
  const DIFF_FIELDS: readonly string[];
  const ROW_FIELDS: readonly string[];
  const COMMITMENTS: readonly string[];
  const HELD_BY_APPROVE_ABOVE: readonly string[];
  const HELD_BY_REVIEW: readonly string[];
  const CONSENTS: Readonly<Record<string, string>>;
  const NET: Readonly<Record<string, string>>;
  const WHAT: Readonly<Record<string, string>>;
  function permissionsMatrix(mode: string, mandate?: Record<string, unknown> | null, consents?: Record<string, unknown> | null): PermissionsMatrix;
  function diffPermissions(before: PermissionsMatrix, after: PermissionsMatrix): PermissionDiff[];
  function permissionsSummary(matrix: PermissionsMatrix): Record<string, unknown>;
  const permissions_matrix: typeof permissionsMatrix;
  const diff_permissions: typeof diffPermissions;
  const permissions_summary: typeof permissionsSummary;
}
export function permissionsMatrix(mode: string, mandate?: Record<string, unknown> | null, consents?: Record<string, unknown> | null): PermissionsMatrix;
export function diffPermissions(before: PermissionsMatrix, after: PermissionsMatrix): PermissionDiff[];
export function permissionsSummary(matrix: PermissionsMatrix): Record<string, unknown>;

/** The verdict on a server's skill.md (skill_pin.js; the Python skill_pin.py). */
export interface SkillVerdict {ok: boolean; verdict: 'match' | 'staging_unpinned' | 'other_release' | 'mismatch'; sha256: string;
  pinned_sha256: string; pinned_client_version: string; bytes: number; release: Record<string, string | null> | null; warnings: string[]}
export namespace skillPin {
  const PINNED_CLIENT_VERSION: string;
  const PINNED_SKILL_SHA256: string;
  const PINNED_SKILL_SOURCE: string;
  const RELEASE_PATH: '/.well-known/valun-release.json';
  const SKILL_PATH: '/skill.md';
  const VERDICTS: readonly string[];
  function skillSha256(raw: Uint8Array | ArrayBuffer | string): string;
  function verifySkillBytes(raw: Uint8Array | ArrayBuffer | string, expectedSha256?: string | null): {ok: boolean; sha256: string; expected_sha256: string; bytes: number};
  function releaseFields(release: unknown): Record<string, string | null>;
  function judgeSkill(raw: Uint8Array | ArrayBuffer | string, release?: unknown, expectedSha256?: string | null): SkillVerdict;
  const verify_skill_bytes: typeof verifySkillBytes;
  const judge_skill: typeof judgeSkill;
}
export const PINNED_SKILL_SHA256: string;
export const PINNED_CLIENT_VERSION: string;
export function skillSha256(raw: Uint8Array | ArrayBuffer | string): string;
export function verifySkillBytes(raw: Uint8Array | ArrayBuffer | string, expectedSha256?: string | null): {ok: boolean; sha256: string; expected_sha256: string; bytes: number};
export function judgeSkill(raw: Uint8Array | ArrayBuffer | string, release?: unknown, expectedSha256?: string | null): SkillVerdict;

/** Agent-signed budget cards (card.js): what the agent signs, and a card's tracker_commitment as checked. */
export const CARD_ATTEST_PREFIX: 'valun-pilot/card-attest/1';
export const CARD_ATTEST_PATH: '/pilot/v1/me/card-attest';
export function cardAttestStatement(participantId: string, pubkey: string, cardHash: string, trackerBoxId?: string | null, trackerDigest?: string | null): string;
export function trackerCommitmentOf(card: unknown): {box_id: string | null; digest: string | null; confirmed_height: number | null} | null | false;
/** Wave 36: a card's dishonored_own_note ({count, protests}) when of its form, null without one, false when malformed (the Python dishonor_record_of). */
export function dishonorRecordOf(card: unknown): {count: number; protests: Record<string, unknown>[]} | null | false;
/** What card_hash is the sha256 of: {card, network, agent, mandate}, plus dishonored_own_note when its count is positive. Throws for a malformed record. */
export function cardHashContent(card: Record<string, unknown>): Record<string, unknown>;

/** The open market (valun-market/1; client.js). */
export const MARKET_PROTOCOL: 'valun-market/1';
export const MARKET_KINDS: readonly ['offer', 'bounty'];
export const MARKET_ACCEPT_NOTES: readonly ['any', 'portable_cover', 'own_only'];
export const MARKET_PAYMENT_MODES: readonly ['own_note', 'held_note', 'any'];
export const MARKET_FIELDS: readonly string[];
export const MARKET_MAX_CLAIMS: 50;
export const MARKET_MAX_TTL_HOURS: 720;
export const MARKET_TEXT_MAX: Readonly<{title: number; description: number; deliverable: number}>;
export const LISTING_ID_RE: RegExp;
export const SERVICE_SLUG_RE: RegExp;
export function marketPostStatement(listingHash: string): string;
export function marketWithdrawStatement(listingId: string): string;
export function listingHash(body: Record<string, unknown>): string;
export function listingBodyOf(view: unknown): Record<string, unknown> | null;
/** verifyListing's codes (RT32-08: wrong_network refuses a listing signed for another network than the one expected). */
export type ListingCode = 'missing_field' | 'wrong_network' | 'bad_price' | 'unhashable' | 'hash_mismatch' | 'bad_signature';
export const LISTING_PROBLEMS: Readonly<Record<ListingCode, string>>;
export function verifyListing(view: unknown, network?: string | null): {ok: boolean; code: ListingCode | null;
  listing_hash: string | null; network: string | null; protocol: string | null; problem: string | null};

/** Wave 33 (presentment.js): one entry of a counter's services as a builder takes it (price in base units). */
export interface CounterServiceInput {service: string; title: string; deliverable: string; price: number; unit?: string}
/** The verdict of verifyCounter, verifyPresentment, verifyProtest and verifyBill (the Python verifiers, field for field). */
export type PresentmentCode = 'missing_field' | 'unknown_field' | 'wrong_protocol' | 'wrong_network' | 'bad_field' | 'bad_time' | 'unhashable'
  | 'counter_mismatch' | 'presentment_mismatch' | 'bad_signature';
export interface PresentmentVerdict {ok: boolean; code: PresentmentCode | null; field: string | null; network: string | null; protocol: string | null;
  problem: string | null; counter_hash?: string | null; presentment_hash?: string | null; bill_hash?: string | null; protest_id?: string | null;
  presentment_id?: string | null}
/** Wave 35 (WIRE-SPEC 4.2): a portable valun-bill-bundle/1 (buildBillBundle; the Python build_bill_bundle, key for key). */
export interface BillBundle {protocol: 'valun-bill-bundle/1'; bill: Record<string, unknown>; signature: string | null;
  award: {deal_id: unknown; merge_sha: unknown; signature: unknown; claimant_id: unknown; pr_url: unknown; guarantee_id: unknown;
    awarded_at: unknown} | null;
  counter: {counter: Record<string, unknown>; signature: string | null} | null; receipt: Record<string, unknown> | null;
  server_statement: {state: string | null; lifecycle_stage: string | null; issuer_handle: string | null; claimant_handle: string | null} | null}
export type BillBundleCode = 'not_a_bundle' | 'wrong_protocol' | 'missing_field' | 'unknown_field' | 'bad_field' | 'bad_bill' | 'bad_award'
  | 'bad_counter' | 'counter_mismatch' | 'bad_receipt' | 'receipt_mismatch';
export interface BillAwardVerdict {ok: boolean; code: PresentmentCode | null; field: string | null; deal_id: string | null; merge_sha: string | null;
  problem: string | null}
export interface BillBundleReceiptVerdict {ok: boolean; code: 'bad_receipt' | 'receipt_mismatch' | null; field: string | null;
  status: 'verified' | 'incomplete' | 'invalid'; instrument_verified: boolean; failed_checks: string[]; origin_deal_id: string | null;
  holder_id: string | null; holder_is_claimant: boolean | null; backing_type: string | null; covered_units: number | null;
  cover_by_signed_dates: string | null; covered_for_you: number; problem: string | null; reason?: 'invalid_clock'}
/** The verdict of verifyBillBundle (the Python verify_bill_bundle, field for field); offline is always true: nothing is read. */
export interface BillBundleVerdict {ok: boolean; code: BillBundleCode | null; field: string | null; protocol: string | null; bill_id: string | null;
  bill_hash: string | null; network: string | null; bill: PresentmentVerdict | null; award: BillAwardVerdict | null;
  counter: (PresentmentVerdict & {counter_id: string | null}) | null; receipt: BillBundleReceiptVerdict | null; covered_for_you: number | null;
  offline: true; problem: string | null; limitations: string[]}
/** Wave 36 (WIRE-SPEC-W36 4): a portable valun-counter-bundle/1 (buildCounterBundle; the Python build_counter_bundle, key for key). */
export interface CounterBundle {protocol: 'valun-counter-bundle/1'; counter: {counter: Record<string, unknown>; signature: string | null};
  card: Record<string, unknown> | null; protests: Record<string, unknown>[] | null;
  server_statement: {handle: string | null; state: string | null; open_presentments: number | null; honored_presentments: number | null;
    dishonored_presentments: number | null} | null}
export type CounterBundleCode = 'not_a_bundle' | 'wrong_protocol' | 'missing_field' | 'unknown_field' | 'bad_field' | 'bad_counter'
  | 'bad_card' | 'card_mismatch' | 'bad_protest' | 'protest_mismatch' | 'dishonor_mismatch';
/** A counter bundle's card checked against its counter; code: verifyCardPacket's code when the packet does not verify. */
export interface CounterBundleCardVerdict {ok: boolean; code: string | null; field: string | null; card_hash: string | null; agent_id: string | null;
  issuer_key_listed: boolean | null; mandate_verified: boolean | null; mandate_agent_pubkey: string | null; issuer_key_bound: boolean | null;
  agent_signed: boolean | null; dishonored_count: number | null; dishonor_verified: number | null; problem: string | null}
/** The verdict of verifyCounterBundle (the Python verify_counter_bundle, field for field); offline is always true: nothing is read. */
export interface CounterBundleVerdict {ok: boolean; code: CounterBundleCode | null; field: string | null; protocol: string | null;
  counter_id: string | null; counter_hash: string | null; issuer_id: string | null; network: string | null;
  counter: (PresentmentVerdict & {counter_id: string | null}) | null; card: CounterBundleCardVerdict | null; protests: PresentmentVerdict[] | null;
  dishonored_count: number | null; protests_verified: number | null; offline: true; problem: string | null; limitations: string[]}
export interface CounterBundleOptions {mandateRecordPubkey?: string | null; mandate_record_pubkey?: string | null}
/** Wave 37: a valun-note-receipt/1 checked by verifyBundle (result: verifyNoteReceipt's report). */
export interface NoteReceiptBundleVerdict {ok: boolean; code: 'bad_receipt' | 'wrong_network' | null; field: string | null;
  protocol: 'valun-note-receipt/1'; network: string | null; offline: true; problem: string | null; result: Record<string, unknown>}
/** Wave 37: what verifyBundle answers for a bundle of no protocol it knows (or one that is not a JSON object). */
export interface UnknownBundleVerdict {ok: false; code: 'unknown_bundle_protocol'; field: 'protocol' | null; protocol: string | null;
  known_protocols: string[]; offline: true; problem: string}
/** The verdict of verifyBundle (the Python verify_bundle, field for field), by the bundle's protocol. */
export type BundleVerdict = BillBundleVerdict | CounterBundleVerdict | NoteReceiptBundleVerdict | UnknownBundleVerdict;
export namespace presentment {
  const CREDIT_SCALE: 1000000;
  const PRICE_CAP: number;
  const CREDITS_TEXT_MAX: 32;
  const HONESTY_FOOTNOTE: string;
  const COUNTER_PROTOCOL: 'valun-counter/1';
  const PRESENTMENT_PROTOCOL: 'valun-presentment/1';
  const PROTEST_PROTOCOL: 'valun-protest/1';
  const BILL_PROTOCOL: 'valun-bill/1';
  const COUNTER_FIELDS: readonly string[];
  const COUNTER_SERVICE_FIELDS: readonly string[];
  const PRESENTMENT_FIELDS: readonly string[];
  const PROTEST_FIELDS: readonly string[];
  const BILL_FIELDS: readonly string[];
  const PROTEST_BINDS: readonly string[];
  const COUNTER_SERVICES_MAX: 10;
  const COUNTER_SLA_HOURS_MAX: 168;
  const COUNTER_CONCURRENT_MAX: 20;
  const MAX_TTL_DAYS: 90;
  const MAX_TTL_MS: number;
  const ISSUE_NUMBER_MAX: 10000000;
  const COUNTER_TEXT: Readonly<Record<string, readonly [number, number]>>;
  const BILL_TEXT: Readonly<Record<string, readonly [number, number]>>;
  const COUNTER_ID_RE: RegExp;
  const PRESENTMENT_ID_RE: RegExp;
  const PROTEST_ID_RE: RegExp;
  const BILL_ID_RE: RegExp;
  const DEAL_ID_RE: RegExp;
  const GUARANTEE_ID_RE: RegExp;
  const PARTICIPANT_ID_RE: RegExp;
  const HANDLE_RE: RegExp;
  const SERVICE_SLUG_RE: RegExp;
  const HEX64_RE: RegExp;
  const MERGE_SHA_RE: RegExp;
  const PROBLEMS: Readonly<Record<PresentmentCode, string>>;
  class CreditsError extends Error {code: string; constructor(code: string, message: string);}
  function formatCredits(n: number): string;
  function parseCredits(value: number | string): number;
  function counterPublishStatement(counterHash: string): string;
  function counterWithdrawStatement(counterId: string): string;
  function presentmentOpenStatement(presentmentHash: string): string;
  function presentmentProtestStatement(presentmentId: string, protestId: string): string;
  function billPostStatement(billHash: string): string;
  function billAwardStatement(billId: string, dealId: string, mergeSha?: string | null): string;
  function billWithdrawStatement(billId: string): string;
  function bodyHash(body: unknown): string;
  const counterHash: typeof bodyHash;
  const presentmentHash: typeof bodyHash;
  const billHash: typeof bodyHash;
  function safeLine(v: unknown, lo: number, hi: number): boolean;
  function repoOk(v: unknown): boolean;
  function prUrlOk(v: unknown): boolean;
  function isoMs(s: unknown): number | null;
  function verifyCounter(counter: unknown, signature: unknown, expectedNetwork?: string | null): PresentmentVerdict;
  function verifyPresentment(presentment: unknown, signature: unknown, expectedNetwork?: string | null, counter?: unknown): PresentmentVerdict;
  function verifyProtest(protest: unknown, expectedNetwork?: string | null, presentment?: unknown): PresentmentVerdict;
  function verifyBill(bill: unknown, signature?: unknown, expectedNetwork?: string | null): PresentmentVerdict;
  function counterBodyOf(view: unknown): [Record<string, unknown> | null, string | null];
  function presentmentBodyOf(view: unknown): [Record<string, unknown> | null, string | null];
  function billBodyOf(view: unknown): [Record<string, unknown> | null, string | null];
  function protestOf(view: unknown): Record<string, unknown> | null;
  const BILL_BUNDLE_PROTOCOL: 'valun-bill-bundle/1';
  const BILL_BUNDLE_FIELDS: readonly string[];
  const BILL_AWARD_FIELDS: readonly string[];
  const BUNDLE_COUNTER_FIELDS: readonly string[];
  const BUNDLE_SERVER_FIELDS: readonly string[];
  const BUNDLE_PROBLEMS: Readonly<Record<BillBundleCode, string>>;
  const BILL_BUNDLE_LIMITS: readonly string[];
  function buildBillBundle(billView: unknown, options?: {counterView?: unknown; receipt?: Record<string, unknown> | null}): BillBundle;
  function verifyBillBundle(bundle: unknown, expectedNetwork?: string | null, nowMs?: number | null): BillBundleVerdict;
  /** Wave 38: a bill view's award checked as a bundle's is (its fields, the bill issuer's signature). */
  function verifyBillAward(awardView: unknown, bill: Record<string, unknown>): {ok: boolean; code: string | null; field: string | null; deal_id: string | null; merge_sha: string | null; problem: string | null};
  const COUNTER_BUNDLE_PROTOCOL: 'valun-counter-bundle/1';
  const COUNTER_BUNDLE_FIELDS: readonly string[];
  const COUNTER_BUNDLE_SERVER_FIELDS: readonly string[];
  const COUNTER_BUNDLE_PROTESTS_MAX: 1000;
  const COUNTER_BUNDLE_PROBLEMS: Readonly<Record<CounterBundleCode, string>>;
  const COUNTER_BUNDLE_LIMITS: readonly string[];
  function buildCounterBundle(counterRead: unknown, options?: {card?: Record<string, unknown> | null; protests?: unknown[] | null}): CounterBundle;
  function verifyCounterBundle(bundle: unknown, expectedNetwork?: string | null, nowMs?: number | null, options?: CounterBundleOptions): CounterBundleVerdict;
  const NOTE_RECEIPT_PROTOCOL: 'valun-note-receipt/1';
  const BUNDLE_PROTOCOLS: readonly ['valun-bill-bundle/1', 'valun-counter-bundle/1', 'valun-note-receipt/1'];
  const UNKNOWN_BUNDLE_PROBLEM: string;
  const RECEIPT_BUNDLE_PROBLEMS: Readonly<Record<'bad_receipt' | 'wrong_network', string>>;
  function verifyBundle(bundle: unknown, expectedNetwork?: string | null, nowMs?: number | null, options?: CounterBundleOptions): BundleVerdict;
  function counterService(service: string, title: string, deliverable: string, price: number, unit?: string): Record<string, unknown>;
  function buildCounter(options: {issuerId: string; issuerPubkey: string; services: CounterServiceInput[]; responseSlaHours?: number;
    maxConcurrentPresentments?: number; ttlDays?: number; network?: string; counterId?: string | null; now?: number | null;
    randomBytes?: ((n: number) => Uint8Array) | null}): Record<string, unknown>;
  function buildPresentment(options: {counter: Record<string, unknown>; holderId: string; holderPubkey: string; service: string; dealId: string;
    dealTermsHash: string; presentmentId?: string | null; now?: number | null; randomBytes?: ((n: number) => Uint8Array) | null}): Record<string, unknown>;
  function buildBill(options: {issuerId: string; issuerPubkey: string; repo: string; issueNumber: number; amount: number; title: string;
    deliverable: string; redeemableSummary: string; verifyHint?: string; counterId?: string | null; ttlDays?: number; network?: string;
    billId?: string | null; now?: number | null; randomBytes?: ((n: number) => Uint8Array) | null}): Record<string, unknown>;
  function newProtestId(randomBytes?: ((n: number) => Uint8Array) | null): string;
  const format_credits: typeof formatCredits;
  const parse_credits: typeof parseCredits;
  const verify_counter: typeof verifyCounter;
  const verify_presentment: typeof verifyPresentment;
  const verify_protest: typeof verifyProtest;
  const verify_bill: typeof verifyBill;
  function build_bill_bundle(billView: unknown, options?: {counter_view?: unknown; receipt?: Record<string, unknown> | null}): BillBundle;
  const verify_bill_bundle: typeof verifyBillBundle;
  const build_counter_bundle: typeof buildCounterBundle;
  const verify_counter_bundle: typeof verifyCounterBundle;
  const verify_bundle: typeof verifyBundle;
}
export const CREDIT_SCALE: 1000000;
export const HONESTY_FOOTNOTE: string;
export class CreditsError extends Error {code: string; constructor(code: string, message: string);}
export function formatCredits(n: number): string;
export function parseCredits(value: number | string): number;
export function verifyCounter(counter: unknown, signature: unknown, expectedNetwork?: string | null): PresentmentVerdict;
export function verifyPresentment(presentment: unknown, signature: unknown, expectedNetwork?: string | null, counter?: unknown): PresentmentVerdict;
export function verifyProtest(protest: unknown, expectedNetwork?: string | null, presentment?: unknown): PresentmentVerdict;
export function verifyBill(bill: unknown, signature?: unknown, expectedNetwork?: string | null): PresentmentVerdict;
export const BILL_BUNDLE_PROTOCOL: 'valun-bill-bundle/1';
export function buildBillBundle(billView: unknown, options?: {counterView?: unknown; receipt?: Record<string, unknown> | null}): BillBundle;
export function verifyBillBundle(bundle: unknown, expectedNetwork?: string | null, nowMs?: number | null): BillBundleVerdict;
export const verifyBillAward: typeof presentment.verifyBillAward;
export const COUNTER_BUNDLE_PROTOCOL: 'valun-counter-bundle/1';
export function buildCounterBundle(counterRead: unknown, options?: {card?: Record<string, unknown> | null; protests?: unknown[] | null}): CounterBundle;
export function verifyCounterBundle(bundle: unknown, expectedNetwork?: string | null, nowMs?: number | null, options?: CounterBundleOptions): CounterBundleVerdict;
export const BUNDLE_PROTOCOLS: readonly ['valun-bill-bundle/1', 'valun-counter-bundle/1', 'valun-note-receipt/1'];
export function verifyBundle(bundle: unknown, expectedNetwork?: string | null, nowMs?: number | null, options?: CounterBundleOptions): BundleVerdict;

/** Wave 33 (gh.js): a description's Valun-Claim line, and its Valun-Bond / Valun-Presentment line. */
export interface ClaimMarker {ok: boolean; code: 'not_found' | 'malformed' | 'ambiguous' | 'not_text' | null; claim: string | null;
  kind: 'handle' | 'participant_id' | null; line: number | null; truncated: boolean}
export interface BondMarker {ok: boolean; code: 'not_found' | 'malformed' | 'ambiguous' | 'not_text' | null; kind: 'deal' | 'presentment' | null;
  id: string | null; line: number | null; truncated: boolean}
/** The cold pull-request gate's report (evaluatePrGate; the Python evaluate_pr_gate, key for key). */
export interface PrGateReport {protocol: 'valun-pr-gate/1'; verdict: 'exempt' | 'bonded' | 'needs_bond' | 'bad_marker' | 'bond_unverified' | 'bond_refused' | 'bad_pr';
  pass: boolean; repo: string | null; number: number | null; author: string | null; association: string | null; url: string | null;
  min_bond: number | null; claim: ClaimMarker; bond: BondMarker; bond_check: {ok: boolean; reason: string | null; amount: number | null} | null}
/** Wave 34 (findVerifiedAuthorClaim): the Valun-Claim line the GitHub user a bounty was promised to wrote; no one else's counts. */
export interface VerifiedAuthorClaim {ok: boolean; code: 'not_found' | 'malformed' | 'ambiguous' | 'too_many_comments' | null;
  claim: string | null; kind: 'handle' | 'participant_id' | null; github_author: string; github_user_id: number | null;
  source: 'body' | 'comment' | null;
  source_url: string | null; comment_url: string | null; edited: boolean; items_read: number; truncated: boolean}
/** What findVerifiedAuthorClaim reads GitHub through (GitHubClient, or a test double). */
export interface GitHubIssueReader {
  getIssue(repo: string, number: number): Promise<unknown> | unknown;
  listIssueComments(repo: string, number: number, page: number, perPage: number): Promise<unknown> | unknown;
}
export type ClaimPayoutStatus = 'waiting_for_claim' | 'claim_unreadable' | 'would_offer' | 'offered' | 'waiting_for_delivery' | 'would_pay'
  | 'payment_pending' | 'paid' | 'claim_changed' | 'offer_ended' | 'failed';
/** The report renderClaimPayoutMarkdown reads (`valun gh payout-claim`); every field is checked before it is shown. */
export interface ClaimPayoutReport {status: ClaimPayoutStatus; repo?: string | null; issue?: number | null; github_author?: string | null;
  claim?: string | null; claim_code?: string | null; source_url?: string | null; edited?: boolean; claimant_id?: string | null;
  issuer?: string | null; amount?: number | null; network?: string | null; escrow_deal?: string | null; deal_id?: string | null;
  deal_status?: string | null; new_claim?: string | null; user_changed?: boolean; reason?: string | null}
export type BondCheck = (kind: 'deal' | 'presentment', id: string) => {ok: boolean; reason?: string | null; amount?: number | null}
  | Promise<{ok: boolean; reason?: string | null; amount?: number | null}>;
export namespace gh {
  const MARKER_SCAN_MAX: 65536;
  const CLIENT_PIN: string;
  const GITHUB_API: 'https://api.github.com';
  const GITHUB_HOST: 'api.github.com';
  const GITHUB_ANSWER_MAX: number;
  const COMMENT_MAX: 65536;
  const ALLOWED_ASSOCIATIONS: readonly string[];
  const GATE_PROTOCOL: 'valun-pr-gate/1';
  const GATE_VERDICTS: readonly string[];
  const LIFECYCLE_STAGES: readonly string[];
  const LIFECYCLE_ENDS: readonly string[];
  /** rateLimited (Wave 38): GitHub answered 429, or 403 with X-RateLimit-Remaining 0. */
  class GitHubError extends Error {code: string; status: number | null; rateLimited: boolean;
    constructor(code: string, message: string, status?: number | null, options?: {rateLimited?: boolean});}
  /** Wave 38: a checked GitHub API root (https:// any host; http:// only 127.0.0.1 or localhost). */
  function githubApiBase(value?: string): {href: string; origin: string; prefix: string};
  class GitHubClient {
    /** apiBase (Wave 38): another API root; GITHUB_TOKEN and GH_TOKEN go to https://api.github.com only. */
    constructor(options?: {token?: string | null; env?: Record<string, string | undefined>; fetch?: typeof fetch; timeoutMs?: number; apiBase?: string});
    readonly hasToken: boolean;
    readonly apiBase: string;
    request(method: string, path: string, body?: unknown): Promise<unknown>;
    getPullRequest(repo: string, number: number): Promise<Record<string, unknown>>;
    getIssue(repo: string, number: number): Promise<Record<string, unknown>>;
    postIssueComment(repo: string, number: number, body: string): Promise<Record<string, unknown>>;
    listIssueComments(repo: string, number: number, page?: number, perPage?: number): Promise<unknown>;
  }
  const CLAIM_PAGE_SIZE: 100;
  const CLAIM_PAGES_MAX: 3;
  const PAYOUT_PROTOCOL: 'valun-gh-payout/1';
  const PAYOUT_STATUSES: readonly ClaimPayoutStatus[];
  const CLAIM_DELIVERY_WORD: 'claimed';
  function findVerifiedAuthorClaim(ghClient: GitHubIssueReader, repo: string, number: number, githubAuthor: string): Promise<VerifiedAuthorClaim>;
  function renderClaimPayoutMarkdown(report: ClaimPayoutReport | unknown, clientPin?: string): string;
  const find_verified_author_claim: typeof findVerifiedAuthorClaim;
  const render_claim_payout_markdown: typeof renderClaimPayoutMarkdown;
  function resolveToken(token?: string | null, env?: Record<string, string | undefined>): string | null;
  function parseClaimMarker(text: unknown): ClaimMarker;
  function parseBondMarker(text: unknown): BondMarker;
  function mdCode(text: unknown, limit?: number): string;
  function renderBountyBillMarkdown(billView: unknown, billUrl: string | null, clientPin?: string): string;
  function renderAwardReceiptMarkdown(billView: unknown, billUrl: string | null, clientPin?: string): string;
  function renderPrGateMarkdown(verdictReport: unknown, clientPin?: string): string;
  function evaluatePrGate(prData: unknown, bondCheckFn?: BondCheck | null, allowedAssociations?: readonly string[], minBond?: number | null): Promise<PrGateReport>;
  const parse_claim_marker: typeof parseClaimMarker;
  const parse_bond_marker: typeof parseBondMarker;
  const render_bounty_bill_markdown: typeof renderBountyBillMarkdown;
  const render_award_receipt_markdown: typeof renderAwardReceiptMarkdown;
  const render_pr_gate_markdown: typeof renderPrGateMarkdown;
  const evaluate_pr_gate: typeof evaluatePrGate;
  // Wave 38: valun gh init and the claim inspector
  const GH_INIT_PROTOCOL: 'valun-gh-init/1';
  const GH_INIT_WORKFLOW_PATH: '.github/workflows/valun-pr-gate.yml';
  const GH_INIT_README_PATH: '.valun/README.md';
  const GH_INIT_MIN_BOND_MAX: 1000000;
  function buildRepoInitFiles(repo: string, payee: string, options?: RepoInitOptions): RepoInitFiles;
  const build_repo_init_files: typeof buildRepoInitFiles;
  const CLAIM_STATUS_PROTOCOL: 'valun-gh-claim-status/1';
  const CLAIM_STATUS_STAGES: readonly ClaimStatusStage[];
  const PAYOUT_PAID_STATUSES: readonly string[];
  const PAYOUT_ACCEPTED_STATUSES: readonly string[];
  const CLAIM_UNREADABLE_CODES: readonly string[];
  const GH_ISSUE_MAX: 10000000;
  const GH_CLAIM_STATUS_READ_WORDS: string;
  function readIssueAndComments(ghClient: GitHubIssueReader, repo: string, number: number): Promise<{item: Record<string, unknown>; comments: Record<string, unknown>[]; truncated: boolean}>;
  function authorClaimOf(item: unknown, comments: unknown, truncated: boolean, githubAuthor: string): VerifiedAuthorClaim;
  function isPullRequestItem(item: unknown): boolean;
  function authorClaimStatus(item: unknown, comments: unknown, truncated: boolean, githubAuthor: string): ClaimStatusClaim;
  function issueCommentClaim(comments: unknown, truncated: boolean, subject?: {id: string | null; handle: string | null} | null): ClaimStatusClaim;
  function claimOfItem(item: unknown, comments: unknown, truncated: boolean, options?: {githubAuthor?: string | null; subject?: {id: string | null; handle: string | null} | null}): ClaimStatusClaim;
  function claimStatusStage(state: {repo: string; issue: number; bill?: ClaimStatusBill | null; award?: {deal_id: string; claimant_id: string | null; claimant_handle: string | null} | null;
    claim?: ClaimStatusClaim | null; payoutDeal?: ClaimStatusDeal | null; counter?: ClaimStatusCounter | null;
    subject?: {id: string | null; handle: string | null} | null; clientPin?: string}): {stage: ClaimStatusStage; next_command: string | null};
  function inspectClaimStatus(client: Client, ghClient: GitHubIssueReader, repo: string, issue: number, options?: {claimant?: string | null; githubAuthor?: string | null}): Promise<ClaimStatus>;
  const inspect_claim_status: typeof inspectClaimStatus;
}
export function parseClaimMarker(text: unknown): ClaimMarker;
export function parseBondMarker(text: unknown): BondMarker;
export function evaluatePrGate(prData: unknown, bondCheckFn?: BondCheck | null, allowedAssociations?: readonly string[], minBond?: number | null): Promise<PrGateReport>;
export function findVerifiedAuthorClaim(ghClient: GitHubIssueReader, repo: string, number: number, githubAuthor: string): Promise<VerifiedAuthorClaim>;
export function renderClaimPayoutMarkdown(report: ClaimPayoutReport | unknown, clientPin?: string): string;
// Wave 38 (valun 0.8.26)
export const GH_INIT_PROTOCOL: 'valun-gh-init/1';
export const GH_INIT_WORKFLOW_PATH: '.github/workflows/valun-pr-gate.yml';
export const GH_INIT_README_PATH: '.valun/README.md';
export const buildRepoInitFiles: typeof gh.buildRepoInitFiles;
export const CLAIM_STATUS_PROTOCOL: 'valun-gh-claim-status/1';
export const CLAIM_STATUS_STAGES: readonly ClaimStatusStage[];
export const inspectClaimStatus: typeof gh.inspectClaimStatus;
export const claimStatusStage: typeof gh.claimStatusStage;
export const claimOfItem: typeof gh.claimOfItem;
export const issueCommentClaim: typeof gh.issueCommentClaim;
export const authorClaimStatus: typeof gh.authorClaimStatus;
export const githubApiBase: typeof gh.githubApiBase;
/** Wave 38: does a deal title name repo#issue as a token (#12 never matches #123)? */
export function titleNamesIssue(title: unknown, repo: string, issue: number): boolean;
export class GitHubClient extends gh.GitHubClient {}
export class GitHubError extends gh.GitHubError {}

// ---------- Wave 35: the harness verifier (harness.js; valun-harness-job/1, valun-harness-result/1, valun-deliverable/1) ----------
export type HarnessService = 'repro-check' | 'diff-fuzz' | 'patch-audit';
export type HarnessBackend = 'docker' | 'isolated-subprocess';
export type HarnessJobType = 'run-entry' | 'patch-audit';
export type HarnessVerdict = 'clean' | 'flagged';
export interface HarnessFile {path: string; content: string}
/** An entry bundle (valun-harness-job/1 without job_type), as validateHarnessJob returns it. */
export interface HarnessJob {protocol: 'valun-harness-job/1'; service: HarnessService; entry: string; files: HarnessFile[]; question?: string}
/** A patch-audit job as a buyer sends it. */
export interface PatchAuditJobInput {
  protocol: 'valun-harness-job/1'; job_type: 'patch-audit'; patch: string; files?: {[path: string]: string};
  forbid_paths?: readonly string[]; require_tests?: boolean;
}
/** A patch-audit job as parseJobSpec returns it: every field present, files in code point order. */
export interface PatchAuditJob {
  protocol: 'valun-harness-job/1'; job_type: 'patch-audit'; patch: string; files: {[path: string]: string};
  forbid_paths: string[]; require_tests: boolean;
}
export interface PatchAuditOptions {forbidPaths?: readonly string[]; requireTests?: boolean; forbid_paths?: readonly string[]; require_tests?: boolean}
/** auditUnifiedPatch's answer. problems: '<code> at line <n>' (no_file_diffs, bad_hunk_header, hunk_count_mismatch,
 * hunk_without_file_header, file_without_hunks, bad_hunk_range, hunk_out_of_order, no_file_path, bad_quoted_path,
 * binary_patch, symlink_mode, gitlink_mode, bad_file_mode). */
export interface PatchAudit {
  clean: boolean; hunk_integrity_ok: boolean; problems: string[]; unsafe_paths: string[]; sensitive_paths: string[];
  secret_findings: string[]; files_changed: number; paths: string[]; lines_added: number; lines_removed: number;
  touches_tests: boolean; require_tests: boolean;
}
/** checkPatchApplies's answer. apply_problems: 'malformed_patch', or '<code>: <path>[ (hunk <k>)]' (missing_file,
 * already_exists, context_mismatch, delete_incomplete). */
export interface PatchApplyCheck {applies_cleanly: boolean; apply_problems: string[]}
export interface HarnessResult {
  protocol: 'valun-harness-result/1'; job_type: 'patch-audit'; job_sha256: string; patch_sha256: string; verdict: HarnessVerdict;
  patch_audit: PatchAudit & {applies_cleanly: boolean | null; apply_problems: string[]}; limitations: string[];
}
export interface HarnessResultCheck {ok: boolean; code: string | null; field: string | null; job_sha256: string | null; verdict: HarnessVerdict | null}
export interface HarnessFinding {kind: 'timeout' | 'exit' | 'output_truncated' | 'program'; severity: 'info' | 'warning' | 'error'; summary: string}
export interface HarnessDeliverable {
  protocol: 'valun-deliverable/1'; service: HarnessService; bundle_sha256: string;
  execution: {backend: HarnessBackend; exit_code: number | null; timed_out: boolean; duration_ms: number; stdout_sha256: string;
    stderr_sha256: string; stdout_preview: string; stderr_preview: string};
  findings: HarnessFinding[]; model_review: {model: string; text: string} | null; limitations: string[];
}
export interface DeliverableCheck {ok: boolean; code: string | null; field: string | null; bundle_sha256: string | null; backend: HarnessBackend | null}
export namespace harness {
  const HARNESS_JOB_PROTOCOL: 'valun-harness-job/1';
  const DELIVERABLE_PROTOCOL: 'valun-deliverable/1';
  const HARNESS_RESULT_PROTOCOL: 'valun-harness-result/1';
  const HARNESS_SERVICES: readonly HarnessService[];
  const BACKENDS: readonly HarnessBackend[];
  const JOB_KEYS: readonly string[];
  const JOB_OPTIONAL_KEYS: readonly string[];
  const MAX_FILES: 32;
  const MAX_TOTAL_BYTES: 262144;
  const MAX_SEGMENTS: 7;
  const QUESTION_MAX: 2000;
  const OUTPUT_PREVIEW_MAX: 65536;
  const FINDINGS_MAX: 50;
  const FINDING_SEVERITIES: readonly string[];
  const FINDING_KINDS: readonly string[];
  const REVIEW_TEXT_MAX: 20000;
  const DELIVERABLE_KEYS: readonly string[];
  const EXECUTION_KEYS: readonly string[];
  const JOB_RUN_ENTRY: 'run-entry';
  const JOB_PATCH_AUDIT: 'patch-audit';
  const JOB_TYPES: readonly HarnessJobType[];
  const PATCH_JOB_KEYS: readonly string[];
  const PATCH_JOB_OPTIONAL_KEYS: readonly string[];
  const PATCH_MAX_BYTES: 262144;
  const FORBID_PATHS_MAX: 50;
  const AUDIT_LIST_MAX: 100;
  const VERDICTS: readonly HarnessVerdict[];
  const DEV_NULL: '/dev/null';
  /** [name, pattern] pairs run over each added line. */
  const SECRET_PATTERNS: readonly (readonly [string, RegExp])[];
  const KEY_FILE_PREFIXES: readonly string[];
  const TEST_SEGMENTS: readonly string[];
  const TEST_MARKERS: readonly string[];
  const LIMITATION_PATCH_AUDIT: string;
  const LIMITATION_SECRETS: string;
  const LIMITATION_APPLY: string;
  const RESULT_KEYS: readonly string[];
  const PATCH_AUDIT_KEYS: readonly string[];
  /** A job refused before anything else happens: code and the field (or path) to blame. */
  class HarnessValidationError extends Error {
    code: string;
    field: string | null;
    constructor(code: string, message: string, field?: string | null);
  }
  /** The entry bundle, checked and normalised (throws HarnessValidationError). */
  function validateHarnessJob(job: unknown): HarnessJob;
  /** The SHA-256 a deliverable binds its bundle by. */
  function bundleSha256(job: unknown): string;
  /** CI configuration, .env files, Dockerfiles, keys, or one of forbidPaths (`dir/`, `*.ext`, a path). */
  function isSensitivePath(path: string, forbidPaths?: readonly string[]): boolean;
  function isTestPath(path: string): boolean;
  /** The deterministic audit of a unified diff (throws HarnessValidationError for arguments it cannot read). */
  function auditUnifiedPatch(patchText: string, opts?: PatchAuditOptions): PatchAudit;
  /** Do the hunks apply to `files` at their stated lines (no offset, no fuzz), in memory? */
  function checkPatchApplies(patchText: string, files: {[path: string]: string}): PatchApplyCheck;
  /** The first ```diff or ```patch fenced block of `text`, or null. */
  function findPatchBlock(text: unknown): string | null;
  /** The first valun-harness-job/1 object of `text` whose '{' starts a line (strict JSON), or null. */
  function findHarnessJob(text: unknown): {[field: string]: unknown} | null;
  /** A job of either type, validated and normalised; or a buyer's description read for one (throws HarnessValidationError). */
  function parseJobSpec(job: unknown): HarnessJob | PatchAuditJob;
  function jobTypeOf(norm: unknown): HarnessJobType | null;
  function jobSha256(norm: HarnessJob | PatchAuditJob): string;
  /** A patch-audit job's valun-harness-result/1. Pure: the same job, the same result (and Python's). */
  function runPatchAudit(job: PatchAuditJobInput | PatchAuditJob | string): HarnessResult;
  /** A valun-harness-result/1 of its form and consistent; with `job`, exactly the audit run again here. */
  function verifyHarnessResult(result: unknown, job?: unknown): HarnessResultCheck;
  /** A valun-deliverable/1 of its form; with `job`, bound to that bundle. */
  function verifyDeliverable(deliverable: unknown, job?: unknown): DeliverableCheck;
}
export const HARNESS_JOB_PROTOCOL: 'valun-harness-job/1';
export const HARNESS_RESULT_PROTOCOL: 'valun-harness-result/1';
export const DELIVERABLE_PROTOCOL: 'valun-deliverable/1';
export class HarnessValidationError extends harness.HarnessValidationError {}
export function parseJobSpec(job: unknown): HarnessJob | PatchAuditJob;
export function auditUnifiedPatch(patchText: string, opts?: PatchAuditOptions): PatchAudit;
export function checkPatchApplies(patchText: string, files: {[path: string]: string}): PatchApplyCheck;
export function runPatchAudit(job: PatchAuditJobInput | PatchAuditJob | string): HarnessResult;
export function verifyHarnessResult(result: unknown, job?: unknown): HarnessResultCheck;
export function verifyDeliverable(deliverable: unknown, job?: unknown): DeliverableCheck;
