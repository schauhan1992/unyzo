import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AccessGuard } from '@unyzo/api';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';

describe('AccessGuard', () => {
  it('denies a route that declares no access policy', async () => {
    const authProvider = { authenticate: () => Promise.resolve(null) };
    const guard = new AccessGuard(new Reflector(), authProvider, {} as pg.Pool);
    class UndecoratedController {
      handler(): void {
        // Intentionally has no access decorator.
      }
    }
    const context = {
      getHandler: () => UndecoratedController.prototype.handler,
      getClass: () => UndecoratedController,
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).rejects.toMatchObject({
      status: 403,
      code: 'ROUTE_POLICY_MISSING',
    });
  });
});
