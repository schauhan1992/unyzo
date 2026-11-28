import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import type { UnyzoRequest } from './request.js';

export type ApiErrorCode =
  | 'UNAUTHENTICATED'
  | 'AUTH_FLOW_INVALID'
  | 'AUTH_UPSTREAM_FAILED'
  | 'MFA_REQUIRED'
  | 'IDENTITY_NOT_PROVISIONED'
  | 'MICROSOFT_NOT_CONFIGURED'
  | 'MICROSOFT_ACCOUNT_REQUIRED'
  | 'MICROSOFT_UNAVAILABLE'
  | 'CONSENT_FLOW_INVALID'
  | 'CONSENT_NOT_GRANTED'
  | 'MISSING_PERMISSIONS'
  | 'TENANT_MISMATCH'
  | 'TENANT_ALREADY_CONNECTED'
  | 'CONNECTION_INACTIVE'
  | 'NO_DATA'
  | 'VERSION_CONFLICT'
  | 'PRICE_EXISTS'
  | 'INVALID_TRANSITION'
  | 'NOTE_REQUIRED'
  | 'NOT_READY'
  | 'INVITATION_INVALID'
  | 'RELATIONSHIP_EXISTS'
  | 'WRONG_ORGANIZATION_TYPE'
  | 'SIGNED_OFF'
  | 'ORGANIZATION_REQUIRED'
  | 'ORGANIZATION_ACCESS_DENIED'
  | 'PERMISSION_DENIED'
  | 'ROUTE_POLICY_MISSING'
  | 'FEATURE_DISABLED'
  | 'WRITE_ACCESS_NOT_SET_UP'
  | 'INVALID_CHANGE'
  | 'CONNECTION_NOT_READY'
  | 'USER_IN_OPEN_REQUEST'
  | 'OWN_REQUEST'
  | 'NOT_YOURS'
  | 'DRY_RUN_STALE'
  | 'NOTHING_TO_APPROVE'
  | 'APPROVAL_EXPIRED'
  | 'WRITE_ACCESS_NOT_ALLOWED'
  | 'ALREADY_OFFBOARDING'
  | 'TOO_EARLY'
  | 'CHECKLIST_OPEN'
  | 'VALIDATION_FAILED'
  | 'NOT_FOUND'
  | 'CANNOT_SUSPEND_SELF'
  | 'BAD_REQUEST'
  | 'INTERNAL_ERROR';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Every failure leaves the API in one shape, with no stack traces or database messages. */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<UnyzoRequest>();
    const response = http.getResponse<Response>();
    const { status, code, message, details } = this.normalize(exception);

    if (status >= 500) {
      const detail =
        exception instanceof Error ? `${exception.name}: ${exception.message}` : 'Unknown';
      this.logger.error(`${code} correlationId=${request.correlationId} ${detail}`);
    }
    response.status(status).json({
      error: {
        code,
        message,
        correlationId: request.correlationId,
        ...(details === undefined ? {} : { details }),
      },
    });
  }

  private normalize(exception: unknown): {
    status: number;
    code: ApiErrorCode;
    message: string;
    details?: unknown;
  } {
    if (exception instanceof ApiError) {
      return {
        status: exception.status,
        code: exception.code,
        message: exception.message,
        details: exception.details,
      };
    }
    if (exception instanceof HttpException && exception.getStatus() < 500) {
      const status = exception.getStatus();
      return status === 404
        ? { status, code: 'NOT_FOUND', message: 'Not found' }
        : { status, code: 'BAD_REQUEST', message: 'The request could not be processed' };
    }
    return { status: 500, code: 'INTERNAL_ERROR', message: 'Something went wrong on our side' };
  }
}
