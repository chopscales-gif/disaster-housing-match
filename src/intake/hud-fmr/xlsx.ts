import { strFromU8, unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

/**
 * Reads the cell values out of an Excel workbook (.xlsx). Only what a data
 * file needs: every sheet as rows of text. Numbers come back as the text Excel
 * stored, with no rounding or reformatting. Styles, formulas and dates are not
 * interpreted.
 *
 * A workbook is a zip of XML parts. Anything malformed stops the read with an
 * error rather than returning part of a sheet.
 */
export type Cell = string | null;
export type Sheet = Cell[][];

/** No part of a data workbook we read should come close to this once unpacked. */
const MAX_PART_BYTES = 64 * 1024 * 1024;

const WORKBOOK = 'xl/workbook.xml';
const WORKBOOK_RELS = 'xl/_rels/workbook.xml.rels';
const SHARED_STRINGS = 'xl/sharedStrings.xml';

interface Handlers {
  open?(name: string, attributes: Record<string, string>): void;
  text?(text: string): void;
  close?(name: string): void;
}

/** Element names without any namespace prefix, so "x:row" and "row" read the same. */
const local = (name: string): string => name.slice(name.indexOf(':') + 1);

function walk(xml: string, handlers: Handlers): void {
  const parser = new SaxesParser();
  parser.on('error', (error) => {
    throw error;
  });
  parser.on('opentag', (tag) => handlers.open?.(local(tag.name), tag.attributes));
  parser.on('text', (text) => handlers.text?.(text));
  parser.on('cdata', (text) => handlers.text?.(text));
  parser.on('closetag', (tag) => handlers.close?.(local(tag.name)));
  parser.write(xml).close();
}

function unpack(bytes: Uint8Array): Map<string, string> {
  const wanted = (name: string): boolean =>
    name === WORKBOOK || name === WORKBOOK_RELS || name === SHARED_STRINGS || /^xl\/worksheets\/[^/]+\.xml$/.test(name);
  const files = unzipSync(bytes, {
    filter(file) {
      if (!wanted(file.name)) return false;
      if (file.originalSize > MAX_PART_BYTES) throw new Error(`workbook part ${file.name} is larger than expected`);
      return true;
    },
  });
  return new Map(Object.entries(files).map(([name, content]) => [name, strFromU8(content)]));
}

/** Text of a string item, leaving out phonetic guides (rPh), which are not part of the value. */
function stringCollector(): { handlers: Required<Handlers>; take(): string } {
  let value = '';
  let inText = false;
  let phonetic = 0;
  return {
    handlers: {
      open(name) {
        if (name === 'rPh') phonetic += 1;
        else if (name === 't') inText = true;
      },
      text(text) {
        if (inText && phonetic === 0) value += text;
      },
      close(name) {
        if (name === 'rPh') phonetic -= 1;
        else if (name === 't') inText = false;
      },
    },
    take() {
      const taken = value;
      value = '';
      return taken;
    },
  };
}

function readSharedStrings(xml: string | undefined): string[] {
  if (xml === undefined) return [];
  const strings: string[] = [];
  const item = stringCollector();
  walk(xml, {
    open: item.handlers.open,
    text: item.handlers.text,
    close(name) {
      item.handlers.close(name);
      if (name === 'si') strings.push(item.take());
    },
  });
  return strings;
}

/** "A" is 0, "Z" is 25, "AA" is 26. */
function columnIndex(reference: string): number {
  const letters = /^[A-Z]+/.exec(reference)?.[0];
  if (!letters) throw new Error(`cell reference "${reference}" has no column`);
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function readSheet(xml: string, sharedStrings: readonly string[]): Sheet {
  const rows: Sheet = [];
  let row: Cell[] | null = null;
  let column = 0;
  let type = '';
  let raw: string | null = null;
  let inValue = false;
  let inInline = false;
  const inline = stringCollector();

  walk(xml, {
    open(name, attributes) {
      if (name === 'row') {
        row = [];
        column = 0;
      } else if (name === 'c' && row) {
        if (attributes['r'] !== undefined) column = columnIndex(attributes['r']);
        type = attributes['t'] ?? 'n';
        raw = null;
      } else if (name === 'v') {
        inValue = true;
        raw = '';
      } else if (name === 'is') {
        inInline = true;
      } else if (inInline) {
        inline.handlers.open(name, attributes);
      }
    },
    text(text) {
      if (inValue) raw = (raw ?? '') + text;
      else if (inInline) inline.handlers.text(text);
    },
    close(name) {
      if (name === 'v') {
        inValue = false;
      } else if (name === 'is') {
        inInline = false;
        raw = inline.take();
      } else if (inInline) {
        inline.handlers.close(name);
      } else if (name === 'c' && row) {
        let value: Cell = raw;
        if (type === 's' && raw !== null) {
          const shared = /^\d+$/.test(raw) ? sharedStrings[Number(raw)] : undefined;
          if (shared === undefined) throw new Error(`cell points at shared string "${raw}", which does not exist`);
          value = shared;
        }
        while (row.length < column) row.push(null);
        row[column] = value;
        column += 1;
      } else if (name === 'row' && row) {
        rows.push(row);
        row = null;
      }
    },
  });
  return rows;
}

/** Every sheet in the workbook by its name, in workbook order. */
export function readWorkbook(bytes: Uint8Array): Map<string, Sheet> {
  const parts = unpack(bytes);
  const workbook = parts.get(WORKBOOK);
  const rels = parts.get(WORKBOOK_RELS);
  if (workbook === undefined || rels === undefined) throw new Error('not an Excel workbook: the workbook part is missing');

  const targets = new Map<string, string>();
  walk(rels, {
    open(name, attributes) {
      if (name === 'Relationship' && attributes['Id'] !== undefined && attributes['Target'] !== undefined) {
        const target = attributes['Target'];
        targets.set(attributes['Id'], target.startsWith('/') ? target.slice(1) : `xl/${target}`);
      }
    },
  });

  const sheets: { name: string; relId: string }[] = [];
  walk(workbook, {
    open(name, attributes) {
      if (name !== 'sheet') return;
      const relId = Object.entries(attributes).find(([key]) => local(key) === 'id')?.[1];
      if (attributes['name'] === undefined || relId === undefined) throw new Error('workbook lists a sheet without a name or a link');
      sheets.push({ name: attributes['name'], relId });
    },
  });

  const sharedStrings = readSharedStrings(parts.get(SHARED_STRINGS));
  const result = new Map<string, Sheet>();
  for (const sheet of sheets) {
    const target = targets.get(sheet.relId);
    const xml = target === undefined ? undefined : parts.get(target);
    if (xml === undefined) throw new Error(`sheet "${sheet.name}" has no content in the workbook`);
    result.set(sheet.name, readSheet(xml, sharedStrings));
  }
  return result;
}
