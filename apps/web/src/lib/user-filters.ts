/** The Users page's filters, read from the address and shared by its CSV download. */
export interface UserFilters {
  sku?: string | undefined;
  q?: string | undefined;
  account?: 'enabled' | 'disabled' | undefined;
  licensed?: 'yes' | 'no' | undefined;
  source?: 'DIRECT' | 'GROUP' | undefined;
}

type Params = Record<string, string | string[] | undefined>;

export function single(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  return allowed.find((option) => option === value);
}

/** Drops anything the API would refuse, so a hand-edited address shows a page, not an error. */
export function readFilters(params: Params): UserFilters {
  const q = single(params['q']);
  return {
    sku: single(params['sku']),
    q: q && q.length >= 2 ? q.slice(0, 100) : undefined,
    account: oneOf(single(params['account']), ['enabled', 'disabled'] as const),
    licensed: oneOf(single(params['licensed']), ['yes', 'no'] as const),
    source: oneOf(single(params['source']), ['DIRECT', 'GROUP'] as const),
  };
}

/** The filters as the API's query parameters. */
export function apiFilterQuery(filters: UserFilters): URLSearchParams {
  const query = new URLSearchParams();
  if (filters.sku) query.set('skuId', filters.sku);
  if (filters.q) query.set('q', filters.q);
  if (filters.account) query.set('account', filters.account);
  if (filters.licensed) query.set('licensed', filters.licensed);
  if (filters.source) query.set('source', filters.source);
  return query;
}

/** A link within the Users screens that keeps the filters. */
export function usersHref(filters: UserFilters, cursor?: string, base = '/users'): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
  if (cursor) query.set('cursor', cursor);
  const text = query.toString();
  return text ? `${base}?${text}` : base;
}
