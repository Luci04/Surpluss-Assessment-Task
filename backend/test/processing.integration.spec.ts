import 'reflect-metadata';
import { execFileSync } from 'child_process';
import path from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { ClaimService } from '../src/processing/claim.service';
import { ProcessingModule } from '../src/processing/processing.module';
import { ProcessorService } from '../src/processing/processor.service';
import { sleep } from '../src/processing/errors';
import { WorkerLoop } from '../src/processing/worker-loop.service';

const backendRoot = path.join(__dirname, '..');

type WebhookBody = {
  eventId: string;
  type?: string;
  data?: Record<string, unknown>;
};

describe('webhook processing', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let prisma: PrismaService;
  let claims: ClaimService;
  let processor: ProcessorService;
  let loop: WorkerLoop;
  let server: ReturnType<INestApplication['getHttpServer']>;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const connectionUri = container.getConnectionUri();
    process.env.DATABASE_URL = connectionUri.includes('?')
      ? `${connectionUri}&connection_limit=5`
      : `${connectionUri}?connection_limit=5`;
    process.env.MAX_ATTEMPTS = '3';
    process.env.LEASE_SECONDS = '30';
    process.env.HEARTBEAT_SECONDS = '10';
    process.env.POLL_INTERVAL_MS = '20';
    process.env.WORKER_CONCURRENCY = '4';
    process.env.BACKOFF_BASE_MS = '20';
    process.env.BACKOFF_MAX_MS = '200';
    process.env.WORKER_ID = 'test-worker';

    execFileSync(path.join(backendRoot, 'node_modules', '.bin', 'prisma'), ['migrate', 'deploy'], {
      cwd: backendRoot,
      env: process.env,
      stdio: 'inherit',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, ProcessingModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);
    claims = app.get(ClaimService);
    processor = app.get(ProcessorService);
    loop = app.get(WorkerLoop);
  }, 180000);

  afterAll(async () => {
    if (app) await app.close();
    if (container) await container.stop();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE processing_attempts, webhook_events, processed_orders RESTART IDENTITY CASCADE',
    );
  });

  it('accepts simultaneous deliveries once and ignores a later different payload', async () => {
    const first = {
      eventId: 'evt_dup',
      type: 'order.created',
      data: { orderId: 'ORD-1001', customerId: 'CUS-42', simulate: 'ok' },
    };
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => request(server).post('/webhooks').send(first)),
    );

    expect(responses.every((response) => response.status === 202)).toBe(true);
    expect(responses.filter((response) => response.body.duplicate === false)).toHaveLength(1);
    expect(await prisma.webhookEvent.count({ where: { eventId: 'evt_dup' } })).toBe(1);

    const changed = await request(server)
      .post('/webhooks')
      .send({
        eventId: 'evt_dup',
        type: 'order.created',
        data: { orderId: 'ORD-OTHER', simulate: 'always_fail' },
      })
      .expect(202);
    expect(changed.body.duplicate).toBe(true);

    const event = await waitForTerminal(loop, prisma, 'evt_dup');
    const orders = await prisma.processedOrder.findMany({ where: { eventId: 'evt_dup' } });
    expect(event.status).toBe('completed');
    expect(orders).toEqual([
      expect.objectContaining({ orderId: 'ORD-1001', eventId: 'evt_dup' }),
    ]);
  });

  it('does not let two workers claim the same events', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        post(server, { eventId: `parallel_${index}`, data: { orderId: `ORD-${index}` } }),
      ),
    );

    const [first, second] = await Promise.all([
      claims.claim(8, 'worker-1'),
      claims.claim(8, 'worker-2'),
    ]);
    const claimed = [...first, ...second];
    const ids = claimed.map((event) => event.eventId);

    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(8);

    await Promise.all(claimed.map((event) => processor.process(event)));
    expect(await prisma.processedOrder.count()).toBe(8);
    expect(await prisma.webhookEvent.count({ where: { status: 'completed' } })).toBe(8);
  });

  it('skips an event another transaction currently holds', async () => {
    await post(server, { eventId: 'locked-event', data: { orderId: 'ORD-LOCK' } });

    let releaseHold = () => {};
    const holdReleased = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let lockAcquired = () => {};
    const locked = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });

    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM webhook_events WHERE event_id = 'locked-event' FOR UPDATE
      `;
      lockAcquired();
      await holdReleased;
    });

    try {
      await locked;
      const skipped = await claims.claim(5, 'worker-b');
      expect(skipped).toHaveLength(0);
    } finally {
      releaseHold();
    }
    await holder;

    const after = await claims.claim(5, 'worker-b');
    expect(after.map((event) => event.eventId)).toEqual(['locked-event']);
  });

  it('retries a temporary failure and writes the order once', async () => {
    await post(server, {
      eventId: 'evt_retry',
      data: { orderId: 'ORD-RETRY', simulate: 'fail_then_succeed:2' },
    });

    const event = await waitForTerminal(loop, prisma, 'evt_retry');
    const attempts = await prisma.processingAttempt.findMany({
      where: { eventId: 'evt_retry' },
      orderBy: { attemptNumber: 'asc' },
    });

    expect(event.status).toBe('completed');
    expect(event.attemptCount).toBe(3);
    expect(attempts.map((attempt) => attempt.result)).toEqual(['failure', 'failure', 'success']);
    expect(attempts[0].error).toContain('simulated failure');
    expect(attempts[2].finishedAt).not.toBeNull();
    expect(await prisma.processedOrder.count({ where: { eventId: 'evt_retry' } })).toBe(1);
  });

  it('stops retrying an event that always fails', async () => {
    await post(server, {
      eventId: 'evt_fail',
      data: { orderId: 'ORD-FAIL', simulate: 'always_fail' },
    });

    const event = await waitForTerminal(loop, prisma, 'evt_fail');
    expect(event.status).toBe('failed');
    expect(event.attemptCount).toBe(3);
    expect(event.lastError).toContain('always_fail');
    expect(await prisma.processedOrder.count({ where: { eventId: 'evt_fail' } })).toBe(0);
    expect(await prisma.processingAttempt.count({ where: { eventId: 'evt_fail' } })).toBe(3);
  });

  it('fails permanently when fail_then_succeed asks for more attempts than the budget', async () => {
    await post(server, {
      eventId: 'evt_over_cap',
      data: { orderId: 'ORD-CAP', simulate: 'fail_then_succeed:9' },
    });

    const event = await waitForTerminal(loop, prisma, 'evt_over_cap');
    expect(event.status).toBe('failed');
    expect(event.attemptCount).toBe(3);
    expect(await prisma.processedOrder.count()).toBe(0);
  });

  it('processes independent slow events concurrently', async () => {
    await post(server, { eventId: 'slow-1', data: { orderId: 'ORD-S1', simulate: 'slow:0.6' } });
    await post(server, { eventId: 'slow-2', data: { orderId: 'ORD-S2', simulate: 'slow:0.6' } });
    const claimed = await claims.claim(2, 'worker-1');
    expect(claimed).toHaveLength(2);

    const started = Date.now();
    await Promise.all(claimed.map((event) => processor.process(event)));
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(1100);
    expect(await prisma.processedOrder.count()).toBe(2);
  });

  it('recovers a dead worker without a second processed order', async () => {
    await post(server, { eventId: 'crash-before', data: { orderId: 'ORD-BEFORE', simulate: 'ok' } });
    const crashed = await claims.claim(1, 'worker-a');
    expect(crashed).toHaveLength(1);
    await expireLease('crash-before');

    const recovered = await claims.claim(1, 'worker-b');
    expect(recovered.map((event) => [event.eventId, event.attemptNumber, event.workerId])).toEqual([
      ['crash-before', 2, 'worker-b'],
    ]);
    await processor.process(recovered[0]);

    const beforeAttempts = await prisma.processingAttempt.findMany({
      where: { eventId: 'crash-before' },
      orderBy: { attemptNumber: 'asc' },
    });
    expect(beforeAttempts.map((attempt) => attempt.result)).toEqual(['abandoned', 'success']);
    expect(await prisma.processedOrder.count({ where: { eventId: 'crash-before' } })).toBe(1);

    await post(server, {
      eventId: 'crash-after',
      data: { orderId: 'ORD-AFTER', simulate: 'slow:30' },
    });
    const afterClaim = await claims.claim(1, 'worker-a');
    expect(afterClaim[0].attemptNumber).toBe(1);
    await prisma.$executeRaw`
      INSERT INTO processed_orders (order_id, event_id, processed_at)
      VALUES ('ORD-AFTER', 'crash-after', NOW())
    `;
    await expireLease('crash-after');

    const resumed = await claims.claim(1, 'worker-b');
    const resumedAt = Date.now();
    await processor.process(resumed[0]);

    expect(Date.now() - resumedAt).toBeLessThan(5_000);
    const orders = await prisma.processedOrder.findMany({ where: { eventId: 'crash-after' } });
    expect(orders).toHaveLength(1);
    expect(orders[0].orderId).toBe('ORD-AFTER');
    const event = await prisma.webhookEvent.findUniqueOrThrow({ where: { eventId: 'crash-after' } });
    expect(event.status).toBe('completed');
  });

  it('gives a manual retry a fresh budget without resetting attempt numbers', async () => {
    await post(server, {
      eventId: 'evt_manual',
      data: { orderId: 'ORD-MANUAL', simulate: 'always_fail' },
    });
    const failed = await waitForTerminal(loop, prisma, 'evt_manual');
    expect(failed.attemptCount).toBe(3);

    await request(server).post('/events/missing/retry').expect(404);
    const raced = await Promise.all([
      request(server).post('/events/evt_manual/retry'),
      request(server).post('/events/evt_manual/retry'),
    ]);
    expect(raced.map((response) => response.status).sort((left, right) => left - right)).toEqual([
      200, 409,
    ]);

    const requeued = await prisma.webhookEvent.findUniqueOrThrow({ where: { eventId: 'evt_manual' } });
    expect(requeued.status).toBe('pending');
    expect(requeued.attemptCount).toBe(3);
    expect(requeued.maxAttempts).toBe(6);

    const again = await waitForTerminal(loop, prisma, 'evt_manual');
    const attempts = await prisma.processingAttempt.findMany({
      where: { eventId: 'evt_manual' },
      orderBy: { attemptNumber: 'asc' },
    });
    expect(again.status).toBe('failed');
    expect(again.attemptCount).toBe(6);
    expect(attempts.map((attempt) => attempt.attemptNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await prisma.processedOrder.count({ where: { eventId: 'evt_manual' } })).toBe(0);
  });

  it('does not retry a poison event that can never succeed', async () => {
    await post(server, { eventId: 'poison', data: { customerId: 'CUS-1' } });
    const event = await waitForTerminal(loop, prisma, 'poison');
    expect(event.status).toBe('failed');
    expect(event.attemptCount).toBe(1);
    expect(event.lastError).toContain('orderId');
    expect(await prisma.processedOrder.count({ where: { eventId: 'poison' } })).toBe(0);
  });

  async function expireLease(eventId: string): Promise<void> {
    await prisma.$executeRaw`
      UPDATE webhook_events
      SET locked_until = NOW() - INTERVAL '1 minute'
      WHERE event_id = ${eventId}
    `;
  }
});

function post(
  server: ReturnType<INestApplication['getHttpServer']>,
  body: WebhookBody,
): Promise<request.Response> {
  return request(server)
    .post('/webhooks')
    .send({ type: 'order.created', ...body, data: body.data ?? {} })
    .expect(202);
}

async function waitForTerminal(loop: WorkerLoop, prisma: PrismaService, eventId: string) {
  const started = Date.now();
  while (Date.now() - started < 20_000) {
    await loop.tick();
    const event = await prisma.webhookEvent.findUnique({ where: { eventId } });
    if (
      event &&
      (event.status === 'completed' || event.status === 'failed') &&
      loop.active === 0
    ) {
      return event;
    }
    await sleep(25);
  }
  const event = await prisma.webhookEvent.findUnique({ where: { eventId } });
  throw new Error(
    `timed out waiting for ${eventId} (status=${event?.status ?? 'missing'}, inFlight=${loop.active})`,
  );
}
