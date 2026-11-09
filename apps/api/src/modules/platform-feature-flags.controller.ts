import { Body, Controller, Inject, Param } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CorrelationId, CurrentActor, type Actor } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { FeatureFlagsService } from './feature-flags.service.js';

const { setFeatureFlagDefault, setFeatureFlagOverride, removeFeatureFlagOverride } = routes;
type FlagKey = z.output<typeof setFeatureFlagDefault.params.key>;

/** Every route here requires the platform permission, enforced through its contract. */
@Controller()
export class PlatformFeatureFlagsController {
  constructor(@Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService) {}

  @Contract(routes.listFeatureFlags)
  async list(@CurrentActor() actor: Actor) {
    return { data: await this.flags.list(actor.userId) };
  }

  @Contract(setFeatureFlagDefault)
  setDefault(
    @CurrentActor() actor: Actor,
    @Param('key', new ZodPipe(setFeatureFlagDefault.params.key)) key: FlagKey,
    @Body(new ZodPipe(setFeatureFlagDefault.body))
    body: z.output<typeof setFeatureFlagDefault.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.flags.setDefault(actor.userId, key, body.enabled, correlationId);
  }

  @Contract(setFeatureFlagOverride)
  setOverride(
    @CurrentActor() actor: Actor,
    @Param('key', new ZodPipe(setFeatureFlagOverride.params.key)) key: FlagKey,
    @Body(new ZodPipe(setFeatureFlagOverride.body))
    body: z.output<typeof setFeatureFlagOverride.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.flags.setOverride(actor.userId, key, body, correlationId);
  }

  @Contract(removeFeatureFlagOverride)
  removeOverride(
    @CurrentActor() actor: Actor,
    @Param('key', new ZodPipe(removeFeatureFlagOverride.params.key)) key: FlagKey,
    @Param('id', new ZodPipe(removeFeatureFlagOverride.params.id)) id: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.flags.removeOverride(actor.userId, key, id, correlationId);
  }
}
