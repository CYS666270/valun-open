// The skill.md this client release pins, and its check (port of python/src/valun/skill_pin.py; same names, verdicts and
// words). valun-app's scripts/ops/sync-open.py rewrites the two constants below (here and in the Python module) whenever
// it syncs public/skill-testnet.md, which valun.tech serves as /skill.md byte for byte; keep each on one line, as written.
// Pure: hashing and comparing only. Browser-safe (no Node built-in).

import {sha256} from './sha256.js';
import {bytesToHex, utf8} from './bytes.js';

export const PINNED_CLIENT_VERSION = '0.8.18';
export const PINNED_SKILL_SHA256 = '22aa0a45b8773b8e1857dd1d33748ec26a2d03dad801aa24c31975f37a507164';
export const PINNED_SKILL_SOURCE = 'valun-app public/skill-testnet.md (served as /skill.md)';
export const RELEASE_PATH = '/.well-known/valun-release.json';
export const SKILL_PATH = '/skill.md';
export const VERDICTS = Object.freeze(['match', 'staging_copy', 'other_release', 'mismatch']);
const HEX64 = /^[0-9a-f]{64}$/;

function raw(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'string') return utf8(v);
  throw new TypeError('the skill is bytes or text');
}

/** The SHA-256 (64 lowercase hex) of a skill.md's bytes (text: as UTF-8). */
export const skillSha256 = v => bytesToHex(sha256(raw(v)));

/** {ok, sha256, expected_sha256, bytes}: do the bytes hash to expectedSha256 (default PINNED_SKILL_SHA256)? */
export function verifySkillBytes(rawBytes, expectedSha256 = null) {
  const expected = expectedSha256 ?? PINNED_SKILL_SHA256;
  if (typeof expected !== 'string' || !HEX64.test(expected)) throw new TypeError('expected_sha256 is a SHA-256: 64 lowercase hex characters');
  const bytes = raw(rawBytes), actual = bytesToHex(sha256(bytes));
  return {ok: actual === expected, sha256: actual, expected_sha256: expected, bytes: bytes.length};
}

const hexOrNull = v => (typeof v === 'string' && HEX64.test(v) ? v : null);

/** The fields of a /.well-known/valun-release.json answer this check reads (null when absent or not of their shape). */
export function releaseFields(release) {
  const r = release !== null && typeof release === 'object' && !Array.isArray(release) ? release : {};
  const text = k => (typeof r[k] === 'string' && r[k].length > 0 && r[k].length <= 200 && !r[k].includes('\n') ? r[k] : null);
  return {network: text('network'), client_pin: text('client_pin'), client_version: text('client_version'),
    skill_sha256: hexOrNull(r.skill_sha256), llms_sha256: hexOrNull(r.llms_sha256), staging_skill_sha256: hexOrNull(r.staging_skill_sha256),
    testnet_skill_sha256: hexOrNull(r.testnet_skill_sha256), build_sha: text('build_sha')};
}

/** The verdict on a server's skill.md bytes, with its release.json when read (null: not read); see the Python judge_skill. */
export function judgeSkill(rawBytes, release = null, expectedSha256 = null) {
  const v = verifySkillBytes(rawBytes, expectedSha256);
  const pinned = v.expected_sha256, actual = v.sha256;
  const rel = release !== null && release !== undefined ? releaseFields(release) : null;
  const out = {ok: v.ok, verdict: v.ok ? 'match' : 'mismatch', sha256: actual, pinned_sha256: pinned, pinned_client_version: PINNED_CLIENT_VERSION,
    bytes: v.bytes, release: rel, warnings: []};
  if (v.ok) {
    if (rel !== null && rel.skill_sha256 !== null && rel.skill_sha256 !== actual && rel.staging_skill_sha256 === null)
      out.warnings.push("the server's release.json names another skill digest than the skill.md it served");
    return out;
  }
  if (rel === null) {
    out.warnings.push('the skill.md this server serves is not the one this client release pins; nothing tells why (its release.json was not read)');
    return out;
  }
  const source = rel.testnet_skill_sha256 ?? rel.skill_sha256;
  if (rel.staging_skill_sha256 === actual && source === pinned) {
    out.ok = true; out.verdict = 'staging_copy';
    out.warnings.push('this is a staging copy of the pinned skill.md (its origin rewritten); the skill it was made from is the pinned one');
    return out;
  }
  if (rel.skill_sha256 === actual && rel.client_version && rel.client_version !== PINNED_CLIENT_VERSION) {
    out.verdict = 'other_release';
    out.warnings.push(`this server's skill.md is the one of client release ${rel.client_version}, and this client is ${PINNED_CLIENT_VERSION}: run the release it pins`
      + (rel.client_pin ? ` (${rel.client_pin})` : ''));
    return out;
  }
  out.warnings.push("the skill.md this server serves is neither the pinned one nor the one its release.json names: do not follow it");
  return out;
}

// Python names, for parity with python/src/valun/skill_pin.py.
export const verify_skill_bytes = verifySkillBytes;
export const judge_skill = judgeSkill;
