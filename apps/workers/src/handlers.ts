import type { OutboxHandler } from '@unyzo/outbox';

/**
 * One handler per event type. Empty until the first consumers arrive with the Phase 1 sync jobs
 * (UNY-017), so nothing currently emits events (ADR-006). An event with no handler is marked dead.
 */
export const handlers: Readonly<Record<string, OutboxHandler>> = {};
