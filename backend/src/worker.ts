import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppConfig } from './config/app-config.service';
import { WorkerLoop } from './processing/worker-loop.service';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const loop = app.get(WorkerLoop);
  const config = app.get(AppConfig);
  const logger = new Logger('worker');

  const shutdown = (signal: string) => {
    logger.log(`${signal} received, stopping ${config.workerId} after in-flight attempts`);
    loop.stop();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await loop.run();
  await app.close();
}

void bootstrap();
