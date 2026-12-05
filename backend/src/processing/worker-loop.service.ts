import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config/app-config.service';
import { sleep } from './errors';
import { ClaimedEvent } from './claimed-event';
import { ClaimService } from './claim.service';
import { ProcessorService } from './processor.service';

@Injectable()
export class WorkerLoop {
  private readonly logger = new Logger(WorkerLoop.name);
  private inFlight = 0;
  private stopping = false;

  constructor(
    private readonly claims: ClaimService,
    private readonly processor: ProcessorService,
    private readonly config: AppConfig,
  ) {}

  get active(): number {
    return this.inFlight;
  }

  stop(): void {
    this.stopping = true;
  }

  async run(): Promise<void> {
    this.logger.log(
      `worker ${this.config.workerId} started concurrency=${this.config.workerConcurrency} lease=${this.config.leaseSeconds}s`,
    );
    while (!this.stopping) {
      const claimed = await this.tick();
      if (this.stopping) break;
      if (claimed === 0) {
        await sleep(this.config.pollIntervalMs);
      } else if (this.inFlight >= this.config.workerConcurrency) {
        await sleep(20);
      }
    }
    while (this.inFlight > 0) {
      await sleep(50);
    }
    this.logger.log(`worker ${this.config.workerId} stopped`);
  }

  /** Claim available slots and start them. Returns how many were claimed. */
  async tick(): Promise<number> {
    const slots = this.config.workerConcurrency - this.inFlight;
    if (slots <= 0) return 0;

    let claimed: ClaimedEvent[] = [];
    try {
      claimed = await this.claims.claim(slots);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`claim failed: ${message}`);
      return 0;
    }

    if (claimed.length > 0) {
      this.logger.log(
        `claimed ${claimed.map((event) => `${event.eventId}#${event.attemptNumber}`).join(', ')}`,
      );
    }

    for (const event of claimed) {
      this.inFlight += 1;
      void this.processor
        .process(event)
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.stack ?? error.message : String(error);
          this.logger.error(`unhandled processing error eventId=${event.eventId}: ${message}`);
        })
        .finally(() => {
          this.inFlight -= 1;
        });
    }
    return claimed.length;
  }
}
