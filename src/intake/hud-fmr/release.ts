import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * A release is one HUD Fair Market Rent file plus what a person has read from
 * HUD's accompanying documents and cannot be read from the file itself. It is
 * written down once, in a JSON file kept beside the HUD file (data/hud/), and
 * the loader uses nothing else.
 *
 * The HUD file is named with its checksum. A file that differs by one byte is
 * refused, so a revised HUD file always needs a new release written for it by
 * someone who has read what changed.
 */
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'a file name with no folder');
const countyCode = z.string().regex(/^\d{5}$/);

const releaseSchema = z.strictObject({
  fiscalYear: z.number().int().min(2000).max(2100),
  /** The HUD workbook, in the same folder as the release. */
  file: fileName,
  sha256,
  /** The HUD page the file was downloaded from. */
  publishedAt: z.url(),
  retrievedOn: z.iso.date(),
  /**
   * Areas where this file's rents are not in force, for example because the
   * previous year's rents stay in effect while HUD re-checks them. These are
   * never loaded from this file.
   */
  notInEffect: z.array(
    z.strictObject({ hudAreaCode: z.string().min(1), name: z.string().min(1), reason: z.string().min(1) }),
  ),
  /** The HUD document the list above was read from. */
  notInEffectSource: z.strictObject({ file: fileName, sha256, title: z.string().min(1), statedAsOf: z.iso.date() }).nullable(),
  /**
   * County codes in the file that HUD made up for a piece of a real county
   * that belongs to a different area. Neither the piece nor the rest of the
   * real county can be drawn from county outlines.
   */
  countyParts: z.array(z.strictObject({
    code: countyCode, partOf: countyCode, note: z.string().min(1),
    /**
     * The Census place (state and place FIPS, seven digits) whose part of the
     * real county the piece is. With it, the piece is drawn as the county
     * inside that place, and the real county's own row as the county outside it.
     */
    place: z.string().regex(/^\d{7}$/).optional(),
  })),
  /** Other county codes in the file that are not counties in Census data. */
  noCountyBoundary: z.array(z.strictObject({
    code: countyCode, note: z.string().min(1),
    /** For a territory HUD gives one row: its state FIPS code. The code is drawn as every county Census data has for it. */
    wholeState: z.string().regex(/^\d{2}$/).optional(),
  })),
});

export type FmrRelease = z.infer<typeof releaseSchema>;

export interface OpenedRelease {
  release: FmrRelease;
  /** The HUD workbook, already checked against the release's checksum. */
  workbook: Uint8Array;
}

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export function parseRelease(json: unknown): FmrRelease {
  const parsed = releaseSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`release file is not valid:\n${parsed.error.issues.map((i) => `- ${i.path.join('.') || 'release'}: ${i.message}`).join('\n')}`);
  }
  const release = parsed.data;
  const repeated = (codes: string[]): string | undefined => codes.find((code, index) => codes.indexOf(code) !== index);
  const twice =
    repeated(release.notInEffect.map((a) => a.hudAreaCode)) ??
    repeated([...release.countyParts.map((c) => c.code), ...release.noCountyBoundary.map((c) => c.code)]);
  if (twice !== undefined) throw new Error(`release file is not valid: ${twice} is listed more than once`);
  return release;
}

/** Reads a release and its HUD file, and refuses either if a checksum does not match. */
export async function openRelease(releasePath: string): Promise<OpenedRelease> {
  const release = parseRelease(JSON.parse(await readFile(releasePath, 'utf8')));
  const folder = path.dirname(releasePath);

  const workbook = await readFile(path.join(folder, release.file));
  const actual = digest(workbook);
  if (actual !== release.sha256) {
    throw new Error(`${release.file} is not the file this release describes (checksum ${actual}, expected ${release.sha256})`);
  }
  if (release.notInEffectSource) {
    const source = await readFile(path.join(folder, release.notInEffectSource.file));
    if (digest(source) !== release.notInEffectSource.sha256) {
      throw new Error(`${release.notInEffectSource.file} is not the document this release describes`);
    }
  }
  return { release, workbook };
}
