import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { EventsService } from './events.service';

const STATUSES = new Set(['pending', 'processing', 'completed', 'failed']);

@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  list(
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
    @Query('status') status?: string,
  ) {
    const limit = parseBounded(limitRaw, 100, 1, 1000, 'limit');
    const offset = parseBounded(offsetRaw, 0, 0, 1_000_000, 'offset');
    if (status !== undefined && status !== '' && !STATUSES.has(status)) {
      throw new BadRequestException(`status must be one of ${[...STATUSES].join(', ')}`);
    }
    return this.events.list({
      limit,
      offset,
      status: status ? status : undefined,
    });
  }

  @Get(':eventId')
  get(@Param('eventId') eventId: string) {
    return this.events.get(eventId);
  }

  @Post(':eventId/retry')
  @HttpCode(200)
  retry(@Param('eventId') eventId: string) {
    return this.events.retry(eventId);
  }
}

function parseBounded(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}
