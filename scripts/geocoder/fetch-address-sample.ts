import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';

/**
 * Draws a random sample of Utah address points with known map locations, for
 * measuring the geocoder against (scripts/geocoder/accuracy-trial.ts).
 *
 *   npm run geocoder:sample -- --size 3000 --seed 20261121 --out data/ugrc/utah-address-sample.json
 *
 * Source: Utah Address Points, Utah Geospatial Resource Center (UGRC), licensed
 * CC BY 4.0. Public addresses and map points only. No names, no owners.
 *
 * The sample is uniform over address points: every OBJECTID from 1 to the layer's
 * count is equally likely. The seed makes the draw repeatable against the same
 * edition of the layer. The layer changes monthly, so the saved file, not the
 * seed, is the record of what was tested.
 */
const LAYER = 'https://services1.arcgis.com/99lidPhWCzftIe9K/arcgis/rest/services/UtahAddressPoints/FeatureServer/0';
const FIELDS = ['OBJECTID', 'UTAddPtID', 'AddNum', 'AddNumSuffix', 'PrefixDir', 'StreetName', 'StreetType', 'SuffixDir', 'UnitType', 'UnitID',
  'City', 'ZipCode', 'CountyID', 'PtLocation', 'PtType', 'Structure', 'AddSource'];
const BATCH = 250;

const { values } = parseArgs({
  options: { size: { type: 'string', default: '3000' }, seed: { type: 'string', default: '20261121' }, out: { type: 'string' } },
});
const size = Number(values.size);
const seed = Number(values.seed);
if (!values.out || !Number.isInteger(size) || size < 1 || size > 50_000 || !Number.isInteger(seed)) {
  console.error('Usage: npm run geocoder:sample -- --out <file> [--size <points>] [--seed <whole number>]');
  process.exit(1);
}

/** Small seeded generator (mulberry32), so the same seed draws the same OBJECTIDs. */
function seeded(start: number): () => number {
  let a = start >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function getJson(url: string, form?: URLSearchParams): Promise<unknown> {
  const response = await fetch(url, form ? { method: 'POST', body: form } : {});
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (typeof body === 'object' && body !== null && 'error' in body) throw new Error(`${url}: ${JSON.stringify(body.error)}`);
  return body;
}

const nullableText = z.string().nullable().transform((v) => (v === null || v.trim() === '' ? null : v.trim()));
const featureSchema = z.object({
  attributes: z.object({
    OBJECTID: z.number().int(), UTAddPtID: nullableText, AddNum: nullableText, AddNumSuffix: nullableText, PrefixDir: nullableText,
    StreetName: nullableText, StreetType: nullableText, SuffixDir: nullableText, UnitType: nullableText, UnitID: nullableText,
    City: nullableText, ZipCode: nullableText, CountyID: nullableText, PtLocation: nullableText, PtType: nullableText,
    Structure: nullableText, AddSource: nullableText,
  }),
  geometry: z.object({ x: z.number().min(-180).max(180), y: z.number().min(-90).max(90) }),
});

const layer = z.object({ editingInfo: z.object({ dataLastEditDate: z.number() }) }).parse(await getJson(`${LAYER}?f=json`));
const count = z.object({ count: z.number().int().positive() }).parse(await getJson(`${LAYER}/query?where=1%3D1&returnCountOnly=true&f=json`)).count;

const random = seeded(seed);
const ids = new Set<number>();
while (ids.size < size) ids.add(1 + Math.floor(random() * count));
const drawn = [...ids];

const points: z.infer<typeof featureSchema>[] = [];
for (let i = 0; i < drawn.length; i += BATCH) {
  const form = new URLSearchParams({
    objectIds: drawn.slice(i, i + BATCH).join(','), outFields: FIELDS.join(','), outSR: '4326', returnGeometry: 'true', f: 'json',
  });
  const page = z.object({ features: z.array(featureSchema) }).parse(await getJson(`${LAYER}/query`, form));
  points.push(...page.features);
  console.log(`  ${points.length} of ${drawn.length}`);
}
const order = new Map(drawn.map((id, i) => [id, i]));
points.sort((a, b) => order.get(a.attributes.OBJECTID)! - order.get(b.attributes.OBJECTID)!);

const file = {
  source: 'Utah Address Points, Utah Geospatial Resource Center (UGRC)',
  licence: 'CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/)',
  layer: LAYER,
  layerDataLastEdited: new Date(layer.editingInfo.dataLastEditDate).toISOString(),
  fetchedAt: new Date().toISOString(),
  layerPointCount: count,
  seed,
  drawn: drawn.length,
  /** Drawn OBJECTIDs the layer did not return. */
  missing: drawn.length - points.length,
  points: points.map((p) => ({ ...p.attributes, lat: p.geometry.y, lon: p.geometry.x })),
};
const text = `${JSON.stringify(file, null, 1)}\n`;
const out = path.resolve(values.out);
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, text, { flag: 'wx' });
console.log(`Wrote ${points.length} points to ${out}`);
console.log(`SHA-256 ${createHash('sha256').update(text).digest('hex')}`);
