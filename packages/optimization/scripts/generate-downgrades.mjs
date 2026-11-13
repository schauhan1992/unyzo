// Regenerates src/downgrades.ts (ADR-021) from Microsoft's licensing service plan reference CSV:
// https://learn.microsoft.com/entra/identity/users/licensing-service-plan-reference
//
//   node scripts/generate-downgrades.mjs <downloaded.csv> src/downgrades.ts
//
// Then run Prettier on the output, review the diff, and raise OPT-005's version in RULE_VERSIONS
// with DOWNGRADE_CATALOG_VERSION whenever the result changes.
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
const [csvPath, outPath] = process.argv.slice(2);
const text = readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
/** A small RFC 4180 reader: quoted fields may hold commas, quotes and line breaks. */
function parse(t) {
  const out = [];
  let row = [],
    f = '',
    q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c == '"') {
        if (t[i + 1] == '"') {
          f += '"';
          i++;
        } else q = false;
      } else f += c;
    } else if (c == '"') q = true;
    else if (c == ',') {
      row.push(f);
      f = '';
    } else if (c == '\n' || c == '\r') {
      if (c == '\r' && t[i + 1] == '\n') i++;
      row.push(f);
      out.push(row);
      row = [];
      f = '';
    } else f += c;
  }
  if (f || row.length) {
    row.push(f);
    out.push(row);
  }
  return out;
}
const [, ...rows] = parse(text);
const sku = {};
for (const r of rows) {
  if (r.length < 6) continue;
  const [name, id, guid, pn, pid, fn] = r;
  const d = (sku[id] ??= { guid: guid.toLowerCase(), name, plans: new Map() });
  d.plans.set(pid.toLowerCase(), { name: pn, friendly: fn.trim() });
}
// Plans in the bigger product that only replace a smaller product's own version of the same app,
// or that are infrastructure or partner tooling: turning them off isn't expected, and they aren't
// what the bigger plan is bought for. Documented in ADR-021.
const EQUIVALENT = new Set([
  'BPOS_S_TODO_3',
  'WHITEBOARD_PLAN3',
  'FORMS_PLAN_E5',
  'STREAM_O365_E5',
  'STREAM_O365_E1',
  'PROJECT_O365_P3',
  'POWERAPPS_O365_P3',
  'FLOW_O365_P3',
  'POWER_VIRTUAL_AGENTS_O365_P3',
  'CDS_O365_P3',
  'DYN365_CDS_O365_P3',
  'KAIZALA_STANDALONE',
  'EXCHANGE_S_FOUNDATION',
  'M365_LIGHTHOUSE_PARTNER_PLAN1',
  'M365_LIGHTHOUSE_CUSTOMER_PLAN1',
]);
const PAIRS = [
  ['SPE_E5', 'SPE_E3'],
  ['ENTERPRISEPREMIUM', 'ENTERPRISEPACK'],
  ['SPB', 'O365_BUSINESS_PREMIUM'],
];
const out = [];
const names = new Map();
for (const [big, small] of PAIRS) {
  const b = sku[big],
    s = sku[small];
  if (!b || !s) throw new Error(`missing ${big} or ${small}`);
  const ignored = [...b.plans]
    .filter(
      ([id, p]) => !s.plans.has(id) && (EQUIVALENT.has(p.name) || /^RETIRED\b/i.test(p.friendly)),
    )
    .map(([id]) => id)
    .sort();
  for (const [id, p] of b.plans)
    if (!s.plans.has(id)) names.set(id, p.friendly.replace(/^RETIRED - /i, ''));
  out.push({
    from: { skuId: b.guid, partNumber: big, name: b.name },
    to: { skuId: s.guid, partNumber: small, name: s.name },
    smallerPlanIds: [...s.plans.keys()].sort(),
    ignoredPlanIds: ignored,
  });
}
const sortedNames = Object.fromEntries([...names].sort(([a], [b]) => a.localeCompare(b)));
const src = `// Generated from Microsoft's "Product names and service plan identifiers for licensing" CSV
// (https://learn.microsoft.com/entra/identity/users/licensing-service-plan-reference), read on
// 2026-11-11. Regenerate with scripts/generate-downgrades.mjs rather than editing by hand. ADR-021
// explains how OPT-005 uses it.

/** One bigger plan and the smaller plan it could move to (OPT-005, decision D13). */
export interface DowngradePair {
  from: { skuId: string; partNumber: string; name: string };
  to: { skuId: string; partNumber: string; name: string };
  /** Every service plan the smaller plan has: none of these is lost by moving down. */
  smallerPlanIds: string[];
  /**
   * Bigger-plan service plans that don't count as premium: a newer version of an app the smaller plan
   * also has, infrastructure, partner tooling, or a retired plan.
   */
  ignoredPlanIds: string[];
}

export const DOWNGRADE_CATALOG_VERSION = 1;

export const DOWNGRADE_PAIRS: readonly DowngradePair[] = ${JSON.stringify(out, null, 2)};

/** Microsoft's friendly names for the bigger plans' extra service plans, for the evidence. */
export const SERVICE_PLAN_NAMES: Readonly<Record<string, string>> = ${JSON.stringify(sortedNames, null, 2)};
`;
writeFileSync(outPath, src);
for (const p of out)
  process.stdout.write(`${[
    p.from.partNumber,
    '->',
    p.to.partNumber,
    'smaller',
    p.smallerPlanIds.length,
    'ignored',
    p.ignoredPlanIds.length,
  ].join(' ')}
`);
