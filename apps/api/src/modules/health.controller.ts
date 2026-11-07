import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import type pg from 'pg';
import { Public } from '../http/access.js';
import { PG_POOL } from '../tokens.js';

@Controller('v1/health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  @Public()
  @Get()
  async health(@Res({ passthrough: true }) response: Response): Promise<{ status: string }> {
    try {
      await this.pool.query('SELECT 1');
      return { status: 'ok' };
    } catch {
      response.status(503);
      return { status: 'degraded' };
    }
  }
}
