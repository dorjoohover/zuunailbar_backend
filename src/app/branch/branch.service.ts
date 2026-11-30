import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { BranchDto } from './branch.dto';
import { BranchDao } from './branch.dao';
import { AppUtils } from 'src/core/utils/app.utils';
import { getDefinedKeys, STATUS } from 'src/base/constants';
import { PaginationDto, SearchDto } from 'src/common/decorator/pagination.dto';
import { applyDefaultStatusFilter } from 'src/utils/global.service';
import { BranchServiceService } from '../branch_service/branch_service.service';
import { User } from '../user/user.entity';
import { UserService } from '../user/user.service';

@Injectable()
export class BranchService {
  constructor(
    private readonly dao: BranchDao,
    @Inject(forwardRef(() => BranchServiceService))
    private service: BranchServiceService,
    @Inject(forwardRef(() => UserService))
    private user: UserService,
    // Booking/Schedule модулийг import хийвэл модулийн тойрог үүсдэг тул runtime-д авна.
    private moduleRef: ModuleRef,
  ) {}
  public async create(dto: BranchDto, merchant: string, user: User) {
    const res = await this.dao.add({
      ...dto,
      id: AppUtils.uuid4(),
      merchant_id: merchant,
      user_id: null,
      status: STATUS.Active,
    });
    await this.service.updateByService(res, user);
    await this.syncOrderDays(dto.order_days);
    return res;
  }

  /** Шинэ хоног нь ерөнхий цонхноос урт бол цонхыг сунгаж, нэмэгдсэн өдрүүдийн хуваарийг шууд үүсгэнэ. */
  private async syncOrderDays(days?: number) {
    const value = Number(days);
    if (!Number.isInteger(value) || value < 1) return;
    await this.dao.extendAvailabilityDays(value);
    // Файлын түвшинд import хийвэл require тойрог үүсч OrderService-ийн хамаарал undefined болдог.
    const { BookingService } = await import('../booking/booking.service');
    const { ScheduleService } = await import('../schedule/schedule.service');
    await this.moduleRef
      .get(BookingService, { strict: false })
      .ensureAvailabilityWindow();
    await this.moduleRef
      .get(ScheduleService, { strict: false })
      .ensureAvailabilityWindow();
  }
  async findOne(id: string) {
    return await this.dao.getById(id);
  }
  async findByMerchant(id: string) {
    return await this.dao.getByMerchant(id);
  }

  public async find(pg: PaginationDto, role: number) {
    return await this.dao.list(applyDefaultStatusFilter(pg, role));
  }
  public async search(filter: SearchDto, merchant: string) {
    return await this.dao.search({
      ...filter,
      merchant,
      status: STATUS.Active,
    });
  }
  public async update(id: string, dto: BranchDto) {
    const res = await this.dao.update({ ...dto, id }, getDefinedKeys(dto));
    await this.user.updateBranch(id);
    await this.syncOrderDays(dto.order_days);
    return res;
  }

  public async remove(id: string) {
    const res = await this.dao.remove(id);
    return res;
  }
}
