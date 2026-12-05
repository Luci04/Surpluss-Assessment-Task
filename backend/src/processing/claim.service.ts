import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { ClaimedEvent } from './claimed-event';

type ClaimRow = {
  id: string;
  event_id: string;
  type: string;
  payload: unknown;
  attempt_count: number;
  max_attempts: number;
};

@Injectable()
export class ClaimService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  /**
   * Claim a batch inside one transaction.
   *
   * Pending events are eligible once next_attempt_at has passed and the row
   * still has budget. Processing events are eligible only after locked_until,
   * which is how a dead worker's event becomes claimable.
   *
   * SKIP LOCKED makes concurrent workers take disjoint rows. The row lock is
   * held only for this short transaction, not for the business action.
   */
  async claim(limit: number, workerId = this.config.workerId): Promise<ClaimedEvent[]> {
    if (limit <= 0) return [];

    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<ClaimRow[]>`
          SELECT id, event_id, type, payload, attempt_count, max_attempts
          FROM webhook_events
          WHERE (
            status = 'pending'
            AND next_attempt_at <= NOW()
            AND attempt_count < max_attempts
          ) OR (
            status = 'processing'
            AND locked_until < NOW()
          )
          ORDER BY next_attempt_at ASC, created_at ASC
          FOR UPDATE SKIP LOCKED
          LIMIT ${limit}
        `;

        const claimed: ClaimedEvent[] = [];
        for (const row of rows) {
          const attemptNumber = row.attempt_count + 1;
          await tx.$executeRaw`
            UPDATE processing_attempts
            SET result = 'abandoned',
                finished_at = NOW(),
                error = COALESCE(error, 'lease expired before the attempt finished')
            WHERE event_id = ${row.event_id}
              AND result = 'running'
          `;
          await tx.$executeRaw`
            UPDATE webhook_events
            SET status = 'processing',
                locked_by = ${workerId},
                locked_until = NOW() + (${this.config.leaseSeconds} * INTERVAL '1 second'),
                attempt_count = ${attemptNumber},
                updated_at = NOW()
            WHERE id = ${row.id}::uuid
          `;
          await tx.$executeRaw`
            INSERT INTO processing_attempts (
              id, event_id, attempt_number, worker_id, started_at, result
            ) VALUES (
              gen_random_uuid(),
              ${row.event_id},
              ${attemptNumber},
              ${workerId},
              NOW(),
              'running'
            )
          `;
          claimed.push({
            id: row.id,
            eventId: row.event_id,
            type: row.type,
            payload: row.payload,
            attemptNumber,
            maxAttempts: row.max_attempts,
            workerId,
          });
        }
        return claimed;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 5_000,
        timeout: 15_000,
      },
    );
  }

  /** Refresh the lease. Returns false when this worker no longer owns the event. */
  async extendLease(eventId: string, workerId: string): Promise<boolean> {
    const updated = await this.prisma.$executeRaw`
      UPDATE webhook_events
      SET locked_until = NOW() + (${this.config.leaseSeconds} * INTERVAL '1 second'),
          updated_at = NOW()
      WHERE event_id = ${eventId}
        AND locked_by = ${workerId}
        AND status = 'processing'
    `;
    return Number(updated) > 0;
  }
}
