jest.mock('./order.dao', () => ({
  OrdersDao: class {},
}));
jest.mock('../order_detail/order_detail.service', () => ({
  OrderDetailService: class {},
}));
jest.mock('../service/service.service', () => ({
  ServiceService: class {},
}));
jest.mock('./qpay.service', () => ({
  QpayService: class {},
}));
jest.mock('../user/user.service', () => ({
  UserService: class {},
}));
jest.mock('../user_service/user_service.service', () => ({
  UserServiceService: class {},
}));
jest.mock('../integrations/integrations.service', () => ({
  IntegrationService: class {},
}));
jest.mock('../payment/payment.service', () => ({
  PaymentService: class {},
}));
jest.mock(
  'src/auth/auth.service',
  () => ({
    AuthService: class {},
  }),
  { virtual: true },
);
jest.mock('./order.log.dao', () => ({
  OrderLogDao: class {},
}));
jest.mock('./order.dto', () => ({
  AvailableTimeDto: class {},
  OrderDto: class {},
}));
jest.mock('./order.entity', () => ({
  Order: class {},
  Slot: class {},
}));
jest.mock(
  'src/common/decorator/pagination.dto',
  () => ({
    PaginationDto: class {},
  }),
  { virtual: true },
);
jest.mock(
  'src/utils/global.service',
  () => ({
    applyDefaultStatusFilter: (value: unknown) => value,
  }),
  { virtual: true },
);
jest.mock(
  'src/base/constants',
  () => ({
    ADMIN: 20,
    CLIENT: 50,
    EMPLOYEE: 40,
    ENDTIME: 22,
    getDefinedKeys: (obj: Record<string, unknown>) =>
      Object.keys(obj).filter((key) => obj[key] !== undefined),
    MANAGER: 30,
    mnDate: (value: Date | string | number = new Date()) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ulaanbaatar',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(value)),
    OrderStatus: {
      Pending: 10,
      Active: 20,
      Finished: 40,
      Cancelled: 50,
      Absent: 60,
      Friend: 70,
    },
    PAYMENT_STATUS: {
      Pending: 10,
      Active: 20,
      Cancelled: 50,
    },
    SALARY_LOG_STATUS: {
      Pending: 10,
    },
    PaymentMethod: {
      P2P: 1,
      CASH: 2,
    },
    STARTTIME: 7,
    STATUS: {
      Active: 10,
      Hidden: 30,
    },
    timeToDecimal: (value: string) => {
      const [hours, minutes = '0', seconds = '0'] = String(value).split(':');
      return Number(hours) + Number(minutes) / 60 + Number(seconds) / 3600;
    },
    toTimeString: (value: number | string, half?: boolean) =>
      `${String(Math.floor(Number(value))).padStart(2, '0')}:${
        half || Number(value) % 1 !== 0 ? '30' : '00'
      }:00`,
    toYMD: (value: Date) => value.toISOString().slice(0, 10),
    UserLevel: {
      BRONZE: 0,
      SILVER: 10,
      GOLD: 20,
      JUNIOR: 100,
      SENIOR: 110,
    },
    usernameFormatter: () => '',
    VOUCHER: { Percent: 10, Price: 20, Service: 30 },
    UserStatus: {
      Banned: 30,
    },
  }),
  { virtual: true },
);
jest.mock(
  'src/core/utils/app.utils',
  () => ({
    AppUtils: {
      uuid4: () => 'uuid-1',
    },
  }),
  { virtual: true },
);
jest.mock(
  'src/core/db/pg/app.db',
  () => ({
    AppDB: class {},
  }),
  { virtual: true },
);
jest.mock(
  'src/excel.service',
  () => ({
    ExcelService: class {},
  }),
  { virtual: true },
);
jest.mock(
  'src/common/formatter',
  () => ({
    MobileParser: (value: string) => value,
  }),
  { virtual: true },
);
jest.mock(
  'src/common/error',
  () => ({
    BadRequest: class {},
    OrderError: class {},
  }),
  { virtual: true },
);
jest.mock('../dashboard/dashboard.service', () => ({
  DashboardService: class {},
}));
jest.mock('../cost/cost.dao', () => ({
  CostDao: class {},
}));
jest.mock('../product_log/product_log.dao', () => ({
  ProductLogDao: class {},
}));

import { OrderStatus } from 'src/base/constants';
import { OrderService } from './order.service';

describe('OrderService', () => {
  let service: OrderService;
  let dao: {
    create: jest.Mock;
    clearPaidMeta: jest.Mock;
    getCancelOrders: jest.Mock;
    updateTx: jest.Mock;
    updateOrderStatus: jest.Mock;
    updatePaidDate: jest.Mock;
    updatePrePaid: jest.Mock;
    updateSalaryProcessStatus: jest.Mock;
    customerCheck: jest.Mock;
    getSlotsUnified: jest.Mock;
    get_order_details: jest.Mock;
    getShiftBoundaries: jest.Mock;
  };
  let orderDetail: {
    createTx: jest.Mock;
    deleteTx: jest.Mock;
    updateStatusByOrder: jest.Mock;
    updateTx: jest.Mock;
    updateViewStatusTx: jest.Mock;
    findByOrder: jest.Mock;
  };
  let user: {
    findOne: jest.Mock;
    updateLevel: jest.Mock;
  };
  let integrationService: {
    updateSalaryLog: jest.Mock;
  };
  let serviceConfig: {
    getBookingConfigs: jest.Mock;
    findOne: jest.Mock;
  };
  let userService: {
    getByServices: jest.Mock;
    findOne: jest.Mock;
    hasActiveAssignment: jest.Mock;
  };
  let orderLog: {
    add: jest.Mock;
    addTx: jest.Mock;
  };
  let qpay: {
    createInvoice: jest.Mock;
    checkPayment: jest.Mock;
  };
  let payment: {
    listByOrder: jest.Mock;
    markInvoicePaid: jest.Mock;
    syncManualPayments: jest.Mock;
  };
  let authService: {
    findOne?: jest.Mock;
    sendCancelWarning: jest.Mock;
  };
  let db: {
    withTransaction: jest.Mock;
  };

  beforeEach(() => {
    dao = {
      create: jest.fn(),
      clearPaidMeta: jest.fn(),
      getCancelOrders: jest.fn().mockResolvedValue([]),
      updateTx: jest.fn(),
      updateOrderStatus: jest.fn(),
      updatePaidDate: jest.fn(),
      updatePrePaid: jest.fn(),
      updateSalaryProcessStatus: jest.fn(),
      customerCheck: jest.fn(),
      getSlotsUnified: jest.fn(),
      get_order_details: jest.fn(),
      getShiftBoundaries: jest.fn(),
    };
    dao.getShiftBoundaries.mockResolvedValue([]);

    orderDetail = {
      createTx: jest.fn(),
      deleteTx: jest.fn(),
      updateStatusByOrder: jest.fn(),
      updateTx: jest.fn(),
      updateViewStatusTx: jest.fn(),
      findByOrder: jest.fn(),
    };

    user = {
      findOne: jest.fn(),
      updateLevel: jest.fn(),
    };

    integrationService = {
      updateSalaryLog: jest.fn(),
    };

    serviceConfig = {
      getBookingConfigs: jest.fn(),
      findOne: jest.fn(),
    };

    userService = {
      getByServices: jest.fn(),
      findOne: jest.fn(),
      hasActiveAssignment: jest.fn().mockResolvedValue(true),
    };

    orderLog = {
      add: jest.fn(),
      addTx: jest.fn(),
    };

    qpay = {
      createInvoice: jest.fn(),
      checkPayment: jest.fn(),
    };

    payment = {
      listByOrder: jest.fn().mockResolvedValue([]),
      markInvoicePaid: jest.fn(),
      syncManualPayments: jest.fn().mockResolvedValue({
        latestPaidAt: undefined,
        latestMethod: undefined,
        hasPrePayment: false,
      }),
    };

    authService = {
      sendCancelWarning: jest.fn(),
    };

    db = {
      withTransaction: jest.fn().mockImplementation(async (fn) =>
        fn({ query: jest.fn() }),
      ),
    };

    service = new OrderService(
      dao as any,
      orderDetail as any,
      serviceConfig as any,
      user as any,
      {} as any,
      qpay as any,
      userService as any,
      integrationService as any,
      orderLog as any,
      authService as any,
      payment as any,
      db as any,
      { upsertSnapshot: jest.fn() } as any,
      { list: jest.fn().mockResolvedValue({ items: [] }) } as any,
      { list: jest.fn().mockResolvedValue({ items: [] }) } as any,
      { list: jest.fn().mockResolvedValue({ items: [] }) } as any,
    );

    jest.spyOn(service, 'find').mockResolvedValue({
      items: [
        {
          id: 'order-1',
          order_date: '2026-04-09',
          order_status: OrderStatus.Finished,
          salary_date: null,
          customer_id: 'customer-1',
        },
      ],
      count: 1,
    } as any);

    jest.spyOn(service, 'findOne').mockResolvedValue({
      id: 'order-1',
      order_status: OrderStatus.Active,
      status: 10,
    } as any);

    jest.spyOn(service, 'checkLevel').mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('aggregates finished orders without changing their order status', async () => {
    orderDetail.findByOrder.mockResolvedValue([
      {
        user_id: 'artist-1',
        price: 100000,
      },
    ]);
    user.findOne.mockResolvedValue({
      id: 'artist-1',
      salary_day: 5,
      percent: 30,
    });

    const result = await service.confirmSalaryProcessStatus(
      'admin-1',
      '2026-04-09',
    );

    expect(orderLog.add).not.toHaveBeenCalled();
    expect(dao.updateOrderStatus).not.toHaveBeenCalled();
    expect(orderDetail.updateStatusByOrder).not.toHaveBeenCalled();
    expect(dao.updateSalaryProcessStatus).toHaveBeenCalledWith(
      'order-1',
      expect.any(Date),
    );
    expect(integrationService.updateSalaryLog).toHaveBeenCalledWith(
      expect.objectContaining({
        approved_by: 'admin-1',
        amount: 30000,
        artist_id: 'artist-1',
        order_count: 1,
        salary_status: 10,
        date: '2026-04-20',
        day: 5,
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        count: 1,
      }),
    );
  });

  it('does not salary-process active orders when closing orders', async () => {
    jest.spyOn(service, 'find').mockResolvedValueOnce({
      items: [
        {
          id: 'order-active',
          order_date: '2026-04-09',
          order_status: OrderStatus.Active,
          salary_date: null,
          customer_id: 'customer-1',
        },
      ],
      count: 1,
    } as any);

    const result = await service.confirmSalaryProcessStatus(
      'admin-1',
      '2026-04-09',
    );

    expect(orderLog.add).not.toHaveBeenCalled();
    expect(dao.updateOrderStatus).not.toHaveBeenCalled();
    expect(orderDetail.updateStatusByOrder).not.toHaveBeenCalled();
    expect(dao.updateSalaryProcessStatus).not.toHaveBeenCalled();
    expect(integrationService.updateSalaryLog).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        count: 0,
      }),
    );
  });

  it('filters out slot suggestions that exceed configured finish time', async () => {
    serviceConfig.getBookingConfigs.mockResolvedValue([
      {
        id: 'service-1',
        category_id: 'category-1',
        duration: '180',
      },
    ]);
    userService.getByServices.mockResolvedValue([
      { user_id: 'artist-1' },
      { user_id: 'artist-2' },
    ]);
    dao.getSlotsUnified.mockResolvedValue([
      {
        artist_id: 'artist-1',
        branch_id: 'branch-1',
        date: new Date('2026-04-10'),
        start_time: '18:00:00',
        finish_time: '20:00:00',
      },
      {
        artist_id: 'artist-1',
        branch_id: 'branch-1',
        date: new Date('2026-04-10'),
        start_time: '17:00:00',
        finish_time: '20:00:00',
      },
      {
        artist_id: 'artist-2',
        branch_id: 'branch-1',
        date: new Date('2026-04-10'),
        start_time: '18:00:00',
        finish_time: null,
      },
    ]);
    dao.get_order_details.mockResolvedValue([]);

    const result = await service.getSlots({
      branch_id: 'branch-1',
      services: 'service-1',
      parallel: 'false',
    } as any);

    expect(result).toEqual([
      expect.objectContaining({
        artist_id: 'artist-1',
        start_time: '17:00:00',
      }),
      expect.objectContaining({
        artist_id: 'artist-2',
        start_time: '18:00:00',
      }),
    ]);
  });

  it('lists per-service artists free at their own queued turn', async () => {
    serviceConfig.getBookingConfigs.mockResolvedValue([
      { id: 's1', category_id: 'c1', duration: '60' },
      { id: 's2', category_id: 'c2', duration: '60' },
    ]);
    userService.getByServices.mockResolvedValue([
      { user_id: 'A' },
      { user_id: 'B' },
      { user_id: 'C' },
    ]);
    (userService as any).getArtistServiceMap = jest.fn().mockResolvedValue([
      { user_id: 'A', service_id: 's1' },
      { user_id: 'B', service_id: 's2' },
      { user_id: 'C', service_id: 's2' },
    ]);
    const date = new Date('2026-04-10');
    const slot = (artist_id: string, start_time: string) => ({
      artist_id,
      branch_id: 'branch-1',
      date,
      start_time,
      finish_time: null,
    });
    dao.getSlotsUnified.mockResolvedValue([
      slot('A', '10:00:00'),
      slot('B', '10:00:00'),
      slot('C', '10:00:00'),
      slot('B', '11:00:00'),
      slot('C', '11:00:00'),
    ]);
    // C 11:00-12:00 завгүй: 10:00-д сул ч s2-ийн ээлж (11:00) давхцана.
    dao.get_order_details.mockResolvedValue([
      {
        user_id: 'C',
        start_ts: (service as any).combineDateTime(date, '11:00:00'),
        end_ts: (service as any).combineDateTime(date, '12:00:00'),
      },
    ]);

    const result = await service.getSlots({
      branch_id: 'branch-1',
      services: 's1,s2',
      parallel: 'false',
      multi_artist_queue: 'true',
    } as any);

    // 11:00-д s1 хийх артист байхгүй тул зөвхөн 10:00 үлдэнэ.
    expect(result.map((s) => s.start_time)).toEqual([
      '10:00:00',
      '10:00:00',
      '10:00:00',
    ]);
    expect(result[0].turns).toEqual({ s1: ['A'], s2: ['B'] });
  });

  it('deduplicates repeated service categories before querying unified slots', async () => {
    serviceConfig.getBookingConfigs.mockResolvedValue([
      {
        id: 'service-1',
        category_id: 'category-1',
        duration: '60',
      },
      {
        id: 'service-2',
        category_id: 'category-1',
        duration: '30',
      },
    ]);
    userService.getByServices.mockResolvedValue([{ user_id: 'artist-1' }]);
    dao.getSlotsUnified.mockResolvedValue([
      {
        artist_id: 'artist-1',
        branch_id: 'branch-1',
        date: new Date('2026-04-10'),
        start_time: '10:00:00',
        finish_time: null,
      },
    ]);
    dao.get_order_details.mockResolvedValue([]);

    await service.getSlots({
      branch_id: 'branch-1',
      services: 'service-1,service-2',
      parallel: 'false',
    } as any);

    expect(dao.getSlotsUnified).toHaveBeenCalledWith(
      expect.objectContaining({
        categories: ['category-1'],
      }),
    );
  });

  it('activates pending orders that already have a paid prepayment', async () => {
    jest.spyOn(service, 'findOne').mockResolvedValue({
      id: 'order-paid',
      order_status: OrderStatus.Pending,
      status: 10,
      is_pre_amount_paid: false,
    } as any);
    dao.getCancelOrders.mockResolvedValue([
      {
        id: 'order-paid',
        mobile: '99999999',
        order_date: '2026-04-12',
        start_time: '10:00:00',
      },
    ]);
    payment.listByOrder.mockResolvedValue([
      {
        is_pre_amount: true,
        status: 20,
      },
    ]);

    await service.checkOrders();

    expect(dao.updatePrePaid).toHaveBeenCalledWith('order-paid', true);
    expect(dao.updateOrderStatus).toHaveBeenCalledWith(
      'order-paid',
      OrderStatus.Active,
    );
    expect(orderDetail.updateStatusByOrder).toHaveBeenCalledWith(
      'order-paid',
      OrderStatus.Active,
    );
    expect(authService.sendCancelWarning).not.toHaveBeenCalled();
  });

  it('updates order details together with the order status, details first', async () => {
    jest.spyOn(service, 'findOne').mockResolvedValue({
      id: 'order-1',
      order_status: OrderStatus.Pending,
      status: 10,
    } as any);

    await service.setOrderStatus({
      id: 'order-1',
      order_status: OrderStatus.Active,
      user: 'admin-1',
    });

    expect(orderDetail.updateStatusByOrder).toHaveBeenCalledWith(
      'order-1',
      OrderStatus.Active,
    );
    expect(dao.updateOrderStatus).toHaveBeenCalledWith(
      'order-1',
      OrderStatus.Active,
    );
    expect(
      orderDetail.updateStatusByOrder.mock.invocationCallOrder[0],
    ).toBeLessThan(dao.updateOrderStatus.mock.invocationCallOrder[0]);

    await expect(
      service.setOrderStatus({ id: 'order-1', order_status: NaN as any }),
    ).rejects.toThrow('Төлөв буруу байна.');
  });

  it('does not cancel pending orders when qpay status check is unavailable', async () => {
    jest.spyOn(service, 'findOne').mockResolvedValue({
      id: 'order-waiting',
      order_status: OrderStatus.Pending,
      status: 10,
      is_pre_amount_paid: false,
    } as any);
    dao.getCancelOrders.mockResolvedValue([
      {
        id: 'order-waiting',
        mobile: '99999999',
        order_date: '2026-04-12',
        start_time: '10:00:00',
      },
    ]);
    payment.listByOrder.mockResolvedValue([
      {
        invoice_id: 'invoice-1',
        is_pre_amount: true,
        status: 10,
      },
    ]);
    qpay.checkPayment.mockRejectedValue(new Error('network'));

    await service.checkOrders();

    expect(dao.updateOrderStatus).not.toHaveBeenCalled();
    expect(orderDetail.updateStatusByOrder).not.toHaveBeenCalled();
    expect(authService.sendCancelWarning).not.toHaveBeenCalled();
  });

  it('rejects order details that exceed shift finish boundary', async () => {
    dao.getShiftBoundaries.mockResolvedValue([
      {
        artist_id: 'artist-1',
        schedule_finish_time: '20:00:00',
        booking_finish_time: null,
      },
    ]);

    await expect(
      (service as any).validateShiftFinishBoundaries({
        branch_id: 'branch-1',
        order_date: '2026-04-10',
        details: [
          {
            user_id: 'artist-1',
            start_time: '18:00:00',
            end_time: '20:30:00',
          },
        ],
      }),
    ).rejects.toThrow('Ажилтны тарах цагаас хэтэрсэн захиалга байна.');
  });

  it('checks each queued artist at their own turn, not the order start', async () => {
    // artist-2 нь 11:30 хүртэл өөр захиалгатай: 10:00-д завгүй, 11:30-д чөлөөтэй.
    const isArtistAvailableOnDate = jest.fn(
      async ({ artist_id, start_time }) =>
        !(artist_id === 'artist-2' && start_time === '10:00:00'),
    );
    (dao as any).isArtistAvailableOnDate = isArtistAvailableOnDate;
    user.findOne.mockResolvedValue({ id: 'x', role: 40 });

    await expect(
      service.canPlaceOrder(
        {
          order_date: new Date('2099-01-01'),
          start_time: '10:00:00',
          end_time: '13:00:00',
          branch_id: 'branch-1',
          customer_id: 'client-1',
        } as any,
        { id: 'client-1', role: 50 } as any,
        [
          { user_id: 'artist-1', start_time: '10:00:00', end_time: '11:30:00' },
          { user_id: 'artist-2', start_time: '11:30:00', end_time: '13:00:00' },
        ] as any,
        'merchant-1',
      ),
    ).resolves.toBeUndefined();

    expect(isArtistAvailableOnDate).toHaveBeenCalledWith(
      expect.objectContaining({
        artist_id: 'artist-2',
        start_time: '11:30:00',
        end_time: '13:00:00',
      }),
    );
  });

  it('syncs pre and remaining payment methods for admin orders', async () => {
    serviceConfig.getBookingConfigs.mockResolvedValue([
      {
        id: 'service-1',
        duration: '60',
        pre: '10000',
        name: 'Service 1',
      },
    ]);
    user.findOne.mockResolvedValue({
      id: 'artist-1',
      nickname: 'Artist 1',
    });
    dao.create.mockResolvedValue('order-created');

    await service.create(
      {
        branch_id: 'branch-1',
        customer_id: 'customer-1',
        order_date: '2026-04-12',
        start_time: '10:00:00',
        order_status: OrderStatus.Active,
        total_amount: 30000,
        pre_amount: 10000,
        paid_amount: 20000,
        pre_method: 3,
        method: 4,
        // chatbot-оос ирдэг enum-д байхгүй утга — null болж хадгалагдах ёстой
        discount_type: 0,
        details: [
          {
            service_id: 'service-1',
            user_id: 'artist-1',
            price: 30000,
          },
        ],
      } as any,
      {
        id: 'admin-1',
        role: 20,
        mobile: '99999999',
      } as any,
      'merchant-1',
    );

    expect(dao.create).toHaveBeenCalledWith(
      expect.objectContaining({ discount_type: null }),
      expect.anything(),
    );
    expect(payment.syncManualPayments).toHaveBeenCalledWith(
      expect.objectContaining({
        order_id: 'order-created',
        pre_method: 3,
        method: 4,
        pre_amount: 10000,
        paid_amount: 20000,
      }),
    );
  });

  it('keeps created order time aligned with normalized detail durations', async () => {
    serviceConfig.getBookingConfigs.mockResolvedValue([
      {
        id: 'service-1',
        duration: '90',
        pre: '0',
        name: 'Service 1',
      },
      {
        id: 'service-2',
        duration: '90',
        pre: '0',
        name: 'Service 2',
      },
    ]);
    user.findOne.mockResolvedValue({
      id: 'artist-1',
      nickname: 'Artist 1',
    });
    dao.create.mockResolvedValue('order-created');

    await service.create(
      {
        branch_id: 'branch-1',
        customer_id: 'customer-1',
        order_date: '2026-04-12',
        start_time: '09:00:00',
        order_status: OrderStatus.Active,
        total_amount: 30000,
        paid_amount: 30000,
        pre_amount: 0,
        details: [
          {
            service_id: 'service-1',
            user_id: 'artist-1',
            price: 15000,
            duration: 105,
          },
          {
            service_id: 'service-2',
            user_id: 'artist-1',
            price: 15000,
            duration: 105,
          },
        ],
      } as any,
      {
        id: 'admin-1',
        role: 20,
        mobile: '99999999',
      } as any,
      'merchant-1',
    );

    expect(dao.create).toHaveBeenCalledWith(
      expect.objectContaining({
        start_time: '09:00:00',
        end_time: '13:00:00',
        duration: 240,
      }),
      [
        expect.objectContaining({
          start_time: '09:00:00',
          end_time: '11:00:00',
          duration: 120,
        }),
        expect.objectContaining({
          start_time: '11:00:00',
          end_time: '13:00:00',
          duration: 120,
        }),
      ],
    );
  });

  it('does not create client orders when prepayment amount is missing', async () => {
    serviceConfig.getBookingConfigs.mockResolvedValue([
      {
        id: 'service-1',
        duration: '60',
        pre: '0',
        name: 'Service 1',
      },
    ]);
    user.findOne.mockResolvedValue({
      id: 'artist-1',
      nickname: 'Artist 1',
    });
    jest.spyOn(service, 'canPlaceOrder').mockResolvedValue(undefined);

    await expect(
      service.create(
        {
          branch_id: 'branch-1',
          order_date: '2026-04-12',
          start_time: '10:00:00',
          details: [
            {
              service_id: 'service-1',
              user_id: 'artist-1',
              price: 30000,
            },
          ],
        } as any,
        {
          id: 'client-1',
          role: 50,
          mobile: '99999999',
        } as any,
        'merchant-1',
      ),
    ).rejects.toThrow('Урьдчилгаа төлбөр үүсгэхэд алдаа гарлаа');

    expect(qpay.createInvoice).not.toHaveBeenCalled();
    expect(dao.create).not.toHaveBeenCalled();
  });

  it('does not persist client orders when qpay invoice creation fails', async () => {
    serviceConfig.getBookingConfigs.mockResolvedValue([
      {
        id: 'service-1',
        duration: '60',
        pre: '10000',
        name: 'Service 1',
      },
    ]);
    user.findOne.mockResolvedValue({
      id: 'artist-1',
      nickname: 'Artist 1',
    });
    qpay.createInvoice.mockRejectedValue(new Error('401'));
    jest.spyOn(service, 'canPlaceOrder').mockResolvedValue(undefined);

    await expect(
      service.create(
        {
          branch_id: 'branch-1',
          order_date: '2026-04-12',
          start_time: '10:00:00',
          details: [
            {
              service_id: 'service-1',
              user_id: 'artist-1',
              price: 30000,
            },
          ],
        } as any,
        {
          id: 'client-1',
          role: 50,
          mobile: '99999999',
        } as any,
        'merchant-1',
      ),
    ).rejects.toThrow('Урьдчилгаа төлбөр үүсгэхэд алдаа гарлаа');

    expect(qpay.createInvoice).toHaveBeenCalled();
    expect(dao.create).not.toHaveBeenCalled();
  });

  it('temporarily hides existing order details before resequencing sequential edits', async () => {
    orderDetail.findByOrder.mockResolvedValue([
      {
        id: 'detail-1',
        user_id: 'artist-1',
        start_time: '17:00:00',
        end_time: '19:00:00',
      },
      {
        id: 'detail-2',
        user_id: 'artist-1',
        start_time: '19:00:00',
        end_time: '19:30:00',
      },
    ]);
    serviceConfig.findOne
      .mockResolvedValueOnce({ duration: '90' })
      .mockResolvedValueOnce({ duration: '30' });

    await service.update(
      'order-1',
      {
        branch_id: 'branch-1',
        order_date: '2026-04-08',
        order_status: OrderStatus.Active,
        paid_amount: 0,
        pre_amount: 0,
        parallel: false,
        start_time: '17:00:00',
        details: [
          {
            id: 'detail-1',
            service_id: 'service-1',
            user_id: 'artist-1',
            duration: 90,
          },
          {
            id: 'detail-2',
            service_id: 'service-2',
            user_id: 'artist-1',
            duration: 30,
          },
        ],
      } as any,
      'admin-1',
      20,
    );

    expect(orderDetail.updateViewStatusTx).toHaveBeenCalledWith(
      expect.anything(),
      'order-1',
      30,
    );
    expect(orderDetail.updateTx).toHaveBeenCalledTimes(2);
    expect(orderDetail.updateViewStatusTx.mock.invocationCallOrder[0]).toBeLessThan(
      orderDetail.updateTx.mock.invocationCallOrder[0],
    );
  });

  it('recalculates updated order time from normalized detail durations', async () => {
    orderDetail.findByOrder.mockResolvedValue([
      {
        id: 'detail-1',
        user_id: 'artist-1',
        start_time: '09:00:00',
        end_time: '11:00:00',
      },
      {
        id: 'detail-2',
        user_id: 'artist-1',
        start_time: '11:00:00',
        end_time: '13:00:00',
      },
    ]);
    serviceConfig.findOne
      .mockResolvedValueOnce({ duration: '90' })
      .mockResolvedValueOnce({ duration: '90' });

    await service.update(
      'order-1',
      {
        branch_id: 'branch-1',
        order_date: '2026-04-08',
        order_status: OrderStatus.Active,
        paid_amount: 0,
        pre_amount: 0,
        parallel: false,
        start_time: '09:00:00',
        details: [
          {
            id: 'detail-1',
            service_id: 'service-1',
            user_id: 'artist-1',
            duration: 105,
          },
          {
            id: 'detail-2',
            service_id: 'service-2',
            user_id: 'artist-1',
            duration: 105,
          },
        ],
      } as any,
      'admin-1',
      20,
    );

    expect(dao.updateTx.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        id: 'order-1',
        start_time: '09:00:00',
        end_time: '13:00:00',
        duration: 240,
      }),
    );
    expect(orderDetail.updateTx.mock.calls[0][2]).toEqual(
      expect.objectContaining({
        duration: 120,
        start_time: '09:00:00',
        end_time: '11:00:00',
      }),
    );
    expect(orderDetail.updateTx.mock.calls[1][2]).toEqual(
      expect.objectContaining({
        duration: 120,
        start_time: '11:00:00',
        end_time: '13:00:00',
      }),
    );
  });

  it('refreshes detail nickname when an order is reassigned to another artist', async () => {
    orderDetail.findByOrder.mockResolvedValue([
      {
        id: 'detail-1',
        user_id: 'artist-1',
        nickname: 'Artist 1',
        start_time: '10:00:00',
        end_time: '11:00:00',
      },
    ]);
    serviceConfig.findOne.mockResolvedValue({ duration: '60' });
    user.findOne.mockResolvedValue({
      id: 'artist-2',
      nickname: 'Artist 2',
    });

    await service.update(
      'order-1',
      {
        branch_id: 'branch-1',
        order_date: '2026-04-08',
        order_status: OrderStatus.Active,
        paid_amount: 0,
        pre_amount: 0,
        parallel: false,
        start_time: '10:00:00',
        details: [
          {
            id: 'detail-1',
            service_id: 'service-1',
            user_id: 'artist-2',
            duration: 60,
          },
        ],
      } as any,
      'admin-1',
      20,
    );

    expect(orderDetail.updateTx).toHaveBeenCalledWith(
      expect.anything(),
      'detail-1',
      expect.objectContaining({
        user_id: 'artist-2',
        nickname: 'Artist 2',
      }),
    );
  });

  it('clears order paid meta when remaining payment is removed', async () => {
    orderDetail.findByOrder.mockResolvedValue([
      {
        id: 'detail-1',
        user_id: 'artist-1',
        start_time: '17:00:00',
        end_time: '18:00:00',
      },
    ]);
    serviceConfig.findOne.mockResolvedValue({ duration: '60' });
    payment.syncManualPayments.mockResolvedValue({
      latestPaidAt: undefined,
      latestMethod: undefined,
      hasPrePayment: true,
    });

    await service.update(
      'order-1',
      {
        branch_id: 'branch-1',
        order_date: '2026-04-08',
        order_status: OrderStatus.Active,
        paid_amount: 0,
        pre_amount: 10000,
        parallel: false,
        start_time: '17:00:00',
        details: [
          {
            id: 'detail-1',
            service_id: 'service-1',
            user_id: 'artist-1',
            duration: 60,
          },
        ],
      } as any,
      'admin-1',
      20,
    );

    expect(dao.clearPaidMeta).toHaveBeenCalledWith('order-1');
    expect(dao.updatePaidDate).not.toHaveBeenCalled();
  });

  it('sends service reminders only when enabled, with the configured days', async () => {
    const d = dao as any;
    const auth = authService as any;
    d.getConfigValues = jest.fn().mockResolvedValue({});
    d.serviceReminderTargets = jest
      .fn()
      .mockResolvedValue([{ mobile: '99112233', services: 'Маникюр' }]);
    auth.sendServiceReminder = jest.fn();

    // app_config мөр байхгүй бол унтраалттай
    expect(await service.sendServiceReminders()).toBe(0);
    expect(d.serviceReminderTargets).not.toHaveBeenCalled();

    d.getConfigValues.mockResolvedValue({
      service_reminder_enabled: { value: 1 },
      service_reminder_days: { value: 30 },
    });
    expect(await service.sendServiceReminders()).toBe(1);
    expect(d.serviceReminderTargets).toHaveBeenCalledWith(30);
    expect(auth.sendServiceReminder).toHaveBeenCalledWith('99112233', 'Маникюр');
  });

  it('rejects invalid reminder days', async () => {
    const d = dao as any;
    d.getConfigValues = jest.fn().mockResolvedValue({});
    d.upsertConfigValues = jest.fn();

    await expect(service.updateReminderConfig({ days: 0 })).rejects.toThrow();
    expect(d.upsertConfigValues).not.toHaveBeenCalled();
    expect(await service.getReminderConfig()).toEqual({ enabled: false, days: 28 });
  });

  it('stores more than two artist levels and ignores name-less payloads', async () => {
    const store: Record<string, any> = {};
    (dao as any).upsertConfigValues = jest.fn(async (rows: any[]) =>
      rows.forEach((r) => (store[r.key] = r)),
    );
    (dao as any).getConfigValues = jest.fn(async () => store);

    const res = await service.updateLevel({
      employee: {
        100: { name: 'Junior' },
        110: { name: 'Senior' },
        120: { name: 'Master' },
      },
    });
    expect(res.employee).toEqual({
      100: { name: 'Junior' },
      110: { name: 'Senior' },
      120: { name: 'Master' },
    });

    // artist app хуучин хэлбэрээр (нэргүй тоо) илгээвэл түвшнүүд устахгүй
    const kept = await service.updateLevel({ employee: { 100: 100, 110: 110 } });
    expect(Object.keys(kept.employee)).toEqual(['100', '110', '120']);
  });
});
