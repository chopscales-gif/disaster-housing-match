import { z } from 'zod';
import { canonicalListingSchema, type CanonicalListing } from '../canonical.js';

/** The source says a record it sent before is no longer offered. */
export interface Removal {
  /** The source's identifier for the record being withdrawn. */
  sourceRef: string;
  /** What the source said, in plain words. */
  reason: string;
  /** True only when the landlord personally withdrew the unit. */
  byLandlord: boolean;
  /**
   * Set when nothing was sent at all: the listing was missing from a full run
   * of the source that began at this time (see intake/reconcile.ts). If the
   * source has sent the listing as active since then, the absence is stale and
   * is ignored.
   */
  notSeenSince?: Date;
}

/**
 * `sourceModifiedAt` is when the source itself says it last changed the
 * record, for a source that says so. Intake uses it to keep an older record
 * from being applied over a newer one (see pipeline.ts). It is about the
 * record, not the unit, so it is not part of the listing.
 * `sourceModifiedAtUnread` is what the source sent in that place when it could
 * not be read as one moment, cut short. Intake says so on the record, which is
 * then taken in the order it arrived.
 */
export interface SourceChangeTime { sourceModifiedAt?: Date; sourceModifiedAtUnread?: string }
export type ParseResult =
  | ({ ok: true; kind: 'listing'; listing: CanonicalListing } & SourceChangeTime)
  | ({ ok: true; kind: 'removal'; removal: Removal } & SourceChangeTime)
  | { ok: false; reasons: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The parts of a payload that a schema has no field for, exactly as sent. Looks
 * inside nested objects the schema describes. Used to hold on to what an
 * adapter does not understand.
 */
export function unreadFields(payload: unknown, schema: z.ZodObject): Record<string, unknown> {
  if (!isRecord(payload)) return {};
  const unread: [string, unknown][] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue;
    let field: unknown = Object.hasOwn(schema.shape, key) ? schema.shape[key] : undefined;
    while (field instanceof z.ZodOptional || field instanceof z.ZodNullable) field = field.unwrap();
    if (field === undefined) {
      unread.push([key, value]);
    } else if (field instanceof z.ZodObject && isRecord(value)) {
      const inner = unreadFields(value, field);
      if (Object.keys(inner).length > 0) unread.push([key, inner]);
    }
  }
  return Object.fromEntries(unread);
}

/**
 * One adapter per source format. An adapter never touches the database or the
 * network: it takes one record exactly as the source sent it and returns a
 * canonical listing, a removal, or says why it can do neither.
 */
export interface SourceAdapter {
  /** Short stable name, recorded with every raw record. */
  readonly format: string;
  parse(payload: unknown): ParseResult;
}

/**
 * A phone number as digits with a country code, or the digits as typed when
 * they cannot be one (the canonical listing then refuses them). A ten-digit
 * number is read as a United States number and given the leading 1. That is an
 * assumption: this system takes United States addresses only.
 */
export function phoneDigits(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.length === 10 ? `1${digits}` : digits;
}

export function reasonsFrom(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join('.') || 'record'}: ${issue.message}`);
}

/** Final gate every adapter passes its output through, so no adapter can emit an invalid listing. */
export function toCanonical(candidate: unknown): ParseResult {
  const parsed = canonicalListingSchema.safeParse(candidate);
  return parsed.success ? { ok: true, kind: 'listing', listing: parsed.data } : { ok: false, reasons: reasonsFrom(parsed.error) };
}
