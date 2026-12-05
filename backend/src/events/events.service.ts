import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';

const STATUSES = ['pending', 'processing', 'completed', 'failed'] as const;
type StatusName = (typeof STATUSES)[number];

export type AttemptView = {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: string;
  error: string | null;
};

export type EventView = {
  eventId: string;
  type: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  lockedBy: string | null;
  lockedUntil: string | null;
  nextAttemptAt: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  payload?: Prisma.JsonValue;
  attempts?: AttemptView[];
};

@Injectable()
export class EventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async list(params: { limit: number; offset: number; status?: string }): Promise<{
    total: number;
    counts: Record<StatusName, number>;
    events: EventView[];
  }> {
    const where = params.status ? { status: params.status } : {};
    const [total, grouped, events] = await Promise.all([
      this.prisma.webhookEvent.count({ where }),
      this.prisma.webhookEvent.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.webhookEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: params.limit,
        skip: params.offset,
      }),
    ]);

    const counts: Record<StatusName, number> = {
      pending: 0,
      processing: 0,
      completed: 0,
      failed: 0,
    };
    for (const row of grouped) {
      if (isStatus(row.status)) counts[row.status] = row._count._all;
    }

    return {
      total,
      counts,
      events: events.map((event) => this.toView(event)),
    };
  }

  async get(eventId: string): Promise<EventView> {
    const event = await this.prisma.webhookEvent.findUnique({
      where: { eventId },
      include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
    });
    if (!event) throw new NotFoundException(`event ${eventId} not found`);
    return this.toView(event, event.attempts);
  }

  /**
   * Failed events get a new budget of MAX_ATTEMPTS on top of the attempts
   * already used. attempt_count is not reset, so attempt numbers keep climbing.
   */
  async retry(eventId: string): Promise<{ eventId: string; status: 'pending'; maxAttempts: number; attemptCount: number }> {
    const updated = await this.prisma.$queryRaw<
      { event_id: string; max_attempts: number; attempt_count: number }[]
    >`
      UPDATE webhook_events
      SET status = 'pending',
          max_attempts = attempt_count + ${this.config.maxAttempts},
          next_attempt_at = NOW(),
          locked_by = NULL,
          locked_until = NULL,
          last_error = NULL,
          updated_at = NOW()
      WHERE event_id = ${eventId}
        AND status = 'failed'
      RETURNING event_id, max_attempts, attempt_count
    `;

    if (updated.length === 0) {
      const existing = await this.prisma.webhookEvent.findUnique({ where: { eventId } });
      if (!existing) throw new NotFoundException(`event ${eventId} not found`);
      throw new ConflictException(
        `event ${eventId} is ${existing.status}; only a permanently failed event can be retried`,
      );
    }

    return {
      eventId,
      status: 'pending',
      maxAttempts: updated[0].max_attempts,
      attemptCount: updated[0].attempt_count,
    };
  }

  private toView(
    event: {
      eventId: string;
      type: string;
      status: string;
      attemptCount: number;
      maxAttempts: number;
      lastError: string | null;
      lockedBy: string | null;
      lockedUntil: Date | null;
      nextAttemptAt: Date;
      createdAt: Date;
      updatedAt: Date;
      completedAt: Date | null;
      payload: Prisma.JsonValue;
    },
    attempts?: {
      attemptNumber: number;
      workerId: string;
      startedAt: Date;
      finishedAt: Date | null;
      result: string;
      error: string | null;
    }[],
  ): EventView {
    const view: EventView = {
      eventId: event.eventId,
      type: event.type,
      status: event.status,
      attemptCount: event.attemptCount,
      maxAttempts: event.maxAttempts,
      lastError: event.lastError,
      lockedBy: event.lockedBy,
      lockedUntil: iso(event.lockedUntil),
      nextAttemptAt: event.nextAttemptAt.toISOString(),
      createdAt: event.createdAt.toISOString(),
      updatedAt: event.updatedAt.toISOString(),
      completedAt: iso(event.completedAt),
    };
    if (attempts) {
      view.payload = event.payload;
      view.attempts = attempts.map((attempt) => ({
        attemptNumber: attempt.attemptNumber,
        workerId: attempt.workerId,
        startedAt: attempt.startedAt.toISOString(),
        finishedAt: iso(attempt.finishedAt),
        result: attempt.result,
        error: attempt.error,
      }));
    }
    return view;
  }
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function isStatus(value: string): value is StatusName {
  return (STATUSES as readonly string[]).includes(value);
}
