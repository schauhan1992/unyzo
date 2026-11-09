import { z } from 'zod';
import type { Access, RouteContract } from './contract.js';
import { errorResponse, routes } from './routes.js';

type JsonSchema = Record<string, unknown>;

function toSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const { $schema: _omitted, ...rest } = z.toJSONSchema(schema, { io }) as JsonSchema;
  return rest;
}

const errorRef = { $ref: '#/components/schemas/Error' };

/** Errors every caller of a route with this access rule can receive. */
function accessErrors(access: Access): [number, string][] {
  switch (access.kind) {
    case 'public':
      return [];
    case 'authenticated':
      return [[401, 'Sign-in is required']];
    case 'permission':
      return [
        [400, 'ORGANIZATION_REQUIRED: x-organization-id is missing or malformed'],
        [401, 'Sign-in is required'],
        [403, 'ORGANIZATION_ACCESS_DENIED or PERMISSION_DENIED'],
      ];
    case 'platform':
      return [
        [401, 'Sign-in is required'],
        [403, 'PERMISSION_DENIED'],
      ];
  }
}

function describeAccess(access: Access): string {
  switch (access.kind) {
    case 'public':
      return 'Public.';
    case 'authenticated':
      return 'Any signed-in user.';
    case 'permission':
      return `Requires \`${access.permission}\` in the organization named by \`x-organization-id\`.`;
    case 'platform':
      return `Requires the platform permission \`${access.permission}\`. Gives no customer data access.`;
  }
}

function operation(route: RouteContract): JsonSchema {
  const parameters: JsonSchema[] = [];
  for (const [name, schema] of Object.entries(route.params ?? {})) {
    parameters.push({ name, in: 'path', required: true, schema: toSchema(schema, 'input') });
  }
  if (route.query) {
    const query = toSchema(route.query, 'input');
    const properties = (query['properties'] ?? {}) as Record<string, JsonSchema>;
    const required = new Set((query['required'] ?? []) as string[]);
    for (const [name, schema] of Object.entries(properties)) {
      parameters.push({ name, in: 'query', required: required.has(name), schema });
    }
  }
  if (route.access.kind === 'permission') {
    parameters.push({
      name: 'x-organization-id',
      in: 'header',
      required: true,
      description: 'The organization to act in. Membership is verified on every request.',
      schema: { type: 'string', format: 'uuid' },
    });
  }

  const responses: Record<string, JsonSchema> = {
    [route.status]: route.produces
      ? {
          description: 'A file download',
          content: { [route.produces]: { schema: { type: 'string' } } },
        }
      : route.response
        ? {
            description: 'Success',
            content: { 'application/json': { schema: toSchema(route.response, 'output') } },
          }
        : { description: 'Success, with no body' },
  };
  const errors = new Map<number, string[]>();
  const add = (status: number, description: string) =>
    errors.set(status, [...(errors.get(status) ?? []), description]);
  if (route.body || route.query || route.params) add(400, 'VALIDATION_FAILED');
  for (const [status, description] of accessErrors(route.access)) add(status, description);
  for (const extra of route.errors ?? []) add(extra.status, extra.description);
  for (const [status, descriptions] of [...errors].sort(([a], [b]) => a - b)) {
    responses[status] = {
      description: descriptions.join('; '),
      content: { 'application/json': { schema: errorRef } },
    };
  }

  return {
    operationId: route.id,
    summary: route.summary,
    description: `${describeAccess(route.access)}${route.devOnly ? ' Exists only with local development sign-in.' : ''}`,
    tags: [route.tag],
    ...(route.access.kind === 'public' ? { security: [] } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(route.body
      ? {
          requestBody: {
            required: route.bodyRequired ?? false,
            content: { 'application/json': { schema: toSchema(route.body, 'input') } },
          },
        }
      : {}),
    responses,
  };
}

/** Builds the OpenAPI document. Deterministic, so the committed copy can be compared in CI. */
export function buildOpenApiDocument(): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  const sorted = Object.values(routes as Record<string, RouteContract>).sort((a, b) =>
    a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path),
  );
  for (const route of sorted) {
    const operations = (paths[route.path] ??= {});
    operations[route.method.toLowerCase()] = operation(route);
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Unyzo API',
      version: '0.1.0',
      description:
        'Generated from packages/contracts. Do not edit by hand: run `pnpm openapi:generate`.',
    },
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: {
        bearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'A Unyzo session token, or a development token in local development.',
        },
      },
      schemas: { Error: toSchema(errorResponse, 'output') },
    },
  };
}

export function renderOpenApiDocument(): string {
  return `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`;
}
