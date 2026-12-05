import { Module } from '@nestjs/common';
import { CoreModule } from '../prisma/prisma.module';
import { ClaimService } from './claim.service';
import { ProcessorService } from './processor.service';
import { WorkerLoop } from './worker-loop.service';

@Module({
  imports: [CoreModule],
  providers: [ClaimService, ProcessorService, WorkerLoop],
  exports: [ClaimService, ProcessorService, WorkerLoop],
})
export class ProcessingModule {}
