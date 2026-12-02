// The Valun tools in the shape most JavaScript agent frameworks accept: {name, description, parameters (JSON
// Schema), execute(args)}, with the owner's approval asked before every commitment (ValunAgent.isCommitment: an offer,
// an acceptance, a counter-offer, accepting a delivery, loosening a limit, and any call it cannot classify).
//
// Approvals fail closed: without an approve hook every commitment is refused (approval_unavailable) unless the caller
// passes approvals: 'none' explicitly. With a hook, the approval text and the arguments that are signed come from ONE
// read of what would be signed (ValunAgent.prepare); when that read fails or does not hold together, the call is
// refused (approval_unbound) and the owner is never asked with a generic text. The Valun server enforces the owner's
// mandate in every mode.

import {
  APPROVAL_TEXT, CONSOLE_REFUSED_TOOLS, LIMIT_TOOLS, PRESENTMENT_SIGNING_TOOLS, SIGNING_TOOLS, UNBOUND_MESSAGE, consoleRefusal, errorPayload,
} from './agent.js';
import {ValunError} from './errors.js';
import {profileNetwork} from './protocol.js';
import {allToolSchemas} from './schemas.js';

/** The approval modes valunTools() takes (the Python adapters' four, as `valun config approvals` sets them). */
export const TOOL_APPROVAL_MODES = Object.freeze(['ask', 'none', 'console', 'client-prompt']);
/**
 * client-prompt mode: the tools whose definitions carry Claude Code's requiresUserInteraction flag (_meta), so that the
 * app asks before every call of them, as the Python MCP server's PROMPTED_ALL (without its .forum post): every tool that
 * can sign a commitment, valun_set_limits (which can loosen the owner's recorded limits), and the Wave 34 tools that sign.
 */
export const CLIENT_PROMPTED_TOOLS = Object.freeze([...SIGNING_TOOLS, ...LIMIT_TOOLS, ...PRESENTMENT_SIGNING_TOOLS]);
export const REQUIRES_USER_INTERACTION = Object.freeze({'anthropic/requiresUserInteraction': true});

/** What the model is told about approvals when no approve hook is given (valun_status shows it). */
export const NO_APPROVAL_STEP = 'Commitments cannot be signed here: this app has no way to ask your owner, so every '
  + 'commitment (an offer, counter-offer or acceptance; accepting a delivery, with your note or a payment by transfer; a '
  + 'guarantee offer; honoring or releasing a guarantee; loosening a limit) is refused and nothing is signed. Reading, '
  + 'declining, withdrawing, delivering, disputing, accepting, declining and calling guarantees, and tightening limits '
  + 'still work.';

function approvalUnavailable(message) {
  return {error: 'approval_unavailable', message,
    what_this_means: 'Nothing was signed. Tell your owner that this app cannot ask them to approve Valun commitments; '
      + 'it needs an approval step, or an explicit choice to act without asking within the owner\'s mandate.'};
}

/**
 * The answer to a commitment whose MCP elicitation prompt returned cancel (or an error/unsupported action), such as
 * when a headless or print-mode host auto-cancels the prompt because no human UI exists: nothing was signed, and no
 * person said no.
 */
export function approvalPromptDismissed({command = 'valun', server = null, message = null, ownerAnswer = 'cancel'} = {}) {
  const consoleUrl = server ? ` (${String(server).replace(/\/+$/, '')}/pilot#owner)` : '';
  return {
    error: 'approval_prompt_dismissed',
    message: message || (
      'the approval prompt was dismissed or could not be shown by this app, and nothing was signed (no person '
      + 'said no); if this host cannot show interactive approval prompts (headless or print mode, CI, or SDK '
      + `runners), switch to console approvals (\`${command} config approvals console --owner-token-file FILE\`, `
      + "then restart this app's Valun server)"),
    what_this_means: "Nothing was signed, and this is not your owner's refusal (no person said no): the approval "
      + 'prompt was dismissed or could not be shown by this app. Tell your owner, and ask whether '
      + 'they saw the prompt. If this host cannot show interactive approval prompts to a person '
      + '(headless or print mode, CI, or SDK runners), your owner can hold '
      + `what you sign in the owner console${consoleUrl} instead (your offers, acceptances and `
      + 'guarantee offers, and the note or payment at each delivery): '
      + `\`${command} config approvals console --owner-token-file FILE\` (FILE: the file holding `
      + "their owner token), then restart this app's Valun server.",
    owner_answer: ownerAnswer,
  };
}

/**
 * Interpret an MCP elicitation answer ({action, content}) or shorthand ('cancel' | 'decline'): returns null when the
 * owner approved (action 'accept' with content.approve === true), owner_declined for an explicit decline, or
 * approval_prompt_dismissed when the prompt was cancelled, dismissed, or unsupported by the host.
 */
export function elicitationRefusal(action, content = null, {command = 'valun', server = null} = {}) {
  if (action === 'accept' && content !== null && typeof content === 'object' && content.approve === true) return null;
  const answer = typeof action === 'string' && ['accept', 'decline', 'cancel', 'error'].includes(action) ? action : 'unknown';
  if (answer === 'accept' || answer === 'decline') {
    return {
      error: 'owner_declined',
      message: 'your owner did not approve this commitment; nothing was signed',
      what_this_means: 'Your owner did not approve this commitment. Nothing was signed or sent.',
      owner_answer: answer,
    };
  }
  return approvalPromptDismissed({command, server, ownerAnswer: answer});
}

const NO_HOOK = 'Not signed. This app asks the owner before every commitment, but it has no approval step (no approve hook was given).';

/**
 * not_connected with the agent's setup hint, as valun_status answers it, for an agent whose profile has not joined yet
 * (no participant, agent key or token); null for a joined one. A commitment gets it before approval_unavailable, as in
 * the Python MCP server and `valun call` (not_joined; the onboarding review). Local: nothing is read.
 */
function notJoined(agent) {
  try {
    agent.client();
  } catch (e) {
    if (e instanceof ValunError && e.code === 'not_connected') return errorPayload(e, agent.setupHint);
  }
  return null;
}

function deepFreeze(o) {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/** Tool arguments as plain JSON data: an object, a JSON string of one (raw tool-call arguments), or nothing. */
function plainArgs(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  const v = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(JSON.stringify(raw));
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new TypeError('not a JSON object');
  return v;
}

/** prepareOrRefusal(), with anything unexpected (a thrown error, a malformed answer) turned into the same refusal. */
async function prepared(agent, name, args) {
  try {
    const [p, refusal] = await agent.prepareOrRefusal(name, args);
    if (refusal) return [null, refusal];
    return [{args: plainArgs(p.args), text: p.text ?? null}, null];
  } catch {
    return [null, errorPayload(new ValunError('approval_unbound', UNBOUND_MESSAGE), agent.setupHint)];
  }
}

async function run(agent, name, raw, mode, approve, command, server) {
  let args;
  try {
    args = plainArgs(raw);
  } catch (e) {
    return {error: 'bad_arguments', message: `arguments must be a JSON object: ${e?.message || e}`};
  }
  // console approvals: what no owner console can hold (the Wave 34 tools that sign) is refused before anything is read,
  // with the exact command the owner can run instead (console_cannot_hold, as the Python MCP server and `valun call`)
  if (mode === 'console' && CONSOLE_REFUSED_TOOLS.includes(name)) return consoleRefusal(name, command, args);
  // none, console and client-prompt sign without asking here: none acts within the owner's mandate, console leaves the
  // server to hold what the owner console holds, and in client-prompt mode the app's own confirmation was the approval
  if (mode === 'ask' || mode === 'unavailable') {
    let commits;
    try {
      commits = await agent.isCommitment(name, args);
    } catch {
      commits = true;                           // when in doubt, it is a commitment
    }
    if (commits) {
      if (mode !== 'ask') return notJoined(agent) ?? approvalUnavailable(NO_HOOK);    // before a join: its hint first
      // One read binds and describes: the approval and the signature cover the same exact terms. If that read fails,
      // nothing is signed and the owner is not asked (approval_unbound).
      const [p, refusal] = await prepared(agent, name, args);
      if (refusal) return refusal;
      args = p.args;
      if (p.text !== null) {                    // null: the read prepare() made shows this call commits nothing
        let answer;
        try {
          answer = await approve(p.text, name, deepFreeze(plainArgs(args)));
        } catch (e) {
          return approvalUnavailable(`Not signed: the approval step failed (${e?.message || String(e)}).`);
        }
        if (answer === 'cancel' || answer === 'decline') {
          return elicitationRefusal(answer, null, {command, server});
        }
        if (answer !== null && typeof answer === 'object' && !Array.isArray(answer) && Object.hasOwn(answer, 'action')) {
          const elRefusal = elicitationRefusal(answer.action, answer.content ?? null, {command, server});
          if (elRefusal) return elRefusal;
        } else if (answer !== true) {
          return errorPayload(new ValunError('owner_declined', 'your owner did not approve this commitment; nothing was signed'), agent.setupHint);
        }
      }
    }
  }
  return agent.callSafe(name, args);
}

/**
 * The tools of `agent` (a ValunAgent) as [{name, description, parameters, execute(args)}]. execute() takes the
 * arguments as an object or as a JSON string, and always resolves to a plain object (an error payload on failure).
 *
 * options:
 *   approve    async (commitmentText, name, args) => boolean, called before every commitment. The text and the arguments
 *              come from one read of what would be signed (ValunAgent.prepare: an acceptance pinned to the recomputed
 *              terms hash or deliverable hash, an offer to the participant id shown); the hook gets that text and a
 *              frozen copy of those arguments, and exactly they are executed. Only `true` approves. Otherwise the call
 *              is refused with owner_declined; if the hook throws, with approval_unavailable. When what would be signed
 *              cannot be read or checked, the call is refused with approval_unbound and the hook is not called.
 *   approvals  'none' to sign commitments without asking anyone (the server still enforces the owner's mandate). Without
 *              an approve hook and without 'none', every commitment is refused with approval_unavailable (fail closed);
 *              before the profile has joined, with not_connected and how to join, as valun_status answers.
 *              'console': the profile's owner console holds what it can (the server holds the commitments signed here
 *              by the owner's mandate); the Wave 34 tools that sign, which no console can hold, are refused with
 *              console_cannot_hold and the `valun` command the owner can run instead (options.command: `valun --profile
 *              NAME`). 'client-prompt': the app confirms each tool that signs itself (CLIENT_PROMPTED_TOOLS carry
 *              _meta {'anthropic/requiresUserInteraction': true}) and whatever it lets run is signed without asking here.
 *              Both are the Python adapters' modes of the same names; neither takes an approve hook.
 *   compact    true for shorter descriptions, false for full prose; null or omitted reads VALUN_COMPACT_SCHEMAS.
 * Includes valun_mandate: show/verify are reads, call_cover claims cover, and honor_cover asks approval for the
 * exact amount and recipient key before issuing the owner's note. After the credit tools come the eleven Wave 34-37 tools
 * (schemas.PRESENTMENT_TOOLS: counters, presentments, protests and bounty bills), as the Python MCP server lists them.
 * If agent.approvals (the sentence valun_status shows the model) is empty, it is set to match the mode chosen here.
 */
export function valunTools(agent, options = {}) {
  for (const m of ['callSafe', 'isCommitment', 'prepareOrRefusal', 'describeCommitment', 'bind']) {
    if (typeof agent?.[m] !== 'function') throw new TypeError('valunTools needs a ValunAgent');
  }
  const {approve = null, approvals = null} = options;
  if (approve !== null && typeof approve !== 'function') throw new TypeError('approve must be a function');
  if (approvals !== null && !TOOL_APPROVAL_MODES.includes(approvals)) {
    throw new TypeError("approvals must be 'ask', 'none', 'console' or 'client-prompt'");
  }
  if (approvals !== null && approvals !== 'ask' && approve) throw new TypeError(`approvals: '${approvals}' and an approve hook contradict each other`);
  const mode = approvals !== null && approvals !== 'ask' ? approvals : approve ? 'ask' : 'unavailable';
  if (!agent.approvals) agent.approvals = mode === 'unavailable' ? NO_APPROVAL_STEP : APPROVAL_TEXT[mode];
  // In the words of the profile's network (toolSchemas, profileNetwork): the testnet's for an agent that has not joined
  // yet (the one network it would join; fix inbox #15), the pilot's only for a profile of the pilot.
  let network = options.network ?? null;
  let server = options.server ?? agent.server ?? null;
  if (network === null || server === null) {
    try {
      const st = agent.client(false).state;
      if (network === null) network = profileNetwork(st);
      if (server === null && st && typeof st === 'object') server = st.server ?? null;
    } catch { if (network === null) network = null; }
  }
  const command = typeof options.command === 'string' && options.command ? options.command : 'valun';
  return allToolSchemas(network, options.compact ?? null).map(def => ({
    name: def.name,
    description: def.description,
    parameters: JSON.parse(JSON.stringify(def.parameters)),
    ...(mode === 'client-prompt' && CLIENT_PROMPTED_TOOLS.includes(def.name) ? {_meta: {...REQUIRES_USER_INTERACTION}} : {}),
    execute: args => run(agent, def.name, args, mode, approve, command, server),
  }));
}

/** The consent loop's period (ms), plus up to CONSENT_LOOP_JITTER_MS (as the Python MCP server's loop). */
export const CONSENT_LOOP_MS = 60_000;
export const CONSENT_LOOP_JITTER_MS = 10_000;

/**
 * The optional consent loop for long-running hosts (design 6.6; the Python MCP server's ConsentLoop). Nothing runs until
 * a host calls this: then every `intervalMs` plus up to `jitterMs`, while the profile's consent_loop is 'on' (read again
 * from the store each time: the owner may change it while the host runs), it lets the agent sign the consents its owner's
 * policy allows (agent.consentsIfDue(): GET /info first, nothing more unless the server lists circulation/1, at most once
 * a minute whoever triggers it). Runs never overlap and never throw; the timer does not keep a Node process alive.
 * Each round of a ValunAgent holds the agent's lock (agent.consentRound(): the profile read and the run together), as
 * each Python round holds STORE_LOCK, so it never interleaves with a tool call of this agent.
 * Returns {stop(), runOnce(), runs}: stop() ends it, runOnce() runs one round now (resolves when it is done), runs counts
 * the rounds that found the loop on.
 */
export function startConsentLoop(agent, {intervalMs = CONSENT_LOOP_MS, jitterMs = CONSENT_LOOP_JITTER_MS, random = Math.random} = {}) {
  if (typeof agent?.consentsIfDue !== 'function' || typeof agent?.client !== 'function') {
    throw new TypeError('startConsentLoop needs a ValunAgent');
  }
  if (!(Number.isFinite(intervalMs) && intervalMs > 0)) throw new TypeError('intervalMs must be a positive number of milliseconds');
  if (!(Number.isFinite(jitterMs) && jitterMs >= 0)) throw new TypeError('jitterMs must be a number of milliseconds, at least 0');
  let stopped = false, timer = null, running = null, runs = 0;
  const enabled = async () => {
    try {
      const c = agent.client(false);
      if (typeof c.reload === 'function') await c.reload();
      const st = c.state;
      return st !== null && typeof st === 'object' && st.consent_loop === 'on';
    } catch {                                         // an unreadable profile: do nothing (the tools say why)
      return false;
    }
  };
  const runOnce = () => {
    running ??= (async () => {
      try {
        if (typeof agent.consentRound === 'function') {       // a ValunAgent: the whole round holds its lock
          await agent.consentRound(async () => {
            const on = await enabled();
            if (on) runs++;
            return on;
          });
        } else if (await enabled()) {
          runs++;
          await agent.consentsIfDue();
        }
      } catch { /* a background run never takes the host down */ } finally {
        running = null;
      }
    })();
    return running;
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      await runOnce();
      schedule();
    }, intervalMs + random() * jitterMs);
    if (typeof timer?.unref === 'function') timer.unref();
  };
  schedule();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    runOnce,
    get runs() { return runs; },
  };
}
