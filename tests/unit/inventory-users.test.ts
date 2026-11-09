import { assignmentsOf, type GraphUser } from '@unyzo/inventory';
import { GRAPH_BASE, MicrosoftError, pathFromNextLink } from '@unyzo/microsoft-graph';
import { describe, expect, it } from 'vitest';

const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const E3 = '6fd2c87f-b296-42f0-b197-1e91e994b900';
const VISIO = 'c5928f49-12ba-48f7-ada3-0d743a3601d5';
const GROUP = '0f0f0f0f-1111-4222-8333-444444444444';
const PLAN = '0f0f0f0f-2222-4222-8333-444444444444';

const graphUser = (overrides: Partial<GraphUser> = {}): GraphUser => ({
  id: USER,
  userPrincipalName: 'ann@contoso.example',
  displayName: 'Ann',
  accountEnabled: true,
  assignedLicenses: [],
  licenseAssignmentStates: [],
  ...overrides,
});

describe('pathFromNextLink', () => {
  const link = `${GRAPH_BASE}/users?$select=id&$top=999&$skiptoken=RFNwdAIAAQ`;

  it('returns the path of a Graph link for the expected resource', () => {
    expect(pathFromNextLink(link, '/users')).toBe(
      '/users?$select=id&$top=999&$skiptoken=RFNwdAIAAQ',
    );
  });

  it.each([
    ['another host', link.replace('graph.microsoft.com', 'graph.microsoft.com.evil.example')],
    ['plain http', link.replace('https://', 'http://')],
    ['credentials in the address', link.replace('https://', 'https://user:pass@')],
    ['another Graph resource', `${GRAPH_BASE}/groups?$skiptoken=x`],
    ['another API version', link.replace('/v1.0/', '/beta/')],
    ['a resource that only starts the same', `${GRAPH_BASE}/usersX?$skiptoken=x`],
    ['an over-long link', `${link}${'a'.repeat(4096)}`],
    ['a relative path', '/users?$skiptoken=x'],
  ])('refuses %s', (_name, value) => {
    expect(() => pathFromNextLink(value, '/users')).toThrow(MicrosoftError);
  });
});

describe('assignmentsOf', () => {
  it('records a direct license and an inherited one with its group', () => {
    const rows = assignmentsOf(
      graphUser({
        licenseAssignmentStates: [
          { skuId: E3, assignedByGroup: null, state: 'Active', error: 'None', disabledPlans: [] },
          {
            skuId: VISIO,
            assignedByGroup: GROUP,
            state: 'Error',
            error: 'CountViolation',
            disabledPlans: [PLAN, PLAN],
          },
        ],
      }),
    );
    expect(rows).toEqual([
      {
        userObjectId: USER,
        skuId: E3,
        assignedByGroup: null,
        state: 'Active',
        errorCode: null,
        disabledPlans: [],
      },
      {
        userObjectId: USER,
        skuId: VISIO,
        assignedByGroup: GROUP,
        state: 'Error',
        errorCode: 'CountViolation',
        disabledPlans: [PLAN],
      },
    ]);
  });

  it('keeps a license held both directly and from a group as two rows', () => {
    const rows = assignmentsOf(
      graphUser({
        licenseAssignmentStates: [
          { skuId: E3, assignedByGroup: null },
          { skuId: E3, assignedByGroup: GROUP },
          { skuId: E3, assignedByGroup: GROUP },
        ],
      }),
    );
    expect(rows.map((r) => [r.skuId, r.assignedByGroup])).toEqual([
      [E3, null],
      [E3, GROUP],
    ]);
  });

  it('adds a license that appears only in assignedLicenses as direct, once', () => {
    const rows = assignmentsOf(
      graphUser({
        assignedLicenses: [
          { skuId: E3, disabledPlans: [PLAN] },
          { skuId: E3, disabledPlans: [] },
          { skuId: VISIO, disabledPlans: null },
        ],
        licenseAssignmentStates: [{ skuId: VISIO, assignedByGroup: GROUP }],
      }),
    );
    expect(rows.map((r) => [r.skuId, r.assignedByGroup, r.disabledPlans])).toEqual([
      [VISIO, GROUP, []],
      [E3, null, [PLAN]],
    ]);
  });

  it('returns nothing for a user with no licenses, or missing license fields', () => {
    expect(assignmentsOf(graphUser())).toEqual([]);
    expect(
      assignmentsOf(graphUser({ assignedLicenses: null, licenseAssignmentStates: null })),
    ).toEqual([]);
  });
});
