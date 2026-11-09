import { BLOCKING_REASON_CODES } from '@unyzo/contracts';
import { activityGap, BLOCKING_REASONS, STALE_REPORT_DAYS } from '@unyzo/optimization';
import { describe, expect, it } from 'vitest';

describe('blocking reasons', () => {
  it('are the same in the engine and the API contract', () => {
    expect([...BLOCKING_REASON_CODES]).toEqual([...BLOCKING_REASONS]);
  });
});

describe('activityGap', () => {
  const today = '2026-11-20';

  it('is null only for available activity no older than a week', () => {
    expect(
      activityGap({ activityStatus: 'AVAILABLE', activityReportDate: '2026-11-19', today }),
    ).toBe(null);
    expect(STALE_REPORT_DAYS).toBe(7);
    expect(
      activityGap({ activityStatus: 'AVAILABLE', activityReportDate: '2026-11-13', today }),
    ).toBe(null);
    expect(
      activityGap({ activityStatus: 'AVAILABLE', activityReportDate: '2026-11-12', today }),
    ).toBe('STALE_REPORT');
  });

  it.each([
    ['PERMISSION_MISSING', 'PERMISSION_MISSING'],
    ['CONCEALED', 'CONCEALED'],
    ['UNAVAILABLE', 'UNAVAILABLE'],
    [null, 'NOT_READ'],
  ] as const)('names %s as the gap', (status, gap) => {
    expect(activityGap({ activityStatus: status, activityReportDate: null, today })).toBe(gap);
  });

  it('treats available activity without a report date as unavailable', () => {
    expect(activityGap({ activityStatus: 'AVAILABLE', activityReportDate: null, today })).toBe(
      'UNAVAILABLE',
    );
  });
});
