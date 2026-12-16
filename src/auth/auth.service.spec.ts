import * as bcrypt from 'bcrypt';

jest.mock(
  'src/app/admin.user/admin.user.service',
  () => ({
    AdminUserService: class {},
  }),
  { virtual: true },
);
jest.mock(
  'src/app/user/user.service',
  () => ({
    UserService: class {},
  }),
  { virtual: true },
);
jest.mock(
  './auth.dto',
  () => ({
    LoginDto: class {},
    RegisterDto: class {},
    ResetCurrentPasswordDto: class {},
    ResetPasswordDto: class {},
  }),
  { virtual: true },
);
jest.mock(
  'src/base/constants',
  () => ({
    ADMIN: 20,
    CLIENT: 50,
  }),
  { virtual: true },
);
jest.mock(
  'src/common/error',
  () => ({
    AuthError: class {
      get unregister() {
        throw new Error('Бүртгэлгүй хэрэглэгч байна.');
      }
      get wrongPassword() {
        throw new Error('Нууц үг буруу байна.');
      }
      get checkPermission() {
        throw new Error('Эрх хүрэлцэхгүй байна.');
      }
    },
    BadRequest: class {
      get OTP_INVALID() {
        throw new Error('Нэг удаагийн нууц үг буруу байна');
      }
      get unregistered() {
        throw new Error('Бүртгэлгүй хэрэглэгч байна');
      }
    },
  }),
  { virtual: true },
);
jest.mock(
  'src/common/formatter',
  () => ({
    MobileFormat: (mobile: string) =>
      mobile.startsWith('+') ? mobile : `+976${mobile}`,
    MobileParser: (mobile: string) => mobile.replace(/^\+?976/, ''),
  }),
  { virtual: true },
);
jest.mock(
  './resend.service',
  () => ({
    ResendService: class {},
  }),
  { virtual: true },
);

import { AuthService } from './auth.service';

describe('AuthService', () => {
  let service: AuthService;
  let wesend: { sendSMS: jest.Mock };
  let skytel: { sendSMS: jest.Mock };
  let adminUsersService: {
    getAdminUser: jest.Mock;
  };
  let userService: {
    findMobile: jest.Mock;
    resetPassword: jest.Mock;
  };
  let jwtService: {
    sign: jest.Mock;
  };
  let mailer: {
    sendMail: jest.Mock;
  };
  let messageLog: {
    add: jest.Mock;
    list: jest.Mock;
  };

  beforeEach(() => {
    adminUsersService = {
      getAdminUser: jest.fn(),
    };
    userService = {
      findMobile: jest.fn(),
      resetPassword: jest.fn(),
    };
    jwtService = {
      sign: jest.fn(() => 'signed-token'),
    };
    mailer = {
      sendMail: jest.fn(),
    };
    messageLog = {
      add: jest.fn(),
      list: jest.fn(),
    };

    wesend = { sendSMS: jest.fn(async () => true) };
    skytel = { sendSMS: jest.fn(async () => true) };
    service = new AuthService(
      adminUsersService as any,
      userService as any,
      jwtService as any,
      mailer as any,
      messageLog as any,
      wesend as any,
      skytel as any,
    );
  });

  afterEach(() => {
    delete process.env.SMS_PROVIDER;
  });

  it('sends sms via skytel only when SMS_PROVIDER=skytel', async () => {
    await service.sendOtp('99112233');
    expect(wesend.sendSMS).toHaveBeenCalled();
    expect(skytel.sendSMS).not.toHaveBeenCalled();

    process.env.SMS_PROVIDER = 'skytel';
    await service.sendOtp('99112233');
    expect(skytel.sendSMS).toHaveBeenCalledWith('99112233', expect.any(String));
    expect(await service.getSmsBalance()).toEqual({ provider: 'skytel' });
  });

  it('authenticates client login against the users service', async () => {
    userService.findMobile.mockResolvedValue({
      id: 'user-1',
      firstname: 'Test',
      lastname: 'User',
      role: 50,
      merchant_id: 'merchant-1',
      branch_id: null,
      password: await bcrypt.hash('secret', 1),
    });

    const result = await service.login({
      mobile: '99001122',
      password: 'secret',
    });

    expect(userService.findMobile).toHaveBeenCalledWith('99001122');
    expect(jwtService.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'user-1',
        merchant_id: 'merchant-1',
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        accessToken: 'signed-token',
        merchant_id: 'merchant-1',
      }),
    );
  });

  it('rejects password reset when the otp is invalid', async () => {
    await expect(
      service.reset({
        mobile: 'user@example.com',
        otp: '0000',
        password: 'secret',
      }),
    ).rejects.toThrow('Нэг удаагийн нууц үг буруу байна');

    expect(userService.resetPassword).not.toHaveBeenCalled();
  });

  it('rejects password reset when the user was not updated', async () => {
    (service as any).otps['user@example.com'] = '1234';
    userService.resetPassword.mockResolvedValue(0);

    await expect(
      service.reset({
        mobile: 'user@example.com',
        otp: '1234',
        password: 'secret',
      }),
    ).rejects.toThrow('Бүртгэлгүй хэрэглэгч байна');
  });

  it('accepts an email otp when reset is submitted with the phone number', async () => {
    (service as any).otps['user@example.com'] = '1234';
    userService.findMobile.mockResolvedValue({
      mobile: '99001122',
      mail: 'user@example.com',
    });
    userService.resetPassword.mockResolvedValue(1);

    await expect(
      service.reset({
        mobile: '99001122',
        otp: '1234',
        password: 'secret',
      }),
    ).resolves.toBe(1);

    // Нууц үг сэргээхэд зөвхөн нууц үг солигдоно (овог/нэр дамжуулахгүй).
    expect(userService.resetPassword).toHaveBeenCalledWith(
      '99001122',
      'secret',
    );
  });

  it('accepts a normalized phone otp during reset', async () => {
    (service as any).otps['+97699001122'] = '4321';
    userService.findMobile.mockResolvedValue({
      mobile: '+97699001122',
      mail: null,
    });
    userService.resetPassword.mockResolvedValue(1);

    await expect(
      service.reset({
        mobile: '99001122',
        otp: '4321',
        password: 'secret',
      }),
    ).resolves.toBe(1);
  });
});
