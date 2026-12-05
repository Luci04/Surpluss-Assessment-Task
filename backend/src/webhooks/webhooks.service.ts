import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookBody, storedPayload } from './webhook.schema';

export type AcceptResult = {
  accepted: true;
  eventId: string;
  duplicate: boolean;
};

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  /**
   * Persist first, then the controller acknowledges with 202.
   * Concurrent deliveries of the same eventId collapse on the unique key.
   * The losing insert is ignored, including when its payload differs.
   */
  async accept(body: WebhookBody): Promise<AcceptResult> {
    const payload = storedPayload(body);
    const inserted = await this.prisma.$queryRaw<{ event_id: string }[]>`
      INSERT INTO webhook_events (
        id,
        event_id,
        type,
        payload,
        status,
        attempt_count,
        max_attempts,
        next_attempt_at,
        created_at,
        updated_at
      ) VALUES (
        gen_random_uuid(),
        ${body.eventId},
        ${body.type},
        ${JSON.stringify(payload)}::jsonb,
        'pending',
        0,
        ${this.config.maxAttempts},
        NOW(),
        NOW(),
        NOW()
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id
    `;

    const duplicate = inserted.length === 0;
    if (duplicate) {
      this.logger.log(`duplicate delivery ignored eventId=${body.eventId}`);
    } else {
      this.logger.log(`accepted eventId=${body.eventId} type=${body.type}`);
    }

    return { accepted: true, eventId: body.eventId, duplicate };
  }
}
