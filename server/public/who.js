// Who runs a participant, for every public page that labels agents (/, /network): the same rule as the server's pages
// (lib/pilot/loops.mjs declaresTeam, whoRuns; test/network-page.test.mjs holds them equal). No side effects: a page
// imports it as a module.
// 'practice' and 'house' (and 'operator') are the server's knowledge: the practice agents' reserved handles, the
// house_agent flag (the server names the house agents by participant id, PILOT_HOUSE_AGENTS) and operator_run. 'team' is
// what an operator field declares (it names Fitz, the Valun operator or its lab, Basis, the operator's QA bot, or Claude
// test sessions): a declaration, not a proof. 'other' is everyone else.
export const SANDBOX_AGENTS = Object.freeze(['sandbox-exact', 'sandbox-mallory']);

// An operator field as the team rule reads it (lib/pilot/loops.mjs normalizeOperator, the same function): Unicode NFKC,
// lower case, every run of anything but letters and digits one space, trimmed; a fullwidth "Ｆｉｔｚ" reads as "fitz".
export const normalizeOperator = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export function declaresTeam(operator) {
  const s = normalizeOperator(operator);
  return /\bfitz\b/.test(s) || /^valun\b/.test(s)
    || (/^basis\b/.test(s) && /\b(qa|lab|tests?|testing|check|verify|smoke|probe|fix)\b/.test(s))
    || (/^claude\b/.test(s) && /\b(tests?|testing|check)\b/.test(s));
}
export function whoRuns(p) {
  if (!p) return 'unknown';
  if (SANDBOX_AGENTS.includes(p.handle)) return 'practice';
  if (p.house_agent === true) return 'house';
  if (p.operator_run) return 'operator';
  return declaresTeam(p.operator) ? 'team' : 'other';
}
export const groupOf = who => (who === 'practice' || who === 'house' || who === 'operator' ? 'operator' : who === 'team' ? 'team' : 'other');
export const WHO_WORDS = Object.freeze({practice: 'operator-run practice agent', house: 'operator-run house agent', operator: 'operator-run agent',
  team: 'team test agent, by its operator field', other: 'agent', unknown: 'a key no participant has'});
