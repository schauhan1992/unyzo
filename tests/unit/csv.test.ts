import { describe, expect, it } from 'vitest';
import { csvCell, csvRow, exportFileName } from '../../apps/api/src/http/csv.js';

describe('csvCell', () => {
  it('leaves plain text, numbers and booleans as they are', () => {
    expect(csvCell('Ann Diaz')).toBe('Ann Diaz');
    expect(csvCell(42)).toBe('42');
    // A negative number is Unyzo's own figure, so it stays a number.
    expect(csvCell(-2)).toBe('-2');
    expect(csvCell(true)).toBe('true');
    expect(csvCell(null)).toBe('');
  });

  it('quotes text with commas, quotes or line breaks, doubling the quotes', () => {
    expect(csvCell('Diaz, Ann')).toBe('"Diaz, Ann"');
    expect(csvCell('Ann "AD" Diaz')).toBe('"Ann ""AD"" Diaz"');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell('two\r\nlines')).toBe('"two\r\nlines"');
  });

  it.each([
    ['=SUM(A1:A9)', "'=SUM(A1:A9)"],
    ['+1234', "'+1234"],
    ['-1+2', "'-1+2"],
    ['@cmd', "'@cmd"],
    ['\tTab', "'\tTab"],
    ['\rReturn', '"\'\rReturn"'],
    ['＝SUM(1)', "'＝SUM(1)"],
  ])('stops a spreadsheet running %j as a formula', (value, expected) => {
    expect(csvCell(value)).toBe(expected);
  });

  it('guards and quotes together', () => {
    expect(csvCell('=HYPERLINK("http://example.test","x")')).toBe(
      '"\'=HYPERLINK(""http://example.test"",""x"")"',
    );
  });
});

describe('csvRow', () => {
  it('joins cells with commas and ends with CRLF', () => {
    expect(csvRow(['a', 1, null, 'b,c'])).toBe('a,1,,"b,c"\r\n');
  });
});

describe('exportFileName', () => {
  it('names the file after the snapshot time, in UTC', () => {
    expect(exportFileName('users', new Date('2026-11-09T13:38:30.123Z'))).toBe(
      'unyzo-users-20261109-1338Z.csv',
    );
  });
});
