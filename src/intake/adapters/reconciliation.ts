import { z } from 'zod';
import { reasonsFrom, type ParseResult, type SourceAdapter } from './adapter.js';

/**
 * A listing that was missing from a full run of its source (see
 * intake/reconcile.ts). The source sent nothing for it, so there is no record
 * of the source's to keep. This is the record written in its place, so that
 * the absence goes through intake like anything a source says: it is stored,
 * it gets an outcome, and it can be looked at and run again in review.
 *
 * The shape is ours. It is read as the source saying the listing is gone, and
 * never as the landlord withdrawing the unit.
 */
export const RECONCILIATION_FORMAT = 'source-reconciliation-v1';

const missingSchema = z.strictObject({
  /** The source's identifier for the listing that was missing. */
  listingId: z.string().min(1),
  runStartedAt: z.iso.datetime({ offset: true }),
  runFinishedAt: z.iso.datetime({ offset: true }),
  /** How many listings the run did carry. */
  identifierCount: z.number().int().nonnegative(),
});

export type MissingFromRun = z.infer<typeof missingSchema>;

export const reconciliationAdapter: SourceAdapter = {
  format: RECONCILIATION_FORMAT,
  parse(payload: unknown): ParseResult {
    const parsed = missingSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, reasons: reasonsFrom(parsed.error) };
    const m = parsed.data;
    return {
      ok: true,
      kind: 'removal',
      removal: {
        sourceRef: m.listingId,
        reason: `the listing was not among the ${m.identifierCount} the source held in its full run of ${m.runStartedAt}`,
        byLandlord: false,
        notSeenSince: new Date(m.runStartedAt),
      },
    };
  },
};
