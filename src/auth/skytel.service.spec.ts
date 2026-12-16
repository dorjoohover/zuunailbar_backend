import axios from 'axios';
import { SkytelService, smsPhone, toSmsText } from './skytel.service';

jest.mock('axios');
jest.mock('./message.log.dao', () => ({ MessageLogDao: class {} }));
const post = axios.post as jest.Mock;

describe('SkytelService (Skytel WebSMS)', () => {
  const env = { ...process.env };
  const setup = () => {
    const log = { add: jest.fn() };
    return { log, sms: new SkytelService(log as any) };
  };
  beforeEach(() => {
    post
      .mockReset()
      .mockResolvedValue({ data: { success: true, result: { message_id: 1 } } });
    process.env.SKYTEL_SMS_TOKEN = 'tok';
  });
  afterAll(() => (process.env = env));

  it('кирилл → латин, 8 оронтой дугаар, Bearer токен', async () => {
    const { sms, log } = setup();
    expect(await sms.sendSMS('+97699112233', 'Таны Үс засалт цаг 🙂')).toBe(
      true,
    );
    expect(post).toHaveBeenCalledWith(
      'https://websms.skytel.mn/api/v1/sms/send',
      { phone: 99112233, text: 'Tany Us zasalt tsag' },
      expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }),
    );
    expect(log.add).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, error: null }),
    );
  });

  it('160-аас урт бол тасалж, түүхэнд тэмдэглэнэ', async () => {
    const { sms, log } = setup();
    await sms.sendSMS('99112233', 'a'.repeat(200));
    expect(post.mock.calls[0][1].text).toHaveLength(160);
    expect(log.add).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        error: '160 тэмдэгтээр тасалсан',
      }),
    );
  });

  it('Skytel алдаа, буруу дугаарыг түүхэнд бичээд false', async () => {
    const { sms, log } = setup();
    post.mockResolvedValueOnce({
      status: 401,
      data: { success: false, message: 'Unauthorized' },
    });
    expect(await sms.sendSMS('99112233', 'x')).toBe(false);
    expect(log.add).toHaveBeenLastCalledWith(
      expect.objectContaining({
        success: false,
        error: 'Skytel: Unauthorized',
      }),
    );
    expect(await sms.sendSMS('9911', 'x')).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('токенгүй: локалд илгээхгүй (dry-run), production-д алдаа', async () => {
    delete process.env.SKYTEL_SMS_TOKEN;
    const { sms } = setup();
    process.env.NODE_ENV = 'test';
    expect(await sms.sendSMS('99112233', 'kod 1234')).toBe(true);
    process.env.NODE_ENV = 'production';
    expect(await sms.sendSMS('99112233', 'kod 1234')).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('туслах функцууд', () => {
    expect(smsPhone('+976 9911-2233')).toBe('99112233');
    expect(toSmsText('Цаг  захиалга — Өнөөдөр')).toBe('Tsag zahialga Onoodor');
  });
});
