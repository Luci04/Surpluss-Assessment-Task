-- CreateTable
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "event_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_by" TEXT,
    "locked_until" TIMESTAMPTZ(6),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_orders" (
    "order_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_orders_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "processing_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "event_id" TEXT NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "worker_id" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL,
    "finished_at" TIMESTAMPTZ(6),
    "result" TEXT NOT NULL,
    "error" TEXT,

    CONSTRAINT "processing_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_event_id_key" ON "webhook_events"("event_id");

-- CreateIndex
CREATE INDEX "webhook_events_status_next_attempt_idx" ON "webhook_events"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "webhook_events_locked_until_idx" ON "webhook_events"("locked_until");

-- CreateIndex
CREATE INDEX "processed_orders_order_id_idx" ON "processed_orders"("order_id");

-- CreateIndex
CREATE INDEX "processing_attempts_event_id_idx" ON "processing_attempts"("event_id");

-- CreateIndex
CREATE UNIQUE INDEX "processing_attempts_event_attempt_key" ON "processing_attempts"("event_id", "attempt_number");

-- AddForeignKey
ALTER TABLE "processing_attempts" ADD CONSTRAINT "processing_attempts_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "webhook_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Status and attempt values the worker state machine actually uses.
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_status_check"
  CHECK ("status" IN ('pending', 'processing', 'completed', 'failed'));

ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_attempt_count_check"
  CHECK ("attempt_count" >= 0 AND "max_attempts" >= 1);

ALTER TABLE "processing_attempts" ADD CONSTRAINT "processing_attempts_result_check"
  CHECK ("result" IN ('running', 'success', 'failure', 'abandoned'));

ALTER TABLE "processing_attempts" ADD CONSTRAINT "processing_attempts_attempt_number_check"
  CHECK ("attempt_number" >= 1);
