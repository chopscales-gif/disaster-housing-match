import { describe, expect, it } from 'vitest';
import { lateBlock, parseCoordinates, placementBlock, relistBlock, retryBlock, ReviewRefused, type PlacementCheck } from '../../../src/review/decisions.js';
import { DEFAULT_GEOCODE_POLICY } from '../../../src/intake/geocoding/geocoder.js';
import { judgeLocation, LOCATION_IN_DOUBT } from '../../../src/intake/geocoding/location-check.js';
import { checkMerge } from '../../../src/intake/merge-checks.js';
import type { RecordCandidate, RecordUnit, RecordView, UnitLink, UnitView } from '../../../src/review/queue.js';
import { decisionsPage, formatDollars, formatTime, linkValue, noAccessPage, placementPage, publicMessagePage, queuePage, recordPage, signInPage, unitPage, type PageContext } from '../../../src/review/screen/pages.js';

const HOSTILE = '<script>alert(1)</script>';
const AT = new Date('2026-11-21T12:00:00Z');
const ID = '11111111-1111-4111-8111-111111111111';
const ctx: PageContext = { disaster: { declarationNumber: 'DR-0000', name: `Synthetic ${HOSTILE}` }, actor: `Reviewer ${HOSTILE} (staff 1)`, signedInAs: `Reviewer ${HOSTILE}`, csrfToken: 'token-abc', roles: ['reviewer'] };

function record(overrides: Partial<RecordView> = {}): RecordView {
  return {
    id: ID, sourceId: ID, sourceName: 'landlord-entry', sourceRef: 'a1', format: 'landlord-entry-v1', receivedAt: AT,
    detail: 'No Fair Market Rent area covers this location.', unitId: null, sourceModifiedAt: null, outOfOrder: false, purged: false, later: null, outcome: 'rejected',
    payload: { submissionId: 'a1' }, payloadText: '{"submissionId":"a1"}', purgeAfter: null, decision: null, unit: null, sameRef: [], candidates: [], accountWaits: false, ...overrides,
  };
}

function unit(overrides: Partial<UnitView> = {}): UnitView {
  return {
    id: ID, addressText: '1 Oak Street', status: 'available', programFit: 'undetermined', programFitReviewed: false, propertyUse: 'unknown',
    bedrooms: 2, monthlyRentCents: 110_000, fmrCents: 110_000, fmrArea: { name: 'Synthetic FMR Area', fiscalYear: 2027 },
    sourceName: 'landlord-entry', sourceRef: 'a1', location: { lat: 35, lon: -90 }, locationSource: 'source', locationCheck: null, lastConfirmedAt: AT, unansweredGoneAt: null,
    registeredAt: AT, landlord: null, links: [], origins: {}, statusChanges: [], records: [], decisions: [], keptApartFrom: [], mergedInto: null, mergedFrom: [], ...overrides,
  };
}

const SOURCE = '33333333-3333-4333-8333-333333333333';

function link(overrides: Partial<UnitLink> = {}): UnitLink {
  return {
    sourceId: SOURCE, sourceName: 'landlord-entry', sourceClass: 'owner_entry', sourceRef: 'a1', registered: true, offered: true, firstSeenAt: AT, lastSeenActiveAt: AT,
    lastSaidGoneAt: null, stated: { bedrooms: 2, monthlyRentCents: 110_000, bathrooms: null, livingAreaSqft: null }, statedAt: AT, statedRecordId: ID,
    rentApart: false, ...overrides,
  };
}

const OTHER = '22222222-2222-4222-8222-222222222222';

/** A held unit the record may be. The unit holds `held`; the record says 2 bedrooms, 1 bathroom, 900 sq ft at $1,000. */
function candidate(overrides: Partial<RecordCandidate> & { held?: Partial<Parameters<typeof checkMerge>[0]>; meters?: number | null } = {}): RecordCandidate {
  const { held, meters = 12, ...rest } = overrides;
  const said = { bedrooms: 2, bathrooms: 1, livingAreaSqft: 900, monthlyRentCents: 100_000 };
  const checks = checkMerge({ ...said, ...held }, said, meters);
  return {
    unitId: OTHER, status: 'available', addressText: '500 Elm Ave Apt 2', level: 'unit', sameSource: false, otherAccount: false, sameSourceOnOffer: false, distanceMeters: meters, checks,
    blocking: true, changes: [], joinBlocked: null, ...rest,
  };
}

/** A landlord submission with an address and no map location. */
const ADDRESS_ONLY = {
  submissionId: 'a1', address: { line1: '350 N State St', city: 'Salt Lake City', state: 'UT', postalCode: '84103' },
  bedrooms: 2, monthlyRentDollars: 1100, petsAllowed: [], propertyUse: 'vacation_rental', accessibilityAnswers: {},
  contact: { displayName: 'Synthetic Owner', email: 'a1@example.invalid', phone: null, preferredChannel: 'email' }, vacantNow: true,
};

const WITHDRAWN_AT = new Date('2026-11-20T09:00:00Z');

function withdrawnUnit(overrides: Partial<RecordUnit> = {}): RecordUnit {
  return {
    status: 'withdrawn', addressText: '350 N State St, Salt Lake City, UT 84103', bedrooms: 2, monthlyRentCents: 110_000, suppliedByThisRecord: true,
    lastStatusChange: { from: 'available', to: 'withdrawn', reason: 'landlord reported the unit is no longer vacant', actor: 'landlord', at: WITHDRAWN_AT },
    ...overrides,
  };
}

/** A rejected record that offers a withdrawn unit again. */
const offer = (overrides: Partial<RecordView> = {}) => record({ unitId: ID, payload: ADDRESS_ONLY, unit: withdrawnUnit(), ...overrides });

function check(overrides: Partial<PlacementCheck> = {}): PlacementCheck {
  return {
    address: { line1: '350 N State St', unit: null, city: 'Salt Lake City', state: 'UT', postalCode: '84103' },
    addressText: '350 N State St, Salt Lake City, UT 84103', location: { lat: 40.7756, lon: -111.8881 }, note: 'County parcel map.',
    geocoderRefusal: 'No match was found.', supplied: null,
    facts: {
      state: 'UT', county: 'Salt Lake County', streetDataLoaded: true, streetsNearby: [{ name: 'N State St', meters: 12 }],
      typedStreetName: 'State', typedStreet: { name: 'N State St', meters: 12 }, data: 'TIGER/Line 2025',
    },
    zone: 'declared_area', ...overrides,
  };
}

describe('coordinates a reviewer types', () => {
  it('reads decimal degrees', () => {
    expect(parseCoordinates(' 40.7756 ', '-111.88810')).toEqual({ lat: 40.7756, lon: -111.8881 });
    expect(parseCoordinates('+40.7756', '-111.8881')).toEqual({ lat: 40.7756, lon: -111.8881 });
  });
  it.each([
    ['', '-111.8881', /Latitude is required/],
    ['40.7756', ' ', /Longitude is required/],
    ['40.77', '-111.8881', /Latitude needs at least 4 decimal places/],
    ['40.7756', '-111.888', /Longitude needs at least 4 decimal places/],
    ['40', '-111.8881', /decimal degrees/],
    ["40°46'32\"N", '-111.8881', /decimal degrees/],
    ['4.07756e1', '-111.8881', /decimal degrees/],
    ['40,7756', '-111.8881', /decimal degrees/],
    ['0x28.0000', '-111.8881', /decimal degrees/],
    ['90.0001', '-111.8881', /between -90 and 90/],
    ['40.7756', '-180.0001', /between -180 and 180/],
    ['NaN', '-111.8881', /decimal degrees/],
  ])('refuses %j, %j', (lat, lon, why) => {
    expect(() => parseCoordinates(lat, lon)).toThrow(ReviewRefused);
    expect(() => parseCoordinates(lat, lon)).toThrow(why);
  });
});

describe('why a record cannot be placed by hand', () => {
  it('allows a readable listing with an address and no location', () => {
    expect(placementBlock(record({ payload: ADDRESS_ONLY }))).toBeNull();
  });
  it('refuses a record that came with a location, unless intake put that location in doubt', () => {
    const located = { ...ADDRESS_ONLY, location: { lat: 40.7756, lon: -111.8881 } };
    expect(placementBlock(record({ payload: located }))).toMatch(/own map location/);
    expect(placementBlock(record({ payload: located, detail: `${LOCATION_IN_DOUBT} it is in NV, and the address is in UT. Nothing was registered. Needs review.` }))).toBeNull();
  });
  it('refuses a record that cannot be read', () => {
    expect(placementBlock(record())).toMatch(/cannot be read/);
  });
  it('refuses whatever cannot be run again', () => {
    expect(placementBlock(record({ purged: true, payload: null }))).toMatch(/retention/);
    expect(placementBlock(record({ payload: ADDRESS_ONLY, later: { id: ID, outcome: 'accepted', receivedAt: AT } }))).toMatch(/newest/);
  });
});

describe('why a record cannot be used to relist a unit', () => {
  it('allows a readable listing that concerns a withdrawn unit', () => {
    expect(relistBlock(offer())).toBeNull();
  });
  it('refuses a record that concerns no unit, or a unit that is not withdrawn', () => {
    expect(relistBlock(record({ payload: ADDRESS_ONLY }))).toMatch(/does not concern a registered unit/);
    expect(relistBlock(offer({ unit: withdrawnUnit({ status: 'held' }) }))).toBe('The unit is held, not withdrawn.');
    expect(relistBlock(offer({ unit: withdrawnUnit({ status: 'available' }) }))).toBe('The unit is available, not withdrawn.');
  });
  it('refuses whatever cannot be run again, and a record that cannot be read', () => {
    expect(relistBlock(offer({ purged: true, payload: null }))).toMatch(/removed/);
    expect(relistBlock(offer({ later: { id: ID, outcome: 'rejected', receivedAt: AT } }))).toMatch(/sent this record again/);
    expect(relistBlock(offer({ payload: { submissionId: 'a1' } }))).toMatch(/cannot be read/);
  });
});

describe('formatting', () => {
  it('shows times in UTC and money in dollars', () => {
    expect(formatTime(AT)).toBe('2026-11-21 12:00 UTC');
    expect(formatDollars(110_050)).toBe('$1,100.50');
  });
});

describe('why a record cannot be run again', () => {
  it('allows a readable record nothing has replaced', () => {
    expect(retryBlock(record())).toBeNull();
  });
  it('refuses a record whose contents were removed', () => {
    expect(retryBlock(record({ purged: true, payload: null }))).toMatch(/retention/);
  });
  it('refuses a format nothing reads', () => {
    expect(retryBlock(record({ format: 'gone-v0' }))).toMatch(/gone-v0/);
  });
  it('refuses a record the source has sent again since', () => {
    expect(retryBlock(record({ later: { id: ID, outcome: 'accepted', receivedAt: AT } }))).toMatch(/newest/);
  });
  it('refuses a record intake set aside as older than one already received, in every way of running it', () => {
    const late = record({ outOfOrder: true, sourceModifiedAt: AT });
    expect(retryBlock(late)).toMatch(/earlier than one already received/);
    expect(placementBlock(late)).toMatch(/earlier than one already received/);
    expect(relistBlock(offer({ outOfOrder: true, sourceModifiedAt: AT }))).toMatch(/earlier than one already received/);
  });
});

describe('why a record cannot be applied late', () => {
  const late = (overrides: Partial<RecordView> = {}) => record({ outOfOrder: true, sourceModifiedAt: AT, ...overrides });
  it('allows a readable record set aside as older, while nothing has arrived since', () => {
    expect(lateBlock(late())).toBeNull();
  });
  it('refuses a record that was not set aside as older', () => {
    expect(lateBlock(record())).toMatch(/did not set this record aside/);
  });
  it('refuses one whose contents were removed, one nothing reads, and one the source has replaced', () => {
    expect(lateBlock(late({ purged: true, payload: null }))).toMatch(/retention/);
    expect(lateBlock(late({ format: 'gone-v0' }))).toMatch(/gone-v0/);
    expect(lateBlock(late({ later: { id: ID, outcome: 'updated', receivedAt: AT } }))).toMatch(/newest/);
  });
});

describe('the page of a record set aside as older', () => {
  const late = (overrides: Partial<RecordView> = {}) => record({
    outOfOrder: true, sourceModifiedAt: new Date('2026-11-20T10:00:00Z'),
    sameRef: [{ id: ID, outcome: 'updated', receivedAt: AT, detail: 'Updated.', later: false, sourceModifiedAt: new Date('2026-11-20T11:00:00Z'), outOfOrder: false }],
    ...overrides,
  });

  it('offers to apply it with a reason, or to close it, and nothing else', () => {
    const page = recordPage(ctx, late());
    expect(page).toContain(`<form class="decision" method="post" action="/records/${ID}/apply-late">`);
    expect(page).toContain('<h3>Apply it all the same</h3>');
    expect(page).toContain('name="note"');
    expect(page).toContain('<button type="submit">Apply this record</button>');
    expect(page).toContain('(earlier than a record already received)');
    expect(page).toContain('<th scope="col">Source changed it</th>');
    expect(page).toContain(`action="/records/${ID}/close"`);
    expect(page).toContain('<strong>Not possible:</strong> Its source changed this record earlier than one already received. It can be applied all the same, or closed.');
    expect(page).not.toContain('<button type="submit">Run again</button>');
    expect(page).not.toContain(`/records/${ID}/place"`);
    expect(page).not.toContain(`/records/${ID}/same-unit"`);
  });

  it('says why when it can no longer be applied, and keeps what was typed when refused', () => {
    const replaced = recordPage(ctx, late({ later: { id: ID, outcome: 'updated', receivedAt: AT } }));
    expect(replaced).toContain('<h3>Apply it all the same</h3>');
    expect(replaced).not.toContain('Apply this record</button>');
    const refused = recordPage(ctx, late(), { error: 'A reason is required.', lateNote: `kept ${HOSTILE}` });
    expect(refused).toContain('>kept &lt;script&gt;alert(1)&lt;/script&gt;</textarea>');
    expect(refused).not.toContain(HOSTILE);
  });

  it('does not offer it for any other record, or once decided', () => {
    expect(recordPage(ctx, record())).not.toContain('apply-late');
    const decided = recordPage(ctx, late({
      decision: { id: '1', decision: 'applied_late', rawRecordId: ID, resultRawRecordId: ID, unitId: null, programFitFrom: null, programFitTo: null, note: 'Source by phone.', actor: 'Reviewer', decidedAt: AT } as RecordView['decision'],
    }));
    expect(decided).not.toContain('<form class="decision"');
    expect(decided).toContain('although its source changed it earlier than one already received');
  });
});

describe('merging a unit into another', () => {
  const OTHER = '22222222-2222-4222-8222-222222222222';
  it('offers the units a reviewer kept apart from this one, and a box for any other', () => {
    const page = unitPage(ctx, unit({ keptApartFrom: [{ id: OTHER, addressText: `2 Oak Street ${HOSTILE}`, status: 'available' }] }));
    expect(page).toContain(`action="/units/${ID}/merge"`);
    expect(page).toContain(`name="into" value="${OTHER}"`);
    expect(page).toContain('name="intoId"');
    expect(page).not.toContain(HOSTILE);
  });

  it('offers no merge for a unit that is held, leased or withdrawn, and says where a merged unit went', () => {
    const page = unitPage(ctx, unit({ status: 'withdrawn', mergedInto: OTHER }));
    expect(page).not.toContain('/merge"');
    expect(page).toContain(`This unit was merged into <a href="/units/${OTHER}">another unit</a>`);
  });
});

describe('the page of a unit held back for want of a vouch', () => {
  it('offers the vouch only on such a record, and keeps what the reviewer typed after a refusal', () => {
    expect(recordPage(ctx, record())).not.toContain('/vouch');
    const page = recordPage(ctx, record({ accountWaits: true }), { error: 'x', vouchNote: `</textarea>${HOSTILE}` });
    expect(page).toContain(`action="/records/${ID}/vouch"`);
    expect(page).toContain('Vouch for the account that sent it');
    expect(page).not.toContain(HOSTILE);
  });

  it('offers no vouch once the record is decided', () => {
    const decision = { id: '1', decision: 'vouched' as const, rawRecordId: ID, resultRawRecordId: ID, unitId: null, programFitFrom: null, programFitTo: null, placed: null, separated: null, note: 'Spoke to the owner.', actor: 'R', decidedAt: AT };
    const decided = recordPage(ctx, record({ accountWaits: true, decision }));
    expect(decided).not.toContain('/vouch"');
    expect(decided).toContain('Vouched for the account that sent a');
  });
});

describe('pages', () => {
  it('never lets text from a source, a landlord or a reviewer become markup', () => {
    const pages = [
      queuePage(ctx,
        { total: 1, records: [record({ detail: HOSTILE, sourceName: HOSTILE })] },
        { total: 1, units: [{ id: ID, addressText: HOSTILE, bedrooms: 2, monthlyRentCents: 1, fmrCents: 1, propertyUse: HOSTILE, sourceName: HOSTILE, registeredAt: AT }] },
        { total: 1, units: [{ id: ID, addressText: HOSTILE, bedrooms: 2, saidGoneAt: AT, goneSources: [HOSTILE], stillOffering: 0, lastConfirmedAt: null, asked: false, noContact: false }] }),
      recordPage(ctx, record({ detail: HOSTILE, sourceRef: HOSTILE, format: HOSTILE, payload: { note: `</pre>${HOSTILE}` } }), { error: HOSTILE, note: `</textarea>${HOSTILE}` }),
      unitPage(ctx, unit({
        addressText: HOSTILE, sourceRef: HOSTILE, landlord: { displayName: HOSTILE, email: HOSTILE, phone: null },
        links: [link({ sourceName: HOSTILE, sourceRef: HOSTILE })],
        origins: { addressText: { sourceName: HOSTILE, sourceRef: HOSTILE, rawRecordId: ID, at: AT }, bedrooms: { sourceName: HOSTILE, sourceRef: HOSTILE, rawRecordId: null, at: AT } },
      }), { error: HOSTILE, note: HOSTILE }),
      decisionsPage(ctx, [{ id: '1', decision: 'closed', rawRecordId: ID, resultRawRecordId: null, unitId: null, programFitFrom: null, programFitTo: null, placed: null, separated: null, note: HOSTILE, actor: HOSTILE, decidedAt: AT }]),
      placementPage(ctx, record({ payload: ADDRESS_ONLY }), check({ note: HOSTILE, geocoderRefusal: HOSTILE, addressText: HOSTILE }), { lat: '40.7756', lon: '-111.8881', note: `">${HOSTILE}` }),
    ];
    for (const page of pages) {
      expect(page).not.toContain('<script');
      expect(page).not.toContain('</pre><');
      expect(page).toContain('&lt;script&gt;');
    }
  });

  it('says who is signed in and offers a way out that carries the form token', () => {
    const page = queuePage(ctx, { total: 0, records: [] }, { total: 0, units: [] }, { total: 0, units: [] });
    expect(page).toMatch(/<b>Reviewer &lt;script&gt;[^<]*<\/b>.*recorded under your name/s);
    expect(page).toMatch(/<form class="signout" method="post" action="\/sign-out">[\s\S]*name="csrf" value="token-abc"[\s\S]*Sign out<\/button>/);
  });

  it('shows someone who is not signed in nothing about the disaster', () => {
    const pages = [signInPage(), signInPage('idle'), noAccessPage({ issuer: `https://idp.example/${HOSTILE}`, subject: HOSTILE }), publicMessagePage(HOSTILE, HOSTILE)];
    for (const page of pages) {
      expect(page).not.toContain('DR-0000');
      expect(page).not.toContain('<script');
      expect(page).not.toContain('<form');
    }
    // A link, not a form: the policy that keeps forms on this screen would stop a form from reaching the provider.
    expect(pages[0]).toContain('<a class="action" href="/sign-in/start">Sign in</a>');
    expect(pages[1]).toContain('had not been used for a while');
    expect(pages[2]).toContain('&lt;script&gt;');
  });

  it('shows full counts and says when the list is cut short', () => {
    const page = queuePage(ctx, { total: 950, records: [record()] }, { total: 0, units: [] }, { total: 0, units: [] });
    expect(page).toContain('Records intake rejected (950)');
    expect(page).toContain('of 950');
    expect(page).toContain('No units are waiting');
    expect(page).toContain('No units are paused.');
  });

  it('lists paused units with who said gone and whether the landlord has been asked', () => {
    const paused = (overrides: object) => ({ id: ID, addressText: '1 Oak Street', bedrooms: 2, saidGoneAt: AT, goneSources: ['synthetic-feed'], stillOffering: 1, lastConfirmedAt: null, asked: false, noContact: false, ...overrides });
    const page = queuePage(ctx, { total: 0, records: [] }, { total: 0, units: [] }, { total: 3, units: [paused({}), paused({ asked: true, lastConfirmedAt: AT }), paused({ noContact: true, goneSources: [] })] });
    expect(page).toContain('Units paused because a source said they are gone (3)');
    expect(page).toContain(`<a href="/units/${ID}">1 Oak Street</a>`);
    expect(page).toContain('<td>synthetic-feed</td>');
    expect(page).toContain('Not asked yet');
    expect(page).toContain('Asked, no answer yet');
    expect(page).toContain('No contact on file: only a reviewer can restore it');
    expect(page).toContain('A source that now offers it again');
  });

  it('offers to restore only a paused unit, with the token and a labelled reason, and keeps what was typed', () => {
    const page = unitPage(ctx, unit({ status: 'paused', unansweredGoneAt: AT }), { error: 'A reason is required.', restoreNote: `Kept ${HOSTILE}` });
    expect(page).toMatch(/<form class="decision" method="post" action="\/units\/[0-9a-f-]+\/restore">[\s\S]*name="csrf" value="token-abc"[\s\S]*<label for="restore-note">[\s\S]*Restore unit<\/button>/);
    expect(page).toContain('Kept &lt;script&gt;');
    expect(page).toContain('Said gone, not yet answered');
    expect(page).toContain('Restoring is not the landlord confirming the unit is vacant');
    // Program fit is set only while a unit is available.
    expect(page).not.toContain('/program-fit"');
    for (const status of ['available', 'held', 'leased', 'withdrawn'] as const) {
      expect(unitPage(ctx, unit({ status }))).not.toContain('/restore"');
    }
  });

  it('offers to take a record off a unit only for a record the unit was not registered from, and keeps what was typed', () => {
    const joined = link({ sourceName: 'mls-feed', sourceClass: 'mls', sourceRef: `M-1 ${HOSTILE}`, registered: false });
    const page = unitPage(ctx, unit({ links: [link(), joined] }), { error: 'A reason is required.', separateNote: `Kept ${HOSTILE}` });
    expect(page).toMatch(/<form class="decision" method="post" action="\/units\/[0-9a-f-]+\/separate">[\s\S]*name="csrf" value="token-abc"[\s\S]*<legend>The record that is a different unit<\/legend>[\s\S]*<label for="separate-note">[\s\S]*Take record off unit<\/button>/);
    // The one record that can be taken off is chosen already, and its identifier is escaped.
    expect(page).toContain(`name="link" value="${SOURCE}:M-1 &lt;script&gt;`);
    expect(page.match(/name="link"/g)).toHaveLength(1);
    expect(page).toMatch(/name="link" value="[^"]*" required checked/);
    expect(page).toContain('Kept &lt;script&gt;');
    expect(page).toContain('The record the unit was registered from cannot be taken off');
    // With two, neither is chosen until the reviewer chooses, and a refusal keeps the choice.
    const other = link({ sourceName: 'mls-feed', sourceClass: 'mls', sourceRef: 'M-2', registered: false });
    const two = unitPage(ctx, unit({ links: [link(), joined, other] }));
    expect(two.match(/name="link"/g)).toHaveLength(2);
    expect(two).not.toMatch(/name="link" value="[^"]*" required checked/);
    expect(unitPage(ctx, unit({ links: [link(), joined, other] }), { separateLink: linkValue(other) })).toContain(`value="${SOURCE}:M-2" required checked`);
    // A unit with only the record it was registered from has nothing to take off.
    expect(unitPage(ctx, unit({ links: [link()] }))).not.toContain('/separate"');
    expect(unitPage(ctx, unit())).not.toContain('/separate"');
  });

  it('describes a separation, with and without a result', () => {
    const base = { id: '1', decision: 'separated' as const, rawRecordId: null, unitId: ID, programFitFrom: null, programFitTo: null, placed: null, separated: { sourceName: 'mls-feed', sourceRef: HOSTILE }, note: 'Parcel record.', actor: 'r', decidedAt: AT };
    const ran = decisionsPage(ctx, [{ ...base, resultRawRecordId: OTHER }]);
    expect(ran).toContain(`Took the record mls-feed (&lt;script&gt;`);
    expect(ran).toContain(`off a <a href="/units/${ID}">unit</a> it had been joined to, and ran it through intake as a unit of its own (<a href="/records/${OTHER}">result</a>)`);
    const notRan = decisionsPage(ctx, [{ ...base, resultRawRecordId: null }]);
    expect(notRan).toContain('It was not run through intake');
    expect(notRan).not.toContain('/records/');
  });

  it('says what an unanswered "gone" means for a held unit, and describes a restored decision', () => {
    const held = unitPage(ctx, unit({ status: 'held', unansweredGoneAt: AT }));
    expect(held).toContain('If it comes back on offer it will be paused');
    expect(unitPage(ctx, unit())).not.toContain('Said gone, not yet answered');
    const page = decisionsPage(ctx, [{ id: '1', decision: 'restored', rawRecordId: null, resultRawRecordId: null, unitId: ID, programFitFrom: null, programFitTo: null, placed: null, separated: null, note: 'Landlord by phone.', actor: 'r', decidedAt: AT }]);
    expect(page).toContain(`Put a paused <a href="/units/${ID}">unit</a> back on offer`);
  });

  it('offers both decisions on an open rejected record, each with the token', () => {
    const page = recordPage(ctx, record());
    expect(page).toContain(`action="/records/${ID}/retry"`);
    expect(page).toContain(`action="/records/${ID}/close"`);
    // One for each decision form and one for the sign-out form every page carries.
    expect(page.match(/name="csrf" value="token-abc"/g)).toHaveLength(3);
    expect(page).toContain('Run again</button>');
  });

  it('offers a map location form only for a record with an address and no location, and only with street data', () => {
    const can: PageContext = { ...ctx, canPlace: true };
    const page = recordPage(can, record({ payload: ADDRESS_ONLY }));
    expect(page).toContain(`action="/records/${ID}/place"`);
    expect(page).toContain('name="lat"');
    expect(page).toContain('name="lon"');
    expect(page).toContain('Check this location</button>');
    expect(page.match(/name="csrf" value="token-abc"/g)).toHaveLength(4);
    // No script and no link to another site: the page stays inside its content policy.
    expect(page).not.toMatch(/https?:\/\//);

    expect(recordPage(can, record())).not.toContain('/place"');
    expect(recordPage(can, record({ payload: { ...ADDRESS_ONLY, location: { lat: 40.7756, lon: -111.8881 } } }))).not.toContain('/place"');
    const without = recordPage(ctx, record({ payload: ADDRESS_ONLY }));
    expect(without).toContain('started without street data');
    expect(without).not.toContain('name="lat"');
  });

  it('keeps the coordinates and the source the reviewer typed when a location is refused', () => {
    const page = recordPage({ ...ctx, canPlace: true }, record({ payload: ADDRESS_ONLY }), { error: 'That point is in NV.', place: { lat: '36.1000', lon: '-115.1700', note: 'Parcel map' } });
    expect(page).toContain('role="alert"');
    expect(page).toContain('name="lat" required inputmode="decimal" autocomplete="off" value="36.1000"');
    expect(page).toContain('value="-115.1700"');
    expect(page).toContain('>Parcel map</textarea>');
    // The other form's reason box stays empty.
    expect(page).toMatch(/id="close-note"[^>]*><\/textarea>/);
  });

  it('shows what is at the point and asks for confirmation before anything changes', () => {
    const page = placementPage(ctx, record({ payload: ADDRESS_ONLY }), check(), { lat: '40.7756', lon: '-111.8881', note: 'County parcel map.' });
    expect(page).toContain('Nothing has changed yet');
    expect(page).toContain('Salt Lake County');
    expect(page).toContain('N State St (12 m)');
    expect(page).toContain('N State St is 12 meters from the point');
    expect(page).toContain('Inside the declared area.');
    expect(page).toContain('No match was found.');
    expect(page).toContain('name="confirm" value="yes"');
    expect(page).toContain('name="lat" value="40.7756"');
    expect(page).toContain('name="note" value="County parcel map."');
    expect(page).toContain('Use this location</button>');
  });

  it('says plainly when the point is not near the street the address names', () => {
    const far = placementPage(ctx, record({ payload: ADDRESS_ONLY }), check({
      facts: { ...check().facts, streetsNearby: [], typedStreet: null }, zone: 'outside',
    }), { lat: '40.7756', lon: '-111.8881', note: 'x' });
    expect(far).toContain('not near any named road');
    expect(far).toContain('no road with that name is within 1000 meters');
    expect(far).toContain('what a wrong point looks like');
    expect(far).toContain('will not be matched in this disaster');
    const unloaded = placementPage(ctx, record({ payload: ADDRESS_ONLY }), check({
      facts: { ...check().facts, streetDataLoaded: false, streetsNearby: [], typedStreet: null },
    }), { lat: '40.7756', lon: '-111.8881', note: 'x' });
    expect(unloaded.match(/street data for this state is not loaded/g)).toHaveLength(2);
  });

  it('describes a placed decision and a unit a reviewer placed', () => {
    const page = decisionsPage(ctx, [{
      id: '1', decision: 'placed', rawRecordId: ID, resultRawRecordId: ID, unitId: null, programFitFrom: null, programFitTo: null,
      placed: { lat: 40.7756, lon: -111.8881 }, separated: null, note: 'County parcel map.', actor: 'A', decidedAt: AT,
    }]);
    expect(page).toContain('Gave the map location 40.7756, -111.8881');
    expect(unitPage(ctx, unit({ locationSource: 'reviewer_placed' }))).toContain('(given by a reviewer)');
    expect(unitPage(ctx, unit({ locationSource: 'geocoded' }))).toContain('(worked out from the address)');
  });

  it('says what checking a location the source sent found', () => {
    const supplied = (locationCheck: UnitView['locationCheck']) => unitPage(ctx, unit({ locationSource: 'source_supplied', locationCheck }));
    expect(supplied(null)).toContain('(supplied by the source; not checked against the address)');
    expect(supplied({ result: 'agrees', basis: 'address', metersFromAddress: 41, street: null }))
      .toContain('(supplied by the source; 41 m from where the street data places the address)');
    expect(supplied({ result: 'agrees', basis: 'street', metersFromAddress: null, street: { name: 'N State St', meters: 12 } }))
      .toContain('(supplied by the source; the street data could not place the address, and N State St is 12 m from the point)');
    expect(supplied({ result: 'unconfirmed', basis: 'state', metersFromAddress: null, street: null }))
      .toContain('(supplied by the source; unconfirmed: it is in the state the address names, and the street data could confirm nothing more)');
  });

  it('offers to place a record whose own location is in doubt, and shows both points before confirming', () => {
    const sent = { lat: 40.7, lon: -111.8881 };
    const located = { ...ADDRESS_ONLY, location: sent };
    const placedAddress = { lat: 40.7756, lon: -111.8881 };
    const doubt = judgeLocation(sent, { state: 'UT' }, {
      ok: true, location: placedAddress, rating: 0, matchedAddress: '350 N State St, Salt Lake City, UT 84103', data: 'TIGER/Line 2025',
      policy: DEFAULT_GEOCODE_POLICY, directionLeftOff: false,
    }, null);
    expect(doubt.result).toBe('doubt');
    const rejected = record({ payload: located, detail: `${doubt.detail} Nothing was registered. Needs review.` });

    expect(recordPage({ ...ctx, canPlace: true }, record({ payload: located }))).not.toContain('/place"');
    const form = recordPage({ ...ctx, canPlace: true }, rejected);
    expect(form).toContain(`action="/records/${ID}/place"`);
    expect(form).toContain('does not agree with its address');

    const page = placementPage(ctx, rejected, check({ geocoderRefusal: null, supplied: { location: sent, check: doubt } }), { lat: '40.7756', lon: '-111.8881', note: 'County parcel map.' });
    expect(page).toMatch(/<dt>Location sent with the record<\/dt><dd>40\.7, -111\.8881 \(8406 m from the location you gave\)<\/dd>/);
    expect(page).toContain(`<dt>Why that location is in doubt</dt><dd>${LOCATION_IN_DOUBT} it is 8406 m from where the street data places the address`);
    expect(page).toContain('<dt>Where the street data places the address</dt><dd>40.7756, -111.8881 (0 m from the location you gave)</dd>');
    expect(page).not.toContain('Why the address was not placed automatically');

    const unplaced = placementPage(ctx, rejected, check({
      geocoderRefusal: 'No match was found.',
      supplied: { location: sent, check: { ...doubt, basis: 'state', addressLocation: null, metersFromAddress: null, detail: `${LOCATION_IN_DOUBT} it is in NV, and the address is in UT.` } },
    }), { lat: '40.7756', lon: '-111.8881', note: 'County parcel map.' });
    expect(unplaced).toContain('<dt>Where the street data places the address</dt><dd>Nowhere: No match was found.</dd>');
  });

  it('offers to relist only on a record that offers a withdrawn unit, and says why the unit is withdrawn', () => {
    expect(recordPage(ctx, record())).not.toContain('/relist"');
    expect(recordPage(ctx, offer({ unit: withdrawnUnit({ status: 'held' }) }))).not.toContain('/relist"');
    const page = recordPage(ctx, offer());
    expect(page).toContain(`action="/records/${ID}/relist"`);
    expect(page).toContain('landlord reported the unit is no longer vacant (landlord, 2026-11-20 09:00 UTC)');
    expect(page).toContain('It is the record the unit was registered from. Its source is taken as offering the unit again. The unit is then worked out again from every source that still offers it');
    expect(page).not.toContain('before the unit was withdrawn');
    expect(page).toContain('Relisting is not the landlord confirming the unit is vacant.');
    expect(page.match(/name="csrf" value="token-abc"/g)).toHaveLength(5);
  });

  it('warns when the record is older than the withdrawal, and says what a record from another source does', () => {
    const page = recordPage(ctx, offer({ receivedAt: new Date('2026-11-19T12:00:00Z'), unit: withdrawnUnit({ suppliedByThisRecord: false }) }));
    expect(page).toContain('That is before the unit was withdrawn, so the record by itself does not show the unit is back.');
    expect(page).toContain('If it is not yet joined to the unit, relisting joins it: you are saying this record is that unit, so a difference between them does not stop it, and any difference is kept with the link. The unit is then worked out again from every source that still offers it');
    expect(page).toContain('A source that has said the unit is gone is left out. The unit is withdrawn now with 2 bedroom(s) at $1,100.00 a month.');
    expect(recordPage(ctx, offer({ unit: withdrawnUnit({ lastStatusChange: null }) }))).toContain('Not recorded: the unit was withdrawn when it was registered.');
  });

  it('keeps the reason typed for relisting apart from the reason for closing, and escapes both', () => {
    const page = recordPage(ctx, offer({ unit: withdrawnUnit({ lastStatusChange: { from: 'available', to: 'withdrawn', reason: HOSTILE, actor: HOSTILE, at: WITHDRAWN_AT } }) }), { error: 'A reason is required.', relistNote: `Kept ${HOSTILE}` });
    expect(page).not.toContain(HOSTILE);
    expect(page).toMatch(/id="relist-note"[^>]*>Kept &lt;script&gt;/);
    expect(page).toMatch(/id="close-note"[^>]*><\/textarea>/);
  });

  it('shows every source that carries a unit, what each says, and which one each value was taken from', () => {
    const feedRecord = '22222222-2222-4222-8222-222222222222';
    const page = unitPage(ctx, unit({
      links: [
        link(),
        link({
          sourceName: 'synthetic-feed', sourceClass: 'mls', sourceRef: 'F-1', registered: false, offered: false, lastSaidGoneAt: WITHDRAWN_AT,
          stated: { bedrooms: 2, monthlyRentCents: 142_500, bathrooms: 1.5, livingAreaSqft: 900 }, statedRecordId: feedRecord, rentApart: true,
        }),
        link({ sourceName: 'old-feed', sourceClass: 'rental_data_api', sourceRef: 'OLD-1', registered: false, stated: null, statedAt: null, statedRecordId: null }),
      ],
      origins: {
        monthlyRentCents: { sourceName: 'landlord-entry', sourceRef: 'a1', rawRecordId: ID, at: AT },
        bedrooms: { sourceName: 'synthetic-feed', sourceRef: 'F-1', rawRecordId: null, at: AT },
      },
    }));
    expect(page).toContain('<td>landlord-entry (a1), registered the unit</td><td>Owner or manager entry</td><td>Offers the unit</td><td>2</td><td>$1,100.00</td><td>Not stated</td><td>Not stated</td>');
    expect(page).toContain('<td>synthetic-feed (F-1)</td><td>MLS feed</td><td>Says it is gone</td><td>2</td><td>$1,425.00 (differs)</td><td>1.5</td><td>900 sq ft</td>');
    expect(page).toContain(`<a href="/records/${feedRecord}">record received 2026-11-21 12:00 UTC</a>`);
    expect(page).toContain('<td>2026-11-20 09:00 UTC</td></tr>');
    expect(page).toContain('<td>old-feed (OLD-1)</td><td>Rental-data API</td><td>Offers the unit</td><td colspan="4">Not kept');
    expect(page).toContain(`$1,100.00 <span class="hint">from landlord-entry (a1), <a href="/records/${ID}">record received 2026-11-21 12:00 UTC</a></span>`);
    expect(page).toContain('<dd>2 <span class="hint">from synthetic-feed (F-1), 2026-11-21 12:00 UTC</span></dd>');
    // The only source whose rent differs has said the unit is gone, so there is no disagreement among those offering it.
    expect(page).not.toContain('The sources do not agree on the rent.');
  });

  it('says so when sources that offer the unit disagree on the rent, and nothing when there is nothing to say', () => {
    const page = unitPage(ctx, unit({ links: [link(), link({ sourceName: 'synthetic-feed', sourceClass: 'mls', sourceRef: 'F-1', registered: false, rentApart: true })] }));
    expect(page).toContain('<strong>The sources do not agree on the rent.</strong> A rent marked "differs" is more than 10% from the unit\'s rent of $1,100.00.');
    const bare = unitPage(ctx, unit());
    expect(bare).toContain('<h2 id="unit-sources">Sources that carry this unit</h2>');
    expect(bare).toContain('<p class="empty">None recorded.</p>');
    expect(bare).not.toContain('<span class="hint">from');
  });

  it('describes a relisted decision and shows a unit how its status changed', () => {
    const page = decisionsPage(ctx, [{
      id: '1', decision: 'relisted', rawRecordId: ID, resultRawRecordId: ID, unitId: ID, programFitFrom: null, programFitTo: null,
      placed: null, separated: null, note: 'Landlord by phone.', actor: 'A', decidedAt: AT,
    }]);
    expect(page).toContain(`Put a withdrawn <a href="/units/${ID}">unit</a> back on offer`);
    expect(unitPage(ctx, unit())).toContain('The status has not changed since the unit was registered.');
    const withdrawn = unitPage(ctx, unit({
      status: 'withdrawn',
      statusChanges: [{ from: 'available', to: 'withdrawn', reason: `gone ${HOSTILE}`, actor: 'landlord', at: WITHDRAWN_AT }],
    }));
    expect(withdrawn).toContain('<td>available to withdrawn</td><td>gone &lt;script&gt;');
    expect(withdrawn).toContain('It can be put back on offer from a rejected record that offers it again');
  });

  it('explains instead of offering a run that would be refused', () => {
    const page = recordPage(ctx, record({ purged: true, payload: null }));
    expect(page).toContain('Not possible:');
    expect(page).not.toContain('Run again</button>');
    expect(page).toContain('Close record</button>');
  });

  it('offers no decision on a record already decided or never rejected', () => {
    const decided = recordPage(ctx, record({
      decision: { id: '1', decision: 'closed', rawRecordId: ID, resultRawRecordId: null, unitId: null, programFitFrom: null, programFitTo: null, placed: null, separated: null, note: 'Test listing.', actor: 'A', decidedAt: AT },
    }));
    expect(decided).not.toContain('<form class="decision"');
    expect(decided).toContain('Test listing.');
    expect(recordPage(ctx, record({ outcome: 'accepted' }))).not.toContain('<form class="decision"');
  });

  it('offers both program fits for an undetermined unit and only the other one afterwards', () => {
    const fresh = unitPage(ctx, unit());
    expect(fresh).toContain('value="direct_lease"');
    expect(fresh).toContain('value="rental_assistance_referral"');
    const set = unitPage(ctx, unit({ programFit: 'direct_lease', programFitReviewed: true }));
    expect(set).not.toContain('value="direct_lease"');
    expect(set).toContain('value="rental_assistance_referral" required checked');
    expect(set).toContain('(set in review)');
  });

  it('offers no program fit decision for a unit that is not available', () => {
    const page = unitPage(ctx, unit({ status: 'held' }));
    expect(page).not.toContain('<form class="decision"');
    expect(page).toContain('the unit is held');
  });

  it('keeps what the reviewer typed when a decision is refused', () => {
    const page = unitPage(ctx, unit(), { error: 'A reason is required.', note: 'half a thought', fit: 'direct_lease' });
    expect(page).toContain('role="alert"');
    expect(page).toContain('>half a thought</textarea>');
    expect(page).toContain('value="direct_lease" required checked');
  });

  it('shows no comparison on a record that could be no held unit', () => {
    const page = recordPage(ctx, record());
    expect(page).not.toContain('id="candidates"');
    expect(page).not.toContain('/same-unit"');
    expect(page).not.toContain('/different-unit"');
  });

  it('shows each unit the record may be, fact by fact, and marks what differs', () => {
    const page = recordPage(ctx, record({ candidates: [
      candidate({ held: { bedrooms: 3, bathrooms: null, monthlyRentCents: 150_000 }, meters: 400, changes: ['monthly rent from $1,500.00 to $1,000.00'] }),
    ] }));
    expect(page).toContain('<h3 id="candidates">Units this record may be</h3>');
    expect(page).toContain('it may be the unit below, which is already registered');
    expect(page).toContain(`<th scope="row"><a href="/units/${OTHER}">500 Elm Ave Apt 2</a> (22222222, available)</th>`);
    expect(page).toContain('<td>One of its sources gives exactly this address.</td>');
    expect(page).toContain('<td>400 m apart (differs)</td>');
    expect(page).toContain('<td>Unit: 3. Record: 2. (differs)</td>');
    expect(page).toContain('<td>Unit: not stated. Record: 1. Not compared.</td>');
    expect(page).toContain('<td>Unit: 900 sq ft. Record: 900 sq ft.</td>');
    expect(page).toContain('<td>Unit: $1,500.00. Record: $1,000.00. More than 10% apart.</td>');
    expect(page).toContain('<td>The unit changes: monthly rent from $1,500.00 to $1,000.00.</td>');
  });

  it('says when the record\'s own source still shows the unit on offer under another identifier', () => {
    const page = recordPage(ctx, record({ candidates: [candidate({ sameSourceOnOffer: true })] }));
    expect(page).toContain('<td>One of its sources gives exactly this address. This source still shows the unit on offer under another identifier, so the record may be a second unit at the address.</td>');
    expect(recordPage(ctx, record({ candidates: [candidate()] }))).not.toContain('still shows the unit on offer');
  });

  it('says how a building-level unit came to be shown, a record with no location, and a join that changes nothing', () => {
    const page = recordPage(ctx, record({ candidates: [candidate({ level: 'building', sameSource: true, meters: null })] }));
    expect(page).toContain('<td>Same street address and ZIP Code. Only one of the two gives a unit number. It was registered from this same source under another identifier.</td>');
    const claimed = recordPage(ctx, record({ candidates: [candidate({ level: 'direction', sameSource: true, otherAccount: true, meters: null })] }));
    expect(claimed).toContain('the two differ only in their directions (N, S, E or W), one giving a direction the other does not, or opposite ones. It was entered on this same source by a different account: someone else also says they own or manage this home.</td>');
    expect(page).toContain('<td>Not compared: the record has no map location of its own</td>');
    expect(page).toContain('<td>Unit: $1,000.00. Record: $1,000.00.</td>');
    expect(page).toContain('<td>Nothing about the unit changes. The record becomes one more source for it.</td>');
  });

  it('offers both answers, each with the token, a labelled reason and what it cannot undo', () => {
    const page = recordPage(ctx, record({ candidates: [candidate()] }));
    expect(page).toContain(`<form class="decision" method="post" action="/records/${ID}/same-unit">`);
    expect(page).toContain(`<input type="radio" name="unit" value="${OTHER}" required checked> 500 Elm Ave Apt 2 (22222222)</label>`);
    expect(page).toContain('<label for="same-note">What shows it is the same unit</label>');
    expect(page).toContain('a wrong answer mixes the facts of two units');
    expect(page).toContain(`<form class="decision" method="post" action="/records/${ID}/different-unit">`);
    expect(page).toContain(`<input type="hidden" name="units" value="${OTHER}">`);
    expect(page).toContain('<label for="different-note">What shows it is a different unit</label>');
    expect(page).toContain('The unit above is remembered as not being this record\'s unit, and intake will not offer it for this record again.');
    expect(page).toContain('a wrong answer holds one unit twice');
    expect(page).toContain('>Record is a different unit</button>');
    expect(page.match(/name="csrf" value="token-abc"/g)).toHaveLength(5);
  });

  it('makes the reviewer choose among several units, and names every one in the other answer', () => {
    const third = '33333333-3333-4333-8333-333333333333';
    const page = recordPage(ctx, record({ candidates: [candidate(), candidate({ unitId: third, addressText: '500 Elm Ave' })] }));
    expect(page).toContain('one of the units below, which are already registered');
    expect(page).toContain(`name="unit" value="${OTHER}" required> `);
    expect(page).toContain(`name="unit" value="${third}" required> `);
    expect(page).not.toContain('required checked');
    expect(page.match(/<input type="hidden" name="units"/g)).toHaveLength(2);
    expect(page).toContain('All 2 units above are remembered as not being this record\'s unit, and intake will not offer them for this record again.');
    expect(page).toContain('>Record is none of these units</button>');
  });

  it('offers no join to a unit that cannot take the record, and says why', () => {
    const held = candidate({ status: 'held', joinBlocked: 'The unit is held and the record changes it.' });
    const withdrawn = candidate({ unitId: '33333333-3333-4333-8333-333333333333', status: 'withdrawn', joinBlocked: 'The unit is withdrawn.' });
    const page = recordPage(ctx, record({ candidates: [held, withdrawn] }));
    expect(page).toContain('<td><strong>Cannot be joined:</strong> The unit is held and the record changes it.</td>');
    expect(page).toContain('<td>The unit is withdrawn. If this record shows it is on offer again, use &quot;Put the unit back on offer&quot; where it is offered below.</td>');
    expect(page).toContain('<strong>Not possible:</strong> none of these units can take the record as things stand.');
    expect(page).not.toContain('name="unit"');
    expect(page).not.toContain('id="same-note"');
    expect(page).toContain(`action="/records/${ID}/different-unit"`);
    const mixed = recordPage(ctx, record({ candidates: [held, candidate({ unitId: '44444444-4444-4444-8444-444444444444' })] }));
    expect(mixed.match(/<input type="radio" name="unit"/g)).toHaveLength(1);
  });

  it('keeps the unit chosen and each reason typed when an answer is refused, and escapes them', () => {
    const third = '33333333-3333-4333-8333-333333333333';
    const candidates = [candidate({ addressText: `Elm ${HOSTILE}`, changes: [`rent ${HOSTILE}`] }), candidate({ unitId: third })];
    const page = recordPage(ctx, record({ candidates }), { error: 'A reason is required.', sameUnit: third, sameNote: `same ${HOSTILE}`, differentNote: 'different text' });
    expect(page).toContain('role="alert"');
    expect(page).toContain(`name="unit" value="${third}" required checked>`);
    expect(page).toContain('>same &lt;script&gt;alert(1)&lt;/script&gt;</textarea>');
    expect(page).toContain('>different text</textarea>');
    expect(page).not.toContain(HOSTILE);
  });

  it('describes both answers among the decisions, and says each was done', () => {
    const decision = { id: '1', rawRecordId: ID, resultRawRecordId: ID, programFitFrom: null, programFitTo: null, placed: null, separated: null, note: 'Parcel record.', actor: 'A', decidedAt: AT };
    const page = decisionsPage(ctx, [{ ...decision, decision: 'same_unit', unitId: OTHER }, { ...decision, id: '2', decision: 'different_unit', unitId: null }]);
    expect(page).toContain(`is the same unit as a <a href="/units/${OTHER}">unit already held</a>, and joined it to that unit`);
    expect(page).toContain('is a different unit from every held unit it could be taken for, and ran it through intake');
    expect(recordPage(ctx, record({ outcome: 'duplicate' }), { done: 'same' })).toContain('The record was joined to the unit you chose. This is the result.');
    expect(recordPage(ctx, record({ outcome: 'accepted' }), { done: 'different' })).toContain('role="status"');
  });
});
