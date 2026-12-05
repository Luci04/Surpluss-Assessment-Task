import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { WebhookBody, webhookBodySchema } from './webhook.schema';
import { AcceptResult, WebhooksService } from './webhooks.service';

@Controller()
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post('webhooks')
  @HttpCode(202)
  accept(
    @Body(new ZodValidationPipe(webhookBodySchema)) body: WebhookBody,
  ): Promise<AcceptResult> {
    return this.webhooks.accept(body);
  }
}
