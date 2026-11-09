/**
 * CSV for exports (ADR-013), as RFC 4180 with CRLF line ends, opened safely by spreadsheet programs.
 */

/** Tells Excel the file is UTF-8, so names with accents or other scripts open correctly. */
export const UTF8_BOM = '\uFEFF';

/**
 * Text that a spreadsheet would run as a formula (OWASP "CSV injection"). Names and other text come
 * from the customer's directory, where anyone able to edit a display name controls them.
 */
const FORMULA_START = /^[=+\-@\t\r＝＋－＠]/;

export type CsvValue = string | number | boolean | null;

/** Where an export is written. `start` runs once, after every check passed and before any data. */
export interface CsvSink {
  start(fileName: string, syncedAt: Date): void;
  write(chunk: string): Promise<void>;
}

export function csvCell(value: CsvValue): string {
  if (value === null) return '';
  // Numbers and booleans are Unyzo's own, so a negative number stays a number.
  if (typeof value !== 'string') return String(value);
  const text = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvRow(values: readonly CsvValue[]): string {
  return `${values.map(csvCell).join(',')}\r\n`;
}

/**
 * A download name such as `unyzo-users-20261109-1338Z.csv`, from the snapshot's time, so two exports
 * of the same data have the same name.
 */
export function exportFileName(kind: string, syncedAt: Date): string {
  const stamp = syncedAt
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/^(\d{8})T(\d{4}).*$/, '$1-$2Z');
  return `unyzo-${kind}-${stamp}.csv`;
}
