import { Module } from '@nestjs/common';
import { EventsModule } from './events/events.module';
import { HealthController } from './health.controller';
import { CoreModule } from './prisma/prisma.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [CoreModule, WebhooksModule, EventsModule],
  controllers: [HealthController],
})
export class AppModule {}
