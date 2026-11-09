import { randomUUID } from 'node:crypto';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Permission } from '@unyzo/authorization';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { NextFunction, Request, Response } from 'express';

export interface Actor {
  userId: string;
  /** Issuer of the identity behind this request. For Entra sign-in it contains the user's tenant. */
  issuer: string;
}

const ENTRA_ISSUER = /^https:\/\/login\.microsoftonline\.com\/([0-9a-f-]{36})\/v2\.0$/;

/** The Microsoft tenant of the signed-in user, from their validated identity. Null if not Entra. */
export function actorMicrosoftTenant(actor: Actor): string | null {
  return ENTRA_ISSUER.exec(actor.issuer)?.[1] ?? null;
}

export interface UnyzoRequest extends Request {
  correlationId: string;
  actor?: Actor;
  tenant?: TrustedTenantContext;
  permissions?: ReadonlySet<Permission>;
}

const SAFE_CORRELATION_ID = /^[A-Za-z0-9-]{8,64}$/;

export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const supplied = req.header('x-correlation-id');
  // A client value is reused only if it cannot inject content into logs.
  const correlationId = supplied && SAFE_CORRELATION_ID.test(supplied) ? supplied : randomUUID();
  (req as UnyzoRequest).correlationId = correlationId;
  res.setHeader('x-correlation-id', correlationId);
  next();
}

function requestOf(context: ExecutionContext): UnyzoRequest {
  return context.switchToHttp().getRequest<UnyzoRequest>();
}

/** Throwing here means a route read context its access policy never established. */
function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`${name} is not available on this route`);
  return value;
}

export const CurrentActor = createParamDecorator((_: unknown, context: ExecutionContext) =>
  required(requestOf(context).actor, 'Actor'),
);

export const CurrentTenant = createParamDecorator((_: unknown, context: ExecutionContext) =>
  required(requestOf(context).tenant, 'Tenant'),
);

export const CurrentPermissions = createParamDecorator((_: unknown, context: ExecutionContext) =>
  required(requestOf(context).permissions, 'Permissions'),
);

export const CorrelationId = createParamDecorator(
  (_: unknown, context: ExecutionContext) => requestOf(context).correlationId,
);
