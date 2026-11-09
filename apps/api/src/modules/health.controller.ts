import { Controller, Inject, Res } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { Response } from 'express';
import type pg from 'pg';
import { Contract } from '../http/contract.js';
import { PG_POOL } from '../tokens.js';

@Controller()
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  @Contract(routes.health)
  async health(
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ status: 'ok' | 'degraded' }> {
    try {
      await this.pool.query('SELECT 1');
      return { status: 'ok' };
    } catch {
      response.status(503);
      return { status: 'degraded' };
    }
  }
}
