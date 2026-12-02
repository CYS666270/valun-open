// Wave 35 (valun 0.8.23; WIRE-SPEC-W35 section 3.2): the harness verifier, a port of python/src/valun/harness.py's
// checks. Nothing here runs a job: the entry bundle's sandbox (run_harness_job) stays in Python. What is here gives the
// Python answer, field for field (spec/vectors/wave35-patch-audit.json pins the two; js/test/patch-audit.test.js):
//
//   parseJobSpec(job)                a valun-harness-job/1 of either job type, validated and normalised: an entry
//                                    bundle (validateHarnessJob) or a patch-audit job; or a buyer's description (its
//                                    first valun-harness-job/1 object, else its first ```diff / ```patch block).
//   auditUnifiedPatch(patch, opts)   the deterministic audit of a unified diff: its form (hunk_integrity_ok,
//                                    problems), unsafe and sensitive paths, secrets in added lines, counts, clean.
//   checkPatchApplies(patch, files)  do its hunks apply to the files at their stated lines (no offset, no fuzz)?
//   runPatchAudit(job)               a patch-audit job's valun-harness-result/1. Pure: the same job, the same result.
//   verifyHarnessResult(result, job) a valun-harness-result/1 of its form, consistent, and (with the job) exactly the
//                                    audit run again here.
//   verifyDeliverable(d, job)        a valun-deliverable/1 of its form and (with the job) bound to that bundle.
//
// Browser-safe: no Node built-in.

import {utf8} from './bytes.js';
import {ValunError} from './errors.js';
import {canonicalStrict, sha256Hex} from './protocol.js';
import {cmpCodePoints, cpLength, isDict} from './py.js';

export const HARNESS_JOB_PROTOCOL = 'valun-harness-job/1';
export const DELIVERABLE_PROTOCOL = 'valun-deliverable/1';
export const HARNESS_RESULT_PROTOCOL = 'valun-harness-result/1';
export const HARNESS_SERVICES = Object.freeze(['repro-check', 'diff-fuzz', 'patch-audit']);
export const BACKENDS = Object.freeze(['docker', 'isolated-subprocess']);
export const JOB_KEYS = Object.freeze(['protocol', 'service', 'entry', 'files']);
export const JOB_OPTIONAL_KEYS = Object.freeze(['question']);
export const MAX_FILES = 32;
export const MAX_TOTAL_BYTES = 262_144;
export const MAX_SEGMENTS = 7;
export const QUESTION_MAX = 2000;
export const OUTPUT_PREVIEW_MAX = 65_536;
export const FINDINGS_MAX = 50;
export const FINDING_SEVERITIES = Object.freeze(['info', 'warning', 'error']);
export const FINDING_KINDS = Object.freeze(['timeout', 'exit', 'output_truncated', 'program']);
export const REVIEW_TEXT_MAX = 20_000;
export const DELIVERABLE_KEYS = Object.freeze(['protocol', 'service', 'bundle_sha256', 'execution', 'findings', 'model_review',
  'limitations']);
export const EXECUTION_KEYS = Object.freeze(['backend', 'exit_code', 'timed_out', 'duration_ms', 'stdout_sha256', 'stderr_sha256',
  'stdout_preview', 'stderr_preview']);

export const JOB_RUN_ENTRY = 'run-entry';
export const JOB_PATCH_AUDIT = 'patch-audit';
export const JOB_TYPES = Object.freeze([JOB_RUN_ENTRY, JOB_PATCH_AUDIT]);
export const PATCH_JOB_KEYS = Object.freeze(['protocol', 'job_type', 'patch']);
export const PATCH_JOB_OPTIONAL_KEYS = Object.freeze(['files', 'forbid_paths', 'require_tests']);
export const PATCH_MAX_BYTES = 262_144;
export const FORBID_PATHS_MAX = 50;
export const AUDIT_LIST_MAX = 100;
export const VERDICTS = Object.freeze(['clean', 'flagged']);
export const DEV_NULL = '/dev/null';
/** [name, pattern] over each added line (harness.SECRET_PATTERNS; ASCII-only, so both engines agree). */
export const SECRET_PATTERNS = Object.freeze([
  ['private-key', /PRIVATE KEY-----/],
  ['github-token', /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}/],
  ['github-pat', /github_pat_/],
  ['aws-access-key-id', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}/],
  ['sk-api-key', /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/],
].map(Object.freeze));
export const KEY_FILE_PREFIXES = Object.freeze(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);
export const TEST_SEGMENTS = Object.freeze(['test', 'tests', 'spec', 'specs', '__tests__']);
export const TEST_MARKERS = Object.freeze(['_test.', '.test.', '_spec.', '.spec.']);
export const LIMITATION_PATCH_AUDIT = 'Nothing ran: the patch text was read in-process by a deterministic analyzer. A clean verdict '
  + 'means none of its checks fired, not that the patch is correct or safe to merge.';
export const LIMITATION_SECRETS = 'Secrets are looked for in added lines only, by a fixed list of token patterns (private keys, '
  + 'GitHub, AWS and sk- keys); a secret in any other form is not found.';
export const LIMITATION_APPLY = 'applies_cleanly: each hunk was matched against the given files at its stated lines (no offset, '
  + 'no fuzz) in memory; git was not run.';
export const RESULT_KEYS = Object.freeze(['protocol', 'job_type', 'job_sha256', 'patch_sha256', 'verdict', 'patch_audit',
  'limitations']);
export const PATCH_AUDIT_KEYS = Object.freeze(['clean', 'hunk_integrity_ok', 'problems', 'unsafe_paths', 'sensitive_paths',
  'secret_findings', 'files_changed', 'paths', 'lines_added', 'lines_removed', 'touches_tests', 'require_tests',
  'applies_cleanly', 'apply_problems']);
const AUDIT_BOOLS = ['clean', 'hunk_integrity_ok', 'touches_tests', 'require_tests'];
const AUDIT_LISTS = ['problems', 'unsafe_paths', 'sensitive_paths', 'secret_findings', 'paths', 'apply_problems'];
const AUDIT_COUNTS = ['files_changed', 'lines_added', 'lines_removed'];
const JOB_SCAN_MAX = 200;

const PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,6}$/;
const RESERVED_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL', ...Array.from({length: 10}, (_, i) => `COM${i}`),
  ...Array.from({length: 10}, (_, i) => `LPT${i}`)]);
const ENTRY_EXTENSIONS = ['.py', '.js'];
const HEX64_RE = /^[0-9a-f]{64}$/;
const HUNK_RE = /^@@ -([0-9]{1,9})(?:,([0-9]{1,9}))? \+([0-9]{1,9})(?:,([0-9]{1,9}))? @@/;
const FENCE_OPEN_RE = /^(`{3,})[ \t]*(?:diff|patch)[ \t]*$/;
const FENCE_CLOSE_RE = /^(`{3,})[ \t]*$/;
const FORBID_RE = /^[\x20-\x5b\x5d-\x7e]{1,256}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const DRIVE_RE = /^[A-Za-z]:/;
const LONE_SURROGATE = /\p{Cs}/u;
// git's extended header lines that name a path (`rename old` / `rename new`: git's older spelling, still read by git
// apply), and those that carry a file mode (harness._NAME_WORDS, _MODE_WORDS).
const NAME_WORDS = [['rename from ', 'from'], ['rename to ', 'to'], ['rename old ', 'from'], ['rename new ', 'to'],
  ['copy from ', 'from'], ['copy to ', 'to']];
const MODE_WORDS = ['old mode ', 'new mode ', 'new file mode ', 'deleted file mode '];
const MODE_RE = /^[0-7]{6}$/;
const STAMP_SPACES = 8;
// What macOS (HFS+) drops from a file name (git's is_hfs_dotgit list).
const HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const C_ESCAPES = new Map([['\\', 0x5c], ['"', 0x22], ['a', 0x07], ['b', 0x08], ['t', 0x09], ['n', 0x0a], ['v', 0x0b],
  ['f', 0x0c], ['r', 0x0d]]);
// harness._UNSAFE_RANGES, the same text: what unsafeText refuses, as code point ranges (hex, 'lo-hi' or one code point)
// pinned to Unicode 16.0: controls but tab, LF and CR, format, surrogate, private-use and unassigned characters and
// the other Default_Ignorable_Code_Point characters. Not \p{Cn}: V8 reads its own Unicode version (Node 24: 17.0,
// CPython 3.14: 16.0), so a character Unicode 17 assigned was accepted here and refused in Python.
export const UNSAFE_RANGES_UNICODE = '16.0.0';
const UNSAFE_RANGES = (
  '0-8 b-c e-1f 7f-9f ad 34f 378-379 380-383 38b 38d 3a2 530 557-558 58b-58c 590 5c8-5cf 5eb-5ee 5f5-605 '
  + '61c 6dd 70e-70f 74b-74c 7b2-7bf 7fb-7fc 82e-82f 83f 85c-85d 85f 86b-86f 88f-896 8e2 984 98d-98e 991-992 '
  + '9a9 9b1 9b3-9b5 9ba-9bb 9c5-9c6 9c9-9ca 9cf-9d6 9d8-9db 9de 9e4-9e5 9ff-a00 a04 a0b-a0e a11-a12 a29 a31 '
  + 'a34 a37 a3a-a3b a3d a43-a46 a49-a4a a4e-a50 a52-a58 a5d a5f-a65 a77-a80 a84 a8e a92 aa9 ab1 ab4 aba-abb '
  + 'ac6 aca ace-acf ad1-adf ae4-ae5 af2-af8 b00 b04 b0d-b0e b11-b12 b29 b31 b34 b3a-b3b b45-b46 b49-b4a '
  + 'b4e-b54 b58-b5b b5e b64-b65 b78-b81 b84 b8b-b8d b91 b96-b98 b9b b9d ba0-ba2 ba5-ba7 bab-bad bba-bbd '
  + 'bc3-bc5 bc9 bce-bcf bd1-bd6 bd8-be5 bfb-bff c0d c11 c29 c3a-c3b c45 c49 c4e-c54 c57 c5b-c5c c5e-c5f '
  + 'c64-c65 c70-c76 c8d c91 ca9 cb4 cba-cbb cc5 cc9 cce-cd4 cd7-cdc cdf ce4-ce5 cf0 cf4-cff d0d d11 d45 d49 '
  + 'd50-d53 d64-d65 d80 d84 d97-d99 db2 dbc dbe-dbf dc7-dc9 dcb-dce dd5 dd7 de0-de5 df0-df1 df5-e00 e3b-e3e '
  + 'e5c-e80 e83 e85 e8b ea4 ea6 ebe-ebf ec5 ec7 ecf eda-edb ee0-eff f48 f6d-f70 f98 fbd fcd fdb-fff 10c6 '
  + '10c8-10cc 10ce-10cf 115f-1160 1249 124e-124f 1257 1259 125e-125f 1289 128e-128f 12b1 12b6-12b7 12bf '
  + '12c1 12c6-12c7 12d7 1311 1316-1317 135b-135c 137d-137f 139a-139f 13f6-13f7 13fe-13ff 169d-169f '
  + '16f9-16ff 1716-171e 1737-173f 1754-175f 176d 1771 1774-177f 17b4-17b5 17de-17df 17ea-17ef 17fa-17ff '
  + '180b-180f 181a-181f 1879-187f 18ab-18af 18f6-18ff 191f 192c-192f 193c-193f 1941-1943 196e-196f '
  + '1975-197f 19ac-19af 19ca-19cf 19db-19dd 1a1c-1a1d 1a5f 1a7d-1a7e 1a8a-1a8f 1a9a-1a9f 1aae-1aaf '
  + '1acf-1aff 1b4d 1bf4-1bfb 1c38-1c3a 1c4a-1c4c 1c8b-1c8f 1cbb-1cbc 1cc8-1ccf 1cfb-1cff 1f16-1f17 '
  + '1f1e-1f1f 1f46-1f47 1f4e-1f4f 1f58 1f5a 1f5c 1f5e 1f7e-1f7f 1fb5 1fc5 1fd4-1fd5 1fdc 1ff0-1ff1 1ff5 '
  + '1fff 200b-200f 202a-202e 2060-206f 2072-2073 208f 209d-209f 20c1-20cf 20f1-20ff 218c-218f 242a-243f '
  + '244b-245f 2b74-2b75 2b96 2cf4-2cf8 2d26 2d28-2d2c 2d2e-2d2f 2d68-2d6e 2d71-2d7e 2d97-2d9f 2da7 2daf '
  + '2db7 2dbf 2dc7 2dcf 2dd7 2ddf 2e5e-2e7f 2e9a 2ef4-2eff 2fd6-2fef 3040 3097-3098 3100-3104 3130 3164 '
  + '318f 31e6-31ee 321f a48d-a48f a4c7-a4cf a62c-a63f a6f8-a6ff a7ce-a7cf a7d2 a7d4 a7dd-a7f1 a82d-a82f '
  + 'a83a-a83f a878-a87f a8c6-a8cd a8da-a8df a954-a95e a97d-a97f a9ce a9da-a9dd a9ff aa37-aa3f aa4e-aa4f '
  + 'aa5a-aa5b aac3-aada aaf7-ab00 ab07-ab08 ab0f-ab10 ab17-ab1f ab27 ab2f ab6c-ab6f abee-abef abfa-abff '
  + 'd7a4-d7af d7c7-d7ca d7fc-f8ff fa6e-fa6f fada-faff fb07-fb12 fb18-fb1c fb37 fb3d fb3f fb42 fb45 '
  + 'fbc3-fbd2 fd90-fd91 fdc8-fdce fdd0-fdef fe00-fe0f fe1a-fe1f fe53 fe67 fe6c-fe6f fe75 fefd-ff00 ffa0 '
  + 'ffbf-ffc1 ffc8-ffc9 ffd0-ffd1 ffd8-ffd9 ffdd-ffdf ffe7 ffef-fffb fffe-ffff 1000c 10027 1003b 1003e '
  + '1004e-1004f 1005e-1007f 100fb-100ff 10103-10106 10134-10136 1018f 1019d-1019f 101a1-101cf 101fe-1027f '
  + '1029d-1029f 102d1-102df 102fc-102ff 10324-1032c 1034b-1034f 1037b-1037f 1039e 103c4-103c7 103d6-103ff '
  + '1049e-1049f 104aa-104af 104d4-104d7 104fc-104ff 10528-1052f 10564-1056e 1057b 1058b 10593 10596 105a2 '
  + '105b2 105ba 105bd-105bf 105f4-105ff 10737-1073f 10756-1075f 10768-1077f 10786 107b1 107bb-107ff '
  + '10806-10807 10809 10836 10839-1083b 1083d-1083e 10856 1089f-108a6 108b0-108df 108f3 108f6-108fa '
  + '1091c-1091e 1093a-1093e 10940-1097f 109b8-109bb 109d0-109d1 10a04 10a07-10a0b 10a14 10a18 10a36-10a37 '
  + '10a3b-10a3e 10a49-10a4f 10a59-10a5f 10aa0-10abf 10ae7-10aea 10af7-10aff 10b36-10b38 10b56-10b57 '
  + '10b73-10b77 10b92-10b98 10b9d-10ba8 10bb0-10bff 10c49-10c7f 10cb3-10cbf 10cf3-10cf9 10d28-10d2f '
  + '10d3a-10d3f 10d66-10d68 10d86-10d8d 10d90-10e5f 10e7f 10eaa 10eae-10eaf 10eb2-10ec1 10ec5-10efb '
  + '10f28-10f2f 10f5a-10f6f 10f8a-10faf 10fcc-10fdf 10ff7-10fff 1104e-11051 11076-1107e 110bd 110c3-110cf '
  + '110e9-110ef 110fa-110ff 11135 11148-1114f 11177-1117f 111e0 111f5-111ff 11212 11242-1127f 11287 11289 '
  + '1128e 1129e 112aa-112af 112eb-112ef 112fa-112ff 11304 1130d-1130e 11311-11312 11329 11331 11334 1133a '
  + '11345-11346 11349-1134a 1134e-1134f 11351-11356 11358-1135c 11364-11365 1136d-1136f 11375-1137f 1138a '
  + '1138c-1138d 1138f 113b6 113c1 113c3-113c4 113c6 113cb 113d6 113d9-113e0 113e3-113ff 1145c 11462-1147f '
  + '114c8-114cf 114da-1157f 115b6-115b7 115de-115ff 11645-1164f 1165a-1165f 1166d-1167f 116ba-116bf '
  + '116ca-116cf 116e4-116ff 1171b-1171c 1172c-1172f 11747-117ff 1183c-1189f 118f3-118fe 11907-11908 '
  + '1190a-1190b 11914 11917 11936 11939-1193a 11947-1194f 1195a-1199f 119a8-119a9 119d8-119d9 119e5-119ff '
  + '11a48-11a4f 11aa3-11aaf 11af9-11aff 11b0a-11bbf 11be2-11bef 11bfa-11bff 11c09 11c37 11c46-11c4f '
  + '11c6d-11c6f 11c90-11c91 11ca8 11cb7-11cff 11d07 11d0a 11d37-11d39 11d3b 11d3e 11d48-11d4f 11d5a-11d5f '
  + '11d66 11d69 11d8f 11d92 11d99-11d9f 11daa-11edf 11ef9-11eff 11f11 11f3b-11f3d 11f5b-11faf 11fb1-11fbf '
  + '11ff2-11ffe 1239a-123ff 1246f 12475-1247f 12544-12f8f 12ff3-12fff 13430-1343f 13456-1345f 143fb-143ff '
  + '14647-160ff 1613a-167ff 16a39-16a3f 16a5f 16a6a-16a6d 16abf 16aca-16acf 16aee-16aef 16af6-16aff '
  + '16b46-16b4f 16b5a 16b62 16b78-16b7c 16b90-16d3f 16d7a-16e3f 16e9b-16eff 16f4b-16f4e 16f88-16f8e '
  + '16fa0-16fdf 16fe5-16fef 16ff2-16fff 187f8-187ff 18cd6-18cfe 18d09-1afef 1aff4 1affc 1afff 1b123-1b131 '
  + '1b133-1b14f 1b153-1b154 1b156-1b163 1b168-1b16f 1b2fc-1bbff 1bc6b-1bc6f 1bc7d-1bc7f 1bc89-1bc8f '
  + '1bc9a-1bc9b 1bca0-1cbff 1ccfa-1ccff 1ceb4-1ceff 1cf2e-1cf2f 1cf47-1cf4f 1cfc4-1cfff 1d0f6-1d0ff '
  + '1d127-1d128 1d173-1d17a 1d1eb-1d1ff 1d246-1d2bf 1d2d4-1d2df 1d2f4-1d2ff 1d357-1d35f 1d379-1d3ff 1d455 '
  + '1d49d 1d4a0-1d4a1 1d4a3-1d4a4 1d4a7-1d4a8 1d4ad 1d4ba 1d4bc 1d4c4 1d506 1d50b-1d50c 1d515 1d51d 1d53a '
  + '1d53f 1d545 1d547-1d549 1d551 1d6a6-1d6a7 1d7cc-1d7cd 1da8c-1da9a 1daa0 1dab0-1deff 1df1f-1df24 '
  + '1df2b-1dfff 1e007 1e019-1e01a 1e022 1e025 1e02b-1e02f 1e06e-1e08e 1e090-1e0ff 1e12d-1e12f 1e13e-1e13f '
  + '1e14a-1e14d 1e150-1e28f 1e2af-1e2bf 1e2fa-1e2fe 1e300-1e4cf 1e4fa-1e5cf 1e5fb-1e5fe 1e600-1e7df 1e7e7 '
  + '1e7ec 1e7ef 1e7ff 1e8c5-1e8c6 1e8d7-1e8ff 1e94c-1e94f 1e95a-1e95d 1e960-1ec70 1ecb5-1ed00 1ed3e-1edff '
  + '1ee04 1ee20 1ee23 1ee25-1ee26 1ee28 1ee33 1ee38 1ee3a 1ee3c-1ee41 1ee43-1ee46 1ee48 1ee4a 1ee4c 1ee50 '
  + '1ee53 1ee55-1ee56 1ee58 1ee5a 1ee5c 1ee5e 1ee60 1ee63 1ee65-1ee66 1ee6b 1ee73 1ee78 1ee7d 1ee7f 1ee8a '
  + '1ee9c-1eea0 1eea4 1eeaa 1eebc-1eeef 1eef2-1efff 1f02c-1f02f 1f094-1f09f 1f0af-1f0b0 1f0c0 1f0d0 '
  + '1f0f6-1f0ff 1f1ae-1f1e5 1f203-1f20f 1f23c-1f23f 1f249-1f24f 1f252-1f25f 1f266-1f2ff 1f6d8-1f6db '
  + '1f6ed-1f6ef 1f6fd-1f6ff 1f777-1f77a 1f7da-1f7df 1f7ec-1f7ef 1f7f1-1f7ff 1f80c-1f80f 1f848-1f84f '
  + '1f85a-1f85f 1f888-1f88f 1f8ae-1f8af 1f8bc-1f8bf 1f8c2-1f8ff 1fa54-1fa5f 1fa6e-1fa6f 1fa7d-1fa7f '
  + '1fa8a-1fa8e 1fac7-1facd 1fadd-1fade 1faea-1faef 1faf9-1faff 1fb93 1fbfa-1ffff 2a6e0-2a6ff 2b73a-2b73f '
  + '2b81e-2b81f 2cea2-2ceaf 2ebe1-2ebef 2ee5e-2f7ff 2fa1e-2ffff 3134b-3134f 323b0-10ffff');
const UNSAFE_LO = [], UNSAFE_HI = [];
for (const r of UNSAFE_RANGES.split(' ')) {
  const [lo, hi = lo] = r.split('-');
  UNSAFE_LO.push(parseInt(lo, 16));
  UNSAFE_HI.push(parseInt(hi, 16));
}
// harness.JOB_JSON_DEPTH_MAX: a job object nests at most this deep (objects and arrays); deeper is not a job.
export const JOB_JSON_DEPTH_MAX = 32;

/** A job refused before anything else happens (harness.HarnessValidationError): code and the field (or path) to blame. */
export class HarnessValidationError extends Error {
  constructor(code, message, field = null) {
    super(message);
    this.name = 'HarnessValidationError';
    this.code = code;
    this.field = field;
  }
}

function refuse(code, message, field = null) {
  throw new HarnessValidationError(code, message, field);
}

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const keysOf = o => Object.keys(o);
const sameKeys = (o, keys) => { const k = keysOf(o); return k.length === keys.length && keys.every(x => own(o, x)); };
const firstMissingOrExtra = (o, keys) => keys.find(k => !own(o, k))
  ?? keysOf(o).filter(k => !keys.includes(k)).sort(cmpCodePoints)[0];
const safeInt = v => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const isHex64 = v => typeof v === 'string' && HEX64_RE.test(v);
const noCr = line => (line.endsWith('\r') ? line.slice(0, -1) : line);
const lower = s => s.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
const byteLength = s => utf8(s).length;

/** harness._unsafe_text: does `s` hold a code point of UNSAFE_RANGES (a lone surrogate included)? */
function unsafeText(s) {
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    let lo = 0, hi = UNSAFE_LO.length;                  // lo: the number of ranges starting at or below cp
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (UNSAFE_LO[mid] <= cp) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && cp <= UNSAFE_HI[lo - 1]) return true;
  }
  return false;
}

/** os.path.splitext(path)[1]: the extension of the last segment, its leading dots not counted. */
function extensionOf(path) {
  const base = path.slice(path.lastIndexOf('/') + 1);
  let k = 0;
  while (base[k] === '.') k++;
  const i = base.lastIndexOf('.');
  return i >= k && i > 0 ? base.slice(i) : '';
}

// ---------- the entry bundle (valun-harness-job/1 without job_type) ----------
function pathProblem(path) {
  if (typeof path !== 'string' || !path) return 'a path is text';
  if (path.includes('\x00')) return 'a path holds a NUL';
  if (path.includes('\\')) return 'a path uses / only, never a backslash';
  if (path.startsWith('/') || DRIVE_RE.test(path)) return 'a path is relative: no leading / and no drive';
  if (!PATH_RE.test(path)) return `a path is at most ${MAX_SEGMENTS} segments of letters, digits, -, _ and .`;
  for (const seg of path.split('/')) {
    if (/^\.+$/.test(seg)) return 'a path never holds . or .. segments';
    if (seg.endsWith('.')) return 'a path segment never ends with a dot (Windows drops it)';
    if (RESERVED_NAMES.has(seg.split('.')[0].toUpperCase())) return `${seg} is a Windows device name`;
  }
  return null;
}

/** Refuse duplicate paths in any letter case, and a path that is both a file and a folder (`seen`: lower -> path). */
function checkFolders(seen) {
  for (const [key, path] of seen) {
    const parts = key.split('/');
    for (let n = 1; n < parts.length; n++) {
      const folder = parts.slice(0, n).join('/');
      if (seen.has(folder)) refuse('duplicate_path', `${seen.get(folder)} is a file and also a folder of ${path}`, path);
    }
  }
}

/** harness.validate_harness_job: the entry bundle, checked and normalised (HarnessValidationError otherwise). */
export function validateHarnessJob(job) {
  if (!isDict(job)) refuse('bad_job', 'a job is a JSON object');
  for (const k of JOB_KEYS) if (!own(job, k)) refuse('missing_field', `the job has no ${k}`, k);
  const extra = keysOf(job).filter(k => !JOB_KEYS.includes(k) && !JOB_OPTIONAL_KEYS.includes(k)).sort(cmpCodePoints);
  if (extra.length) refuse('unknown_field', `the job has a field '${extra[0]}' that valun-harness-job/1 does not have`, extra[0]);
  if (job.protocol !== HARNESS_JOB_PROTOCOL) refuse('wrong_protocol', `the job is not ${HARNESS_JOB_PROTOCOL}`, 'protocol');
  if (!HARNESS_SERVICES.includes(job.service)) refuse('bad_service', `service is one of ${HARNESS_SERVICES.join(', ')}`, 'service');
  const files = job.files;
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) refuse('bad_files', `a job has 1 to ${MAX_FILES} files`, 'files');
  const out = [], seen = new Map();
  let total = 0;
  files.forEach((f, i) => {
    if (!(isDict(f) && sameKeys(f, ['path', 'content']))) refuse('bad_file', 'each file is {path, content}', `files[${i}]`);
    const {path, content} = f;
    const why = pathProblem(path);
    if (why) refuse('bad_path', why, `files[${i}].path`);
    if (typeof content !== 'string') refuse('bad_content', 'a file content is text', path);
    if (content.includes('\x00')) refuse('bad_content', 'a file content holds a NUL', path);
    if (LONE_SURROGATE.test(content)) refuse('bad_content', 'a file content is not valid Unicode (a lone surrogate)', path);
    total += byteLength(content);
    if (total > MAX_TOTAL_BYTES) refuse('too_large', `the files hold more than ${MAX_TOTAL_BYTES} bytes of UTF-8`, 'files');
    const key = path.toLowerCase();
    if (seen.has(key)) refuse('duplicate_path', `${path} and ${seen.get(key)} are the same path in some letter case`, path);
    seen.set(key, path);
    out.push({path, content});
  });
  checkFolders(seen);
  const entry = job.entry;
  if (typeof entry !== 'string' || !out.some(f => f.path === entry)) refuse('bad_entry', 'the entry is the path of one of its files', 'entry');
  if (!ENTRY_EXTENSIONS.includes(extensionOf(entry))) refuse('bad_entry', 'the entry is a .py or .js file', 'entry');
  const norm = {protocol: HARNESS_JOB_PROTOCOL, service: job.service, entry, files: out};
  if (own(job, 'question')) {
    const q = job.question;
    if (typeof q !== 'string' || cpLength(q) > QUESTION_MAX || unsafeText(q)) {
      refuse('bad_question', `the question is text of at most ${QUESTION_MAX} characters, without control, bidi or invisible `
        + 'characters', 'question');
    }
    norm.question = q;
  }
  return norm;
}

/** harness.bundle_sha256: the SHA-256 a deliverable binds its bundle by. */
export const bundleSha256 = job => sha256Hex(canonicalStrict(validateHarnessJob(job)));

// ---------- the patch-audit analyzer ----------
function decodeUtf8(bytes) {
  try {
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** [name, rest] of the C-quoted name git writes at the start of `s`, or [null, ''] (harness._unquote). */
function unquote(s) {
  const out = [];
  let i = 1;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') {
      const name = decodeUtf8(out);
      return name === null ? [null, ''] : [name, s.slice(i + 1)];
    }
    if (ch === '\\') {
      const e = s.slice(i + 1, i + 2);
      if (e && C_ESCAPES.has(e)) {
        out.push(C_ESCAPES.get(e));
        i += 2;
        continue;
      }
      const o = s.slice(i + 1, i + 4);
      if (o.length === 3 && /^[0-3][0-7]{2}$/.test(o)) {
        out.push(parseInt(o, 8));
        i += 4;
        continue;
      }
      return [null, ''];
    }
    const c = String.fromCodePoint(s.codePointAt(i));
    out.push(...utf8(c));
    i += c.length;
  }
  return [null, ''];
}

function headerName(rest, cutTab) {
  if (rest.startsWith('"')) return unquote(rest)[0];
  return cutTab ? rest.split('\t')[0] : rest;
}

function gitHeaderNames(rest) {
  if (rest.startsWith('"')) {
    const [a, tail0] = unquote(rest);
    if (a === null || !tail0.startsWith(' ')) return null;
    const tail = tail0.slice(1);
    const b = tail.startsWith('"') ? unquote(tail)[0] : tail;
    return b === null ? null : [a, b];
  }
  const half = Math.floor((rest.length - 1) / 2);
  if (rest.length % 2 === 1 && rest[half] === ' ' && rest.startsWith('a/') && rest.slice(half + 1).startsWith('b/')
      && rest.slice(2, half) === rest.slice(half + 3)) return [rest.slice(0, half), rest.slice(half + 1)];
  return null;
}

/** harness._mode_problem: symlink_mode, gitlink_mode, bad_file_mode, or null for a regular file's mode. */
function modeProblem(mode) {
  if (!MODE_RE.test(mode)) return 'bad_file_mode';
  const kind = parseInt(mode, 8) & 0o170000;
  if (kind === 0o120000) return 'symlink_mode';
  if (kind === 0o160000) return 'gitlink_mode';
  return kind === 0o100000 ? null : 'bad_file_mode';
}

/** harness._stamp_cuts: an unquoted ---/+++ name cut before each of its last STAMP_SPACES spaces (a timestamp). */
function stampCuts(name) {
  const at = [];
  for (let k = name.indexOf(' '); k >= 0; k = name.indexOf(' ', k + 1)) at.push(k);
  return at.slice(-STAMP_SPACES).map(k => name.slice(0, k));
}

/** harness._segment: ASCII lower case, without HFS+-ignored characters and the trailing dots and spaces Windows drops. */
const segment = seg => lower(seg).replace(HFS_IGNORABLE_RE, '').replace(/[. ]+$/, '');

function stripPrefix(token) {
  const i = token.indexOf('/');
  return i > 0 ? token.slice(i + 1) : token;
}

function badPath(s) {
  if (!s || CONTROL_RE.test(s) || s.includes('\\') || s.startsWith('/') || DRIVE_RE.test(s)) return true;
  return s.split('/').some(seg => {
    const n = segment(seg);
    return n === '' || n === '.git' || n === 'git~1';
  });
}

function forbidden(path, forbidPaths) {
  const p = path.split('/').map(segment).join('/');
  const base = p.slice(p.lastIndexOf('/') + 1);
  for (const f0 of forbidPaths) {
    const f = lower(f0);
    if (f.startsWith('*.')) {
      if (base.endsWith(f.slice(1))) return true;
    } else if (f.endsWith('/')) {
      if (p.startsWith(f)) return true;
    } else if (p === f || p.startsWith(f + '/')) return true;
  }
  return false;
}

/** harness.is_sensitive_path: CI configuration, .env files, Dockerfiles, keys, or one of forbidPaths. */
export function isSensitivePath(path, forbidPaths = []) {
  const segs = path.split('/').map(segment);
  const base = segs[segs.length - 1];
  if (segs.some(s => s === '.github' || s === '.circleci' || s.startsWith('.gitlab-ci') || s === '.env' || s.startsWith('.env.'))) return true;
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile') || base === 'jenkinsfile') return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || KEY_FILE_PREFIXES.some(k => base.startsWith(k))) return true;
  return forbidden(path, forbidPaths);
}

/** harness.is_test_path. */
export function isTestPath(path) {
  const segs = lower(path).split('/');
  const base = segs[segs.length - 1];
  return segs.slice(0, -1).some(s => TEST_SEGMENTS.includes(s)) || base.startsWith('test') || TEST_MARKERS.some(m => base.includes(m));
}

const newBlock = (git, at) => ({git, at, minus: null, plus: null, headers: false, hdr: null, from: null, to: null, copy: false,
  new_file: false, deleted: false, binary: false, hunks: [], bad_names: [], stamp_names: [], special_mode: false});

function readHunk(lines, i, os, oc, ns, nc) {
  const body = [], n = lines.length;
  let ro = oc, rn = nc, j = i + 1, broken = false;
  while ((ro > 0 || rn > 0) && j < n) {
    const raw = lines[j];
    const c = raw.slice(0, 1);
    let kind, content;
    if (raw === '') [kind, content] = [' ', ''];
    else if (c === ' ' || c === '-' || c === '+') [kind, content] = [c, raw.slice(1)];
    else if (c === '\\' && body.length) {
      body[body.length - 1][2] = true;
      j++;
      continue;
    } else break;
    if ((kind === ' ' && (ro === 0 || rn === 0)) || (kind === '-' && ro === 0) || (kind === '+' && rn === 0)) {
      broken = true;
      break;
    }
    if (kind !== '+') ro--;
    if (kind !== '-') rn--;
    body.push([kind, content, false]);
    j++;
  }
  broken = broken || ro !== 0 || rn !== 0;
  if (j < n && lines[j].startsWith('\\') && body.length) {
    body[body.length - 1][2] = true;
    j++;
  }
  return [{at: i + 1, os, oc, ns, nc, lines: body}, j, broken];
}

function parsePatch(text) {
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  const n = lines.length, problems = [], blocks = [];
  let cur = null, i = 0, afterHunk = false;
  while (i < n) {
    const line = noCr(lines[i]), at = i + 1;
    if (line.startsWith('diff --git ')) {
      cur = newBlock(true, at);
      blocks.push(cur);
      cur.hdr = gitHeaderNames(line.slice(11));
      afterHunk = false;
      i++;
      continue;
    }
    if (line.startsWith('--- ') && i + 1 < n && noCr(lines[i + 1]).startsWith('+++ ')) {
      if (cur === null || !cur.git || cur.headers) {
        cur = newBlock(false, at);
        blocks.push(cur);
      }
      for (const [key, rest, where] of [['minus', line.slice(4), at], ['plus', noCr(lines[i + 1]).slice(4), at + 1]]) {
        let name = headerName(rest, true);
        if (name === null) {
          problems.push(`bad_quoted_path at line ${where}`);
          cur.bad_names.push(rest);
          cur[key] = name;
          continue;
        }
        if (!rest.startsWith('"')) {
          if (name.startsWith(`${DEV_NULL} `)) name = DEV_NULL;      // git's is_dev_null: /dev/null and then a timestamp
          cur.stamp_names.push(...stampCuts(name));
        }
        cur[key] = name;
      }
      cur.headers = true;
      afterHunk = false;
      i += 2;
      continue;
    }
    if (line.startsWith('@@')) {
      const m = HUNK_RE.exec(line);
      if (!m) {
        problems.push(`bad_hunk_header at line ${at}`);
        afterHunk = false;
        i++;
        continue;
      }
      const [hunk, next, broken] = readHunk(lines, i, Number(m[1]), Number(m[2] ?? '1'), Number(m[3]), Number(m[4] ?? '1'));
      i = next;
      if (broken) problems.push(`hunk_count_mismatch at line ${at}`);
      if (cur === null || !cur.headers) problems.push(`hunk_without_file_header at line ${at}`);
      else cur.hunks.push(hunk);
      afterHunk = !broken;
      continue;
    }
    const c = line.slice(0, 1);
    if (afterHunk && (c === ' ' || c === '-' || c === '+') && line !== '-- ') {
      problems.push(`hunk_count_mismatch at line ${at}`);
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      if (cur !== null && cur.git && !cur.headers) cur.binary = true;
      else problems.push(`binary_patch at line ${at}`);
    } else if (cur !== null && cur.git && !cur.headers) {
      const named = NAME_WORDS.find(([w]) => line.startsWith(w));
      if (named) {
        const [word, key] = named;
        const name = headerName(line.slice(word.length), false);
        if (name === null) {
          problems.push(`bad_quoted_path at line ${at}`);
          cur.bad_names.push(line.slice(word.length));
        }
        cur[key] = name;
        cur.copy = cur.copy || word.startsWith('copy');
      } else {
        const modes = [];
        const word = MODE_WORDS.find(w => line.startsWith(w));
        if (word) {
          modes.push(line.slice(word.length));
          cur.new_file = cur.new_file || word === 'new file mode ';
          cur.deleted = cur.deleted || word === 'deleted file mode ';
        } else if (line.startsWith('index ')) {           // index <old>..<new>[ <mode>]: the mode when it is kept
          const sp = line.indexOf(' ', 6);
          if (sp >= 0) modes.push(line.slice(sp + 1));
        }
        for (const mode of modes) {
          const why = modeProblem(mode);
          if (why) {
            problems.push(`${why} at line ${at}`);
            cur.special_mode = true;
          }
        }
      }
    }
    afterHunk = false;
    i++;
  }
  for (const b of blocks) finishBlock(b, problems);
  if (!blocks.length) problems.push('no_file_diffs at line 1');
  return [blocks, problems];
}

function finishBlock(b, problems) {
  const hdr = b.hdr;
  b.new_file = b.new_file || b.minus === DEV_NULL;
  b.deleted = b.deleted || b.plus === DEV_NULL;
  const names = [];
  if (b.headers) {
    for (const t of [b.minus, b.plus]) if (t !== null && t !== DEV_NULL) names.push([t, stripPrefix(t)]);
    for (const t of b.stamp_names) if (t !== DEV_NULL) names.push([t, stripPrefix(t)]);
  }
  for (const t of [b.from, b.to]) if (t !== null) names.push([t, t]);
  for (const t of hdr || []) names.push([t, stripPrefix(t)]);
  b.names = names;
  const side = (header, renamed, hdrName) => {
    if (b.headers) return header === null ? '' : header === DEV_NULL ? null : stripPrefix(header);
    if (renamed !== null) return renamed;
    return hdrName === null ? '' : stripPrefix(hdrName);
  };
  b.old = side(b.minus, b.from, hdr ? hdr[0] : null);
  b.new = side(b.plus, b.to, hdr ? hdr[1] : null);
  if (b.new_file) b.old = null;
  if (b.deleted) b.new = null;
  const at = b.at;
  if (b.binary) problems.push(`binary_patch at line ${at}`);
  if (b.old === '' || b.new === '' || (b.old === null && b.new === null)) problems.push(`no_file_path at line ${at}`);
  if (b.headers && !b.hunks.length) problems.push(`file_without_hunks at line ${at}`);
  let end = 1;
  for (const h of b.hunks) {
    if ((h.os === 0 && h.oc) || (h.ns === 0 && h.nc) || (b.new_file && (h.os || h.oc)) || (b.deleted && (h.ns || h.nc))) {
      problems.push(`bad_hunk_range at line ${h.at}`);
    }
    const start = h.oc ? h.os : h.os + 1;
    if (start < end) problems.push(`hunk_out_of_order at line ${h.at}`);
    end = Math.max(end, start + h.oc);
  }
}

function capped(items) {
  return [...new Set(items)].slice(0, AUDIT_LIST_MAX);
}

function checkPatchText(patch, field = 'patch') {
  if (typeof patch !== 'string') refuse('bad_patch', 'the patch is text', field);
  if (LONE_SURROGATE.test(patch)) refuse('bad_patch', 'the patch is not valid Unicode (a lone surrogate)', field);
  const size = byteLength(patch);
  if (size === 0) refuse('bad_patch', 'the patch is empty', field);
  if (size > PATCH_MAX_BYTES) refuse('too_large', `the patch is more than ${PATCH_MAX_BYTES} bytes of UTF-8`, field);
}

function checkForbidPaths(forbidPaths) {
  if (!Array.isArray(forbidPaths) || forbidPaths.length > FORBID_PATHS_MAX
      || !forbidPaths.every(f => typeof f === 'string' && FORBID_RE.test(f))) {
    refuse('bad_forbid_paths', `forbid_paths is a list of at most ${FORBID_PATHS_MAX} paths of 1 to 256 printable ASCII `
      + 'characters, without a backslash', 'forbid_paths');
  }
  return [...forbidPaths];
}

function audit(blocks, problems, forbidPaths, requireTests) {
  const unsafe = [], sensitive = [], found = [], paths = [];
  let touches = false, added = 0, removed = 0;
  for (const b of blocks) {
    unsafe.push(...b.bad_names);
    for (const [token, path] of b.names) {
      if (b.special_mode || badPath(token) || badPath(path)) unsafe.push(token);
      else if (isSensitivePath(path, forbidPaths)) sensitive.push(path);
    }
    const where = b.new || b.old || '';
    if (where) paths.push(where);
    if (b.new && isTestPath(b.new)) touches = true;
    for (const h of b.hunks) {
      let lineNo = h.ns;
      for (const [kind, content] of h.lines) {
        if (kind === '-') {
          removed++;
          continue;
        }
        if (kind === '+') {
          added++;
          for (const [name, rx] of SECRET_PATTERNS) if (rx.test(content)) found.push(`${where}:${lineNo}: ${name}`);
        }
        lineNo++;
      }
    }
  }
  const ok = problems.length === 0;
  const clean = ok && !unsafe.length && !sensitive.length && !found.length && (touches || !requireTests);
  return {clean, hunk_integrity_ok: ok, problems: problems.slice(0, AUDIT_LIST_MAX), unsafe_paths: capped(unsafe),
    sensitive_paths: capped(sensitive), secret_findings: capped(found), files_changed: blocks.length, paths: capped(paths),
    lines_added: added, lines_removed: removed, touches_tests: touches, require_tests: requireTests};
}

/** [forbidPaths, requireTests] of auditUnifiedPatch's opts: an option left out (undefined) takes its default, as a
 * keyword argument left out does in Python; any other value, null included, is checked (bad_forbid_paths,
 * bad_require_tests), as Python checks None. */
function auditOptions(opts) {
  const o = opts ?? {};
  const pick = (a, b, dflt) => (o[a] !== undefined ? o[a] : o[b] !== undefined ? o[b] : dflt);
  return [pick('forbidPaths', 'forbid_paths', []), pick('requireTests', 'require_tests', false)];
}

/** harness.audit_unified_patch: the deterministic audit of a unified diff. opts: {forbidPaths, requireTests} (or
 * forbid_paths, require_tests). HarnessValidationError for arguments it cannot read. */
export function auditUnifiedPatch(patchText, opts = {}) {
  const [forbidPaths, requireTests] = auditOptions(opts);
  checkPatchText(patchText);
  const forbid = checkForbidPaths(forbidPaths);
  if (typeof requireTests !== 'boolean') refuse('bad_require_tests', 'require_tests is true or false', 'require_tests');
  const [blocks, problems] = parsePatch(patchText);
  return audit(blocks, problems, forbid, requireTests);
}

function applyHunks(src, hunks) {
  const lines = src ? src.split('\n') : [];
  const eol = !lines.length || lines[lines.length - 1] === '';
  if (lines.length && eol) lines.pop();
  let out = [], cur = 0, outEol = eol;
  for (let k = 1; k <= hunks.length; k++) {
    const h = hunks[k - 1];
    const old = h.lines.filter(l => l[0] !== '+'), neu = h.lines.filter(l => l[0] !== '-');
    const s = h.oc ? h.os - 1 : h.os;
    if (s < cur || s + old.length > lines.length) return [null, k];
    for (let t = 0; t < old.length; t++) {
      const [, c, nl] = old[t];
      if (lines[s + t] !== c || nl !== (s + t === lines.length - 1 && !eol)) return [null, k];
    }
    out = out.concat(lines.slice(cur, s), neu.map(l => l[1]));
    cur = s + old.length;
    const atEnd = cur === lines.length;
    if (neu.slice(0, -1).some(l => l[2]) || (neu.length && neu[neu.length - 1][2] && !atEnd)) return [null, k];
    if (atEnd) outEol = neu.length ? !neu[neu.length - 1][2] : true;
  }
  out = out.concat(lines.slice(cur));
  return [out.join('\n') + (out.length && outEol ? '\n' : ''), null];
}

function applyBlocks(blocks, problems, files) {
  if (problems.length) return {applies_cleanly: false, apply_problems: ['malformed_patch']};
  const tree = new Map(Object.entries(files)), out = [];
  for (const b of blocks) {
    let old = b.old, src;
    const neu = b.new;
    if (b.new_file) {
      if (tree.has(neu)) {
        out.push(`already_exists: ${neu}`);
        continue;
      }
      src = '';
    } else if (tree.has(old)) src = tree.get(old);
    else if (!b.git && tree.has(neu)) [old, src] = [neu, tree.get(neu)];
    else {
      out.push(`missing_file: ${old}`);
      continue;
    }
    const [text, k] = applyHunks(src, b.hunks);
    if (text === null) {
      out.push(`context_mismatch: ${old || neu} (hunk ${k})`);
      continue;
    }
    if (b.deleted) {
      if (text) out.push(`delete_incomplete: ${old}`);
      else tree.delete(old);
      continue;
    }
    if (b.git && old !== null && old !== neu && !b.copy) {
      if (tree.has(neu)) {
        out.push(`already_exists: ${neu}`);
        continue;
      }
      tree.delete(old);
    }
    tree.set(neu, text);
  }
  return {applies_cleanly: !out.length, apply_problems: capped(out)};
}

/** harness._check_apply_files: an object of paths and their text (bad_files; bad_content naming the first path, in code
 * point order, whose content is not text). */
function checkApplyFiles(files) {
  if (!isDict(files)) refuse('bad_files', 'files is an object of paths and their text', 'files');
  for (const path of keysOf(files).sort(cmpCodePoints)) {
    if (typeof files[path] !== 'string') refuse('bad_content', 'a file content is text', path);
  }
}

/** harness.check_patch_applies: {applies_cleanly, apply_problems} of the patch against files ({path: content}). */
export function checkPatchApplies(patchText, files) {
  checkPatchText(patchText);
  checkApplyFiles(files);
  const [blocks, problems] = parsePatch(patchText);
  return applyBlocks(blocks, problems, files);
}

function validatePatchJob(job) {
  for (const k of PATCH_JOB_KEYS) if (!own(job, k)) refuse('missing_field', `the job has no ${k}`, k);
  const extra = keysOf(job).filter(k => !PATCH_JOB_KEYS.includes(k) && !PATCH_JOB_OPTIONAL_KEYS.includes(k)).sort(cmpCodePoints);
  if (extra.length) refuse('unknown_field', `the job has a field '${extra[0]}' that a patch-audit job does not have`, extra[0]);
  if (job.protocol !== HARNESS_JOB_PROTOCOL) refuse('wrong_protocol', `the job is not ${HARNESS_JOB_PROTOCOL}`, 'protocol');
  checkPatchText(job.patch);
  const files = own(job, 'files') ? job.files : {};
  if (!isDict(files) || keysOf(files).length > MAX_FILES) {
    refuse('bad_files', `files is an object of at most ${MAX_FILES} paths and their text`, 'files');
  }
  const seen = new Map(), normFiles = [];
  let total = 0;
  for (const path of keysOf(files).sort(cmpCodePoints)) {
    const content = files[path];
    const why = pathProblem(path);
    if (why) refuse('bad_path', why, 'files');
    if (typeof content !== 'string' || content.includes('\x00')) refuse('bad_content', 'a file content is text without a NUL', path);
    if (LONE_SURROGATE.test(content)) refuse('bad_content', 'a file content is not valid Unicode (a lone surrogate)', path);
    total += byteLength(content);
    if (total > MAX_TOTAL_BYTES) refuse('too_large', `the files hold more than ${MAX_TOTAL_BYTES} bytes of UTF-8`, 'files');
    const key = path.toLowerCase();
    if (seen.has(key)) refuse('duplicate_path', `${path} and ${seen.get(key)} are the same path in some letter case`, path);
    seen.set(key, path);
    normFiles.push([path, content]);
  }
  checkFolders(seen);
  const forbid = checkForbidPaths(own(job, 'forbid_paths') ? job.forbid_paths : []);
  const requireTests = own(job, 'require_tests') ? job.require_tests : false;
  if (typeof requireTests !== 'boolean') refuse('bad_require_tests', 'require_tests is true or false', 'require_tests');
  return {protocol: HARNESS_JOB_PROTOCOL, job_type: JOB_PATCH_AUDIT, patch: job.patch, files: Object.fromEntries(normFiles),
    forbid_paths: forbid, require_tests: requireTests};
}

/** harness.find_patch_block: the first ```diff or ```patch fenced block of `text`, or null. */
export function findPatchBlock(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_OPEN_RE.exec(noCr(lines[i]));
    if (!m) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const c = FENCE_CLOSE_RE.exec(noCr(lines[j]));
      if (c && c[1].length >= m[1].length) {
        const inner = lines.slice(i + 1, j);
        return inner.join('\n') + (inner.length ? '\n' : '');
      }
    }
    return null;
  }
  return null;
}

/** The JSON value that starts at text[i] (a '{'), as Python's raw_decode reads it, or undefined: the end is its
 * matching brace (strings skipped), and JSON.parse reads that much exactly as Python's strict decoder does. A value
 * nesting deeper than JOB_JSON_DEPTH_MAX is undefined (harness._decode_job_at): JSON.parse reads any depth, CPython's
 * decoder does not, so the ceiling is checked here, never left to either parser. */
function jsonObjectAt(text, i) {
  let depth = 0, inString = false;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (inString) {
      if (c === '\\') j++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{' || c === '[') {
      if (++depth > JOB_JSON_DEPTH_MAX) return undefined;
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(i, j + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** harness.find_harness_job (strict JSON): the first valun-harness-job/1 object of `text` whose '{' starts a line. */
export function findHarnessJob(text) {
  if (typeof text !== 'string') return null;
  let tried = 0, i = 0;
  while (tried < JOB_SCAN_MAX) {
    i = text.indexOf('{', i);
    if (i < 0) return null;
    const lineStart = text.lastIndexOf('\n', i - 1) + 1;
    if (/^[ \t]*$/.test(text.slice(lineStart, i))) {
      tried++;
      const v = jsonObjectAt(text, i);
      if (isDict(v) && v.protocol === HARNESS_JOB_PROTOCOL) return v;
    }
    i++;
  }
  return null;
}

/** harness.parse_job_spec: a job of either type validated and normalised, or a buyer's description read for one. */
export function parseJobSpec(job) {
  if (typeof job === 'string') {
    let found = findHarnessJob(job);
    if (found === null) {
      const patch = findPatchBlock(job);
      if (patch === null) refuse('no_job', `the text holds no ${HARNESS_JOB_PROTOCOL} object and no \`\`\`diff or \`\`\`patch block`);
      found = {protocol: HARNESS_JOB_PROTOCOL, job_type: JOB_PATCH_AUDIT, patch};
    }
    job = found;
  }
  if (!isDict(job)) refuse('bad_job', 'a job is a JSON object');
  if (own(job, 'job_type') && !JOB_TYPES.includes(job.job_type)) refuse('bad_job_type', `job_type is one of ${JOB_TYPES.join(', ')}`, 'job_type');
  if (own(job, 'job_type') && job.job_type === JOB_PATCH_AUDIT) return validatePatchJob(job);
  return validateHarnessJob(Object.fromEntries(Object.entries(job).filter(([k]) => k !== 'job_type')));
}

/** harness.job_type_of. */
export const jobTypeOf = norm => (isDict(norm) ? (own(norm, 'job_type') ? norm.job_type : JOB_RUN_ENTRY) : null);
/** harness.job_sha256: the SHA-256 of a parsed job's canonical JSON. */
export const jobSha256 = norm => sha256Hex(canonicalStrict(norm));

/** harness.run_patch_audit: a patch-audit job's valun-harness-result/1. */
export function runPatchAudit(job) {
  const norm = parseJobSpec(job);
  if (jobTypeOf(norm) !== JOB_PATCH_AUDIT) refuse('bad_job_type', 'run_patch_audit runs patch-audit jobs', 'job_type');
  const [blocks, problems] = parsePatch(norm.patch);
  const hasFiles = keysOf(norm.files).length > 0;
  const pa = {...audit(blocks, problems, norm.forbid_paths, norm.require_tests),
    ...(hasFiles ? applyBlocks(blocks, problems, norm.files) : {applies_cleanly: null, apply_problems: []})};
  const verdict = pa.clean && pa.applies_cleanly !== false ? 'clean' : 'flagged';
  const limits = [LIMITATION_PATCH_AUDIT, LIMITATION_SECRETS, ...(hasFiles ? [LIMITATION_APPLY] : [])];
  return {protocol: HARNESS_RESULT_PROTOCOL, job_type: JOB_PATCH_AUDIT, job_sha256: jobSha256(norm),
    patch_sha256: sha256Hex(norm.patch), verdict, patch_audit: pa, limitations: limits};
}

const textList = (v, max) => Array.isArray(v) && v.length <= max && v.every(x => typeof x === 'string');
const limitationsOk = lim => Array.isArray(lim) && lim.length >= 1 && lim.length <= 10
  && lim.every(x => typeof x === 'string' && cpLength(x) > 0 && cpLength(x) <= 500);

function resultProblem(r) {
  if (!isDict(r)) return ['bad_result', null];
  if (!sameKeys(r, RESULT_KEYS)) return ['bad_fields', firstMissingOrExtra(r, RESULT_KEYS)];
  if (r.protocol !== HARNESS_RESULT_PROTOCOL) return ['wrong_protocol', 'protocol'];
  if (r.job_type !== JOB_PATCH_AUDIT) return ['bad_field', 'job_type'];
  for (const k of ['job_sha256', 'patch_sha256']) if (!isHex64(r[k])) return ['bad_field', k];
  if (!VERDICTS.includes(r.verdict)) return ['bad_field', 'verdict'];
  const pa = r.patch_audit;
  if (!isDict(pa)) return ['bad_field', 'patch_audit'];
  if (!sameKeys(pa, PATCH_AUDIT_KEYS)) return ['bad_field', `patch_audit.${firstMissingOrExtra(pa, PATCH_AUDIT_KEYS)}`];
  for (const k of AUDIT_BOOLS) if (typeof pa[k] !== 'boolean') return ['bad_field', `patch_audit.${k}`];
  if (pa.applies_cleanly !== null && typeof pa.applies_cleanly !== 'boolean') return ['bad_field', 'patch_audit.applies_cleanly'];
  for (const k of AUDIT_LISTS) if (!textList(pa[k], AUDIT_LIST_MAX)) return ['bad_field', `patch_audit.${k}`];
  for (const k of AUDIT_COUNTS) {
    const v = safeInt(pa[k]);
    if (v === null || v < 0) return ['bad_field', `patch_audit.${k}`];
  }
  if (!limitationsOk(r.limitations)) return ['bad_field', 'limitations'];
  if (pa.hunk_integrity_ok !== (pa.problems.length === 0)) return ['inconsistent', 'patch_audit.hunk_integrity_ok'];
  const clean = pa.hunk_integrity_ok && !pa.unsafe_paths.length && !pa.sensitive_paths.length && !pa.secret_findings.length
    && (pa.touches_tests || !pa.require_tests);
  if (pa.clean !== clean) return ['inconsistent', 'patch_audit.clean'];
  if (r.verdict !== (pa.clean && pa.applies_cleanly !== false ? 'clean' : 'flagged')) return ['inconsistent', 'verdict'];
  return null;
}

function sameValue(a, b) {
  try {
    return canonicalStrict(a) === canonicalStrict(b);
  } catch (e) {
    if (e instanceof ValunError) return false;
    throw e;
  }
}

/** harness.verify_harness_result: {ok, code, field, job_sha256, verdict}; with `job`, the audit run again here and
 * compared field by field (job_mismatch, audit_mismatch). */
export function verifyHarnessResult(result, job = null) {
  const problem = resultProblem(result);
  const h = isDict(result) ? result.job_sha256 : null, verdict = isDict(result) ? result.verdict : null;
  const out = {ok: false, code: null, field: null, job_sha256: isHex64(h) ? h : null,
    verdict: typeof verdict === 'string' && VERDICTS.includes(verdict) ? verdict : null};
  if (problem) {
    [out.code, out.field] = problem;
    return out;
  }
  if (job !== null && job !== undefined) {
    let norm;
    try {
      norm = parseJobSpec(job);
    } catch (e) {
      if (!(e instanceof HarnessValidationError)) throw e;
      [out.code, out.field] = ['bad_job', e.field];
      return out;
    }
    if (jobTypeOf(norm) !== JOB_PATCH_AUDIT) {
      [out.code, out.field] = ['bad_job', 'job_type'];
      return out;
    }
    if (jobSha256(norm) !== result.job_sha256) {
      [out.code, out.field] = ['job_mismatch', 'job_sha256'];
      return out;
    }
    const again = runPatchAudit(norm);
    const fields = RESULT_KEYS.filter(k => k !== 'patch_audit').map(k => [k, again[k], result[k]]);
    fields.splice(4, 0, ...PATCH_AUDIT_KEYS.map(a => [`patch_audit.${a}`, again.patch_audit[a], result.patch_audit[a]]));
    for (const [name, want, got] of fields) {
      if (!sameValue(want, got)) {
        [out.code, out.field] = ['audit_mismatch', name];
        return out;
      }
    }
  }
  out.ok = true;
  return out;
}

// ---------- the valun-deliverable/1 of an entry bundle ----------
function deliverableProblem(d) {
  if (!isDict(d)) return ['bad_deliverable', null];
  if (!sameKeys(d, DELIVERABLE_KEYS)) return ['bad_fields', firstMissingOrExtra(d, DELIVERABLE_KEYS)];
  if (d.protocol !== DELIVERABLE_PROTOCOL) return ['wrong_protocol', 'protocol'];
  if (!HARNESS_SERVICES.includes(d.service)) return ['bad_field', 'service'];
  if (!isHex64(d.bundle_sha256)) return ['bad_field', 'bundle_sha256'];
  const e = d.execution;
  if (!(isDict(e) && sameKeys(e, EXECUTION_KEYS))) return ['bad_field', 'execution'];
  if (!BACKENDS.includes(e.backend)) return ['bad_field', 'execution.backend'];
  if (typeof e.timed_out !== 'boolean') return ['bad_field', 'execution.timed_out'];
  if (e.exit_code !== null && safeInt(e.exit_code) === null) return ['bad_field', 'execution.exit_code'];
  if (e.timed_out !== (e.exit_code === null)) return ['bad_field', 'execution.exit_code'];
  const ms = safeInt(e.duration_ms);
  if (ms === null || ms < 0) return ['bad_field', 'execution.duration_ms'];
  for (const k of ['stdout_sha256', 'stderr_sha256']) if (!isHex64(e[k])) return ['bad_field', `execution.${k}`];
  for (const k of ['stdout_preview', 'stderr_preview']) {
    if (typeof e[k] !== 'string' || cpLength(e[k]) > OUTPUT_PREVIEW_MAX) return ['bad_field', `execution.${k}`];
  }
  const f = d.findings;
  if (!Array.isArray(f) || f.length > FINDINGS_MAX + 3) return ['bad_field', 'findings'];
  for (let i = 0; i < f.length; i++) {
    const x = f[i];
    if (!(isDict(x) && sameKeys(x, ['kind', 'severity', 'summary']) && FINDING_KINDS.includes(x.kind)
        && FINDING_SEVERITIES.includes(x.severity) && typeof x.summary === 'string' && cpLength(x.summary) <= 500)) {
      return ['bad_field', `findings[${i}]`];
    }
  }
  const r = d.model_review;
  if (r !== null && !(isDict(r) && sameKeys(r, ['model', 'text']) && typeof r.model === 'string' && cpLength(r.model) > 0
      && cpLength(r.model) <= 128 && typeof r.text === 'string' && cpLength(r.text) <= REVIEW_TEXT_MAX)) {
    return ['bad_field', 'model_review'];
  }
  if (!limitationsOk(d.limitations)) return ['bad_field', 'limitations'];
  return null;
}

/** harness.verify_deliverable: {ok, code, field, bundle_sha256, backend}; with `job`, bound to that bundle. */
export function verifyDeliverable(deliverable, job = null) {
  const problem = deliverableProblem(deliverable);
  const h = isDict(deliverable) ? deliverable.bundle_sha256 : null;
  const backend = isDict(deliverable) && isDict(deliverable.execution) ? deliverable.execution.backend : null;
  const out = {ok: false, code: null, field: null, bundle_sha256: typeof h === 'string' ? h : null,
    backend: BACKENDS.includes(backend) ? backend : null};
  if (problem) {
    [out.code, out.field] = problem;
    return out;
  }
  if (job !== null && job !== undefined) {
    let norm;
    try {
      norm = validateHarnessJob(job);
    } catch (e) {
      if (!(e instanceof HarnessValidationError)) throw e;
      [out.code, out.field] = ['bad_job', e.field];
      return out;
    }
    if (sha256Hex(canonicalStrict(norm)) !== deliverable.bundle_sha256) {
      [out.code, out.field] = ['bundle_mismatch', 'bundle_sha256'];
      return out;
    }
    if (norm.service !== deliverable.service) {
      [out.code, out.field] = ['bundle_mismatch', 'service'];
      return out;
    }
  }
  out.ok = true;
  return out;
}
