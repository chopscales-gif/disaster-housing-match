import { DETAIL_FIELDS, type UnitDetails } from '../domain/details.js';
import type { AccessibilityFeature, AccessibilityFinding, PetType, ProgramFit, RentApproval } from '../domain/types.js';
import { fixedForm, orderedAccessibility, type Master, type SourceValues } from '../registry/master.js';
import type { UnitChange, UnitChangeField } from '../registry/repository.js';
import { formatAddress, type CanonicalListing, type PropertyUse } from './canonical.js';

/**
 * Works out what changes about a unit when its links change: a source sends a
 * record again, a new source is joined to the unit, or a source says the unit
 * is gone. Pure: no database. The pipeline decides whether the changes may be
 * applied; this only says what they are.
 */

type Accessibility = Partial<Record<AccessibilityFeature, AccessibilityFinding>>;

/** The parts of a stored unit that its sources' records can change. */
export interface HeldListing {
  addressText: string;
  bedrooms: number;
  monthlyRentCents: number;
  fmrCents: number;
  /** The rent area the limit was read from. Null for a unit registered before this was kept. */
  fmrAreaId: string | null;
  petsAllowed: readonly PetType[];
  accessibility: Accessibility;
  propertyUse: PropertyUse;
  programFit: ProgramFit;
  rentApprovalGranted: RentApproval;
  landlordId: string | null;
  details: UnitDetails;
}

const sorted = <T extends string>(values: readonly T[]) => [...new Set(values)].sort();
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What a source says about a unit in this record: the facts a unit holds, in their fixed form. */
export function statedBy(listing: CanonicalListing): SourceValues {
  return fixedForm({
    address: listing.address,
    addressText: formatAddress(listing.address),
    bedrooms: listing.bedrooms,
    monthlyRentCents: listing.monthlyRentCents,
    petsAllowed: listing.petsAllowed,
    accessibility: listing.accessibility,
    propertyUse: listing.propertyUse,
    details: listing.details,
  });
}

/**
 * The difference between the unit as it stands and the unit its links now give.
 * `worked` holds what the pipeline worked out from the master record: the rent
 * limit for its bedroom count and its program fit.
 */
export function diffMaster(
  held: HeldListing,
  master: Master,
  worked: { fmrCents: number; fmrAreaId: string | null; programFit: ProgramFit },
): UnitChange[] {
  const changes: UnitChange[] = [];
  const note = (field: UnitChangeField, from: unknown, to: unknown) => {
    if (!sameJson(from, to)) changes.push({ field, from, to });
  };

  note('addressText', held.addressText, master.addressText);
  note('bedrooms', held.bedrooms, master.bedrooms);
  note('monthlyRentCents', held.monthlyRentCents, master.monthlyRentCents);
  note('fmrCents', held.fmrCents, worked.fmrCents);
  note('fmrAreaId', held.fmrAreaId, worked.fmrAreaId);
  note('petsAllowed', sorted(held.petsAllowed), sorted(master.petsAllowed));
  note('accessibility', orderedAccessibility(held.accessibility), orderedAccessibility(master.accessibility));
  note('propertyUse', held.propertyUse, master.propertyUse);
  note('programFit', held.programFit, worked.programFit);
  note('landlordId', held.landlordId, master.landlordId);

  // A detail no source states any longer goes back to "not stated".
  const utilities = (d: UnitDetails) => (d.utilitiesIncluded ? sorted(d.utilitiesIncluded) : null);
  for (const field of DETAIL_FIELDS) {
    if (field === 'utilitiesIncluded') note(field, utilities(held.details), utilities(master.details));
    else note(field, held.details[field], master.details[field]);
  }

  // An approval to exceed the rent limit was given for a particular rent and
  // limit. If the rent rises or the limit falls, it has to be given again.
  const rentWorse = master.monthlyRentCents > held.monthlyRentCents || worked.fmrCents < held.fmrCents;
  if (rentWorse) note('rentApprovalGranted', held.rentApprovalGranted, 'none');

  return changes;
}

const dollars = (cents: unknown) => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const list = (v: unknown) => ((v as string[]).length ? (v as string[]).join(', ') : 'none');
const stated = (v: unknown) => (v === null || v === undefined ? 'not stated' : Array.isArray(v) ? list(v) : typeof v === 'object' ? JSON.stringify(v) : String(v as string | number | boolean));

const DETAIL_LABELS: Record<keyof UnitDetails, string> = {
  bathrooms: 'bathrooms',
  livingAreaSqft: 'living area (sq ft)',
  availableFrom: 'available from',
  minLeaseMonths: 'shortest lease (months)',
  furnished: 'furnished',
  utilitiesIncluded: 'utilities in the rent',
  parkingSpaces: 'parking spaces',
  floorLevel: 'floor',
  propertyType: 'property type',
  yearBuilt: 'year built',
};

/** One change in plain words, for the record's stored decision. */
export function describeChange(c: UnitChange): string {
  switch (c.field) {
    case 'addressText': return `address "${stated(c.from)}" to "${stated(c.to)}"`;
    case 'bedrooms': return `bedrooms ${stated(c.from)} to ${stated(c.to)}`;
    case 'monthlyRentCents': return `monthly rent ${dollars(c.from)} to ${dollars(c.to)}`;
    case 'fmrCents': return `Fair Market Rent ${dollars(c.from)} to ${dollars(c.to)}`;
    case 'fmrAreaId': return 'Fair Market Rent area or data';
    case 'petsAllowed': return `pets accepted ${list(c.from)} to ${list(c.to)}`;
    case 'accessibility': return 'accessibility answers';
    case 'propertyUse': return `property use ${stated(c.from)} to ${stated(c.to)}`;
    case 'programFit': return `program fit ${stated(c.from)} to ${stated(c.to)}`;
    case 'rentApprovalGranted': return `rent approval ${stated(c.from)} to ${stated(c.to)} (must be given again)`;
    case 'landlordId': return 'landlord contact';
    default: return `${DETAIL_LABELS[c.field]} ${stated(c.from)} to ${stated(c.to)}`;
  }
}
