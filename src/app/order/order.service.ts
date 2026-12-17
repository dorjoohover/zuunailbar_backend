import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { AvailableTimeDto, OrderDto } from './order.dto';
import { OrdersDao } from './order.dao';
import { PaginationDto } from 'src/common/decorator/pagination.dto';
import { applyDefaultStatusFilter } from 'src/utils/global.service';
import {
  ADMIN,
  CLIENT,
  EMPLOYEE,
  ENDTIME,
  getDefinedKeys,
  MANAGER,
  mnDate,
  OrderStatus,
  PAYMENT_STATUS,
  PaymentMethod,
  SALARY_LOG_STATUS,
  STARTTIME,
  STATUS,
  timeToDecimal,
  toTimeString,
  toYMD,
  UserLevel,
  usernameFormatter,
  UserStatus,
  VOUCHER,
} from 'src/base/constants';
import { AppUtils } from 'src/core/utils/app.utils';
import { OrderDetailService } from '../order_detail/order_detail.service';
import { ServiceService } from '../service/service.service';
import { Order, Slot } from './order.entity';
import { QpayService } from './qpay.service';
import { ExcelService } from 'src/excel.service';
import { Response } from 'express';
import { UserService } from '../user/user.service';
import { MobileFormat, MobileParser } from 'src/common/formatter';
import { isSameDay } from 'date-fns';
import { User } from '../user/user.entity';
import { BadRequest, OrderError } from 'src/common/error';
import { OrderDetailDto } from '../order_detail/order_detail.dto';
import { UserServiceService } from '../user_service/user_service.service';
import { IntegrationService } from '../integrations/integrations.service';
import { PaymentService } from '../payment/payment.service';
import { OrderLogDao } from './order.log.dao';
import { AppDB } from 'src/core/db/pg/app.db';
import { AuthService } from 'src/auth/auth.service';
import * as ExcelJS from 'exceljs';
import { DashboardService } from '../dashboard/dashboard.service';
import { CostDao } from '../cost/cost.dao';
import { ProductLogDao } from '../product_log/product_log.dao';
import { ProductTransactionDao } from '../product_transaction/product_transaction.dao';

const normalizePriceValue = (value?: number | string | null) => {
  const amount = Number(value ?? 0);

  if (!Number.isFinite(amount)) return 0;

  return Math.max(amount, 0);
};

const normalizeOrderDetailPrices = <T extends { price?: number | null }>(
  details: T[],
  orderTotal?: number | null,
  orderDiscount?: number | null,
) => {
  if (!Array.isArray(details) || details.length === 0) return [];

  const normalizedDetails = details.map((detail) => ({
    ...detail,
    price: normalizePriceValue(detail?.price),
  }));
  const subtotal = normalizedDetails.reduce(
    (sum, detail) => sum + Number(detail.price ?? 0),
    0,
  );

  if (subtotal <= 0) return normalizedDetails;

  const expectedTotal = normalizePriceValue(orderTotal);
  const expectedDiscount = normalizePriceValue(orderDiscount);
  const hasExpectedTotal =
    orderTotal != null && Number.isFinite(Number(orderTotal));
  const discountToApply = Math.min(
    subtotal,
    Math.max(
      0,
      hasExpectedTotal && expectedTotal < subtotal
        ? subtotal - expectedTotal
        : expectedDiscount,
    ),
  );

  if (discountToApply <= 0) return normalizedDetails;

  const discountable = normalizedDetails
    .map((detail, index) => ({
      index,
      price: Number(detail.price ?? 0),
    }))
    .filter((detail) => detail.price > 0);

  if (!discountable.length) return normalizedDetails;

  let distributed = 0;
  const shares = new Map<number, number>();

  discountable.forEach((detail, index) => {
    const share =
      index === discountable.length - 1
        ? discountToApply - distributed
        : Math.min(
            detail.price,
            Math.round((detail.price / subtotal) * discountToApply),
          );

    distributed += share;
    shares.set(detail.index, share);
  });

  return normalizedDetails.map((detail, index) => ({
    ...detail,
    price: Math.max(Number(detail.price ?? 0) - (shares.get(index) ?? 0), 0),
  }));
};

const ORDER_IMPORT_DEFAULTS = {
  artistId: '6c6f282afd154dab86e5cb6226907196',
  concurrentArtistIds: [
    'ded3e8f60aa7486381645d7918232231',
    '4ed073f53bbc45ec843df5aca5deefc5',
    '0405241731944396aa28d5cc4e48d317',
    '6b8f47fd44c44e75bd52ad0a9fecaff1',
    '4b876b6e51454263b6a93f78b3411c1b',
    '252d41f274ea43369331465e6737a3f3',
    '535cee57657149d4a8874c754e782210',
    'b119575e695e40ebada16a08fe8ede00',
  ],
  branchId: '799defb4cfe7412baab0605d7146e634',
  merchantId: '3f86c0b23a5a4ef89a745269e7849640',
} as const;

const ORDER_IMPORT_HEADERS = {
  orderDate: 'Огноо (Монгол цаг)',
  startTime: 'эхэлсэн цаг',
  duration: 'Үйлчилгээний хугацаа',
  serviceName: 'Үйлчилгээ',
  mobile: 'Утасны дугаар',
  description: 'Анхны тэмдэглэл',
} as const;

type ImportedCalendarOrderRow = {
  rowNumber: number;
  orderDate: string;
  startTime: string;
  duration: number;
  serviceName: string;
  mobile: string;
  description: string;
};

@Injectable()
export class OrderService {
  // Захиалгын (create/update) урсгал бол хамгийн чухал (money-critical) урсгал
  // тул алдаа гарвал docker/production log-оос захиалгын id, оролцсон
  // артист/огноо/цагаар нь шууд хайж олох боломжтой байх ёстой (өмнө нь
  // зөвхөн console.error(...) — контекстгүй, файлд ч бичигддэггүй байсан).
  private readonly logger = new Logger(OrderService.name);
  private orderError = new OrderError();
  public orderLimit = 7;
  private bronze = 10;
  private silver = 20;
  private gold = 30;
  private customerLevelNames: Record<number, string> = {
    [UserLevel.BRONZE]: 'Bronze',
    [UserLevel.SILVER]: 'Silver',
    [UserLevel.GOLD]: 'Gold',
  };
  private employeeLevelNames: Record<number, string> = {
    [UserLevel.JUNIOR]: 'Junior',
    [UserLevel.SENIOR]: 'Senior',
  };
  private pendingCleanupPromise?: Promise<void>;
  private lastPendingCleanupAt = 0;
  private readonly prePaymentInvoiceTtlMs = 10 * 60 * 1000;
  private readonly slotsCache = new Map<string, { data: any[]; exp: number }>();
  private readonly SLOTS_TTL_MS = 60_000;
  constructor(
    private readonly dao: OrdersDao,
    private readonly orderDetail: OrderDetailService,
    private readonly service: ServiceService,
    private readonly user: UserService,
    private excel: ExcelService,
    private qpay: QpayService,
    private userService: UserServiceService,
    private integrationService: IntegrationService,
    private orderLog: OrderLogDao,
    private authService: AuthService,
    // @Inject(forwardRef(() => PaymentService))
    private payment: PaymentService,
    private readonly db: AppDB,
    private readonly dashboardService: DashboardService,
    private readonly costDao: CostDao,
    private readonly productLogDao: ProductLogDao,
    private readonly productTransactionDao: ProductTransactionDao,
  ) {}
  public async canPlaceOrder(
    dto: Order,
    user: User,
    details: OrderDetailDto[],
    merchant: string,
  ) {
    if (user.role == EMPLOYEE) this.orderError.orderNotAllowed;
    if (dto.order_status == OrderStatus.Friend) return;
    if (user.status == UserStatus.Banned) this.orderError.bannedUser;
    let artists;
    try {
      artists = await Promise.all(
        details.map(async (d) => (await this.user.findOne(d.user_id)).role),
      );
    } catch (error) {
      artists = null;
    }
    if (
      artists == null ||
      artists?.filter((artist) => artist <= EMPLOYEE && artist >= MANAGER)
        .length == 0
    )
      this.orderError.userNotFound;
    let client;
    try {
      client = await this.user.findOne(dto.customer_id);
    } catch (error) {
      client = null;
    }
    // if (client == null || client.role != CLIENT) this.orderError.clientNotFound;
    if (!dto.start_time || !dto.order_date)
      this.orderError.dateOrTimeNotSelected;

    if (details.length <= 0) this.orderError.serviceNotSelected;
    const start_time = timeToDecimal(dto.start_time.toString());
    if (start_time < STARTTIME || start_time > ENDTIME)
      this.orderError.invalidHour;
    const date = new Date();
    const nowHour = date.getHours() + date.getMinutes() / 60;
    if (
      user.role == CLIENT &&
      start_time < nowHour &&
      isSameDay(date, dto.order_date)
    )
      this.orderError.cannotChooseHour;

    // Артист бүр тухайн өдөр+цагт хуваарьтай эсэхийг availability_slots-р шалгана.
    // Энэ нь хуваарь устгасны дараа cache дуусгавар болохоос өмнөх цонхонд
    // болон шууд API дуудлагаас ирсэн захиалгыг хааж тавина.
    if (user.role == CLIENT) {
      const dateStr = toYMD(dto.order_date);
      const startTimeStr = dto.start_time.toString();
      const endTimeStr = dto.end_time?.toString();
      const branchId = dto.branch_id ?? undefined;
      // Дараалсан олон артистын захиалгад артист бүрийг ӨӨРИЙН ээлжийн
      // эхлэх/дуусах цагаар шалгана. Өмнө нь бүгдийг захиалгын эхлэх цагаар
      // шалгадаг байсан тул 2 дахь артист яг тэр цагт (жишээ нь 11:30-д)
      // дуусах өөр захиалгатай бол slot харагдсан ч захиалга үүсэхгүй байв.
      const windows = new Map<string, { start: string; end: string }>();
      for (const d of details) {
        windows.set(d.user_id, {
          start: windows.get(d.user_id)?.start ?? d.start_time ?? startTimeStr,
          end: d.end_time ?? endTimeStr,
        });
      }
      const unavailableArtists = await Promise.all(
        [...windows].map(async ([artist_id, w]) => {
          const available = await this.dao.isArtistAvailableOnDate({
            artist_id,
            date: dateStr,
            start_time: w.start,
            end_time: w.end,
            branch_id: branchId,
          });
          return available ? null : artist_id;
        }),
      );
      const blocked = unavailableArtists.filter(Boolean);
      if (blocked.length > 0) {
        throw new HttpException(
          'Сонгосон артист тухайн өдөр болон цагт боломжгүй байна. Дахин цаг сонгоно уу.',
          400,
        );
      }
    }
  }
  public async getOrderLimit() {
    return await this.dao.getLimit();
  }

  private buildSlotsCacheKey(pg: PaginationDto): string {
    const { branch_id, services, date, parallel, multi_artist_queue } =
      pg as any;
    // artist_id-г түлхүүрт заавал оруулна: "цагаар" (artist_id-гүй, олон
    // артистын нэгдсэн жагсаалт) болон "артистаар" (artist_id-тэй, ганц
    // артистад шүүсэн жагсаалт) захиалгын урсгалууд ижил
    // branch/services/date/parallel утгатай үед адилхан кэш түлхүүр үүсгэж,
    // нэг урсгалын кэш хариуг нөгөөд буруу буцаадаг байсан тул шинээр
    // нэмэгдсэн ажилтны хуваарь зөвхөн нэг талд харагдах алдаа гарч байв.
    const artist_id = (pg as any).artist_id ?? '';
    return `${branch_id}|${services}|${date ?? ''}|${parallel ?? ''}|${multi_artist_queue ?? ''}|${artist_id}`;
  }

  public invalidateSlotsCache(branch_id: string) {
    for (const key of this.slotsCache.keys()) {
      if (key.startsWith(branch_id)) this.slotsCache.delete(key);
    }
  }

  public async getSlots(pg: PaginationDto) {
    this.reconcilePendingOrdersForSlots();

    const cacheKey = this.buildSlotsCacheKey(pg);
    const cached = this.slotsCache.get(cacheKey);
    if (cached && cached.exp > Date.now()) {
      return cached.data;
    }

    const { parallel, branch_id, services, date, time, multi_artist_queue } =
      pg;
    const preSelectedArtist: string | undefined =
      (pg as any).artist_id || undefined;
    let result: Slot[] = [];

    const p = parallel === 'true';
    const allowQueueMultiArtist =
      !p && (multi_artist_queue === true || multi_artist_queue === 'true');
    const service = services ? services.split(',') : [];

    const [artists_res, selected_services, artistServiceMap] =
      await Promise.all([
        services && service.length > 0
          ? this.userService.getByServices({
              services: service,
              parallel: p || allowQueueMultiArtist,
              branch_id,
            })
          : Promise.resolve([]),
        this.service.getBookingConfigs(service, branch_id),
        allowQueueMultiArtist && service.length > 1
          ? this.userService.getArtistServiceMap({
              services: service,
              branch_id,
            })
          : Promise.resolve([]),
      ]);

    const artists = preSelectedArtist
      ? [preSelectedArtist]
      : artists_res.map((r) => r.user_id);

    const categories = [
      ...new Set(
        selected_services
          .map((d) => d?.category_id)
          .filter((category): category is string => Boolean(category)),
      ),
    ];
    const durations = selected_services.map((d) => Number(d.duration) || 0);
    const needDuration =
      p || allowQueueMultiArtist
        ? Math.max(0, ...durations)
        : durations.reduce((a, b) => a + b, 0);

    const resolvedDate = date ? `${date}`.slice(0, 10) : undefined;
    const today = new Date().toISOString().slice(0, 10);
    const resolvedTime = time
      ? `${time}`
      : resolvedDate === today
        ? new Date().toTimeString().slice(0, 8)
        : undefined;

    result = await this.dao.getSlotsUnified({
      branch_id,
      artists,
      categories,
      date: resolvedDate,
      time: resolvedTime,
      parallel: p,
      requireAllCategoriesForQueue: !allowQueueMultiArtist,
    });
    const validSlots = [];
    const dates = [...new Set(result.map((r) => r.date))];
    const valid_artists = [...new Set(result.map((r) => r.artist_id))];

    const details = await this.dao.get_order_details({
      date: dates,
      artists: valid_artists,
      branch_id,
    });

    const ordersByArtist: Record<string, any[]> = {};
    for (const d of details) {
      if (!ordersByArtist[d.user_id]) ordersByArtist[d.user_id] = [];
      ordersByArtist[d.user_id].push(d);
    }

    for (const slot of result) {
      const start = this.combineDateTime(slot.date, slot.start_time.toString());
      const end = new Date(start.getTime() + needDuration * 60000);
      const finishBoundary = this.resolveEffectiveFinishTime(slot.finish_time);
      const artistOrders = ordersByArtist[slot.artist_id] || [];

      const hasConflict = artistOrders.some((order) =>
        this.isOverlapping(start, end, order.start_ts, order.end_ts),
      );
      const exceedsFinishBoundary =
        finishBoundary != null &&
        end > this.combineDateTime(slot.date, finishBoundary);

      if (!hasConflict && !exceedsFinishBoundary) {
        validSlots.push(slot);
      }
    }

    const finalSlots =
      allowQueueMultiArtist && service.length > 1 && artistServiceMap.length > 0
        ? this.filterSequentiallyFeasibleSlots(
            validSlots,
            service,
            selected_services,
            artistServiceMap,
            ordersByArtist,
          )
        : validSlots;

    const ttl = (pg as any).date ? 30_000 : this.SLOTS_TTL_MS;
    this.slotsCache.set(this.buildSlotsCacheKey(pg), {
      data: finalSlots,
      exp: Date.now() + ttl,
    });

    return finalSlots;
  }

  private filterSequentiallyFeasibleSlots(
    validSlots: Slot[],
    serviceIds: string[],
    serviceConfigs: any[],
    artistServiceMap: { user_id: string; service_id: string }[],
    ordersByArtist: Record<string, any[]>,
  ): Slot[] {
    const artistServices = new Map<string, Set<string>>();
    for (const row of artistServiceMap) {
      if (!artistServices.has(row.user_id))
        artistServices.set(row.user_id, new Set());
      artistServices.get(row.user_id).add(row.service_id);
    }

    const durationByService = new Map<string, number>(
      serviceConfigs.map((s) => [s.id, Number(s.duration) || 0]),
    );

    const slotsByTime = new Map<string, string[]>();
    for (const slot of validSlots) {
      const key = `${slot.date}|${slot.start_time}`;
      if (!slotsByTime.has(key)) slotsByTime.set(key, []);
      slotsByTime.get(key).push(slot.artist_id);
    }

    // Цаг бүрт: үйлчилгээ бүрийг өөрийн ээлжийн цагт (эхлэх цаг + өмнөх
    // үйлчилгээнүүдийн хугацаа) хийж чадах артистууд. Web үүгээр л артист/цаг
    // сонгуулна — эс бөгөөс ээлж нь давхцсан/тарах цагаас хэтэрсэн артист
    // сонгогдож, захиалга үүсгэх үед буцдаг байсан.
    const turnsByTime = new Map<string, Slot['turns'] | null>();

    for (const slot of validSlots) {
      const timeKey = `${slot.date}|${slot.start_time}`;
      if (turnsByTime.has(timeKey)) continue;

      let offset = 0;
      const turns = serviceIds.map((svcId) => {
        const dur = durationByService.get(svcId) ?? 0;
        const turnStart = this.addMinutesToTimeString(
          slot.start_time.toString(),
          offset,
        );
        offset += dur;
        const start = this.combineDateTime(slot.date, turnStart);
        const end = new Date(start.getTime() + dur * 60000);
        return (slotsByTime.get(`${slot.date}|${turnStart}`) ?? []).filter(
          (artist) =>
            artistServices.get(artist)?.has(svcId) &&
            !(ordersByArtist[artist] ?? []).some((o) =>
              this.isOverlapping(start, end, o.start_ts, o.end_ts),
            ),
        );
      });

      // Үйлчилгээ бүрт өөр өөр артист оноож болох эсэх.
      const assigned = new Set<string>();
      const canAssign = (i: number): boolean => {
        if (i >= turns.length) return true;
        for (const artist of turns[i]) {
          if (assigned.has(artist)) continue;
          assigned.add(artist);
          if (canAssign(i + 1)) return true;
          assigned.delete(artist);
        }
        return false;
      };

      turnsByTime.set(
        timeKey,
        canAssign(0)
          ? Object.fromEntries(serviceIds.map((id, i) => [id, turns[i]]))
          : null,
      );
    }

    return validSlots
      .filter((s) => turnsByTime.get(`${s.date}|${s.start_time}`))
      .map((s) => ({ ...s, turns: turnsByTime.get(`${s.date}|${s.start_time}`) }));
  }

  private addMinutesToTimeString(timeStr: string, minutes: number): string {
    const [h, m, s] = timeStr.split(':').map(Number);
    const totalMin = h * 60 + (m || 0) + Math.round(minutes);
    const newH = Math.floor(totalMin / 60) % 24;
    const newM = totalMin % 60;
    return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}:${String(s || 0).padStart(2, '0')}`;
  }

  private reconcilePendingOrdersForSlots() {
    const now = Date.now();
    if (this.pendingCleanupPromise) return;
    if (now - this.lastPendingCleanupAt < 30 * 1000) return;

    this.pendingCleanupPromise = this.checkOrders()
      .catch((error) => {
        console.error('Pending order reconciliation failed:', error);
      })
      .finally(() => {
        this.lastPendingCleanupAt = Date.now();
        this.pendingCleanupPromise = undefined;
      });
  }
  private isOverlapping(startA: Date, endA: Date, startB: Date, endB: Date) {
    return startA < endB && endA > startB;
  }
  private normalizeImportHeader(value: string) {
    return value.trim().toLowerCase();
  }
  private getCellText(cell?: ExcelJS.Cell | null) {
    return `${cell?.text ?? ''}`.trim();
  }
  private padTimeSegment(value: string) {
    return value.padStart(2, '0');
  }
  private normalizeImportedTime(
    primaryValue?: Date | string | null,
    fallbackValue?: Date | string | null,
  ) {
    const candidates = [primaryValue, fallbackValue];

    for (const candidate of candidates) {
      if (!candidate) continue;

      if (candidate instanceof Date) {
        return candidate.toTimeString().slice(0, 8);
      }

      const match = `${candidate}`
        .trim()
        .match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);

      if (match) {
        return `${this.padTimeSegment(match[1])}:${match[2]}:${this.padTimeSegment(
          match[3] ?? '00',
        )}`;
      }
    }

    return '';
  }
  private parseImportedDurationMinutes(value?: Date | string | number | null) {
    if (value instanceof Date) {
      return value.getHours() * 60 + value.getMinutes();
    }

    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value > 0 && value < 1) return Math.round(value * 24 * 60);
      return Math.round(value);
    }

    const raw = `${value ?? ''}`.trim();
    if (!raw) return 0;

    const timeMatch = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (timeMatch) {
      return (
        Number(timeMatch[1]) * 60 +
        Number(timeMatch[2]) +
        Math.round(Number(timeMatch[3] ?? 0) / 60)
      );
    }

    const numeric = Number(raw);
    if (Number.isFinite(numeric)) {
      if (numeric > 0 && numeric < 1) return Math.round(numeric * 24 * 60);
      return Math.round(numeric);
    }

    return 0;
  }
  private parseImportedOrderDate(value?: Date | string | null) {
    if (value instanceof Date) {
      return toYMD(value);
    }

    const match = `${value ?? ''}`.trim().match(/(\d{4}-\d{2}-\d{2})/);

    return match?.[1] ?? '';
  }
  private getImportHeaderIndex(headerMap: Map<string, number>, header: string) {
    const index = headerMap.get(this.normalizeImportHeader(header));
    if (!index) {
      throw new HttpException(
        `${header} багана олдсонгүй.`,
        HttpStatus.BAD_REQUEST,
      );
    }

    return index;
  }
  private parseCalendarImportRows(
    worksheet: ExcelJS.Worksheet,
  ): ImportedCalendarOrderRow[] {
    const headerMap = new Map<string, number>();
    worksheet.getRow(1).eachCell((cell, colNumber) => {
      const header = this.normalizeImportHeader(this.getCellText(cell));
      if (header) {
        headerMap.set(header, colNumber);
      }
    });

    const orderDateIndex = this.getImportHeaderIndex(
      headerMap,
      ORDER_IMPORT_HEADERS.orderDate,
    );
    const startTimeIndex = this.getImportHeaderIndex(
      headerMap,
      ORDER_IMPORT_HEADERS.startTime,
    );
    const durationIndex = this.getImportHeaderIndex(
      headerMap,
      ORDER_IMPORT_HEADERS.duration,
    );
    const serviceNameIndex = this.getImportHeaderIndex(
      headerMap,
      ORDER_IMPORT_HEADERS.serviceName,
    );
    const mobileIndex = this.getImportHeaderIndex(
      headerMap,
      ORDER_IMPORT_HEADERS.mobile,
    );
    const descriptionIndex = this.getImportHeaderIndex(
      headerMap,
      ORDER_IMPORT_HEADERS.description,
    );

    const rows: ImportedCalendarOrderRow[] = [];

    for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber++) {
      const row = worksheet.getRow(rowNumber);
      const orderDateCell = row.getCell(orderDateIndex);
      const startTimeCell = row.getCell(startTimeIndex);
      const durationCell = row.getCell(durationIndex);
      const serviceNameCell = row.getCell(serviceNameIndex);
      const mobileCell = row.getCell(mobileIndex);
      const descriptionCell = row.getCell(descriptionIndex);

      const orderDateValue = this.parseImportedOrderDate(
        (orderDateCell.value as Date | string | null) ?? orderDateCell.text,
      );
      const startTimeValue = this.normalizeImportedTime(
        (startTimeCell.value as Date | string | null) ?? startTimeCell.text,
        (orderDateCell.value as Date | string | null) ?? orderDateCell.text,
      );
      const durationValue = this.parseImportedDurationMinutes(
        (durationCell.value as Date | string | number | null) ??
          durationCell.text,
      );
      const serviceNameValue = this.getCellText(serviceNameCell);
      const mobileValue = this.getCellText(mobileCell).replace(/\s+/g, '');
      const descriptionValue = this.getCellText(descriptionCell);

      if (
        !orderDateValue &&
        !startTimeValue &&
        !durationValue &&
        !serviceNameValue &&
        !mobileValue &&
        !descriptionValue
      ) {
        continue;
      }

      rows.push({
        rowNumber,
        orderDate: orderDateValue,
        startTime: startTimeValue,
        duration: durationValue,
        serviceName: serviceNameValue,
        mobile: mobileValue,
        description: descriptionValue,
      });
    }

    return rows;
  }
  private normalizeImportServiceName(value: string) {
    return `${value ?? ''}`
      .normalize('NFC')
      .replace(/["']/g, '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }
  private resolveImportedArtistId(
    row: ImportedCalendarOrderRow,
    artistSchedules: Map<
      string,
      Map<string, Array<{ start: number; end: number }>>
    >,
  ) {
    const dateKey = row.orderDate;
    const availableArtistIds = [
      ORDER_IMPORT_DEFAULTS.artistId,
      ...ORDER_IMPORT_DEFAULTS.concurrentArtistIds,
    ];
    const start = timeToDecimal(this.normalizeImportedTime(row.startTime));
    const end = start + this.normalizeDurationMinutes(row.duration) / 60;

    let schedulesByArtist = artistSchedules.get(dateKey);
    if (!schedulesByArtist) {
      schedulesByArtist = new Map<
        string,
        Array<{ start: number; end: number }>
      >();
      artistSchedules.set(dateKey, schedulesByArtist);
    }

    for (const artistId of availableArtistIds) {
      const schedules = schedulesByArtist.get(artistId) ?? [];
      const hasOverlap = schedules.some(
        (schedule) => start < schedule.end && end > schedule.start,
      );

      if (hasOverlap) continue;

      schedules.push({ start, end });
      schedulesByArtist.set(artistId, schedules);
      return artistId;
    }

    throw new HttpException(
      `Row ${row.rowNumber}: ${row.orderDate} ${row.startTime} цаг дээр давхцалтай artist хүрэлцэхгүй байна.`,
      HttpStatus.BAD_REQUEST,
    );
  }
  private buildImportedDuplicateKey(row: ImportedCalendarOrderRow) {
    return [
      row.orderDate,
      this.normalizeImportedTime(row.startTime),
      MobileFormat(row.mobile),
      this.normalizeImportServiceName(row.serviceName),
    ].join('__');
  }
  private sortImportedCalendarRows(rows: ImportedCalendarOrderRow[]) {
    return [...rows].sort((a, b) => {
      const dateCompare = a.orderDate.localeCompare(b.orderDate);
      if (dateCompare !== 0) return dateCompare;

      const timeCompare =
        timeToDecimal(this.normalizeImportedTime(a.startTime)) -
        timeToDecimal(this.normalizeImportedTime(b.startTime));
      if (timeCompare !== 0) return timeCompare;

      return a.rowNumber - b.rowNumber;
    });
  }
  private async findOrCreateImportedCustomer(mobile: string) {
    let customer = await this.user.findMobileByMerchant(
      mobile,
      ORDER_IMPORT_DEFAULTS.merchantId,
    );
    let created = false;

    if (!customer) {
      created = true;
      await this.user.register(
        {
          mobile: MobileFormat(mobile),
          password: mobile,
          firstname: '',
          lastname: '',
        },
        ORDER_IMPORT_DEFAULTS.merchantId,
      );
      customer = await this.user.findMobileByMerchant(
        mobile,
        ORDER_IMPORT_DEFAULTS.merchantId,
      );
    }

    if (!customer) {
      throw new HttpException(
        'Хэрэглэгч үүсгэж чадсангүй.',
        HttpStatus.BAD_REQUEST,
      );
    }

    return {
      customer,
      created,
    };
  }
  public async importCalendarXlsx(file: Express.Multer.File, user: User) {
    if (!file) BadRequest.required('file');

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file.buffer);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) {
      throw new HttpException('Excel sheet олдсонгүй.', HttpStatus.BAD_REQUEST);
    }

    const rows = this.sortImportedCalendarRows(
      this.parseCalendarImportRows(worksheet),
    );
    const artistSchedules = new Map<
      string,
      Map<string, Array<{ start: number; end: number }>>
    >();
    const importedDuplicateKeys = new Set<string>();
    const errors: Array<{
      rowNumber: number;
      mobile: string;
      service_name: string;
      message: string;
    }> = [];
    let importedCount = 0;
    let skippedCount = 0;
    let createdUserCount = 0;

    for (const row of rows) {
      try {
        if (!row.orderDate) {
          throw new HttpException(
            'Захиалгын огноо хоосон байна.',
            HttpStatus.BAD_REQUEST,
          );
        }
        if (!row.startTime) {
          throw new HttpException(
            'Эхлэх цаг хоосон байна.',
            HttpStatus.BAD_REQUEST,
          );
        }
        if (!row.duration) {
          throw new HttpException(
            'Үйлчилгээний хугацаа буруу байна.',
            HttpStatus.BAD_REQUEST,
          );
        }
        if (!row.serviceName) {
          throw new HttpException(
            'Үйлчилгээ хоосон байна.',
            HttpStatus.BAD_REQUEST,
          );
        }
        if (!row.mobile) {
          throw new HttpException(
            'Утасны дугаар хоосон байна.',
            HttpStatus.BAD_REQUEST,
          );
        }

        const duplicateKey = this.buildImportedDuplicateKey(row);
        if (importedDuplicateKeys.has(duplicateKey)) {
          skippedCount += 1;
          continue;
        }

        const { customer, created } = await this.findOrCreateImportedCustomer(
          row.mobile,
        );
        const service = await this.service.findImportName(
          row.serviceName,
          ORDER_IMPORT_DEFAULTS.merchantId,
        );

        if (!service) {
          throw new HttpException(
            `"${row.serviceName}" үйлчилгээ олдсонгүй.`,
            HttpStatus.BAD_REQUEST,
          );
        }

        const description = row.description || row.serviceName;
        const artistId = this.resolveImportedArtistId(row, artistSchedules);
        await this.create(
          {
            user_id: artistId,
            customer_id: customer.id,
            order_date: new Date(`${row.orderDate}T12:00:00`),
            start_time: row.startTime,
            end_time: this.addDurationToTimeString(row.startTime, row.duration),
            order_status: OrderStatus.Active,
            total_amount: 0,
            paid_amount: 0,
            description,
            branch_name: '',
            discount_type: 0,
            discount: 0,
            duration: row.duration,
            parallel: false,
            branch_id: ORDER_IMPORT_DEFAULTS.branchId,
            details: [
              {
                service_id: service.id,
                service_name: service.name,
                description,
                user_id: artistId,
                order_date: row.orderDate,
                nickname: '',
                price: 0,
                duration: row.duration,
                status: OrderStatus.Active,
                start_time: row.startTime,
                end_time: this.addDurationToTimeString(
                  row.startTime,
                  row.duration,
                ),
                order_id: '',
              },
            ],
          },
          user,
          ORDER_IMPORT_DEFAULTS.merchantId,
        );

        importedCount += 1;
        if (created) createdUserCount += 1;
        importedDuplicateKeys.add(duplicateKey);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : 'Import хийхэд алдаа гарлаа.';
        errors.push({
          rowNumber: row.rowNumber,
          mobile: row.mobile,
          service_name: row.serviceName,
          message,
        });
      }
    }

    return {
      total_rows: rows.length,
      imported_count: importedCount,
      skipped_count: skippedCount,
      failed_count: errors.length,
      created_user_count: createdUserCount,
      artist_id: ORDER_IMPORT_DEFAULTS.artistId,
      branch_id: ORDER_IMPORT_DEFAULTS.branchId,
      merchant_id: ORDER_IMPORT_DEFAULTS.merchantId,
      errors,
    };
  }
  /** If per-method amounts are present, return their sum; otherwise return fallback. */
  private resolvePerMethodTotal(dto: any, fallback: number): number {
    const hasPerMethod =
      dto?.card_amount != null ||
      dto?.bank_amount != null ||
      dto?.cash_amount != null;
    if (!hasPerMethod) return fallback;
    return (
      Number(dto.card_amount ?? 0) +
      Number(dto.bank_amount ?? 0) +
      Number(dto.cash_amount ?? 0)
    );
  }

  private normalizeTimeValue(time: Date | string) {
    if (time instanceof Date) {
      return time.toTimeString().slice(0, 8);
    }

    const raw = `${time}`;
    const fullMatch = raw.match(/(\d{2}:\d{2}:\d{2})/);
    if (fullMatch) return fullMatch[1];

    const shortMatch = raw.match(/(\d{2}:\d{2})/);
    if (shortMatch) return `${shortMatch[1]}:00`;

    return raw;
  }
  private hasEnoughContinuousSlots(
    startTime: number,
    needDuration: number,
    availableTimes?: Set<number>,
  ) {
    if (!availableTimes || availableTimes.size === 0) return false;

    const slotCount = Math.max(1, Math.ceil(needDuration / 30));

    for (let i = 0; i < slotCount; i++) {
      const requiredTime = startTime + i * 0.5;
      if (!availableTimes.has(requiredTime)) {
        return false;
      }
    }

    return true;
  }
  private normalizeDurationMinutes(value?: number | string | null) {
    const minutes = Number(value ?? 0);
    if (!Number.isFinite(minutes) || minutes <= 0) return 0;

    return Math.ceil(minutes / 30) * 30;
  }
  private addDurationToTimeString(
    startTime: Date | string,
    durationMinutes: number,
  ) {
    const normalizedStartTime = this.normalizeTimeValue(startTime);
    const normalizedDuration = this.normalizeDurationMinutes(durationMinutes);
    const end = timeToDecimal(normalizedStartTime) + normalizedDuration / 60;

    return toTimeString(Math.floor(end), end % 1 !== 0);
  }
  private combineDateTime(date: Date, time: string) {
    const d = new Date(date);

    const [h, m, s] = this.normalizeTimeValue(time).split(':').map(Number);

    d.setHours(h, m, s || 0, 0);

    return d;
  }
  private resolveEffectiveFinishTime(
    ...candidates: Array<Date | string | null | undefined>
  ) {
    const normalized = candidates
      .filter(Boolean)
      .map((time) => this.normalizeTimeValue(time as Date | string));

    if (!normalized.length) return null;

    return normalized.reduce((earliest, current) =>
      timeToDecimal(current) < timeToDecimal(earliest) ? current : earliest,
    );
  }
  /**
   * Нэг артистад давхцсан цагтай захиалга бүртгэхийг БҮХ role-д (admin,
   * manager, artist, client) хориглоно. Өмнө нь admin `canPlaceOrder`-оос
   * алгасдаг байсан тул зөвхөн DB constraint-д найдаж байсан.
   */
  private async assertNoArtistOverlap(input: {
    order_date: Date | string;
    status: number;
    exclude_order_id?: string | null;
    details: Array<{ user_id: string; start_time: string; end_time: string }>;
  }) {
    const blockingStatuses = [
      OrderStatus.Pending,
      OrderStatus.Active,
      OrderStatus.Finished,
      OrderStatus.Friend,
    ];
    if (!blockingStatuses.includes(+input.status)) return;
    const date =
      typeof input.order_date === 'string'
        ? input.order_date.slice(0, 10)
        : toYMD(new Date(input.order_date));
    const details = input.details.filter((d) => d.user_id);

    // Нэг захиалга дотор (зэрэгцээ) нэг артист давхцах
    for (let i = 0; i < details.length; i++) {
      for (let j = i + 1; j < details.length; j++) {
        const a = details[i];
        const b = details[j];
        if (a.user_id !== b.user_id) continue;
        if (
          timeToDecimal(this.normalizeTimeValue(a.start_time)) <
            timeToDecimal(this.normalizeTimeValue(b.end_time)) &&
          timeToDecimal(this.normalizeTimeValue(b.start_time)) <
            timeToDecimal(this.normalizeTimeValue(a.end_time))
        ) {
          throw new HttpException(
            'Нэг артистад давхцсан цагтай үйлчилгээ сонгосон байна.',
            HttpStatus.BAD_REQUEST,
          );
        }
      }
    }

    for (const d of details) {
      const conflict = await this.dao.findArtistTimeConflict({
        user_id: d.user_id,
        order_date: date,
        start_time: this.normalizeTimeValue(d.start_time),
        end_time: this.normalizeTimeValue(d.end_time),
        exclude_order_id: input.exclude_order_id ?? null,
      });
      if (conflict) {
        const s = `${conflict.start_time ?? ''}`.slice(0, 5);
        const e = `${conflict.end_time ?? ''}`.slice(0, 5);
        throw new HttpException(
          `${conflict.nickname ?? 'Артист'} ${s}-${e} цагт өөр захиалгатай байна. Цаг давхцаж болохгүй.`,
          HttpStatus.BAD_REQUEST,
        );
      }
    }
  }

  private async validateShiftFinishBoundaries(input: {
    branch_id?: string;
    order_date: Date | string;
    details: Array<{
      user_id: string;
      start_time: string;
      end_time: string;
    }>;
  }) {
    const { branch_id, order_date, details } = input;
    if (!branch_id || !details.length) return;

    const artists = [
      ...new Set(details.map((detail) => detail.user_id).filter(Boolean)),
    ];
    if (!artists.length) return;

    const boundaries = await this.dao.getShiftBoundaries({
      branch_id,
      artists,
      date:
        typeof order_date === 'string'
          ? order_date
          : toYMD(new Date(order_date)),
    });

    const finishTimeByArtist = new Map<string, string>();

    for (const row of boundaries) {
      const finishTime = this.resolveEffectiveFinishTime(
        row?.schedule_finish_time,
        row?.booking_finish_time,
      );

      if (finishTime) {
        finishTimeByArtist.set(row.artist_id, finishTime);
      }
    }

    for (const detail of details) {
      const finishTime = finishTimeByArtist.get(detail.user_id);
      if (!finishTime) continue;

      if (
        timeToDecimal(this.normalizeTimeValue(detail.end_time)) >
        timeToDecimal(finishTime)
      ) {
        throw new HttpException(
          'Ажилтны тарах цагаас хэтэрсэн захиалга байна.',
          400,
        );
      }
    }
  }
  private async syncOrderPaidMeta(
    orderId: string,
    paidAt?: Date,
    method?: PaymentMethod,
  ) {
    if (!paidAt || method == null) return;

    await this.updatePaidDate(orderId, paidAt, PaymentMethod[method]);
  }
  private async clearOrderPaidMeta(orderId: string) {
    await this.dao.clearPaidMeta(orderId);
  }
  private isActivePrePayment(payment: any) {
    return (
      payment?.is_pre_amount === true &&
      payment?.status === PAYMENT_STATUS.Active
    );
  }
  private async syncPaidPrePayment(orderId: string): Promise<boolean | null> {
    const order = await this.findOne(orderId);
    if (order?.is_pre_amount_paid) return true;

    const payments = await this.payment.listByOrder(orderId);
    const activePrePayment = payments.find((payment) =>
      this.isActivePrePayment(payment),
    );

    if (activePrePayment) {
      await this.updatePrePaid(orderId, true);
      return true;
    }

    const invoice = [...payments]
      .reverse()
      .find((payment) => Boolean(payment?.invoice_id));

    if (!invoice?.invoice_id) return false;

    let result;
    try {
      result = await this.qpay.checkPayment(invoice.invoice_id);
    } catch (error) {
      console.error('QPay pending order check failed:', error);
      return null;
    }

    if (!result?.paid_amount) return false;

    const row = result?.rows?.[0];
    await this.payment.markInvoicePaid({
      invoice_id: invoice.invoice_id,
      paid_at: new Date(),
      payment_id: row?.payment_id,
    });
    await this.updatePrePaid(orderId, true);

    return true;
  }
  private toPrePaymentInvoiceResponse(payment: any, order: any) {
    return {
      invoice_id: payment.invoice_id,
      qr_image: payment.qr_image,
      qr_text: payment.qr_text,
      urls: payment.urls ?? [],
      price: Number(payment.amount ?? order.pre_amount ?? 0),
      status: order.order_status ?? OrderStatus.Pending,
      created: payment.created_at ?? new Date(),
    };
  }
  private isPrePaymentInvoiceExpired(payment: any) {
    const created = new Date(payment?.created_at ?? Date.now()).getTime();
    if (!Number.isFinite(created)) return false;
    return Date.now() - created >= this.prePaymentInvoiceTtlMs;
  }
  private async markOrderPrePaymentActive(orderId: string, user?: string) {
    await this.updateStatus({
      id: orderId,
      order_status: OrderStatus.Active,
      user,
    });
    await this.orderDetail.updateStatusByOrder(orderId, OrderStatus.Active);
  }
  private async cancelPendingOrder(row: any) {
    await this.updateStatus({
      id: row.id,
      order_status: OrderStatus.Cancelled,
    });
    await this.orderDetail.updateStatusByOrder(row.id, OrderStatus.Cancelled);

    const mobile = MobileParser(row.mobile);
    const date = mnDate(row.order_date);
    const time = row.start_time ? row.start_time?.slice(0, 5) : '';
    await this.authService.sendCancelWarning(mobile, {
      order_date: date,
      time,
    });
  }
  public async updateOrderLimit(limit: number) {
    await this.dao.orderLimit(limit);
    // this.slot.updateOrderLimit(limit);
  }
  public async getUserCount(user: string) {
    const res = await this.dao.customerCheck(user);
    return {
      count: res,
    };
  }
  public async getCustomerOrderCount(customerId: string) {
    const count = await this.dao.customerCheck(customerId);
    return {
      count,
    };
  }

  public async create(dto: OrderDto, user: User, merchant: string) {
    try {
      const admin = user.role <= ADMIN;
      // Дотоод ажилтан (SYSTEM/ADMIN/MANAGER/EMPLOYEE) vs үйлчлүүлэгч (CLIENT).
      // Онлайн урьдчилгаа (үйлчилгээний `pre` дүн + QPay) зөвхөн үйлчлүүлэгчийн
      // вебээс өөрөө захиалга үүсгэхэд хамаарна. Артист/менежер салбар дээрээ
      // захиалга бүртгэхэд урьдчилгаа автоматаар тавигдах ёсгүй (артистын
      // дэлгэцэн дээр урьдчилгааны талбар disabled, үргэлж 0 илгээдэг).
      const staff = user.role < CLIENT;
      const requiresOnlinePrePayment = !staff;
      const canManagePreAmount = staff;
      const preMethod = dto.pre_method ?? dto.method;
      const normalizedDetails = normalizeOrderDetailPrices(
        dto.details ?? [],
        dto.total_amount ?? null,
        dto.discount ?? 0,
      );
      const normalizedTotalAmount = normalizedDetails.reduce(
        (sum, detail) => sum + Number(detail.price ?? 0),
        0,
      );
      if (!dto.branch_id) {
        throw new HttpException('Салбар сонгоно уу.', HttpStatus.BAD_REQUEST);
      }
      if (normalizedDetails.length <= 0) this.orderError.serviceNotSelected;
      const parallel = dto.parallel;

      // Дараалласан (parallel=false) олон артистын захиалга давхар бүртгэх хориглолт
      // Бүх role-д (CLIENT, EMPLOYEE, ADMIN) хамаарна
      if (!parallel && normalizedDetails.length > 1) {
        const orderDate = toYMD(new Date(dto.order_date));
        const artistIds = normalizedDetails
          .map((d) => d.user_id)
          .filter(Boolean);
        const customerId = dto.customer_id ?? user.id;
        const startTime = dto.start_time?.toString();
        const hasDuplicate = await this.dao.hasActiveQueueOrder({
          customer_id: customerId,
          order_date: orderDate,
          artist_ids: artistIds,
          start_time: startTime,
        });
        if (hasDuplicate) {
          throw new HttpException(
            'Тухайн өдөр, цагт сонгосон артистуудад дараалласан захиалга аль хэдийн бүртгэгдсэн байна.',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      const serviceConfigs = await this.service.getBookingConfigs(
        normalizedDetails.map((detail) => detail.service_id),
        dto.branch_id,
      );
      const serviceMap = new Map(
        serviceConfigs.map((service) => [service.id, service]),
      );

      // artists.length == 0 || artists?.[0] == '0' && artists =

      const orderDate = toYMD(new Date(dto.order_date));
      let pre = 0;
      const detailConfigs: Array<{
        detail: OrderDetailDto;
        service: any;
        duration: number;
      }> = [];
      for (const detail of normalizedDetails) {
        if (!detail.user_id) {
          throw new HttpException('Артист сонгоно уу.', HttpStatus.BAD_REQUEST);
        }
        const service = serviceMap.get(detail.service_id);
        if (!service) throw new BadRequest().notFound('Үйлчилгээ');
        console.log(detail.user_id, detail.service_id, dto.branch_id)
        // 16d9800abcf84ffabc2e90ffde711c8e 4063e7f1f16e41c8bacf094ac38ab557 799defb4cfe7412baab0605d7146e634
        const isAssignedToBranch = await this.userService.hasActiveAssignment({
          user_id: detail.user_id,
          service_id: detail.service_id,
          branch_id: dto.branch_id,
        });
        if (!isAssignedToBranch) {
          throw new HttpException(
            'Сонгосон артист тухайн салбарт энэ үйлчилгээг үзүүлэх боломжгүй байна.',
            HttpStatus.BAD_REQUEST,
          );
        }
        if (+(service.pre ?? '0') > pre) pre = +service.pre;
        detailConfigs.push({
          detail,
          service,
          duration: this.normalizeDurationMinutes(
            detail.duration ?? service.duration ?? '0',
          ),
        });
      }
      const duration = parallel
        ? Math.max(0, ...detailConfigs.map((detail) => detail.duration))
        : detailConfigs.reduce((sum, detail) => sum + detail.duration, 0);
      if (admin && dto.pre_amount) {
        pre = +dto.pre_amount;
      }
      // Ажилтан урьдчилгаа заагаагүй бол 0 болно (admin-ий хувьд өмнөх зан
      // төлөв хэвээр — үйлчилгээнд тохируулсан өгөгдмөл урьдчилгаа руу шилжинэ).
      const staffDefaultPreAmount = admin ? pre : 0;
      const orderPreAmount = canManagePreAmount
        ? +(dto.pre_amount ?? staffDefaultPreAmount ?? 0)
        : +(pre ?? 0);
      const orderTotalAmount = Math.max(
        normalizedTotalAmount,
        orderPreAmount,
        0,
      );
      const start_time = this.normalizeTimeValue(dto.start_time.toString());
      const startHour = timeToDecimal(start_time);
      const end_time = this.addDurationToTimeString(start_time, duration);
      // 4) DB-д TIME талбар руу "HH:00:00" гэх мэтээр бичнэ
      // Chatbot гэх мэт гаднаас enum-д байхгүй утга ирвэл хадгалахгүй — эс
      // бөгөөс admin/artist засах form "expected one of 10|20|..." гэж гацдаг.
      const order_status =
        user.role == ADMIN
          ? OrderStatus.Active
          : Object.values(OrderStatus).includes(+dto.order_status)
            ? +dto.order_status
            : OrderStatus.Pending;
      const payload: Order = {
        id: AppUtils.uuid4(),
        customer_id: dto.customer_id ?? user.id,
        order_date: orderDate, // Date (өдөр давсан бол +1, +2 ...)
        start_time: start_time,
        end_time: end_time,
        duration: duration,
        description: dto.description ?? null,
        discount_type: Object.values(VOUCHER).includes(+dto.discount_type)
          ? +dto.discount_type
          : null,
        discount: dto.discount ?? 0,
        voucher_id: dto.voucher_id ?? null,
        voucher_name: dto.voucher_name ?? null,
        voucher_value: dto.voucher_value ?? 0,
        total_amount: orderTotalAmount,
        paid_amount: this.resolvePerMethodTotal(dto, dto.paid_amount ?? 0),
        pre_amount: orderPreAmount,
        is_pre_amount_paid: orderPreAmount == 0,
        order_status,
        status: STATUS.Active,
        parallel,
        created_by: user.id,
        branch_id: dto.branch_id,
        channel: dto.channel ?? null,
      } as const;
      if (requiresOnlinePrePayment && orderPreAmount <= 0) {
        throw new HttpException(
          'Урьдчилгаа төлбөр үүсгэхэд алдаа гарлаа. Дахин оролдоно уу.',
          HttpStatus.BAD_REQUEST,
        );
      }
      // if (requiresOnlinePrePayment && preMethod !== PaymentMethod.QPAY) {
      //   throw new HttpException(
      //     'Урьдчилгаа төлбөр үүсгэхэд алдаа гарлаа. Дахин оролдоно уу.',
      //     HttpStatus.BAD_REQUEST,
      //   );
      // }
      let startDate = startHour;
      const orderDetails = [];
      for (const { detail, service, duration } of detailConfigs) {
        const artist = await this.user.findOne(detail.user_id);
        const durationHours = duration / 60;
        const endDate = startDate + durationHours;
        orderDetails.push({
          id: AppUtils.uuid4(),
          start_time: toTimeString(Math.floor(startDate), startDate % 1 != 0),
          end_time: toTimeString(Math.floor(endDate), endDate % 1 != 0),
          service_id: service.id,
          order_date: orderDate,
          service_name: service.name,
          price: detail.price,
          duration: duration,
          nickname: artist.nickname,
          description: detail.description,
          status: order_status,
          view_status: STATUS.Active,
          user_id: artist.id ?? detail.user_id,
        });

        if (dto.parallel !== true) startDate = endDate;
      }

      // orderDetails-ийн цаг тооцоологдсоны дараа шалгана (артист бүрийн ээлж).
      if (!admin) {
        await this.canPlaceOrder(
          {
            ...payload,
            start_time: dto.start_time.toString(),
          },
          user,
          orderDetails,
          merchant,
        );
      }

      await this.assertNoArtistOverlap({
        order_date: orderDate,
        status: order_status,
        details: orderDetails.map((detail) => ({
          user_id: detail.user_id,
          start_time: detail.start_time,
          end_time: detail.end_time,
        })),
      });

      await this.validateShiftFinishBoundaries({
        branch_id: dto.branch_id,
        order_date: orderDate,
        details: orderDetails.map((detail) => ({
          user_id: detail.user_id,
          start_time: detail.start_time,
          end_time: detail.end_time,
        })),
      });

      let invoice: {
        invoice_id: string;
        qr_image?: string;
        qr_text?: string;
      } | null = null;
      if (preMethod == PaymentMethod.QPAY && orderPreAmount > 0) {
        try {
          invoice = await this.qpay.createInvoice(
            orderPreAmount,
            payload.id,
            user.id,
            dto.branch_id,
            user.mobile,
          );
        } catch (error) {
          throw new HttpException(
            'Урьдчилгаа төлбөр үүсгэхэд алдаа гарлаа. Дахин оролдоно уу.',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      const order = await this.dao.create(payload, orderDetails);
      this.invalidateSlotsCache(dto.branch_id);
      if (invoice) {
        await this.payment.create(
          {
            amount: orderPreAmount,
            is_pre_amount: true,
            created_by: user.id,
            invoice_id: invoice.invoice_id,
            qr_image: invoice.qr_image,
            qr_text: invoice.qr_text,
            status: PAYMENT_STATUS.Pending,
            method: PaymentMethod.QPAY,
            order_id: order,
          },
          merchant,
        );
        return {
          id: order,
          invoice: {
            ...invoice,
            price: orderPreAmount,
            status: OrderStatus.Pending,
            created: new Date(),
          },
        };
      } else {
        const paymentSync = await this.payment.syncManualPayments({
          merchant,
          order_id: order,
          created_by: user.id,
          method: dto.method,
          pre_method: preMethod,
          paid_amount: this.resolvePerMethodTotal(
            dto,
            Number(dto.paid_amount ?? 0),
          ),
          pre_amount: orderPreAmount,
          card_amount:
            dto.card_amount != null ? Number(dto.card_amount) : undefined,
          bank_amount:
            dto.bank_amount != null ? Number(dto.bank_amount) : undefined,
          cash_amount:
            dto.cash_amount != null ? Number(dto.cash_amount) : undefined,
        });
        if (paymentSync.latestPaidAt && paymentSync.latestMethod != null) {
          await this.syncOrderPaidMeta(
            order,
            paymentSync.latestPaidAt,
            paymentSync.latestMethod,
          );
        }
        await this.updatePrePaid(order, true);
        await this.dao.updateOrderStatus(order, OrderStatus.Active);
        return { id: order };
      }
    } catch (error) {
      const artistIds = (dto.details ?? [])
        .map((d) => d.user_id)
        .filter(Boolean)
        .join(',');
      this.logger.error(
        `Order create failed: customer=${dto.customer_id ?? user.id} branch=${dto.branch_id} ` +
          `artists=[${artistIds}] date=${dto.order_date} start=${dto.start_time} — ${error?.message}`,
        error?.stack,
      );
      throw error;
    }
  }

  async findOne(id: string) {
    try {
      return await this.dao.getById(id);
    } catch (error) {
      return null;
    }
  }

  private async ensureOrderAccess(
    orderId: string,
    userId: string,
    role: number,
  ) {
    const order = await this.findOne(orderId);
    if (!order) {
      throw new UnauthorizedException();
    }
    if (role === CLIENT && order.customer_id !== userId) {
      throw new UnauthorizedException();
    }
    return order;
  }

  public async checkPayment(
    invoiceId: string,
    id: string,
    user: string,
    role: number,
  ) {
    await this.ensureOrderAccess(id, user, role);
    const payments = await this.payment.listByOrder(id);
    if (!payments.some((payment) => payment?.invoice_id === invoiceId)) {
      throw new UnauthorizedException();
    }
    const res = await this.qpay.checkPayment(invoiceId);
    if (res?.paid_amount) {
      const row = res?.rows?.[0];
      await this.payment.markInvoicePaid({
        invoice_id: invoiceId,
        paid_at: new Date(),
        payment_id: row?.payment_id,
      });
      await this.updateStatus({
        id,
        order_status: OrderStatus.Active,
        user,
      });
      await this.orderDetail.updateStatusByOrder(id, OrderStatus.Active);
      await this.updatePrePaid(id, true);
      return {
        status: OrderStatus.Active,
        paid: true,
      };
    }
    return {
      paid: false,
    };
  }
  public async getPaymentInvoice(id: string, user: string, role: number) {
    const order = await this.ensureOrderAccess(id, user, role);

    if (order.is_pre_amount_paid || order.order_status === OrderStatus.Active) {
      return {
        status: OrderStatus.Active,
        paid: true,
      };
    }

    if (order.order_status !== OrderStatus.Pending) {
      return {
        status: order.order_status,
        payable: false,
      };
    }

    const paid = await this.syncPaidPrePayment(id);
    const paymentCheckUnavailable = paid === null;
    if (paid === true) {
      await this.markOrderPrePaymentActive(id, user);
      return {
        status: OrderStatus.Active,
        paid: true,
      };
    }

    const payments = await this.payment.listByOrder(id);
    const invoice = [...payments]
      .reverse()
      .find(
        (payment) =>
          payment?.invoice_id &&
          payment?.is_pre_amount === true &&
          payment?.status !== PAYMENT_STATUS.Cancelled,
      );

    if (!invoice) {
      return {
        status: order.order_status,
        payable: false,
      };
    }

    if (this.isPrePaymentInvoiceExpired(invoice)) {
      if (paymentCheckUnavailable) {
        return {
          status: order.order_status,
          payment_check_unavailable: true,
        };
      }
      await this.dao.updateOrderStatus(id, OrderStatus.Absent);
      await this.orderDetail.updateStatusByOrder(id, OrderStatus.Absent);
      return {
        status: OrderStatus.Absent,
        expired: true,
      };
    }

    return this.toPrePaymentInvoiceResponse(invoice, order);
  }

  public async cancelOrder(id: string, user: string, role: number) {
    try {
      const order = await this.ensureOrderAccess(id, user, role);
      if (order.order_status === OrderStatus.Pending) {
        const paid = await this.syncPaidPrePayment(id);
        if (paid === true) {
          await this.markOrderPrePaymentActive(id, user);
          return true;
        }
        if (paid === null) {
          throw new HttpException(
            'Төлбөрийн төлөв шалгаж чадсангүй. Түр хүлээгээд дахин оролдоно уу.',
            HttpStatus.BAD_REQUEST,
          );
        }
      }
      await this.register_status_logs({
        order_id: id,
        user,
        order_status: OrderStatus.Absent,
      });
      await this.dao.updateOrderStatus(id, OrderStatus.Absent);
      await this.orderDetail.updateStatusByOrder(id, OrderStatus.Absent);
      const cancelled = await this.findOne(id);
      if (cancelled?.branch_id) this.invalidateSlotsCache(cancelled.branch_id);

      // SMS зөвхөн Active (баталгаажсан) захиалгыг цуцлах үед явуулна.
      // Pending (урьдчилгаа төлөөгүй) захиалга цуцлагдахад SMS явуулахгүй.
      if (order.order_status === OrderStatus.Active && cancelled?.customer_id) {
        try {
          const customer = await this.user.findOne(cancelled.customer_id);
          if (customer?.mobile) {
            const mobile = MobileParser(customer.mobile);
            const date = mnDate(cancelled.order_date);
            const time = cancelled.start_time ? cancelled.start_time?.slice(0, 5) : '';
            await this.authService.sendCustomerCancelSms(mobile, {
              order_date: date,
              time,
            });
          }
        } catch (smsError) {
          console.error('Cancel SMS failed:', smsError);
        }
      }

      return true;
    } catch (error) {
      console.error('Order cancel failed:', error);
    }
  }

  public async findByClient(pg: PaginationDto) {
    try {
      const res = await this.dao.listWithDetails(
        applyDefaultStatusFilter({ ...pg }, CLIENT),
      );
      return {
        items: res.items,
        count: res.count,
      };
    } catch (error) {
      console.error('Client order lookup failed:', error);
    }
  }

  public async find(pg: PaginationDto, role: number, id?: string) {
    try {
      const q = { ...pg };

      // 🔹 customer filter
      if (pg.customer && role < EMPLOYEE) {
        const users = await this.user.search(
          { id: pg.customer, skip: undefined, limit: undefined },
          '3f86c0b23a5a4ef89a745269e7849640',
        );

        q.customers = users.map((u) => u.id);
      }

      const query = applyDefaultStatusFilter(
        role === CLIENT ? { ...q, customer_id: id } : q,
        role,
      );

      const res = await this.dao.list(query);

      // 🔥 1. order ids цуглуулах
      const orderIds = res.items.map((i) => i.id);

      // 🔥 2. бүх detail-ийг нэг query-гаар авах
      const detailsRes = await this.orderDetail.findByOrderIds(orderIds);
      const detailsMap = new Map<string, any[]>();
      for (const d of detailsRes) {
        const arr = detailsMap.get(d.order_id) ?? [];
        arr.push(d);
        detailsMap.set(d.order_id, arr);
      }
      // 🔥 3. customer ids цуглуулах
      const customerIds = [...new Set(res.items.map((i) => i.customer_id))];

      const customers = await this.user.findMany(customerIds); // 🔥 өөрөө хийвэл сайн
      const customerMap = new Map(customers.map((u) => [u.id, u]));

      // 🔥 4. created_by ids
      const createdByIds = [
        ...new Set(res.items.map((i) => i.created_by).filter(Boolean)),
      ];
      const creators = await this.user.findMany(createdByIds);
      const creatorMap = new Map(creators.map((u) => [u.id, u]));

      // 🔥 5. merge
      const items = res.items.map((item) => {
        const detailItems = detailsMap.get(item.id) ?? [];
        return {
          ...item,
          order_date: mnDate(new Date(item.order_date)),
          customer: customerMap.get(item.customer_id),
          created_by: creatorMap.get(item.created_by),
          details: detailItems,
        };
      });

      return {
        items,
        count: res.count,
      };
    } catch (error) {
      console.error('Order list lookup failed:', error);
    }
  }

  /**
   * `channel`-ээр захиалга хайх тусдаа endpoint-д ашиглагдана.
   * `find()`-той ижил логик ашиглана — `channel` query параметр байгаа тохиолдолд
   * `dao.list()`-д аль хэдийн ANY($n) шүүлтүүр (олон утга дэмждэг) орсон байгаа.
   */
  public async findByChannel(pg: PaginationDto, role: number, id?: string) {
    return this.find(pg, role, id);
  }

  public async getOrders(user: string, day: number) {
    const res = await this.dao.getOrders(user, day);
    return res;
  }

  public async report(pg: PaginationDto, role: number, res: Response) {
    const q = { ...pg };
    if (pg.customer && role < EMPLOYEE) {
      const users = await this.user.search(
        { id: pg.customer, skip: undefined, limit: undefined },
        '3f86c0b23a5a4ef89a745269e7849640',
      );

      q.customers = users.map((u) => u.id);
    }

    const selectCols = [
      'id',
      'customer_id',
      'order_date',
      'end_time',
      'discount',
      'discount_type',
      'start_time',
      'total_amount',
      'branch_id',
    ];

    const { items } = await this.dao.list(
      applyDefaultStatusFilter(q, role),
      selectCols.join(','),
    );
    const details = await this.orderDetail.findByOrderIds(
      items.map((item) => item.id),
    );
    const detailsMap = new Map<string, any[]>();

    for (const detail of details) {
      const current = detailsMap.get(detail.order_id) ?? [];
      current.push(detail);
      detailsMap.set(detail.order_id, current);
    }

    const filteredItems = pg.user_id
      ? items.filter((item) =>
          (detailsMap.get(item.id) ?? []).some(
            (detail) => detail.user_id === pg.user_id,
          ),
        )
      : items;

    const userIds = Array.from(
      new Set(
        filteredItems.flatMap((item) =>
          (detailsMap.get(item.id) ?? [])
            .filter((detail) => !pg.user_id || detail.user_id === pg.user_id)
            .map((detail) => detail.user_id),
        ),
      ),
    ).filter(Boolean) as string[];
    const customerIds = Array.from(
      new Set(filteredItems.map((x) => x.customer_id)?.filter(Boolean)),
    );

    const [usersArr, customersArr] = await Promise.all([
      Promise.all(userIds.map((id) => this.user.findOne(id))),
      Promise.all(customerIds.map((id) => this.user.findOne(id))),
    ]);

    const usersMap = new Map(
      usersArr?.filter(Boolean).map((u: any) => [u.id, u]),
    );
    const customersMap = new Map(
      customersArr?.filter(Boolean).map((c: any) => [c.id, c]),
    );

    // order_date (DATE) нь pg-ээс UB-ийн шөнө дундын Date болж ирдэг тул
    // Excel рүү Date-ээр бичвэл UTC руу шилжиж өмнөх өдөр болно/формат алдагдана.
    // Тиймээс UB цагаар YYYY-MM-DD текст болгож бичнэ.
    const formatUbDate = (value: unknown): string => {
      if (!value) return '';
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
        return value.slice(0, 10);
      }
      const d = value instanceof Date ? value : new Date(value as any);
      if (Number.isNaN(d.getTime())) return '';
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ulaanbaatar',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    };

    // 3) мөрүүдээ бэлдэх
    type Row = {
      artist: string;
      customer: string;
      customerName: string;
      order: Date | string;
      time: string;
      timeEnd: string;
      services: string;
      discountType: number;
      discount: number;
      amount: number;
    };

    const rows: Row[] = filteredItems.map((it: any) => {
      const detailItems = (detailsMap.get(it.id) ?? []).filter(
        (detail) => !pg.user_id || detail.user_id === pg.user_id,
      );
      const artists = Array.from(
        new Set(
          detailItems
            .map((detail) => {
              const user = usersMap.get(detail.user_id);
              return user ? usernameFormatter(user) : '';
            })
            .filter(Boolean),
        ),
      ).join(', ');
      const services = Array.from(
        new Set(
          detailItems.map((detail) => detail.service_name).filter(Boolean),
        ),
      ).join(', ');
      const c = customersMap.get(it.customer_id);

      return {
        artist: artists,
        customer: c?.mobile ? MobileParser(c.mobile) : '',
        customerName: c ? usernameFormatter(c) : '',
        order: formatUbDate(it.order_date),
        time: it.start_time ?? '',
        timeEnd: it.end_time ?? '',
        services,
        discountType: it.discount_type,
        discount: it.discount,
        amount: Number(it.total_amount ?? 0),
      };
    });

    // 4) Excel баганууд
    const cols = [
      { header: 'Огноо', key: 'order', width: 14 }, // date (YYYY-MM-DD)
      { header: 'Artist', key: 'artist', width: 24 },
      { header: 'Customer', key: 'customer', width: 18 },
      { header: 'Customer name', key: 'customerName', width: 18 },
      { header: 'Time', key: 'time', width: 10 },
      { header: 'Time end', key: 'timeEnd', width: 10 },
      { header: 'Services', key: 'services', width: 28 },
      { header: 'Discount Type', key: 'discountType', width: 10 },
      { header: 'Discount', key: 'discount', width: 10 },
      { header: 'Amount', key: 'amount', width: 16 }, // money
    ];

    // 5) Excel рүү стримлэж буулгах
    return this.excel.xlsxFromIterable(res, 'order', cols as any, rows as any, {
      sheetName: 'Orders',
      moneyKeys: ['amount', 'discount'],
    });
  }
  public async get_status_logs(pg) {
    const query = applyDefaultStatusFilter({ ...pg }, ADMIN);
    const res = await this.orderLog.list(query);
    return res;
  }
  private async register_status_logs(input: {
    user: string;
    status?: number;
    order_status?: number;
    order_id: string;
    client?: any;
  }) {
    const { user, order_status, status, order_id, client } = input;
    const order = await this.findOne(order_id);
    if (!order) return;
    const newStatus = status ?? order.status;
    const newOrderStatus = order_status ?? order.order_status;
    if (newStatus == order.status && newOrderStatus == order.order_status)
      return;
    const payload = {
      changed_by: user,
      new_status: newStatus,
      new_order_status: newOrderStatus,
      old_order_status: order.order_status,
      old_status: order.status,
      order_id,
    };
    if (client) {
      await this.orderLog.addTx(client, payload);
      return;
    }
    await this.orderLog.add(payload);
  }

  public async checkOrders() {
    const res = await this.dao.getCancelOrders();
    await Promise.all(
      res.map(async (r) => {
        const paid = await this.syncPaidPrePayment(r.id);
        if (paid === true) {
          await this.markOrderPrePaymentActive(r.id);
          return;
        }

        if (paid === null) return;

        await this.cancelPendingOrder(r);
      }),
    );
  }

  public async update(
    id: string,
    dto: OrderDto,
    user: string,
    role: number,
    merchant?: string,
  ) {
    const normalizedDetails = normalizeOrderDetailPrices(
      dto.details ?? [],
      dto.total_amount ?? null,
      dto.discount ?? 0,
    );
    const {
      details: _details,
      services: _services,
      user_id: _user_id,
      branch_name: _branch_name,
      method: _method,
      pre_method: _pre_method,
      parallel,
      order_date,
      ...body
    } = dto;
    const payload: typeof body & { order_date?: any; parallel?: boolean } = {
      order_date,
      ...body,
    };
    // Дараалал ⇄ зэрэгцээ солиход orders.parallel баганыг мөн шинэчилнэ.
    if (parallel !== undefined && parallel !== null) {
      payload.parallel = parallel === true || `${parallel}` === 'true';
    }
    try {
      const preMethod = dto.pre_method ?? dto.method;
      const order = await this.findOne(id);
      if (!order) return;
      if (normalizedDetails.length <= 0) this.orderError.serviceNotSelected;
      const normalizedTotalAmount = normalizedDetails.reduce(
        (sum, detail) => sum + Number(detail.price ?? 0),
        0,
      );
      payload.discount = payload.discount ?? 0;
      payload.voucher_value = payload.voucher_value ?? 0;
      payload.total_amount = normalizedTotalAmount;
      payload.paid_amount = this.resolvePerMethodTotal(
        dto,
        payload.paid_amount ?? order.paid_amount ?? 0,
      );
      const existingDetails = await this.orderDetail.findByOrder(id);
      const existingMap = new Map(existingDetails.map((d) => [d.id, d]));

      // Task #8: Хаагдсан захиалгыг артист өөрчлөх боломжгүй — зөвхөн admin засна.
      if (order.order_status === OrderStatus.Finished && role >= EMPLOYEE) {
        throw new HttpException('Хаагдсан захиалгыг өөрчлөх боломжгүй.', 403);
      }

      // 💰 PAYMENT LOGIC
      // Task #7: Урьдчилгаа edit — зөвхөн артистаас хориглох (admin + manager зөвшөөрнө).
      const canManagePreAmount = role <= MANAGER;
      const preservedPreAmount = +(order.pre_amount ?? 0);
      if (!canManagePreAmount) {
        payload.pre_amount = preservedPreAmount;
      }
      const paidAmount = +(payload.paid_amount ?? 0);
      const preAmount = canManagePreAmount
        ? +(payload.pre_amount ?? preservedPreAmount)
        : preservedPreAmount;
      const nextTotalAmount = Math.max(normalizedTotalAmount, preAmount, 0);
      const status = payload.order_status || order.order_status;
      payload.total_amount = nextTotalAmount;

      if (order.salary_date && role >= MANAGER) {
        const normalizedExistingDetails = existingDetails.map((detail) => ({
          id: detail.id ?? null,
          service_id: detail.service_id ?? null,
          user_id: detail.user_id ?? null,
          price: +(detail.price ?? 0),
        }));
        const normalizedIncomingDetails = normalizedDetails.map(
          (detail, index) => ({
            id: detail.id ?? normalizedExistingDetails[index]?.id ?? null,
            service_id: detail.service_id ?? null,
            user_id: detail.user_id ?? null,
            price: +(detail.price ?? 0),
          }),
        );
        const lockedFieldsChanged =
          status !== order.order_status ||
          +(nextTotalAmount ?? order.total_amount ?? 0) !==
            +(order.total_amount ?? 0) ||
          +(dto.pre_amount ?? order.pre_amount ?? 0) !==
            +(order.pre_amount ?? 0) ||
          +(payload.paid_amount ?? order.paid_amount ?? 0) !==
            +(order.paid_amount ?? 0) ||
          (dto.method ?? order.method ?? null) !== (order.method ?? null) ||
          (preMethod ?? order.pre_method ?? null) !==
            (order.pre_method ?? null) ||
          (dto.voucher_id ?? order.voucher_id ?? null) !==
            (order.voucher_id ?? null) ||
          +(dto.discount_type ?? order.discount_type ?? 0) !==
            +(order.discount_type ?? 0) ||
          +(dto.discount ?? order.discount ?? 0) !== +(order.discount ?? 0) ||
          normalizedIncomingDetails.length !==
            normalizedExistingDetails.length ||
          normalizedIncomingDetails.some((detail, index) => {
            const existing = normalizedExistingDetails[index];
            return (
              !existing ||
              detail.id !== existing.id ||
              detail.service_id !== existing.service_id ||
              detail.user_id !== existing.user_id ||
              detail.price !== existing.price
            );
          });

        if (lockedFieldsChanged) {
          throw new HttpException(
            'Админаас хаасан захиалгын дүнг артист өөрчлөх боломжгүй байна.',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      if (status === OrderStatus.Finished) {
        const total = preAmount + paidAmount;

        const artistAmounts =
          normalizedDetails.length > 1
            ? normalizedDetails.reduce((sum, d) => sum + +(d.price ?? 0), 0)
            : total;

        if (total !== artistAmounts) {
          this.orderError.PAID_AMOUNT_REQUIRED;
        }

        payload.total_amount = total;

        if (
          normalizedDetails.length === 1 &&
          +normalizedDetails[0].price === 0
        ) {
          normalizedDetails[0].price = total;
        }
      }

      if (order.order_status !== payload.order_status) {
        payload.updated_at = new Date();
      }
      const incomingIds = normalizedDetails
        .filter((d) => d.id)
        .map((d) => d.id);
      const orderDetailDate = order_date ?? order.order_date;
      const resolvedStartTime = this.normalizeTimeValue(
        `${dto.start_time ?? order.start_time}`,
      );
      const startTimeDecimal = timeToDecimal(resolvedStartTime);
      let startDate = startTimeDecimal;
      const artistNicknameCache = new Map<string, string | null>();
      const normalizedDurations: number[] = [];
      const detailPayloads: Array<{
        detail: OrderDetailDto;
        prev: any;
        payload: any;
        nickname?: string | null;
      }> = [];

      for (const detail of normalizedDetails) {
        const prev = detail.id ? existingMap.get(detail.id) : null;
        const resolvedUserId = detail.user_id || prev?.user_id || null;
        if (!resolvedUserId) {
          throw new HttpException('Артист сонгоно уу.', HttpStatus.BAD_REQUEST);
        }
        detail.user_id = resolvedUserId;
        const service = await this.service.findOne(detail.service_id);
        const durationMinutes = this.normalizeDurationMinutes(
          detail.duration ?? +service.duration,
        );
        const duration = durationMinutes / 60;
        const endDate = startDate + duration;
        normalizedDurations.push(durationMinutes);

        const detailPayload: any = {
          ...detail,
          user_id: resolvedUserId,
          duration: durationMinutes,
          start_time: toTimeString(Math.floor(startDate), startDate % 1 !== 0),
          end_time: toTimeString(Math.floor(endDate), endDate % 1 !== 0),
          status: status,
          view_status: order.status,
          order_date: orderDetailDate,
        };

        let nickname: string | null | undefined = null;
        if (resolvedUserId) {
          if (!artistNicknameCache.has(resolvedUserId)) {
            const artist = await this.user.findOne(resolvedUserId);
            artistNicknameCache.set(resolvedUserId, artist?.nickname ?? null);
          }

          nickname = artistNicknameCache.get(resolvedUserId) ?? null;
        }

        detailPayloads.push({
          detail,
          prev,
          payload: detailPayload,
          nickname,
        });

        if (parallel) {
          startDate = startTimeDecimal;
        } else {
          startDate = endDate;
        }
      }

      const orderDuration = parallel
        ? Math.max(0, ...normalizedDurations)
        : normalizedDurations.reduce((sum, duration) => sum + duration, 0);
      payload.start_time = resolvedStartTime;
      payload.duration = orderDuration;
      payload.end_time = this.addDurationToTimeString(
        resolvedStartTime,
        orderDuration,
      );

      await this.assertNoArtistOverlap({
        order_date: orderDetailDate,
        status,
        exclude_order_id: id,
        details: detailPayloads.map(({ payload }) => ({
          user_id: payload.user_id,
          start_time: payload.start_time,
          end_time: payload.end_time,
        })),
      });

      await this.validateShiftFinishBoundaries({
        branch_id: payload.branch_id ?? order.branch_id,
        order_date: orderDetailDate,
        details: detailPayloads.map(({ payload }) => ({
          user_id: payload.user_id,
          start_time: payload.start_time,
          end_time: payload.end_time,
        })),
      });

      await this.db.withTransaction(async (client) => {
        await this.register_status_logs({
          user,
          order_id: id,
          order_status: payload.order_status,
          client,
        });

        await this.dao.updateTx(
          client,
          { id, ...payload },
          getDefinedKeys(payload),
        );

        // Temporarily hide the order's existing details so resequencing them
        // does not trip the exclusion constraint against their previous slots.
        await this.orderDetail.updateViewStatusTx(client, id, STATUS.Hidden);

        for (const existing of existingDetails) {
          if (!incomingIds.includes(existing.id)) {
            await this.orderDetail.deleteTx(client, existing.id);
          }
        }

        for (const {
          detail,
          prev,
          payload: detailPayload,
          nickname,
        } of detailPayloads) {
          const {
            category_id,
            max_price,
            min_price,
            original_price,
            pre,
            user,
            ...updatePayload
          } = detailPayload;
          if (prev) {
            await this.orderDetail.updateTx(client, detail.id!, {
              ...updatePayload,
              nickname: nickname ?? null,
            } as any);
          } else {
            await this.orderDetail.createTx(client, {
              ...updatePayload,
              order_id: id,
              nickname: nickname ?? null,
            } as any);
          }
        }
      });
      const paymentSync = await this.payment.syncManualPayments({
        merchant,
        order_id: id,
        created_by: user,
        method: dto.method,
        pre_method: preMethod,
        paid_amount: paidAmount,
        pre_amount: preAmount,
        card_amount:
          dto.card_amount != null ? Number(dto.card_amount) : undefined,
        bank_amount:
          dto.bank_amount != null ? Number(dto.bank_amount) : undefined,
        cash_amount:
          dto.cash_amount != null ? Number(dto.cash_amount) : undefined,
      });
      if (paymentSync.latestPaidAt && paymentSync.latestMethod != null) {
        await this.syncOrderPaidMeta(
          id,
          paymentSync.latestPaidAt,
          paymentSync.latestMethod,
        );
      } else {
        await this.clearOrderPaidMeta(id);
      }
      await this.updatePrePaid(
        id,
        preAmount == 0 ? true : !!paymentSync.hasPrePayment,
      );
    } catch (error) {
      const artistIds = (normalizedDetails ?? [])
        .map((d) => d.user_id)
        .filter(Boolean)
        .join(',');
      this.logger.error(
        `Order update failed: order_id=${id} by=${user} role=${role} ` +
          `artists=[${artistIds}] date=${dto.order_date ?? ''} start=${dto.start_time ?? ''} — ${error?.message}`,
        error?.stack,
      );
      throw error;
    }
  }
  public async updateStatus(input: {
    id: string;
    order_status: OrderStatus;
    user?: string;
  }) {
    const { user, id, order_status } = input;
    await this.register_status_logs({
      order_id: id,
      user,
      order_status,
    });
    return await this.dao.updateOrderStatus(id, order_status);
  }
  // PATCH status/:id/:status — order болон деталийн төлвийг хамт солино.
  // Деталийг эхэлж шинэчилнэ: давхцлын constraint унавал order өөрчлөгдөхгүй.
  public async setOrderStatus(input: {
    id: string;
    order_status: OrderStatus;
    user?: string;
  }) {
    if (!Object.values(OrderStatus).includes(+input.order_status)) {
      throw new HttpException('Төлөв буруу байна.', HttpStatus.BAD_REQUEST);
    }
    await this.orderDetail.updateStatusByOrder(input.id, input.order_status);
    return this.updateStatus(input);
  }
  public async updatePaidDate(
    id: string,
    date: Date | null,
    type: string | null,
  ) {
    return await this.dao.updatePaidDate(id, date, type);
  }
  private isFullDate = (value: string) =>
    /^\d{4}[-/]\d{2}[-/]\d{2}$/.test(value);
  private normalizeYMD = (value?: string) =>
    value ? value.replace(/\//g, '-') : value;

  private normalizeSalaryDay(value?: number | null) {
    const day = Number(value);
    return Number.isFinite(day) && day > 0 ? day : 5;
  }

  private roundMoney(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private calculateSalaryAmount(price: number, percent?: number | null) {
    const normalizedPercent = Number(percent ?? 0);
    if (!Number.isFinite(price) || !Number.isFinite(normalizedPercent)) {
      return 0;
    }

    return this.roundMoney((price * normalizedPercent) / 100);
  }

  private resolveSalaryPayDate(
    orderDate: Date | string,
    salaryDay?: number | null,
  ) {
    const normalizedSalaryDay = this.normalizeSalaryDay(salaryDay);
    const [year, month, day] = mnDate(orderDate).split('-').map(Number);
    const orderUtc = Date.UTC(year, month - 1, day);
    const monthStart = new Date(Date.UTC(year, month - 1, 1));
    const anchorMonths = [-1, 0, 1].map((offset) => {
      const value = new Date(monthStart);
      value.setUTCMonth(value.getUTCMonth() + offset);
      return value;
    });

    const payDates = anchorMonths
      .flatMap((anchor) => {
        const first = new Date(
          Date.UTC(
            anchor.getUTCFullYear(),
            anchor.getUTCMonth(),
            normalizedSalaryDay,
          ),
        );
        const second = new Date(first);
        second.setUTCDate(second.getUTCDate() + 15);
        return [first, second];
      })
      .sort((a, b) => a.getTime() - b.getTime());

    const target =
      payDates.find((candidate) => candidate.getTime() >= orderUtc) ??
      payDates[payDates.length - 1];

    return mnDate(target);
  }

  private async finalizeOrderForProcessing(orderId: string, approver?: string) {
    if (approver) {
      await this.register_status_logs({
        user: approver,
        order_id: orderId,
        order_status: OrderStatus.Finished,
      });
    }

    await Promise.all([
      this.dao.updateOrderStatus(orderId, OrderStatus.Finished),
      this.orderDetail.updateStatusByOrder(orderId, OrderStatus.Finished),
    ]);
  }
  public async confirmSalaryProcessStatus(
    approver?: string,
    param?: string,
    endDateParam?: string,
  ) {
    try {
      const date = this.isFullDate(param) ? param : undefined;
      const end_date = this.isFullDate(endDateParam) ? endDateParam : undefined;

      const orders = await this.find(
        {
          limit: -1,
          skip: 0,
          sort: false,
          date: date,
          end_date,
          order_status: OrderStatus.Finished,
        },
        ADMIN,
      );

      const items = await Promise.all(
        orders.items.map(async (order) => {
          if (order.order_status !== OrderStatus.Finished) {
            return undefined;
          }
          // Аль хэдийн цалин бодогдсон (salary_date-тэй) захиалгыг дахин
          // тооцохгүй. `integrationService.updateSalaryLog()` нь тухайн
          // (артист, олгох огноо) мөр байвал дүнг ДЭЭР НЬ НЭМДЭГ тул давхар
          // бодуулахад цалин 2, 3 дахин өсөж, тайлан буруу гардаг байсан.
          if (order.salary_date) {
            return undefined;
          }
          // Атомик "эзэмших": зөвхөн salary_date хоосон байхад бичигдэнэ.
          // Товчийг давхар дарж зэрэг хоёр хүсэлт ирсэн ч нэг л нь боднo.
          const claimed = await this.dao.claimSalaryProcessing(
            order.id,
            new Date(),
          );
          if (claimed !== 1) {
            return undefined;
          }
          return order;
        }),
      );
      const confirmedOrders = items?.filter((i) => i !== undefined) ?? [];
      type UserSalaryInfo = {
        amount: number; // нийт цалин
        pay_date: string; // тухайн мөчлөгийн цалин олгох өдөр
        day: number; // цалин авах өдөр (5 | 20)
        order_ids: Set<string>; // давхардалгүй захиалгын тоо
        salary_status: number;
      };

      const users = new Map<string, UserSalaryInfo>();
      const userCache = new Map<
        string,
        { id: string; day: number; percent: number }
      >();

      for (const order of confirmedOrders) {
        // if (order.order_status !== OrderStatus.Finished) {
        //   const customer = order.customer_id;
        //   if (customer) this.checkLevel(customer);
        //   continue;
        // }

        const details = await this.orderDetail.findByOrder(order.id);
        if (!details?.length) continue;

        for (const detail of details) {
          if (!detail.user_id) continue;
          // 🔹 Хэрэглэгчийн мэдээлэл cache-ээс шалгах
          let currentUser = userCache.get(detail.user_id);
          if (!currentUser) {
            const fetchedUser = await this.user.findOne(detail.user_id);
            if (!fetchedUser) continue;

            currentUser = {
              id: fetchedUser.id,
              day: this.normalizeSalaryDay(fetchedUser.salary_day),
              percent: Number(fetchedUser.percent ?? 0),
            };
            userCache.set(detail.user_id, currentUser);
          }

          const payDate = this.resolveSalaryPayDate(
            order.order_date,
            currentUser.day,
          );
          const groupKey = `${detail.user_id}:${payDate}`;

          if (!users.has(groupKey)) {
            users.set(groupKey, {
              amount: 0,
              pay_date: payDate,
              day: currentUser.day,
              order_ids: new Set<string>(),
              salary_status: order.salary_status ?? SALARY_LOG_STATUS.Pending,
            });
          }

          const userData = users.get(groupKey)!;
          const amount = this.calculateSalaryAmount(
            Number(detail.price ?? 0),
            currentUser.percent,
          );

          if (amount > 0) {
            userData.amount += amount;
          }

          userData.order_ids.add(order.id);
          userData.salary_status =
            order.salary_status ?? userData.salary_status;
        }

        const customer = order.customer_id;
        if (customer) this.checkLevel(customer);
      }
      // 🧾 Salary Log-г бүгдийг нэг дор шинэчилнэ
      await Promise.all(
        [...users.entries()]
          .filter(([, data]) => data.amount > 0)
          .map(async ([groupKey, data]) => {
            const [userId] = groupKey.split(':');
            await this.integrationService.updateSalaryLog({
              amount: data.amount,
              approved_by: approver,
              date: data.pay_date,
              day: data.day,
              order_count: data.order_ids.size,
              salary_status: data.salary_status ?? SALARY_LOG_STATUS.Pending,
              artist_id: userId,
            });
          }),
      );

      // 📊 Dashboard snapshot-г (огноо × салбар) тус бүрд бичих
      try {
        await this.writeDashboardSnapshots(
          confirmedOrders,
          userCache,
          approver,
        );
      } catch (snapshotErr) {
        console.error('Dashboard snapshot write failed:', snapshotErr);
      }

      return {
        count: confirmedOrders.length,
      };
    } catch (error) {
      console.log(error);
    }
  }

  // Хуучин захиалга/зардал/бараа-н үлдсэн өгөгдлөөс dashboard_snapshots-г дахин үүсгэх.
  // Дуудаж буй админ заавал byd өдрийн range өгөх ёсгүй; эс өгөвсөн бол бүх амжилттай захиалга.
  public async backfillDashboardSnapshots(input: {
    start_date?: string;
    end_date?: string;
    approver?: string;
  }) {
    const { start_date, end_date, approver } = input;
    const validStart = this.isFullDate(start_date)
      ? this.normalizeYMD(start_date)
      : undefined;
    const validEnd = this.isFullDate(end_date)
      ? this.normalizeYMD(end_date)
      : undefined;
    const orders = await this.find(
      {
        limit: -1,
        skip: 0,
        sort: false,
        date: validStart,
        end_date: validEnd,
        order_status: OrderStatus.Finished,
      },
      ADMIN,
    );
    const items = orders?.items ?? [];

    // Order_detail-аас холбогдох артистуудын percent/salary_day-ийг cache хийнэ.
    const userCache = new Map<
      string,
      { id: string; day: number; percent: number }
    >();
    for (const order of items) {
      const details = await this.orderDetail.findByOrder(order.id);
      for (const d of details ?? []) {
        if (!d?.user_id || userCache.has(d.user_id)) continue;
        try {
          const u = await this.user.findOne(d.user_id);
          if (!u) continue;
          userCache.set(d.user_id, {
            id: u.id,
            day: this.normalizeSalaryDay(u.salary_day),
            percent: Number(u.percent ?? 0),
          });
        } catch {
          // алгасна
        }
      }
    }

    await this.writeDashboardSnapshots(items, userCache, approver, {
      start_date: validStart,
      end_date: validEnd,
    });
    return { count: items.length, snapshots: items.length };
  }

  private async writeDashboardSnapshots(
    confirmedOrders: any[],
    userCache: Map<string, { id: string; day: number; percent: number }>,
    approver?: string,
    options?: { start_date?: string; end_date?: string },
  ) {
    // Захиалга байхгүй өдөрт ч costs/product_transactions-ийн дагуу snapshot үүсгэх боломжтой болгож,
    // explicit range байвал тэрхүү хүрээгээр шууд хайна.
    const hasExplicitRange = !!(options?.start_date || options?.end_date);
    if (!confirmedOrders?.length && !hasExplicitRange) return;

    type Bucket = {
      revenue: number;
      salary: number;
      order_count: number;
    };
    const buckets = new Map<string, Bucket>();
    const dateBranchSet = new Set<string>();
    const branches = new Set<string | null>();
    const dates = new Set<string>();

    const keyOf = (date: string, branchId: string | null) =>
      `${date}__${branchId ?? ''}`;

    for (const order of confirmedOrders) {
      const orderDate = toYMD(order?.order_date);
      if (!orderDate) continue;
      // Хоосон string UUID-руу очихоос сэргийлэх — || ашиглаж "" → null.
      const branchId = order?.branch_id || null;
      branches.add(branchId);
      dates.add(orderDate);
      const total = Number(order?.total_amount ?? 0);
      const discount = Number(order?.discount ?? 0);
      const revenue = Math.max(total - discount, 0);

      const k = keyOf(orderDate, branchId);
      dateBranchSet.add(k);
      const bucket = buckets.get(k) ?? {
        revenue: 0,
        salary: 0,
        order_count: 0,
      };
      bucket.revenue += revenue;
      bucket.order_count += 1;

      const details = await this.orderDetail.findByOrder(order.id);
      if (details?.length) {
        for (const d of details) {
          if (!d?.user_id) continue;
          const u = userCache.get(d.user_id);
          const pct = u?.percent ?? 0;
          const price = Number(d?.price ?? 0);
          if (price > 0 && pct > 0) {
            bucket.salary += this.calculateSalaryAmount(price, pct);
          }
        }
      }
      buckets.set(k, bucket);
    }

    // Costs/product_transactions нь захиалгагүй өдрөөс үл хамаарч бичигдэх боломжтой тул
    // тэдгээрийн өөрсдийн date range-аар хайхдаа орлогогүй өдрийг ч багтаана.
    const sortedDates = dates.size ? [...dates].sort() : [];
    const orderStart =
      options?.start_date ?? (sortedDates.length ? sortedDates[0] : undefined);
    const orderEnd =
      options?.end_date ??
      (sortedDates.length ? sortedDates.at(-1)! : undefined);

    // Costs in date range, grouped by (date, branch_id)
    const costExpense = new Map<string, number>();
    try {
      const costRes = await this.costDao.list({
        start_date: orderStart,
        end_date: orderEnd,
        status: STATUS.Active,
      });
      for (const c of costRes?.items ?? []) {
        const d = toYMD(c?.date);
        if (!d) continue;
        const k = keyOf(d, c?.branch_id || null);
        costExpense.set(k, (costExpense.get(k) ?? 0) + Number(c?.price ?? 0));
      }
    } catch (e) {
      console.error('cost fetch for snapshot failed:', e);
    }

    // Product transactions (хэрэглээ) date × branch_id-аар — шууд expense-руу нэмнэ.
    const productTxExpense = new Map<string, number>();
    try {
      const ptRes = await this.productTransactionDao.list({
        limit: -1,
        skip: 0,
        sort: false,
        start_date: orderStart,
        end_date: orderEnd,
        status: STATUS.Active,
      });
      for (const t of ptRes?.items ?? []) {
        const d = toYMD(t?.date ?? t?.created_at);
        if (!d) continue;
        const k = keyOf(d, t?.branch_id || null);
        productTxExpense.set(
          k,
          (productTxExpense.get(k) ?? 0) + Number(t?.total_amount ?? 0),
        );
      }
    } catch (e) {
      console.error('product_transaction fetch for snapshot failed:', e);
    }

    // Захиалга байхгүй өдөрт ч cost эсвэл product_transaction-ийн дагуу snapshot үүсгэх.
    const allKeys = new Set<string>([
      ...buckets.keys(),
      ...costExpense.keys(),
      ...productTxExpense.keys(),
    ]);

    // Upsert
    await Promise.all(
      [...allKeys].map(async (k) => {
        const [date, branchPart] = k.split('__');
        if (!date) return;
        const branchId = branchPart && branchPart !== '' ? branchPart : null;
        const b = buckets.get(k) ?? {
          revenue: 0,
          salary: 0,
          order_count: 0,
        };
        const cost = costExpense.get(k) ?? 0;
        const productTx = productTxExpense.get(k) ?? 0;
        // Зардал = costs (хэрэглээний зардал) + product_transactions (бүтээгдэхүүний хэрэглээ)
        const expense = cost + productTx;
        // Ашиг = орлого - цалин - зардал (cost + productTx хоёуланг нь хасна).
        const profit = b.revenue - b.salary - expense;
        await this.dashboardService.upsertSnapshot({
          date,
          branch_id: branchId,
          revenue: Math.round(b.revenue),
          expense: Math.round(expense),
          cost_total: Math.round(cost),
          product_total: Math.round(productTx),
          salary: Math.round(b.salary),
          profit: Math.round(profit),
          order_count: b.order_count,
          created_by: approver,
        });
      }),
    );
  }
  public async getReminderConfig() {
    const config = await this.dao
      .getConfigValues(['service_reminder_enabled', 'service_reminder_days'])
      .catch(() => ({}));
    const days = Number(config?.['service_reminder_days']?.value);
    return {
      // мөр байхгүй бол унтраалттай: dev/restore хийсэн DB-ээс жинхэнэ үйлчлүүлэгч рүү SMS явахаас сэргийлнэ
      enabled: Number(config?.['service_reminder_enabled']?.value) === 1,
      days: Number.isInteger(days) && days > 0 ? days : 28,
    };
  }

  public async updateReminderConfig(dto: { enabled?: boolean; days?: number }) {
    const current = await this.getReminderConfig();
    const enabled = dto.enabled ?? current.enabled;
    const days = Number(dto.days ?? current.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new HttpException(
        'Хоногийн тоо 1-365 хооронд бүхэл тоо байна.',
        HttpStatus.BAD_REQUEST,
      );
    }
    await this.dao.upsertConfigValues([
      { key: 'service_reminder_enabled', value: enabled ? 1 : 0 },
      { key: 'service_reminder_days', value: days },
    ]);
    return { enabled, days };
  }

  /** Сүүлийн захиалгаас N хоногийн дараа өмнөх үйлчилгээг нь сануулах SMS. */
  public async sendServiceReminders() {
    const { enabled, days } = await this.getReminderConfig();
    if (!enabled) return 0;
    const targets = await this.dao.serviceReminderTargets(days);
    // дараалан: WeSend rate limit-д орохгүй
    for (const { mobile, services } of targets) {
      await this.authService.sendServiceReminder(mobile, services);
    }
    return targets.length;
  }

  public async level() {
    const keys = [
      'user_level_bronze',
      'user_level_silver',
      'user_level_gold',
      'user_level_bronze_name',
      'user_level_silver_name',
      'user_level_gold_name',
      'artist_level_junior_name',
      'artist_level_senior_name',
      'artist_levels',
    ];
    const config = await this.dao.getConfigValues(keys).catch(() => ({}));
    const numberValue = (key: string, fallback: number) => {
      const value = Number(config?.[key]?.value);
      return Number.isFinite(value) ? value : fallback;
    };
    const textValue = (key: string, fallback: string) => {
      return config?.[key]?.value_text || fallback;
    };

    this.bronze = numberValue('user_level_bronze', this.bronze);
    this.silver = numberValue('user_level_silver', this.silver);
    this.gold = numberValue('user_level_gold', this.gold);
    this.customerLevelNames[UserLevel.BRONZE] = textValue(
      'user_level_bronze_name',
      this.customerLevelNames[UserLevel.BRONZE],
    );
    this.customerLevelNames[UserLevel.SILVER] = textValue(
      'user_level_silver_name',
      this.customerLevelNames[UserLevel.SILVER],
    );
    this.customerLevelNames[UserLevel.GOLD] = textValue(
      'user_level_gold_name',
      this.customerLevelNames[UserLevel.GOLD],
    );
    this.employeeLevelNames[UserLevel.JUNIOR] = textValue(
      'artist_level_junior_name',
      this.employeeLevelNames[UserLevel.JUNIOR],
    );
    this.employeeLevelNames[UserLevel.SENIOR] = textValue(
      'artist_level_senior_name',
      this.employeeLevelNames[UserLevel.SENIOR],
    );
    // 2-оос олон артистын түвшин: { "100": "Junior", "110": "Senior", "120": ... }
    try {
      const levels = JSON.parse(config?.['artist_levels']?.value_text || '{}');
      if (Object.keys(levels).length) this.employeeLevelNames = levels;
    } catch {}

    return {
      customer: {
        [UserLevel.BRONZE]: {
          name: this.customerLevelNames[UserLevel.BRONZE],
          threshold: this.bronze,
        },
        [UserLevel.SILVER]: {
          name: this.customerLevelNames[UserLevel.SILVER],
          threshold: this.silver,
        },
        [UserLevel.GOLD]: {
          name: this.customerLevelNames[UserLevel.GOLD],
          threshold: this.gold,
        },
      },
      employee: Object.fromEntries(
        Object.entries(this.employeeLevelNames).map(([k, name]) => [
          k,
          { name },
        ]),
      ),
    };
  }
  public async updateLevel(dto: Record<string, any>) {
    const customer = dto.customer ?? dto;
    const employee = dto.employee ?? {};

    Object.entries(customer).forEach(([k, rawValue]) => {
      const key = Number(k) as UserLevel;
      const item =
        typeof rawValue === 'object' && rawValue !== null
          ? (rawValue as Record<string, any>)
          : null;
      const value =
        item !== null ? Number(item.threshold ?? item.value) : Number(rawValue);
      const name = item !== null ? String(item.name ?? '') : '';

      if (key == UserLevel.BRONZE && Number.isFinite(value))
        this.bronze = value;
      if (key == UserLevel.SILVER && Number.isFinite(value))
        this.silver = value;
      if (key == UserLevel.GOLD && Number.isFinite(value)) this.gold = value;
      if (
        name &&
        [UserLevel.BRONZE, UserLevel.SILVER, UserLevel.GOLD].includes(key)
      ) {
        this.customerLevelNames[key] = name;
      }
    });

    // Админ бүх артистын түвшнийг (нэмсэн/хассан) бүтнээр нь илгээдэг тул
    // жагсаалтыг солино. Артистын түвшин 100-аас эхэлнэ (харилцагчийнхаас ялгах).
    const employeeLevels: Record<number, string> = {};
    Object.entries(employee).forEach(([k, rawValue]) => {
      const key = Number(k);
      const name =
        typeof rawValue === 'object' && rawValue !== null
          ? String((rawValue as Record<string, any>).name ?? '').trim()
          : '';

      if (name && Number.isInteger(key) && key >= UserLevel.JUNIOR) {
        employeeLevels[key] = name;
      }
    });
    if (Object.keys(employeeLevels).length) {
      this.employeeLevelNames = employeeLevels;
    }

    await this.dao
      .upsertConfigValues([
        { key: 'user_level_bronze', value: this.bronze },
        { key: 'user_level_silver', value: this.silver },
        { key: 'user_level_gold', value: this.gold },
        {
          key: 'user_level_bronze_name',
          value: 0,
          value_text: this.customerLevelNames[UserLevel.BRONZE],
        },
        {
          key: 'user_level_silver_name',
          value: 0,
          value_text: this.customerLevelNames[UserLevel.SILVER],
        },
        {
          key: 'user_level_gold_name',
          value: 0,
          value_text: this.customerLevelNames[UserLevel.GOLD],
        },
        {
          key: 'artist_level_junior_name',
          value: 0,
          value_text: this.employeeLevelNames[UserLevel.JUNIOR],
        },
        {
          key: 'artist_level_senior_name',
          value: 0,
          value_text: this.employeeLevelNames[UserLevel.SENIOR],
        },
        {
          key: 'artist_levels',
          value: 0,
          value_text: JSON.stringify(this.employeeLevelNames),
        },
      ])
      .catch((error) => {
        console.error('Level config persist failed:', error);
      });

    return this.level();
  }
  public async checkLevel(user: string) {
    const count = await this.dao.customerCheck(user);
    if (count >= this.gold) {
      await this.user.updateLevel(user, UserLevel.GOLD);
      return;
    }
    if (count >= this.silver) {
      await this.user.updateLevel(user, UserLevel.SILVER);
      return;
    }
    if (count >= this.bronze) {
      await this.user.updateLevel(user, UserLevel.BRONZE);
      return;
    }
  }
  public async updatePrePaid(id: string, paid: boolean) {
    return await this.dao.updatePrePaid(id, paid);
  }

  public async remove(input: { id: string; user: string }) {
    const { user, id } = input;
    const status = STATUS.Hidden;
    await this.register_status_logs({
      order_id: id,
      user,
      status,
    });
    await this.orderDetail.remove(id);
    await this.dao.updateStatus(id, status);
  }

  public async checkCallback(user: string, id: string, order_id: string) {
    try {
      const invoice = await this.payment.findByOrder(order_id);
      if (!invoice?.invoice_id) {
        return { paid: false };
      }

      const res = await this.qpay.checkPayment(invoice.invoice_id);
      if (!res?.paid_amount) {
        return { paid: false };
      }

      const row = res?.rows?.[0];
      await this.payment.markInvoicePaid({
        invoice_id: invoice.invoice_id,
        paid_at: new Date(),
        payment_id: row?.payment_id ?? id,
      });
      await this.updateStatus({
        id: order_id,
        order_status: OrderStatus.Active,
        user,
      });
      await this.orderDetail.updateStatusByOrder(order_id, OrderStatus.Active);
      await this.updatePrePaid(order_id, true);

      return {
        status: OrderStatus.Active,
        paid: true,
      };
    } catch (error) {
      console.error('QPay callback check failed:', error);
      return { paid: false };
    }
  }
}
