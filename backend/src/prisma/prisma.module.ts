import { Module } from '@nestjs/common';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from './prisma.service';

@Module({
  providers: [AppConfig, PrismaService],
  exports: [AppConfig, PrismaService],
})
export class CoreModule {}
