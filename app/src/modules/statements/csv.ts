import type { StatementRow } from './statement';

/** A cell that is a plain decimal number (e.g. "-12.5") cannot be a formula, so it is written as is. */
const NUMERIC = /^-?\d+(\.\d+)?$/;
/** Cells a spreadsheet would read as a formula (OWASP CSV injection): prefixed with a single quote. */
const FORMULA = /^[=+\-@\t\r]/;

/** R9: RFC 4180 quoting plus formula-injection safety (PARSE-2). */
export function csvCell(value: string): string {
  let v = value;
  if (!NUMERIC.test(v) && FORMULA.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) || v !== value ? `"${v.replaceAll('"', '""')}"` : v;
}

export const CSV_HEADER = ['at', 'kind', 'amount', 'asset', 'ref', 'status'] as const;

/** RFC 4180: CRLF line ends, a header row, every row the same columns. */
export function toCsv(rows: StatementRow[]): string {
  const lines = [CSV_HEADER.join(',')];
  for (const r of rows) lines.push(CSV_HEADER.map((k) => csvCell(String(r[k]))).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
