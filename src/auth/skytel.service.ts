import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { MessageLogDao } from './message.log.dao';

/** Skytel WebSMS нэг хэсэг (зөвхөн латин) хүлээн авна. */
export const SMS_MAX = 160;

const CYR: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'yo',
  ж: 'j',
  з: 'z',
  и: 'i',
  й: 'i',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  ө: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ү: 'u',
  ф: 'f',
  х: 'h',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'sh',
  ъ: '',
  ы: 'y',
  ь: 'i',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

/** Кирилл → латин; үлдсэн ASCII бус тэмдэгт (emoji г.м.) хасагдана. */
export const toSmsText = (text: string) =>
  [...String(text ?? '')]
    .map((c) => {
      const low = c.toLowerCase();
      const t = CYR[low];
      if (t === undefined) return c;
      return c !== low && t ? t[0].toUpperCase() + t.slice(1) : t;
    })
    .join('')
    .replace(/[^\x20-\x7E]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();

/** "+976 9911-2233" → "99112233" (Skytel 8 оронтой дугаар авна). */
export const smsPhone = (mobile: string) =>
  String(mobile ?? '')
    .replace(/\D/g, '')
    .replace(/^976(?=\d{8}$)/, '');

/** SMS Skytel WebSMS-ээр (https://websms.skytel.mn → API). Токен: SKYTEL_SMS_TOKEN. Бүх илгээлт message_logs-д. */
@Injectable()
export class SkytelService {
  private readonly logger = new Logger(SkytelService.name);

  constructor(private readonly messageLog: MessageLogDao) {}

  async sendSMS(mobile: string, message: string): Promise<boolean> {
    let text = toSmsText(message);
    // shortcut: урт текстийг 160-аар тасална; олон хэсэгтэй SMS хэрэгтэй бол Skytel-ийн дэмжлэгийг шалгаж нэмнэ
    const cut = text.length > SMS_MAX;
    if (cut) text = text.slice(0, SMS_MAX);
    const error = await this.send(smsPhone(mobile), text).then(
      () => null,
      (e) => String(e?.message ?? e),
    );
    await this.messageLog.add({
      mobile,
      message: text,
      success: !error,
      error: error ?? (cut ? `${SMS_MAX} тэмдэгтээр тасалсан` : null),
    });
    return !error;
  }

  private async send(phone: string, text: string) {
    if (!/^\d{8}$/.test(phone))
      throw new Error(`Утасны дугаар буруу: ${phone}`);
    if (!text) throw new Error('Мессеж хоосон');
    const token = process.env.SKYTEL_SMS_TOKEN;
    if (!token) {
      // Skytel-д sandbox байхгүй: локалд токенгүй бол илгээхгүй, текстийг (OTP код) лог руу
      if (process.env.NODE_ENV !== 'production')
        return this.logger.log(`[SMS dry-run] ${phone}: ${text}`);
      throw new Error('SKYTEL_SMS_TOKEN тохируулаагүй');
    }
    const res = await axios.post(
      process.env.SKYTEL_SMS_URL || 'https://websms.skytel.mn/api/v1/sms/send',
      // Skytel-ийн жишээнд phone нь тоо
      { phone: Number(phone), text },
      {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 15000,
        validateStatus: () => true,
      },
    );
    if (!res.data?.success)
      throw new Error(
        `Skytel: ${res.data?.message || res.data?.error_code || res.status}`,
      );
  }
}
