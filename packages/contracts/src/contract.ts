import type { Permission } from '@unyzo/authorization';
import type { z } from 'zod';

/** Who may call a route. The API's access guard enforces exactly this (ADR-003, ADR-005). */
export type Access =
  | { kind: 'public' }
  | { kind: 'authenticated' }
  | { kind: 'permission'; permission: Permission }
  | { kind: 'platform'; permission: Permission };

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** An error status this route can return beyond those implied by its access rule. */
export interface ExtraError {
  status: number;
  description: string;
}

/**
 * One API route. Controllers, the access guard, response checking and the OpenAPI document all
 * read from this, so they cannot disagree (ADR-008).
 */
export interface RouteContract {
  id: string;
  method: HttpMethod;
  /** OpenAPI style, such as /v1/things/{id}. */
  path: string;
  summary: string;
  tag: string;
  access: Access;
  status: 200 | 201 | 204;
  params?: Readonly<Record<string, z.ZodType>>;
  query?: z.ZodType;
  body?: z.ZodType;
  bodyRequired?: boolean;
  /** Null for a response with no body, or for a `produces` route, whose body isn't JSON. */
  response: z.ZodType | null;
  /** A file download streamed by the handler, such as a CSV export. Its body isn't checked. */
  produces?: 'text/csv';
  errors?: readonly ExtraError[];
  /** Exists only when the API runs with local development sign-in. */
  devOnly?: boolean;
}

export function defineRoute<const T extends RouteContract>(route: T): T {
  return route;
}
