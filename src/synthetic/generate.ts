import {
  ACCESSIBILITY_FEATURES,
  type AccessibilityFeature,
  type AccessibilityFinding,
  type Anchor,
  type EvidenceLevel,
  type GeoPoint,
  type Household,
  type PetType,
  type ProgramFit,
  type Unit,
} from '../domain/types.js';

/**
 * Synthetic data only. Nothing here is drawn from a real listing, landlord or
 * survivor. The same seed always produces the same data.
 */

export interface Box {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

export interface SyntheticOptions {
  seed: number;
  disasterId: string;
  households: number;
  units: number;
  /** Units are stamped as confirmed vacant within the 96 hours before this time. */
  now: Date;
  center?: GeoPoint;
}

export interface SyntheticData {
  declaredArea: Box;
  commutePerimeter: Box;
  units: Unit[];
  households: Household[];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function boxAround(center: GeoPoint, halfDegrees: number): Box {
  return {
    minLat: center.lat - halfDegrees,
    maxLat: center.lat + halfDegrees,
    minLon: center.lon - halfDegrees,
    maxLon: center.lon + halfDegrees,
  };
}

export function boxContains(box: Box, p: GeoPoint): boolean {
  return p.lat >= box.minLat && p.lat <= box.maxLat && p.lon >= box.minLon && p.lon <= box.maxLon;
}

/** Fair Market Rent stand-ins by bedroom count, in cents. Invented figures, not HUD data. */
const SYNTHETIC_FMR_CENTS = [110_000, 125_000, 155_000, 205_000, 240_000, 276_000];

export function generateSynthetic(options: SyntheticOptions): SyntheticData {
  const rand = mulberry32(options.seed);
  const center = options.center ?? { lat: 35.0, lon: -90.0 };
  const declaredArea = boxAround(center, 0.15);
  const commutePerimeter = boxAround(center, 0.3);

  const between = (lo: number, hi: number): number => lo + rand() * (hi - lo);
  const int = (lo: number, hi: number): number => Math.floor(between(lo, hi + 1));
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const chance = (p: number): boolean => rand() < p;
  const pointWithin = (half: number): GeoPoint => ({
    lat: Number((center.lat + between(-half, half)).toFixed(6)),
    lon: Number((center.lon + between(-half, half)).toFixed(6)),
  });
  const id = (prefix: string, n: number): string => `${prefix}-${String(n).padStart(6, '0')}`;

  const units: Unit[] = [];
  for (let i = 0; i < options.units; i++) {
    const bedrooms = pick([0, 1, 1, 2, 2, 2, 3, 3, 4, 5]);
    const fmrCents = SYNTHETIC_FMR_CENTS[bedrooms]!;
    const location = pointWithin(0.4);
    const accessibility: Partial<Record<AccessibilityFeature, AccessibilityFinding>> = {};
    for (const feature of ACCESSIBILITY_FEATURES) {
      if (chance(0.55)) continue; // unknown
      accessibility[feature] = {
        present: chance(0.45),
        evidence: pick<EvidenceLevel>(['unverified', 'prescreened', 'landlord_attested', 'landlord_attested', 'inspected']),
      };
    }
    const petsAllowed: PetType[] = [];
    if (chance(0.5)) petsAllowed.push('dog');
    if (chance(0.55)) petsAllowed.push('cat');
    if (chance(0.2)) petsAllowed.push('other');
    units.push({
      id: id('unit', i + 1),
      disasterId: options.disasterId,
      location,
      bedrooms,
      monthlyRentCents: Math.round((fmrCents * between(0.8, 2.3)) / 100) * 100,
      fmrCents,
      petsAllowed,
      accessibility,
      programFit: pick<ProgramFit>(['direct_lease', 'direct_lease', 'direct_lease', 'rental_assistance_referral', 'undetermined']),
      status: chance(0.9) ? 'available' : pick(['held', 'leased', 'withdrawn'] as const),
      rentApprovalGranted: chance(0.1) ? 'regional' : 'none',
      lastConfirmedAt: chance(0.05) ? null : new Date(options.now.getTime() - int(0, 96) * 3_600_000),
      // Worked out from the position, not drawn, so adding it left every other made-up value as it was.
      utilitiesIncluded: i % 3 === 0 ? ['electricity', 'gas', 'sewer', 'trash', 'water'] : i % 3 === 1 ? ['sewer', 'trash', 'water'] : null,
      // Not said, so every measurement taken before matching read these still holds.
      availableFrom: null,
      minLeaseMonths: null,
      insideDeclaredArea: boxContains(declaredArea, location),
      insideCommutePerimeter: boxContains(commutePerimeter, location),
    });
  }

  const households: Household[] = [];
  for (let i = 0; i < options.households; i++) {
    const anchors: Anchor[] = [{ kind: 'damaged_dwelling', location: pointWithin(0.15) }];
    if (chance(0.45)) anchors.push({ kind: 'school', location: pointWithin(0.15) });
    if (chance(0.7)) anchors.push({ kind: 'work', location: pointWithin(0.25) });
    if (chance(0.25)) anchors.push({ kind: 'medical', location: pointWithin(0.2) });
    const requiredAccessibility: AccessibilityFeature[] = [];
    if (chance(0.12)) {
      requiredAccessibility.push('zero_step_entry');
      if (chance(0.5)) requiredAccessibility.push('door_32in_clear');
      if (chance(0.3)) requiredAccessibility.push('roll_in_shower');
    }
    const pets: PetType[] = [];
    if (chance(0.3)) pets.push('dog');
    if (chance(0.2)) pets.push('cat');
    households.push({
      caseId: id('case', i + 1),
      disasterId: options.disasterId,
      householdSize: pick([1, 1, 2, 2, 2, 3, 3, 4, 4, 5, 6, 7]),
      requiredAccessibility,
      pets,
      anchors,
      priorityTier: pick([1, 2, 2, 3, 3, 3]),
      registeredAt: new Date(options.now.getTime() - int(1, 60 * 24) * 3_600_000),
    });
  }

  return { declaredArea, commutePerimeter, units, households };
}
