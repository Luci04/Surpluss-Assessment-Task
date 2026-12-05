import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfig } from './config/app-config.service';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  const config = app.get(AppConfig);
  app.enableCors();
  app.enableShutdownHooks();
  await app.listen(config.port);
  new Logger('api').log(`listening on ${config.port}`);
}

void bootstrap();
