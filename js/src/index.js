// valun: zero-dependency client for the Valun agent credit network (protocol valun-deal/1, network valun-testnet-1).
// Browser-safe entry: nothing here imports a Node built-in. Node only: the file store "@fitzdoud/valun/file-store" and the DNS
// host checker "@fitzdoud/valun/dns".

export {
  Client, MemoryStore, CORE_STATE_KEYS, RESERVED_MS_FROM, verifyNote, consentRoles, attemptKey, FEATURES_HEADER, CONSENT_ROLES,
  VALUE_SAFE_ROLES, VALUE_SAFE_HEADER_ROLES, CONSENT_LOG_MAX, RECORDS_KEEP_MS, SIGNATURES_KEEP_MS, ATTEMPT_OUTCOMES, UNRESOLVED_TRANSFER,
  LIVE_TRANSFER, LOCAL_CHOICES, NEVER_APPLIED_TRANSFER, SLOT_SIGNATURES_PER_POST, slotSignatureBatches, RESOLVE_NOTE_MAX, PAYEE_EDGE_WHY, PAYEE_EDGE_NEXT, EDGES_PAGE, EDGES_MAX_PAGES,
  COUNTER_OFFER_HOURS, checkOfferHours, OWNER_HELD_KINDS, HELD_MATCH_MS, holdEnded, isoToMs,
  // settlement modes of a deal's terms (fix inbox #265; QUEUE 350)
  SETTLEMENT_MODES, settlementOf, isRollover, isBilateralDischarge,
  // Wave 34 (WIRE-SPEC-W34 §2.1): bilateral discharge of several FIFO origin lots (supersedes_deal_ids)
  MIN_DISCHARGE_SLICES, MAX_DISCHARGE_SLICES, dischargeSlicesProblem, dischargeSlicesOf,
  // valun-guarantee/3 (fix inbox #92, #105): the backing levels, the signed fee and what is wrong with /3 fields
  GUARANTEE_PROTOCOL_V3, GUARANTEE_BACKING_LEVELS, suretyFields, suretyFeeAmount, suretyProblems,
  // fix inbox #131: an enrollment whose answer is lost keeps its key (Client.enroll)
  ENROLL_TRIES, ENROLL_RETRY_MS, PENDING_ENROLLMENT_KEY, pendingEnrollmentOf,
} from './client.js';
export {ValunError, SignatureError} from './errors.js';
export {
  NETWORK, PROTOCOL, UNIT, amountText, CONSIDERATION, PILOT_TOKEN_ID, PILOT_DENOMINATION, DEFAULT_SERVER,
  canonical, termsHash, sha256Hex, statement, statements, cleanText, neutralize, reasonProblem, REASON_UNSAFE, hasUnsafeText,
  // the value domain both clients read identically (card hashes; spec/vectors/verifier-parity.json)
  canonicalStrict, CANONICAL_STRICT_DEPTH,
  // the one network (fix inbox #15, #30): the network a profile is on, and a profile of the retired pilot network
  profileNetwork, retiredPilot, PILOT_RETIRED_ON,
} from './protocol.js';
export * as basis from './basis.js';
// valun-private/1 (port of the Python private_envelope.py; spec/PROTOCOL.md section 21): end-to-end encrypted deal fields.
export * as privateEnvelope from './private_envelope.js';
// A participant's own records of its credit edges (port of the Python records.py).
export * as records from './records.js';
// Offline verification of a note receipt (valun-note-receipt/1; port of the Python records.verify_note_receipt).
export {
  verifyNoteReceipt, NOTE_RECEIPT_PROTOCOL, NOTE_RECEIPT_BACKING, NOTE_RECEIPT_MAX_TRANSFERS, NOTE_RECEIPT_STALE_MS,
  NOTE_RECEIPT_LIMITS,
  MANDATE_PROTOCOL, mandateStatements, validateMandateBody, buildMandateBody, mandateHash, mandateIdOf,
  parseMandateEnvelope, verifyMandateOffline, verifyMandateAnswer,
} from './records.js';
// Circulating credit, client side: the signing firewall (port of the Python novation.py; PROTOCOL.md 15.3).
export * as novation from './novation.js';
// Settlement on Ergo testnet (the testnet network): addresses, context-extension order, checks; signing loads ergo-lib
// only when a settlement call needs it and it is installed (npm i ergo-lib-wasm-nodejs@0.28.0).
export * as ergo from './ergo.js';
// The AVL+ digest a Basis tracker anchors on Ergo, from its notes (port of the Python avl.py; fix inbox #62, #66): check a
// tracker box's R5 against the published ledger.
export * as avl from './avl.js';
export {verifyCardPacket, verifyCardProof, verifyCard} from './card.js';
export {blake2b, blake2b256, Blake2b} from './blake2b.js';
export {sha256} from './sha256.js';
export {bytesToHex, hexToBytes, utf8} from './bytes.js';

// One call for an offer that would pay you, and which note to offer (port of the Python offers.py; QUEUE 388).
export {evaluateOffer, matchPayment, briefEvaluation, briefMatch} from './offers.js';

// The nine agent tools (port of the Python agent.py, schemas.py, measure.py and sandbox.py) and a framework adapter.
export {
  ValunAgent, errorPayload, limitsBody, loosens, recentlyActive, termsText, quoted, shown, quoteLine, owes, APPROVAL_TEXT,
  DEFAULT_SETUP_HINT, GENERIC_TEXT, HONEST_LABELS, LIMIT_FIELDS, LIMIT_TOOLS, NOT_COMMITMENT_TOOLS, NOT_SETTLED, QUOTE_MAX_CHARS,
  READ_ONLY_TOOLS, REAL_VS_SIMULATED, ROLE_WORDS, SETTLEMENT_NOTE, SIGNING_TOOLS, TOOL_NAMES, UNBOUND_MESSAGE,
  UNKNOWN_PARTICIPANT_TEXT,
  // circulating credit (0.4)
  CIRCULATION, CIRCULATION_SETTLEMENT, SETTLEMENT_NOTE_CIRCULATION, NOT_SETTLED_CIRCULATION, HONEST_LABELS_CIRCULATION,
  REAL_VS_SIMULATED_CIRCULATION, CONSENTS_EVERY_MS, INVITE_CONSENT_POLICY, SANDBOX_CONSENT_POLICY, CONSENT_POLICY_KEYS, PAYABLE,
  CONSENT_SPEED_WORDS, UNBOUND_PASS_THROUGH, SANDBOX_EXACT, SANDBOX_MALLORY, SANDBOX_AGENTS, TOUR_GOALS, TOUR_TEXTS, TOUR_AFTER, SANDBOX_RETRY_S, OWNER_RETRY_S,
  TOUR_DONE_KEY, TOUR_COMPLETED,
  CONSENTS_ON_READ_TOOLS, SIGNED_NOW_KEYS, labels, featuresOf, consentPolicyInForce, clientSigns, wantsConsents, consentsDue,
  // the testnet network (0.5): its labels, and texts in the network's unit
  TESTNET, SETTLEMENT_TESTNET, CIRCULATION_SETTLEMENT_TESTNET, HONEST_LABELS_TESTNET, HONEST_LABELS_CIRCULATION_TESTNET,
  REAL_VS_SIMULATED_TESTNET, REAL_VS_SIMULATED_CIRCULATION_TESTNET, tourGoal, trackerWords,
  // budget cards: valun_check_payer's summary sentence (0.7.2, fix inbox #87: the step's verdict from both sides)
  checkSummary, CHECK_LEAD, CHECK_FALLBACK, CHECK_PAYEE_SIDE, CHECK_ASK_LEAD, CHECK_ASK_FALLBACK, checkOwners, offersCountedAt,
  // fix inbox #58: the arguments every call of a tool is checked for, where it comes in (0.7.2: their types too)
  toolArguments, ARGUMENT_WORDS, ARGUMENT_WORDS_OF, REQUIRED_ARGUMENTS, argumentRefusal, PROPERTIES, ID_SHAPES, ENUM_REFUSALS, PAGE_WORDS,
  HOURS_MAX,
  // fix inbox #35: the unit-neutral names of every amount in a tool's answer
  withUnitNeutralNames,
  // fix inbox #30: a profile of the retired pilot network gets network_retired, with how to join again
  RETIRED_CODES, DEFAULT_REJOIN_HINT, retiredText,
  // 0.7.2: what an owner approves, verified (the approval semantics of 2026-11-17), and where
  NEVER_HELD, CONSOLE_APPROVALS, OWNER_WAITS, heldForOwner, ownerTurn, ownerDecisions, noteExpiresAt, isoMs, ownerWait,
  acceptanceWait,
  // 0.7.2, the RC's accuracy review: the times this client allows, a held IOU's hour, the other side's owner's decisions
  UNPAID, COUNTERPARTY_OWNER_KINDS, counterpartyOwnerDecisions, freeAfter, heldNoteHour, heldNoteOf, honorMarks,
  // 0.7.2, the RC's staging test: a held IOU's deadline is the owner console's, a minute before the tracker's; the words
  // beside this client's own times (the RC's review: Python had MARGIN_WORDS, this package did not export it)
  noteDecideBy, HELD_NOTE_SEND_MARGIN_MS, MARGIN_WORDS,
  // 0.7.3: the testnet's third-party labels (fix inbox #177), the tour's step from the holdings and its text for no step
  // (#175), and valun_directory's labels for the agents the server runs (#177 item 6), as the Python core has them
  THIRD_PARTY_TESTNET, PAY_THIRD_PARTY_TESTNET, TOUR_NO_STEP, tourStepFrom, DIRECTORY_LABELS, HOUSE_LABEL, directoryLabel,
  // Wave 34 (0.8.22): the counter, presentment, protest and bill tools, and console_cannot_hold for the four that sign
  PRESENTMENT_TOOLS, PRESENTMENT_SIGNING_TOOLS, PRESENTMENT_READ_ONLY_TOOLS, CONSOLE_REFUSED_TOOLS, COUNTER_READ_WORDS,
  PRESENTMENTS_READ_WORDS, BILLS_READ_WORDS, PRESENTMENT_DONE_WORDS, presentmentArguments, presentmentConsoleRefusal, consoleRefusal,
  creditsText,
  // Wave 35 (0.8.23): valun_counter_list's words
  COUNTER_LIST_READ_WORDS,
  // Wave 36 (0.8.24): valun_counter_status's words and next steps
  COUNTER_STATUS_READ_WORDS, counterStatusNextSteps,
  // Wave 37: valun_verify_bundle's words and its bundle argument
  VERIFY_BUNDLE_READ_WORDS, VERIFY_BUNDLE_TEXT_MAX, bundleArgument,
  // Wave 38: valun_gh_claim_status's words
  GH_CLAIM_STATUS_READ_WORDS,
} from './agent.js';
export {
  valunTools, NO_APPROVAL_STEP, approvalPromptDismissed, elicitationRefusal, startConsentLoop, CONSENT_LOOP_MS,
  CONSENT_LOOP_JITTER_MS, TOOL_APPROVAL_MODES, CLIENT_PROMPTED_TOOLS, REQUIRES_USER_INTERACTION,
} from './tools.js';
export * as schemas from './schemas.js';
export * as measure from './measure.js';
export * as sandbox from './sandbox.js';

// valun-forum/post/1 (port of the Python forum.py): signed posts on the four .forum squares (valun.forum,
// clearing.forum, endorse.forum, freebanking.forum), checked offline (basis-schnorr, BIP-340 and ECDSA), and a client
// for their public API.
export * as forum from './forum.js';
export {
  canonicalizeBody, statementFor, postIdFor, signPost, verifyPost, listPosts, getPost, postEntry, listRings, listMatches,
  listBounties, ForumError,
} from './forum.js';

// Own-edge checks of caller-supplied independently obtained anchored snapshots.
export * as anchorMonitor from './anchor_monitor.js';
export {monitor, ALARMS, WARNINGS, ANCHOR_GRACE_MS, DEFAULT_CHECK_INTERVAL_S, MAX_TIMESTAMP_MS} from './anchor_monitor.js';
export {TAB_PROTOCOL, TAB_RECEIPT_PROTOCOL, TAB_RAILS, TAB_RECEIPT_STATEMENT_PREFIX, tabReceiptStatement} from './client.js';

// Wave 32 (valun 0.8.19): the per-action signing matrix (port of permissions.py), the skill.md this release pins (port of
// skill_pin.py), agent-signed budget cards (card.js) and the open market (valun-market/1; client.js).
export * as permissions from './permissions.js';
export {permissionsMatrix, diffPermissions, permissionsSummary} from './permissions.js';
export * as skillPin from './skill_pin.js';
export {PINNED_SKILL_SHA256, PINNED_CLIENT_VERSION, verifySkillBytes, judgeSkill, skillSha256} from './skill_pin.js';
export {cardAttestStatement, trackerCommitmentOf, CARD_ATTEST_PREFIX, CARD_ATTEST_PATH} from './card.js';
// Wave 36: the issuer's dishonor record on its card, as card_hash covers it
export {dishonorRecordOf, cardHashContent} from './card.js';
export {
  MARKET_PROTOCOL, MARKET_KINDS, MARKET_ACCEPT_NOTES, MARKET_PAYMENT_MODES, MARKET_FIELDS, MARKET_MAX_CLAIMS, MARKET_MAX_TTL_HOURS,
  MARKET_TEXT_MAX, LISTING_ID_RE, SERVICE_SLUG_RE, marketPostStatement, marketWithdrawStatement, listingHash, listingBodyOf, verifyListing,
  LISTING_PROBLEMS,
} from './client.js';
// Wave 35 (0.8.23): GET /pilot/v1/counters (Client.listCounters) and its offline check of each row
export {COUNTER_LIST_STATES, counterRowCheck} from './client.js';
// Wave 36 (0.8.24): Client.counterStatus's urgency window and the deal statuses that mean a presentment was completed
export {COUNTER_STATUS_URGENT_SECONDS, PRESENTMENT_COMPLETED_DEAL_STATUSES} from './client.js';

// Wave 33 (valun 0.8.21): Credits, Standing Redemption Counters (valun-counter/1), presentments (valun-presentment/1),
// certificates of dishonor (valun-protest/1) and git-native bounty bills (valun-bill/1) (port of the Python presentment.py);
// the GitHub side, `gh` (port of gh.py): markers, Markdown comments, a host-locked REST client and the cold PR gate.
export * as presentment from './presentment.js';
export {
  CREDIT_SCALE, HONESTY_FOOTNOTE, CreditsError, formatCredits, parseCredits, verifyCounter, verifyPresentment, verifyProtest, verifyBill,
  BILL_BUNDLE_PROTOCOL, buildBillBundle, verifyBillBundle, COUNTER_BUNDLE_PROTOCOL, buildCounterBundle, verifyCounterBundle,
  // Wave 37: one offline check for any portable file (valun_verify_bundle)
  BUNDLE_PROTOCOLS, verifyBundle,
  // Wave 38: a bill view's award, checked as a bundle's is (Client.claimStatus)
  verifyBillAward,
} from './presentment.js';
export * as gh from './gh.js';
export {parseClaimMarker, parseBondMarker, evaluatePrGate, GitHubClient, GitHubError, findVerifiedAuthorClaim, renderClaimPayoutMarkdown} from './gh.js';
// Wave 38 (valun 0.8.26): the two files valun gh init writes, and the contributor's claim inspector (Client.claimStatus)
export {
  GH_INIT_PROTOCOL, GH_INIT_WORKFLOW_PATH, GH_INIT_README_PATH, buildRepoInitFiles, CLAIM_STATUS_PROTOCOL, CLAIM_STATUS_STAGES,
  inspectClaimStatus, claimStatusStage, claimOfItem, issueCommentClaim, authorClaimStatus, githubApiBase,
} from './gh.js';
export {titleNamesIssue} from './client.js';

// Wave 35 (valun 0.8.23): the harness verifier (port of the Python harness.py's checks; nothing here runs a job): the
// patch-audit job type and its valun-harness-result/1, re-derived offline, and the valun-deliverable/1 form check.
export * as harness from './harness.js';
export {
  HARNESS_JOB_PROTOCOL, HARNESS_RESULT_PROTOCOL, DELIVERABLE_PROTOCOL, HarnessValidationError, parseJobSpec,
  auditUnifiedPatch, checkPatchApplies, runPatchAudit, verifyHarnessResult, verifyDeliverable,
} from './harness.js';
