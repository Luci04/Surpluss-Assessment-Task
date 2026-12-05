import { Module } from '@nestjs/common';
import { CoreModule } from '../prisma/prisma.module';
import { EventsController } from './events.controller';
import { EventsService } from './events.service';

@Module({
  imports: [CoreModule],
  controllers: [EventsController],
  providers: [EventsService],
})
export class EventsModule {}
