import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Put } from '@nestjs/common';
import { ORGANIZATION_TYPES } from '@unyzo/database';
import { FEATURE_FLAG_KEYS } from '@unyzo/feature-flags';
import { z } from 'zod';
import { RequirePlatformPermission } from '../http/access.js';
import { CorrelationId, CurrentActor, type Actor } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { FeatureFlagsService } from './feature-flags.service.js';

const flagKey = z.enum(FEATURE_FLAG_KEYS);
const setDefault = z.strictObject({ enabled: z.boolean() });
const setOverride = z.discriminatedUnion('targetType', [
  z.strictObject({
    targetType: z.literal('ORGANIZATION'),
    targetValue: z.uuid().toLowerCase(),
    enabled: z.boolean(),
  }),
  z.strictObject({
    targetType: z.literal('COUNTRY'),
    targetValue: z.string().regex(/^[A-Z]{2}$/),
    enabled: z.boolean(),
  }),
  z.strictObject({
    targetType: z.literal('ORGANIZATION_TYPE'),
    targetValue: z.enum(ORGANIZATION_TYPES),
    enabled: z.boolean(),
  }),
]);

@Controller('v1/platform/feature-flags')
@RequirePlatformPermission('platform.feature.manage')
export class PlatformFeatureFlagsController {
  constructor(@Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService) {}

  @Get()
  async list(@CurrentActor() actor: Actor) {
    return { data: await this.flags.list(actor.userId) };
  }

  @Put(':key')
  setDefault(
    @CurrentActor() actor: Actor,
    @Param('key', new ZodPipe(flagKey)) key: z.output<typeof flagKey>,
    @Body(new ZodPipe(setDefault)) body: z.output<typeof setDefault>,
    @CorrelationId() correlationId: string,
  ) {
    return this.flags.setDefault(actor.userId, key, body.enabled, correlationId);
  }

  @Put(':key/overrides')
  setOverride(
    @CurrentActor() actor: Actor,
    @Param('key', new ZodPipe(flagKey)) key: z.output<typeof flagKey>,
    @Body(new ZodPipe(setOverride)) body: z.output<typeof setOverride>,
    @CorrelationId() correlationId: string,
  ) {
    return this.flags.setOverride(actor.userId, key, body, correlationId);
  }

  @Delete(':key/overrides/:id')
  @HttpCode(204)
  removeOverride(
    @CurrentActor() actor: Actor,
    @Param('key', new ZodPipe(flagKey)) key: z.output<typeof flagKey>,
    @Param('id', new ZodPipe(z.uuid())) id: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.flags.removeOverride(actor.userId, key, id, correlationId);
  }
}
