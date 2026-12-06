import { describe, expect, it } from 'vitest';
import { landlordEntryAdapter } from '../../../src/intake/adapters/landlord-entry.js';
import { ATTESTATION, EMPTY_FORM, MAX_PHOTOS, readOwnerForm, submissionFrom, valuesFromSubmission, type OwnerFormValues } from '../../../src/owner/form.js';
import { setNames } from '../../../src/ui/photos.js';

const FILLED: OwnerFormValues = {
  ...EMPTY_FORM,
  line1: ' 12 Synthetic Lane ', unit: 'Apt 4', city: 'Exampleville', state: 'tn', zip: '38000', use: 'vacation_rental',
  bedrooms: '2', bathrooms: '1.5', rent: '$1,850.50', contactName: 'Synthetic Owner', email: 'Owner@Example.invalid', channel: 'email',
  access: { ramp: 'yes', grab_bars: 'no' }, pets: ['dog'], attest: true, vacantNow: true,
};

describe('reading what the browser sent', () => {
  it('takes only yes or no for an accessibility answer, and leaves anything else unknown', () => {
    const values = readOwnerForm(new URLSearchParams('access_ramp=yes&access_grab_bars=no&access_roll_in_shower=maybe&access_nonsense=yes'));
    expect(values.access).toEqual({ ramp: 'yes', grab_bars: 'no' });
  });

  it('cuts every text field to 200 characters', () => {
    expect(readOwnerForm(new URLSearchParams({ line1: 'x'.repeat(5000) })).line1).toHaveLength(200);
  });
});

describe('making a record from the form', () => {
  it('makes a landlord-entry record that intake\'s adapter reads, carrying the statement', () => {
    const made = submissionFrom(FILLED, 'sub-1');
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.payload).toMatchObject({
      submissionId: 'sub-1',
      address: { line1: '12 Synthetic Lane', unit: 'Apt 4', city: 'Exampleville', state: 'TN', postalCode: '38000' },
      monthlyRentDollars: 1850.5, bathrooms: 1.5, accessibilityAnswers: { ramp: true, grab_bars: false },
      contact: { email: 'owner@example.invalid', phone: null, preferredChannel: 'email' },
      attestation: { version: ATTESTATION.version, text: ATTESTATION.text },
      utilitiesIncluded: null,
    });
    const parsed = landlordEntryAdapter.parse(made.payload);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.kind === 'listing') {
      expect(parsed.listing.accessibility).toEqual({ ramp: { present: true, evidence: 'landlord_attested' }, grab_bars: { present: false, evidence: 'landlord_attested' } });
      expect(parsed.listing.extra).toEqual({ attestation: { version: ATTESTATION.version, text: ATTESTATION.text } });
    }
  });

  it('refuses without the statement', () => {
    const made = submissionFrom({ ...FILLED, attest: false }, 'sub-1');
    expect(made.ok).toBe(false);
    if (!made.ok) expect(made.errors.attest).toMatch(/Tick the box/);
  });

  it('says "none" only when the owner says so, and refuses "none" with named utilities', () => {
    const none = submissionFrom({ ...FILLED, utilitiesNone: true }, 's');
    expect(none.ok && none.payload['utilitiesIncluded']).toEqual([]);
    const both = submissionFrom({ ...FILLED, utilitiesNone: true, utilities: ['water'] }, 's');
    expect(both.ok).toBe(false);
    const some = submissionFrom({ ...FILLED, utilities: ['water', 'gas', 'water'] }, 's');
    expect(some.ok && some.payload['utilitiesIncluded']).toEqual(['gas', 'water']);
  });

  it('needs the contact the owner chose to be asked by', () => {
    const made = submissionFrom({ ...FILLED, channel: 'text', email: '' }, 's');
    expect(made.ok).toBe(false);
    if (!made.ok) expect(made.errors.phone).toMatch(/text messages/);
    const withPhone = submissionFrom({ ...FILLED, channel: 'text', phone: '(801) 555-0100' }, 's');
    expect(withPhone.ok && (withPhone.payload['contact'] as { phone: string }).phone).toBe('18015550100');
  });

  it('gives a plain reason for each field it cannot read', () => {
    const made = submissionFrom({ ...EMPTY_FORM, bedrooms: '2.5', bathrooms: '1.25', rent: '0', yearBuilt: '99', state: 'XX', zip: 'abc' }, 's');
    expect(made.ok).toBe(false);
    if (made.ok) return;
    expect(Object.keys(made.errors).sort()).toEqual(['attest', 'bathrooms', 'bedrooms', 'channel', 'city', 'contactName', 'line1', 'rent', 'state', 'use', 'yearBuilt', 'zip']);
    expect(made.errors.bedrooms).toBe('Enter the number of bedrooms, from 0 for a studio to 20.');
  });

  it('takes a studio', () => {
    const made = submissionFrom({ ...FILLED, bedrooms: '0' }, 's');
    expect(made.ok && made.payload['bedrooms']).toBe(0);
  });
});

describe('filling the form from a record sent before', () => {
  it('gives back what was entered, and never ticks the statement or "empty now"', () => {
    const made = submissionFrom(FILLED, 'sub-1');
    if (!made.ok) throw new Error('fixture refused');
    const back = valuesFromSubmission(made.payload)!;
    expect(back).toMatchObject({ line1: '12 Synthetic Lane', unit: 'Apt 4', state: 'TN', rent: '1850.5', bathrooms: '1.5', access: { ramp: 'yes', grab_bars: 'no' }, pets: ['dog'] });
    expect(back.attest).toBe(false);
    expect(back.vacantNow).toBe(false);
    // And the same form, ticked again, makes the same record.
    const again = submissionFrom({ ...back, attest: true, vacantNow: true }, 'sub-1');
    expect(again.ok && again.payload).toEqual(made.payload);
  });

  it('gives nothing for a record this form could not have made', () => {
    expect(valuesFromSubmission({ submissionId: 'x', withdraw: true })).toBeNull();
    expect(valuesFromSubmission(null)).toBeNull();
  });
});

describe('the photographs an owner chooses', () => {
  const gallery = setNames('gallery');

  it('keeps the chosen gallery photographs with the record, in order, and gives them back for a change', () => {
    const chosen = [gallery[2]!, gallery[0]!];
    const values = readOwnerForm(new URLSearchParams([['photos', chosen[0]!], ['photos', chosen[1]!], ['photos', chosen[0]!]]));
    expect(values.photos).toEqual(chosen);
    const made = submissionFrom({ ...FILLED, photos: values.photos }, 'sub-photos');
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.payload['photos']).toEqual(chosen);
    expect(valuesFromSubmission(made.payload)?.photos).toEqual(chosen);
  });

  it('sends no photographs field when none are chosen', () => {
    const made = submissionFrom(FILLED, 'sub-none');
    expect(made.ok && 'photos' in made.payload).toBe(false);
  });

  it('refuses a name that is not a photograph shown, and more than six', () => {
    const strange = submissionFrom({ ...FILLED, photos: ['../../etc/passwd'] }, 'sub-x');
    expect(strange.ok ? null : strange.errors.photos).toBe('Choose photographs from the ones shown.');
    const many = submissionFrom({ ...FILLED, photos: gallery.slice(0, MAX_PHOTOS + 1) }, 'sub-y');
    expect(many.ok ? null : many.errors.photos).toBe(`Choose at most ${MAX_PHOTOS} photographs.`);
  });
});
