// Quotes reserve no funds and issue no Credits. Checkout fulfillment is a separate operator action.
import {randomBytes} from 'node:crypto';
import {PilotError} from './core.mjs';
import {parsePrRef} from './gitbills-audit.mjs';

export const GITBILLS_PACKS = Object.freeze({
  starter_20: Object.freeze({credits: 20, price_sats: 10_000, price_usd_cents: 1000, floor_reserve_sats: 2000}),
  maintainer_50: Object.freeze({credits: 50, price_sats: 25_000, price_usd_cents: 2500, floor_reserve_sats: 5000}),
});
const invalid = message => { throw new PilotError('invalid_field', message, 400); };
const checkoutUrl = value => {
  if (typeof value !== 'string' || !value || value !== value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
};

export function createTopupQuote(pilot, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !['pack', 'handle', 'repo_issue'].includes(key)))
    invalid('topup quote accepts only pack, handle, and repo_issue');
  if (typeof body.pack !== 'string' || !Object.hasOwn(GITBILLS_PACKS, body.pack))
    invalid('pack must be starter_20 or maintainer_50');
  if (Object.hasOwn(body, 'handle') && (typeof body.handle !== 'string'
      || !/^[a-z][a-z0-9_-]{2,23}$/.test(body.handle) || body.handle !== body.handle.trim()))
    invalid('handle must be 3 to 24 lowercase letters, digits, underscores or hyphens, starting with a letter');
  let repoIssue = null;
  if (Object.hasOwn(body, 'repo_issue')) {
    if (typeof body.repo_issue !== 'string' || !/^[^/#]+\/[^/#]+#[1-9][0-9]*$/.test(body.repo_issue))
      invalid('repo_issue must be owner/repo#number');
    try {
      const ref = parsePrRef(body.repo_issue);
      repoIssue = `${ref.repo}#${ref.pull_number}`;
    } catch { invalid('repo_issue must be owner/repo#number, with number from 1 to 10000000'); }
  }
  const stripe = checkoutUrl(process.env[body.pack === 'starter_20' ? 'GITBILLS_STRIPE_STARTER_URL' : 'GITBILLS_STRIPE_MAINTAINER_URL']);
  const lightning = checkoutUrl(process.env.GITBILLS_LN_CHECKOUT_URL);
  const quote = {
    quote_id: `vq_${randomBytes(8).toString('hex')}`,
    pack: body.pack, ...GITBILLS_PACKS[body.pack], sats_per_credit: 500, floor_reserve_sats_per_credit: 100,
    handle: body.handle ?? null, repo_issue: repoIssue,
    created_at: new Date(pilot.now()).toISOString(),
    checkout_url: stripe ?? lightning,
    checkout_mode: stripe ? 'stripe' : lightning ? 'lightning' : 'earn_or_operator_invoice',
    disclosure: 'A quote does not issue Credits. Payment links, when configured, do not automatically mint Credits; fulfillment requires operator confirmation. You can also earn Credits by claiming an open GitBill.',
  };
  const previous = pilot.s.gitbills_quotes;
  pilot.s.gitbills_quotes = [...(Array.isArray(previous) ? previous.slice(-499) : []), quote];
  try { pilot.save(); } catch (error) { pilot.s.gitbills_quotes = previous; throw error; }
  return quote;
}
