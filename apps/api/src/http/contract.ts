import {
  applyDecorators,
  type CallHandler,
  type ExecutionContext,
  HttpCode,
  Inject,
  Injectable,
  Logger,
  type NestInterceptor,
  RequestMapping,
  RequestMethod,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { HttpMethod, RouteContract } from '@unyzo/contracts';
import { map, type Observable } from 'rxjs';
import { POLICY_KEY } from './access.js';
import { ApiError } from './errors.js';
import type { UnyzoRequest } from './request.js';

export const CONTRACT_KEY = 'unyzo:route-contract';

const METHODS: Record<HttpMethod, RequestMethod> = {
  GET: RequestMethod.GET,
  POST: RequestMethod.POST,
  PUT: RequestMethod.PUT,
  DELETE: RequestMethod.DELETE,
};

/**
 * Binds a handler to its route contract. The path, method, status and access rule all come from the
 * contract, so the running API cannot disagree with the OpenAPI document (ADR-008).
 */
export function Contract(route: RouteContract) {
  return applyDecorators(
    SetMetadata(CONTRACT_KEY, route),
    SetMetadata(POLICY_KEY, route.access),
    RequestMapping({
      path: route.path.replace(/\{(\w+)\}/g, ':$1'),
      method: METHODS[route.method],
    }),
    HttpCode(route.status),
  );
}

/**
 * Outside production, checks every response against its contract. A mismatch becomes a 500, so any
 * test that calls the route also proves the API returns what the OpenAPI document promises.
 */
@Injectable()
export class ResponseContractInterceptor implements NestInterceptor {
  private readonly logger = new Logger('ResponseContract');

  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const route = this.reflector.get<RouteContract | undefined>(CONTRACT_KEY, context.getHandler());
    const request = context.switchToHttp().getRequest<UnyzoRequest>();
    return next.handle().pipe(
      map((value: unknown) => {
        if (!route) return value;
        const problem = this.check(route, value);
        if (problem) {
          this.logger.error(
            `Response for ${route.id} breaks its contract: ${problem} correlationId=${request.correlationId}`,
          );
          throw new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong on our side');
        }
        return value;
      }),
    );
  }

  private check(route: RouteContract, value: unknown): string | null {
    // A file download is written by the handler itself, which returns nothing.
    if (route.produces) return value === undefined ? null : 'expected the handler to stream';
    if (route.response === null) return value === undefined ? null : 'expected no body';
    // Compare what the client will receive: dates become strings, undefined fields disappear.
    const sent: unknown = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    const result = route.response.safeParse(sent);
    if (result.success) return null;
    // Field paths only: values may be personal data.
    return result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.code}`)
      .join(', ');
  }
}
