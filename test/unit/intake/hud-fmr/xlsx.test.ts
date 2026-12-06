import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readWorkbook } from '../../../../src/intake/hud-fmr/xlsx.js';

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const REL_NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function workbook(parts: { sheets: Record<string, string>; sharedStrings?: string; absoluteTargets?: boolean }): Uint8Array {
  const names = Object.keys(parts.sheets);
  const files: Record<string, Uint8Array> = {
    'xl/workbook.xml': strToU8(
      `<?xml version="1.0"?><workbook ${NS} ${REL_NS}><sheets>${names
        .map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
        .join('')}</sheets></workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names
        .map((_, i) => `<Relationship Id="rId${i + 1}" Type="sheet" Target="${parts.absoluteTargets ? '/xl/' : ''}worksheets/sheet${i + 1}.xml"/>`)
        .join('')}</Relationships>`,
    ),
    'docProps/app.xml': strToU8('<ignored/>'),
  };
  names.forEach((name, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(`<?xml version="1.0"?><worksheet ${NS}><sheetData>${parts.sheets[name]}</sheetData></worksheet>`);
  });
  if (parts.sharedStrings !== undefined) files['xl/sharedStrings.xml'] = strToU8(`<?xml version="1.0"?><sst ${NS}>${parts.sharedStrings}</sst>`);
  return zipSync(files);
}

describe('readWorkbook', () => {
  it('reads shared strings, numbers as stored, and inline strings', () => {
    const sheets = readWorkbook(
      workbook({
        sharedStrings: '<si><t>name</t></si><si><t>rent</t></si><si><t>Salt Lake</t></si>',
        sheets: {
          Data:
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
            '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1615</v></c></row>' +
            '<row r="3"><c r="A3" t="inlineStr"><is><t>Tooele</t></is></c><c r="B3"><v>1149.50</v></c></row>',
        },
      }),
    );
    expect([...sheets.keys()]).toEqual(['Data']);
    expect(sheets.get('Data')).toEqual([
      ['name', 'rent'],
      ['Salt Lake', '1615'],
      ['Tooele', '1149.50'],
    ]);
  });

  it('keeps cells in their columns when some are left out', () => {
    const sheets = readWorkbook(workbook({ sheets: { S: '<row><c r="B1"><v>2</v></c><c r="AA1"><v>27</v></c></row><row/>' } }));
    const [first, second] = sheets.get('S')!;
    expect(first![0]).toBeNull();
    expect(first![1]).toBe('2');
    expect(first![26]).toBe('27');
    expect(first).toHaveLength(27);
    expect(second).toEqual([]);
  });

  it('gives a cell with no value as empty, and an empty string as an empty string', () => {
    const sheets = readWorkbook(
      workbook({ sharedStrings: '<si><t></t></si>', sheets: { S: '<row><c r="A1"/><c r="B1" t="s"><v>0</v></c></row>' } }),
    );
    expect(sheets.get('S')).toEqual([[null, '']]);
  });

  it('joins formatted text runs, keeps spaces and symbols, and leaves out phonetic guides', () => {
    const sheets = readWorkbook(
      workbook({
        sharedStrings: '<si><r><t>St. </t></r><r><t xml:space="preserve">George &amp; Co</t></r><rPh><t>ignored</t></rPh></si>',
        sheets: { S: '<row><c r="A1" t="s"><v>0</v></c></row>' },
      }),
    );
    expect(sheets.get('S')).toEqual([['St. George & Co']]);
  });

  it('reads every sheet, in workbook order, whichever way the workbook points at them', () => {
    const sheets = readWorkbook(
      workbook({ absoluteTargets: true, sheets: { First: '<row><c r="A1"><v>1</v></c></row>', Second: '<row><c r="A1"><v>2</v></c></row>' } }),
    );
    expect([...sheets.entries()]).toEqual([
      ['First', [['1']]],
      ['Second', [['2']]],
    ]);
  });

  it('refuses a cell that points at a shared string that is not there', () => {
    expect(() => readWorkbook(workbook({ sharedStrings: '<si><t>only</t></si>', sheets: { S: '<row><c r="A1" t="s"><v>5</v></c></row>' } }))).toThrow(
      /shared string "5"/,
    );
  });

  it('refuses malformed XML rather than returning part of a sheet', () => {
    expect(() => readWorkbook(workbook({ sheets: { S: '<row><c r="A1"><v>1</v></row>' } }))).toThrow();
  });

  it('refuses something that is not a workbook', () => {
    expect(() => readWorkbook(zipSync({ 'hello.txt': strToU8('hi') }))).toThrow(/not an Excel workbook/);
    expect(() => readWorkbook(strToU8('not a zip at all'))).toThrow();
  });
});
