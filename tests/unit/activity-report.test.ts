import { parseActivityReport } from '@unyzo/inventory';
import { GraphClient, isReportDownload, MicrosoftError, parseCsv } from '@unyzo/microsoft-graph';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  FakeMicrosoft,
  INVENTORY_CLIENT_ID,
  INVENTORY_CLIENT_SECRET,
} from '../support/fake-microsoft.js';

const HEADER =
  'Report Refresh Date,User Principal Name,Display Name,Is Deleted,Deleted Date,Has Exchange License,Has OneDrive License,Has SharePoint License,Has Skype For Business License,Has Yammer License,Has Teams License,Exchange Last Activity Date,OneDrive Last Activity Date,SharePoint Last Activity Date,Skype For Business Last Activity Date,Yammer Last Activity Date,Teams Last Activity Date,Exchange License Assign Date,OneDrive License Assign Date,SharePoint License Assign Date,Skype For Business License Assign Date,Yammer License Assign Date,Teams License Assign Date,Assigned Products';

const row = (upn: string, dates: { exchange?: string; teams?: string } = {}, deleted = false) =>
  [
    '2026-11-08',
    upn,
    'Name',
    deleted ? 'True' : 'False',
    '',
    'True',
    'True',
    'True',
    'False',
    'False',
    'True',
    dates.exchange ?? '',
    '',
    '',
    '',
    '',
    dates.teams ?? '',
    '',
    '',
    '',
    '',
    '',
    '',
    '"Microsoft 365 E3+Microsoft Teams, Exploratory"',
  ].join(',');

describe('parseCsv', () => {
  it('reads quoted cells with commas, doubled quotes and line breaks', () => {
    expect(parseCsv('a,"b, c","say ""hi""","two\nlines"\r\nd,,f,g\n')).toEqual([
      ['a', 'b, c', 'say "hi"', 'two\nlines'],
      ['d', '', 'f', 'g'],
    ]);
  });

  it('drops a byte order mark and blank lines', () => {
    expect(parseCsv('\uFEFFx,y\r\n\r\n1,2')).toEqual([
      ['x', 'y'],
      ['1', '2'],
    ]);
  });

  it('refuses an unterminated quote', () => {
    expect(() => parseCsv('a,"broken\n')).toThrow(MicrosoftError);
  });
});

describe('parseActivityReport', () => {
  it('reads each workload’s last activity, by column name', () => {
    const report = parseActivityReport(
      `\uFEFF${HEADER}\r\n${row('ann@contoso.example', { exchange: '2026-11-01', teams: '2026-10-20' })}\r\n${row('bob@contoso.example')}\r\n`,
    );
    expect(report.reportDate).toBe('2026-11-08');
    expect(report.concealed).toBe(0);
    expect(report.rows).toEqual([
      {
        userPrincipalName: 'ann@contoso.example',
        lastActivity: {
          exchange: '2026-11-01',
          onedrive: null,
          sharepoint: null,
          teams: '2026-10-20',
          yammer: null,
          skype: null,
        },
      },
      // Listed with no activity in any workload: evidence of no activity, not missing evidence.
      {
        userPrincipalName: 'bob@contoso.example',
        lastActivity: {
          exchange: null,
          onedrive: null,
          sharepoint: null,
          teams: null,
          yammer: null,
          skype: null,
        },
      },
    ]);
  });

  it('counts concealed names without matching them, and leaves deleted users out (AT-010)', () => {
    const report = parseActivityReport(
      [
        HEADER,
        row('A1B2C3D4E5F60718293A4B5C6D7E8F90'),
        row('0F1E2D3C4B5A69788796A5B4C3D2E1F0'),
        row('gone@contoso.example', {}, true),
      ].join('\n'),
    );
    expect(report).toEqual({ reportDate: '2026-11-08', rows: [], concealed: 2 });
  });

  it('refuses a report without a column it needs, or with a malformed date', () => {
    expect(() =>
      parseActivityReport(`${HEADER.replace('Teams Last Activity Date', 'Teams')}\n`),
    ).toThrow(MicrosoftError);
    expect(() =>
      parseActivityReport(`${HEADER}\n${row('ann@contoso.example', { exchange: '11/01/2026' })}`),
    ).toThrow(MicrosoftError);
  });

  it('returns nothing for an empty file', () => {
    expect(parseActivityReport('')).toEqual({ reportDate: null, rows: [], concealed: 0 });
  });
});

describe('isReportDownload', () => {
  it('accepts Microsoft’s documented report host over https', () => {
    expect(isReportDownload('https://reports.office.com/data/download/JDFKdf2_eJXKS034')).toBe(
      true,
    );
  });

  it.each([
    ['plain http', 'http://reports.office.com/data/download/x'],
    ['another host', 'https://example.test/data/download/x'],
    ['a look-alike host', 'https://reports.office.com.evil.example/data/download/x'],
    ['a subdomain trick', 'https://evil.example/reports.office.com/x'],
    ['credentials', 'https://user:pass@reports.office.com/data/download/x'],
    ['an unusual port', 'https://reports.office.com:8443/data/download/x'],
    ['not a URL', 'reports.office.com/data'],
  ])('refuses %s', (_name, location) => {
    expect(isReportDownload(location)).toBe(false);
  });
});

describe('GraphClient.getReport', () => {
  const TENANT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  let microsoft: FakeMicrosoft;
  let client: GraphClient;

  beforeEach(() => {
    microsoft = new FakeMicrosoft();
    microsoft.consent(TENANT);
    microsoft.setActivity(TENANT, [
      { userPrincipalName: 'ann@contoso.example', exchange: '2026-11-01' },
    ]);
    client = new GraphClient(
      microsoft.fetch,
      { clientId: INVENTORY_CLIENT_ID, clientSecret: INVENTORY_CLIENT_SECRET },
      { sleep: async () => undefined },
    );
  });

  it('follows the redirect to the download, without Unyzo’s token', async () => {
    const csv = await client.getReport(
      TENANT,
      "/reports/getOffice365ActiveUserDetail(period='D180')",
    );
    expect(parseActivityReport(csv).rows).toHaveLength(1);
    expect(microsoft.downloads).toEqual([
      { url: `https://reports.office.com/data/download/${TENANT}`, authorized: false },
    ]);
  });

  it('never follows a redirect to anywhere else', async () => {
    microsoft.reportLocation = 'https://attacker.example/steal';
    await expect(
      client.getReport(TENANT, "/reports/getOffice365ActiveUserDetail(period='D180')"),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(microsoft.downloads).toEqual([]);
  });

  it('reports a failed download as unavailable, and a missing permission as forbidden', async () => {
    microsoft.reportDownloadStatus = 503;
    await expect(
      client.getReport(TENANT, "/reports/getOffice365ActiveUserDetail(period='D180')"),
    ).rejects.toMatchObject({ kind: 'unavailable' });

    microsoft.consent(TENANT, ['LicenseAssignment.Read.All', 'User.Read.All']);
    const fresh = new GraphClient(microsoft.fetch, {
      clientId: INVENTORY_CLIENT_ID,
      clientSecret: INVENTORY_CLIENT_SECRET,
    });
    await expect(
      fresh.getReport(TENANT, "/reports/getOffice365ActiveUserDetail(period='D180')"),
    ).rejects.toMatchObject({ kind: 'forbidden' });
  });
});
