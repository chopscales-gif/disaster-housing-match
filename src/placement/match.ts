import type { MatchingPolicy } from '../domain/policy.js';
import type { MatchRun } from '../matching/engine.js';
import { runAndRecordMatch, type DisasterSession, type MatchTools } from '../registry/repository.js';
import { expireHolds, type Placement } from './placements.js';

/**
 * Ends every hold that has run out by `now`, then runs the match, in the one
 * transaction the caller is in. This is the way to run a match wherever holds
 * exist: a hold that has run out and not been ended would keep its unit and
 * its household out of the run, and runAndRecordMatch refuses to run in that
 * state.
 */
export async function matchAfterExpiry(
  s: DisasterSession, policy: MatchingPolicy, now: Date, options: MatchTools = {},
): Promise<{ runId: string; run: MatchRun; expired: Placement[] }> {
  const expired = await expireHolds(s, now);
  return { ...(await runAndRecordMatch(s, policy, now, options)), expired };
}
