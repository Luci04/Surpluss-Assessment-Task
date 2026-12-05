import { Injectable } from '@nestjs/common';

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new Error(`${name} must be an integer, got "${raw}"`);
  }
  return value;
}

@Injectable()
export class AppConfig {
  readonly databaseUrl: string;
  readonly port: number;
  readonly workerId: string;
  readonly maxAttempts: number;
  readonly leaseSeconds: number;
  readonly heartbeatSeconds: number;
  readonly pollIntervalMs: number;
  readonly workerConcurrency: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;

  constructor() {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('DATABASE_URL is required');
    }

    this.databaseUrl = databaseUrl;
    this.port = intEnv('PORT', 4000);
    this.workerId =
      process.env.WORKER_ID?.trim() ||
      process.env.HOSTNAME ||
      `worker-${process.pid}`;
    this.maxAttempts = intEnv('MAX_ATTEMPTS', 5);
    this.leaseSeconds = intEnv('LEASE_SECONDS', 12);
    this.heartbeatSeconds = intEnv('HEARTBEAT_SECONDS', 4);
    this.pollIntervalMs = intEnv('POLL_INTERVAL_MS', 500);
    this.workerConcurrency = intEnv('WORKER_CONCURRENCY', 4);
    this.backoffBaseMs = intEnv('BACKOFF_BASE_MS', 1000);
    this.backoffMaxMs = intEnv('BACKOFF_MAX_MS', 30000);

    if (this.maxAttempts < 1) throw new Error('MAX_ATTEMPTS must be >= 1');
    if (this.leaseSeconds < 1) throw new Error('LEASE_SECONDS must be >= 1');
    if (this.heartbeatSeconds < 1) throw new Error('HEARTBEAT_SECONDS must be >= 1');
    if (this.heartbeatSeconds >= this.leaseSeconds) {
      throw new Error(
        'HEARTBEAT_SECONDS must be less than LEASE_SECONDS so a live worker can extend its lease',
      );
    }
    if (this.workerConcurrency < 1) throw new Error('WORKER_CONCURRENCY must be >= 1');
    if (this.backoffBaseMs < 0 || this.backoffMaxMs < this.backoffBaseMs) {
      throw new Error('BACKOFF_MAX_MS must be >= BACKOFF_BASE_MS >= 0');
    }
    if (this.pollIntervalMs < 0) throw new Error('POLL_INTERVAL_MS must be >= 0');
  }
}
