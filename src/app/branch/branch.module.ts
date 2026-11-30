import { forwardRef, Module } from '@nestjs/common';
import { BranchService } from './branch.service';
import { BranchController } from './branch.controller';
import { AppDbModule } from 'src/core/db/database.module';
import { BaseModule } from 'src/base/base.module';
import { BranchDao } from './branch.dao';
import { BranchServiceModule } from '../branch_service/branch_service.module';
import { UserModule } from '../user/user.module';
import { BookingModule } from '../booking/booking.module';
import { ScheduleModule } from '../schedule/schedule.module';

@Module({
  imports: [
    AppDbModule,
    BaseModule,
    forwardRef(() => BranchServiceModule),
    forwardRef(() => UserModule),
    forwardRef(() => BookingModule),
    forwardRef(() => ScheduleModule),
  ],
  controllers: [BranchController],
  providers: [BranchService, BranchDao],
  exports: [BranchService],
})
export class BranchModule {}
