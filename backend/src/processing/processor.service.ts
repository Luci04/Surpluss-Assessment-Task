import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { readOrderId, readSimulate } from '../webhooks/webhook.schema';
import { ClaimedEvent } from './claimed-event';
import { ClaimService } from './claim.service';
import { LeaseLostError, ProcessingError, sleep } from './errors';
import { backoffMs, interpretSimulate } from './simulate';

type Tx = Prisma.TransactionClient;

/**
 * Processing protocol:
 * 1. If processed_orders already has this event, do not run the side effect again.
 *    That is the crash-after-write path.
 * 2. Otherwise run the simulator, re-check the lease, then commit processed_orders
 *    on its own. A crash in the gap before status is updated leaves the row in place.
 * 3. Mark the event completed only if this worker still owns the lease.
 *    A worker that lost the lease cannot overwrite the new owner's status.
 */
@Injectable()
export class ProcessorService {
  private readonly logger = new Logger(ProcessorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly claims: ClaimService,
    private readonly config: AppConfig,
  ) {}

  async process(event: ClaimedEvent): Promise<void> {
    const controller = new AbortController();
    const stopHeartbeat = this.startHeartbeat(event, controller);
    try {
      if (await this.hasProcessedOrder(event.eventId)) {
        this.logger.log(
          `eventId=${event.eventId} already has processed_orders; completing without repeating the side effect`,
        );
        await this.completeOwned(event);
        return;
      }

      const orderId = readOrderId(event.payload);
      if (!orderId) {
        throw new ProcessingError('event data.orderId is required', false);
      }

      await this.applySimulation(event, controller.signal);

      const ownsLease = await this.claims.extendLease(event.eventId, event.workerId);
      if (!ownsLease) throw new LeaseLostError();

      await this.insertProcessedOrder(orderId, event.eventId);
      await this.completeOwned(event);
      this.logger.log(
        `eventId=${event.eventId} completed attempt=${event.attemptNumber} worker=${event.workerId}`,
      );
    } catch (error) {
      if (error instanceof LeaseLostError) {
        if (await this.hasProcessedOrder(event.eventId)) {
          await this.completeOwned(event);
        } else {
          await this.abandonAttempt(event, 'lost the lease while processing');
          this.logger.warn(
            `eventId=${event.eventId} attempt=${event.attemptNumber} lost the lease`,
          );
        }
        return;
      }

      const message = error instanceof Error ? error.message : 'unknown processing error';
      const retryable = error instanceof ProcessingError ? error.retryable : true;
      await this.failOwned(event, message, retryable);
    } finally {
      stopHeartbeat();
    }
  }

  private async applySimulation(event: ClaimedEvent, signal: AbortSignal): Promise<void> {
    const outcome = interpretSimulate(readSimulate(event.payload), event.attemptNumber);
    if (outcome.kind === 'fail') {
      throw new ProcessingError(outcome.reason, true);
    }
    if (outcome.kind === 'slow') {
      await sleep(outcome.seconds * 1000, signal);
    }
  }

  private startHeartbeat(event: ClaimedEvent, controller: AbortController): () => void {
    const timer = setInterval(() => {
      void this.claims
        .extendLease(event.eventId, event.workerId)
        .then((ownsLease) => {
          if (!ownsLease) controller.abort();
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.error(`heartbeat failed eventId=${event.eventId}: ${message}`);
        });
    }, this.config.heartbeatSeconds * 1000);
    timer.unref();
    return () => clearInterval(timer);
  }

  private async hasProcessedOrder(eventId: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ event_id: string }[]>`
      SELECT event_id FROM processed_orders WHERE event_id = ${eventId}
    `;
    return rows.length > 0;
  }

  private async insertProcessedOrder(orderId: string, eventId: string): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO processed_orders (order_id, event_id, processed_at)
      VALUES (${orderId}, ${eventId}, NOW())
      ON CONFLICT (event_id) DO NOTHING
    `;
  }

  private async completeOwned(event: ClaimedEvent): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.markCompleted(tx, event);
      await this.markAttempt(tx, event, 'success', null);
    });
  }

  private async failOwned(event: ClaimedEvent, message: string, retryable: boolean): Promise<void> {
    const permanent = !retryable || event.attemptNumber >= event.maxAttempts;
    const delayMs = permanent
      ? 0
      : backoffMs(event.attemptNumber, this.config.backoffBaseMs, this.config.backoffMaxMs);

    const outcome = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.$queryRaw<{ event_id: string }[]>`
        SELECT event_id FROM processed_orders WHERE event_id = ${event.eventId}
      `;
      if (existing.length > 0) {
        await this.markCompleted(tx, event);
        await this.markAttempt(tx, event, 'success', null);
        return 'completed' as const;
      }

      const status = permanent ? 'failed' : 'pending';
      await tx.$executeRaw`
        UPDATE webhook_events
        SET status = ${status},
            next_attempt_at = NOW() + (${delayMs} * INTERVAL '1 millisecond'),
            locked_by = NULL,
            locked_until = NULL,
            last_error = ${message},
            updated_at = NOW()
        WHERE event_id = ${event.eventId}
          AND locked_by = ${event.workerId}
          AND status = 'processing'
      `;
      await this.markAttempt(tx, event, 'failure', message);
      return permanent ? ('failed' as const) : ('retry' as const);
    });

    if (outcome === 'completed') {
      this.logger.log(
        `eventId=${event.eventId} completed from an existing processed_orders row after attempt ${event.attemptNumber} reported: ${message}`,
      );
      return;
    }
    this.logger.warn(
      `eventId=${event.eventId} attempt=${event.attemptNumber} ${outcome === 'failed' ? 'failed permanently' : `retry in ${delayMs}ms`}: ${message}`,
    );
  }

  private async abandonAttempt(event: ClaimedEvent, message: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE processing_attempts
      SET result = 'abandoned',
          finished_at = NOW(),
          error = ${message}
      WHERE event_id = ${event.eventId}
        AND attempt_number = ${event.attemptNumber}
        AND worker_id = ${event.workerId}
        AND result = 'running'
    `;
  }

  private async markCompleted(tx: Tx, event: ClaimedEvent): Promise<void> {
    await tx.$executeRaw`
      UPDATE webhook_events
      SET status = 'completed',
          locked_by = NULL,
          locked_until = NULL,
          last_error = NULL,
          completed_at = COALESCE(completed_at, NOW()),
          updated_at = NOW()
      WHERE event_id = ${event.eventId}
        AND locked_by = ${event.workerId}
        AND status = 'processing'
    `;
  }

  private async markAttempt(
    tx: Tx,
    event: ClaimedEvent,
    result: 'success' | 'failure',
    error: string | null,
  ): Promise<void> {
    await tx.$executeRaw`
      UPDATE processing_attempts
      SET result = ${result},
          finished_at = NOW(),
          error = ${error}
      WHERE event_id = ${event.eventId}
        AND attempt_number = ${event.attemptNumber}
        AND worker_id = ${event.workerId}
        AND result = 'running'
    `;
  }
}
