/**
 * Core domain types for the housing registry and matching engine.
 *
 * Privacy rule: a Household carries only what matching needs. It has a case ID
 * issued by the system of record and no name, Social Security number, contact
 * detail or demographic field. Do not add any here.
 */

export const UTILITIES = ['electricity', 'gas', 'water', 'sewer', 'trash', 'internet'] as const;
export type Utility = (typeof UTILITIES)[number];

export const ACCESSIBILITY_FEATURES = [
  'zero_step_entry',
  'ramp',
  'ground_floor_or_elevator',
  'single_story',
  'door_32in_clear',
  'roll_in_shower',
  'grab_bars',
  'accessible_kitchen',
  'accessible_bathroom',
] as const;
export type AccessibilityFeature = (typeof ACCESSIBILITY_FEATURES)[number];

/**
 * How well a claimed accessibility feature is supported, weakest first.
 * Only `inspected` is a verification. Everything below it is a lead for
 * inspectors and must be confirmed on site before placement.
 */
export const EVIDENCE_LEVELS = ['unverified', 'prescreened', 'landlord_attested', 'inspected'] as const;
export type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number];

export interface AccessibilityFinding {
  present: boolean;
  evidence: EvidenceLevel;
}

export const PET_TYPES = ['dog', 'cat', 'other'] as const;
export type PetType = (typeof PET_TYPES)[number];

/** Which FEMA program a unit fits under current policy. Only `direct_lease` units are matched. */
export const PROGRAM_FITS = ['direct_lease', 'rental_assistance_referral', 'undetermined'] as const;
export type ProgramFit = (typeof PROGRAM_FITS)[number];

/**
 * paused: a source has said the unit is gone, and neither its owner or manager
 * nor a reviewer has answered that yet. A paused unit is not matched.
 */
export const UNIT_STATUSES = ['available', 'paused', 'held', 'leased', 'withdrawn'] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

/** Rent approval already granted for a unit, weakest first. */
export const RENT_APPROVALS = ['none', 'regional', 'headquarters'] as const;
export type RentApproval = (typeof RENT_APPROVALS)[number];

export interface GeoPoint {
  /** Degrees, WGS 84. */
  lat: number;
  lon: number;
}

export interface Unit {
  id: string;
  disasterId: string;
  location: GeoPoint;
  bedrooms: number;
  /** Monthly rent in whole cents. */
  monthlyRentCents: number;
  /** HUD Fair Market Rent for this unit's area and bedroom count, in whole cents. */
  fmrCents: number;
  petsAllowed: readonly PetType[];
  /** A feature missing from this record is unknown, not absent. */
  accessibility: Readonly<Partial<Record<AccessibilityFeature, AccessibilityFinding>>>;
  programFit: ProgramFit;
  status: UnitStatus;
  rentApprovalGranted: RentApproval;
  /** When the landlord last confirmed the unit is vacant. Null if never confirmed. */
  lastConfirmedAt: Date | null;
  /** The utilities the rent covers. An empty list means none. Null means the source did not say. */
  utilitiesIncluded: readonly Utility[] | null;
  /** The first day the unit can be moved into, as the source states it (YYYY-MM-DD). Null means the source did not say. */
  availableFrom: string | null;
  /** The shortest lease the owner states, in months. Null means the source did not say. */
  minLeaseMonths: number | null;
  /** Computed by the registry from the disaster's declared-area geofence. */
  insideDeclaredArea: boolean;
  /** Computed by the registry from the disaster's commute perimeter geofence. */
  insideCommutePerimeter: boolean;
}

export const ANCHOR_KINDS = ['damaged_dwelling', 'school', 'work', 'medical', 'other'] as const;
export type AnchorKind = (typeof ANCHOR_KINDS)[number];

/** A place the household needs to stay close to. */
export interface Anchor {
  kind: AnchorKind;
  location: GeoPoint;
}

export interface Household {
  /** Case identifier from the system of record. Not a name and not an SSN. */
  caseId: string;
  disasterId: string;
  householdSize: number;
  requiredAccessibility: readonly AccessibilityFeature[];
  /**
   * Pets only. Service and assistance animals are not pets and must never be
   * listed here, so a no-pets rule cannot exclude a household that relies on one.
   */
  pets: readonly PetType[];
  anchors: readonly Anchor[];
  /** Assigned by FEMA under its own priority rules. Lower numbers are matched first. */
  priorityTier: number;
  registeredAt: Date;
}
