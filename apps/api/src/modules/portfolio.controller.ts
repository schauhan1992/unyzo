import { Controller, Inject, Logger, Res } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { Response } from 'express';
import { Contract } from '../http/contract.js';
import { streamExport } from '../http/csv-response.js';
import { CorrelationId, CurrentActor, type Actor } from '../http/request.js';
import { PortfolioService } from './portfolio.service.js';

const { getPortfolio, getPortfolioRenewals, exportPortfolio, exportPortfolioRenewals } = routes;

/**
 * A partner's portfolio (ADR-025). The routes need only a signed-in user: every customer's data is
 * read through that person's own live grants, checked per customer.
 */
@Controller()
export class PortfolioController {
  private readonly logger = new Logger('Exports');

  constructor(@Inject(PortfolioService) private readonly portfolio: PortfolioService) {}

  @Contract(getPortfolio)
  list(@CurrentActor() actor: Actor) {
    return this.portfolio.portfolio(actor.userId);
  }

  @Contract(getPortfolioRenewals)
  renewals(@CurrentActor() actor: Actor) {
    return this.portfolio.renewals(actor.userId);
  }

  @Contract(exportPortfolio)
  async exportCustomers(
    @CurrentActor() actor: Actor,
    @CorrelationId() correlationId: string,
    @Res() response: Response,
  ): Promise<void> {
    await streamExport(
      response,
      (sink) => this.portfolio.exportPortfolio(actor.userId, correlationId, sink),
      (error) => this.exportFailed(error, correlationId),
    );
  }

  @Contract(exportPortfolioRenewals)
  async exportRenewals(
    @CurrentActor() actor: Actor,
    @CorrelationId() correlationId: string,
    @Res() response: Response,
  ): Promise<void> {
    await streamExport(
      response,
      (sink) => this.portfolio.exportRenewals(actor.userId, correlationId, sink),
      (error) => this.exportFailed(error, correlationId),
    );
  }

  private exportFailed(error: unknown, correlationId: string): void {
    // The name only: the message could contain exported data.
    this.logger.error(
      `Export failed part-way error=${error instanceof Error ? error.name : 'Unknown'} correlationId=${correlationId}`,
    );
  }
}
