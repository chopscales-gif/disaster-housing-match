import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { FormTooLarge, FormUnreadable, readMultipart } from '../../../src/auth/web.js';
import { landlordEntryAdapter } from '../../../src/intake/adapters/landlord-entry.js';
import { submissionFrom } from '../../../src/owner/form.js';
import { COLUMNS, parseCsv, readSheet, templateCsv } from '../../../src/owner/spreadsheet.js';

const HEADER = COLUMNS.filter((c) => c.required).map((c) => c.name);
const row = (values: Record<string, string>) => HEADER.map((h) => values[h] ?? '').join(',');
const GOOD = {
  your_unit_id: 'A-1', street_address: '12 Example Lane', city: 'Exampleville', state: 'UT', zip: '84000', property_use: 'vacation_rental',
  bedrooms: '2', monthly_rent: '1850', contact_name: 'Example Manager', ask_by: 'text',
};

describe('reading CSV', () => {
  it('reads quotes, doubled quotes, commas and line breaks inside quotes, CRLF, and a byte-order mark', () => {
    expect(parseCsv('﻿a,b\r\n"x, ""y""","line\nbreak"\r\n')).toEqual([['a', 'b'], ['x, "y"', 'line\nbreak']]);
  });

  it('skips blank lines and refuses a quote in the middle of a value or a file that ends inside quotes', () => {
    expect(parseCsv('a\n\n\nb\n')).toEqual([['a'], ['b']]);
    expect(() => parseCsv('ab"c\n')).toThrow(/quote in the middle/);
    expect(() => parseCsv('"abc\n')).toThrow(/ends inside a quoted value/);
  });

  it('refuses more than 500 units and a value longer than 200 characters', () => {
    expect(() => parseCsv(['h', ...Array.from({ length: 502 }, () => 'x')].join('\n'))).toThrow(/more than 500/);
    expect(() => parseCsv(`h\n${'x'.repeat(201)}\n`)).toThrow(/longer than 200/);
  });
});

describe('reading a spreadsheet of units', () => {
  it('needs the contact the row chose to be asked by', () => {
    const sheet = readSheet(`${HEADER.join(',')}\n${row(GOOD)}\n`);
    expect(sheet.ok).toBe(true);
    if (!sheet.ok) return;
    expect(sheet.problems).toEqual([{ line: 2, yourId: 'A-1', problems: ['contact_phone: You chose text messages: enter the phone number.'] }]);
  });

  it('says what is wrong with a row, by its column, and keeps the good rows', () => {
    const text = `${[...HEADER, 'contact_phone', 'pets_accepted', 'access_ramp'].join(',')}\n`
      + `${row(GOOD)},801 555 0100,dogs;cats,yes\n`
      + `${row({ ...GOOD, your_unit_id: 'A-2', zip: '840', monthly_rent: 'lots' })},801 555 0100,ferrets,maybe\n`
      + `${row({ ...GOOD })},801 555 0100,,\n`;
    const sheet = readSheet(text);
    expect(sheet.ok).toBe(true);
    if (!sheet.ok) return;
    expect(sheet.rows.map((r) => r.yourId)).toEqual(['A-1']);
    expect(sheet.rows[0]!.values).toMatchObject({ pets: ['dog', 'cat'], access: { ramp: 'yes' }, attest: true, use: 'vacation_rental' });
    const made = submissionFrom(sheet.rows[0]!.values, 'x');
    expect(made.ok && landlordEntryAdapter.parse(made.payload).ok).toBe(true);
    expect(sheet.problems.map((p) => p.line)).toEqual([3, 4]);
    expect(sheet.problems[0]!.problems).toEqual(expect.arrayContaining([
      'pets_accepted does not know "ferrets"', 'access_ramp must be yes, no or empty',
      'zip: Enter a five-digit ZIP code, for example 84101.', 'monthly_rent: Enter the monthly rent in dollars, for example 1850 or 1850.50.',
    ]));
    expect(sheet.problems[1]!.problems).toEqual(['your_unit_id A-1 appears more than once in the file']);
  });

  it('refuses a file with an unknown or missing column, or no units', () => {
    expect(readSheet(`${HEADER.join(',')},colour\n`)).toMatchObject({ ok: false, reason: expect.stringMatching(/does not know: colour/) });
    expect(readSheet('your_unit_id,city\nA,B\n')).toMatchObject({ ok: false, reason: expect.stringMatching(/missing required columns/) });
    expect(readSheet(`${HEADER.join(',')}\n`)).toMatchObject({ ok: false, reason: expect.stringMatching(/no units/) });
  });

  it('gives a template whose example row is valid in every column, and is refused if left in the file', () => {
    const sheet = readSheet(templateCsv());
    expect(sheet.ok && sheet.rows).toEqual([]);
    // The only thing wrong with it is that it is the example.
    expect(sheet.ok && sheet.problems).toEqual([{ line: 2, yourId: 'CABIN-12', problems: ["This is the template's made-up example row. Delete it from the file."] }]);
  });
});

describe('reading a file upload', () => {
  const request = (body: string, type: string) => Object.assign(Readable.from([Buffer.from(body)]), { headers: { 'content-type': type } }) as unknown as IncomingMessage;
  const B = 'XyZ123';
  const part = (name: string, value: string, filename?: string) =>
    `--${B}\r\nContent-Disposition: form-data; name="${name}"${filename !== undefined ? `; filename="${filename}"` : ''}\r\n${filename !== undefined ? 'Content-Type: text/csv\r\n' : ''}\r\n${value}\r\n`;

  it('reads fields and a file', async () => {
    const form = await readMultipart(request(`${part('csrf', 'tok')}${part('sheet', 'a,b\r\n1,2', 'units.csv')}--${B}--\r\n`, `multipart/form-data; boundary=${B}`), 10_000);
    expect(form.fields.get('csrf')).toBe('tok');
    expect(form.files.get('sheet')).toEqual({ filename: 'units.csv', data: Buffer.from('a,b\r\n1,2') });
  });

  it('refuses one that is too large, has no boundary, names a part twice, or has too many parts', async () => {
    await expect(readMultipart(request('x'.repeat(100), `multipart/form-data; boundary=${B}`), 10)).rejects.toBeInstanceOf(FormTooLarge);
    await expect(readMultipart(request('x', 'multipart/form-data'), 100)).rejects.toBeInstanceOf(FormUnreadable);
    await expect(readMultipart(request(`${part('a', '1')}${part('a', '2')}--${B}--`, `multipart/form-data; boundary=${B}`), 10_000)).rejects.toThrow(/twice/);
    await expect(readMultipart(request(`${part('a', '1')}${part('b', '2')}${part('c', '3')}--${B}--`, `multipart/form-data; boundary=${B}`), 10_000, 2)).rejects.toThrow(/more parts/);
  });
});
