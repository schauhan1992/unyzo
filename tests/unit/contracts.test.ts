import { readFile } from 'node:fs/promises';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ALL_CONTROLLERS, CONTRACT_KEY } from '@unyzo/api';
import {
  buildOpenApiDocument,
  renderOpenApiDocument,
  routes,
  type RouteContract,
} from '@unyzo/contracts';
import { lastValueFrom, of } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ResponseContractInterceptor } from '../../apps/api/src/http/contract.js';

const allRoutes = Object.values(routes) as RouteContract[];

/** Every handler Nest would register, with its contract if it has one. */
function handlers() {
  return ALL_CONTROLLERS.flatMap((controller) => {
    const prototype = controller.prototype as unknown as Record<string, unknown>;
    return Object.getOwnPropertyNames(prototype)
      .filter((name) => name !== 'constructor' && typeof prototype[name] === 'function')
      .map((name) => {
        const handler = prototype[name] as object;
        return {
          name: `${controller.name}.${name}`,
          isRoute: Reflect.getMetadata(METHOD_METADATA, handler) !== undefined,
          path: Reflect.getMetadata(PATH_METADATA, handler) as string | undefined,
          contract: Reflect.getMetadata(CONTRACT_KEY, handler) as RouteContract | undefined,
        };
      })
      .filter((handler) => handler.isRoute);
  });
}

describe('route contracts cover the API exactly', () => {
  it('gives every route handler a contract', () => {
    const missing = handlers()
      .filter((handler) => !handler.contract)
      .map((h) => h.name);
    expect(missing).toEqual([]);
  });

  it('uses every contract exactly once', () => {
    const used = handlers().map((handler) => handler.contract?.id);
    expect([...used].sort()).toEqual(allRoutes.map((route) => route.id).sort());
  });

  it('registers each handler at its contract’s path', () => {
    for (const handler of handlers()) {
      expect(handler.path, handler.name).toBe(handler.contract?.path.replace(/\{(\w+)\}/g, ':$1'));
    }
  });
});

describe('the OpenAPI document', () => {
  it('matches the committed copy (run pnpm openapi:generate if this fails)', async () => {
    const committed = await readFile(
      new URL('../../docs/api/openapi.json', import.meta.url),
      'utf8',
    );
    expect(committed.replaceAll('\r\n', '\n')).toBe(renderOpenApiDocument());
  });

  it('is deterministic', () => {
    expect(renderOpenApiDocument()).toBe(renderOpenApiDocument());
  });

  it('has unique operation IDs and documents every path parameter', () => {
    const ids = allRoutes.map((route) => route.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const route of allRoutes) {
      const inPath = [...route.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
      expect(Object.keys(route.params ?? {}).sort(), route.id).toEqual(inPath);
    }
  });

  it('marks only public routes as needing no sign-in', () => {
    const document = buildOpenApiDocument() as {
      paths: Record<string, Record<string, { operationId: string; security?: unknown[] }>>;
    };
    for (const route of allRoutes) {
      const operation = document.paths[route.path]?.[route.method.toLowerCase()];
      expect(operation?.operationId).toBe(route.id);
      expect(operation?.security?.length === 0, route.id).toBe(route.access.kind === 'public');
    }
  });

  it('requires the organization header on every tenant route', () => {
    const document = buildOpenApiDocument() as {
      paths: Record<string, Record<string, { parameters?: { name: string }[] }>>;
    };
    for (const route of allRoutes) {
      const names = (
        document.paths[route.path]?.[route.method.toLowerCase()]?.parameters ?? []
      ).map((parameter) => parameter.name);
      expect(names.includes('x-organization-id'), route.id).toBe(
        route.access.kind === 'permission',
      );
    }
  });
});

describe('response checking', () => {
  const contract: RouteContract = {
    id: 'testRoute',
    method: 'GET',
    path: '/v1/test',
    summary: 'test',
    tag: 'Test',
    access: { kind: 'public' },
    status: 200,
    response: z.strictObject({ id: z.string(), when: z.iso.datetime({ offset: true }) }),
  };

  function run(route: RouteContract, value: unknown) {
    const reflector = { get: () => route } as unknown as Reflector;
    const interceptor = new ResponseContractInterceptor(reflector);
    const context = {
      getHandler: () => () => undefined,
      switchToHttp: () => ({ getRequest: () => ({ correlationId: 'test-correlation' }) }),
    } as unknown as ExecutionContext;
    const next: CallHandler = { handle: () => of(value) };
    return lastValueFrom(interceptor.intercept(context, next));
  }

  it('passes a response that matches, including dates sent as strings', async () => {
    const value = { id: 'a', when: new Date('2026-01-01T00:00:00Z') };
    await expect(run(contract, value)).resolves.toBe(value);
  });

  it.each([
    ['an extra field, which could leak data', { id: 'a', when: new Date(), secret: 'x' }],
    ['a missing field', { id: 'a' }],
    ['a wrong type', { id: 1, when: new Date() }],
  ])('turns %s into a 500', async (_name, value) => {
    await expect(run(contract, value)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    });
  });

  it('rejects a body on a route that promises none', async () => {
    await expect(run({ ...contract, response: null }, { id: 'a' })).rejects.toMatchObject({
      status: 500,
    });
    await expect(run({ ...contract, response: null }, undefined)).resolves.toBeUndefined();
  });
});
