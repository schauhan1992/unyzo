import { Body, Controller, Inject } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CorrelationId, CurrentActor, type Actor } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { PlatformOptimizationService } from './platform-optimization.service.js';

const { getPlatformOptimizationSettings, setPlatformOptimizationSettings } = routes;

/** Platform optimization defaults (ADR-022). The platform permission is enforced by the contracts. */
@Controller()
export class PlatformOptimizationController {
  constructor(
    @Inject(PlatformOptimizationService) private readonly settings: PlatformOptimizationService,
  ) {}

  @Contract(getPlatformOptimizationSettings)
  get(@CurrentActor() actor: Actor) {
    return this.settings.get(actor.userId);
  }

  @Contract(setPlatformOptimizationSettings)
  set(
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(setPlatformOptimizationSettings.body))
    body: z.output<typeof setPlatformOptimizationSettings.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.settings.set(actor.userId, body, correlationId);
  }
}
