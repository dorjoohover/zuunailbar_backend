import { PaymentMethod } from 'src/base/constants';

export class Order {
  id: string;
  customer_id: string;
  duration: number;
  order_date: Date | string;
  start_time: string;
  end_time: string;
  order_status: number;
  pre_amount: number;
  is_pre_amount_paid: boolean;
  total_amount: number;
  paid_amount: number;
  description: string;
  discount: number;
  discount_type: number;
  voucher_id?: string | null;
  voucher_name?: string | null;
  voucher_value?: number | null;
  status: number;
  created_at?: Date;
  created_by?: string;
  salary_date?: Date;
  updated_at?: Date;
  branch_id?: string;
  parallel?: boolean;
  paid_at?: Date;
  transaction_type?: string;
  method?: PaymentMethod;
  pre_method?: PaymentMethod;
  card_amount?: number;
  bank_amount?: number;
  cash_amount?: number;
  channel?: string | null;
}

export class Slot {
  branch_id: string;
  artist_id: string;
  date: Date;
  start_time: Date;
  end_time: Date;
  finish_time?: Date | string | null;
  /** Дараалсан захиалга: service_id → ээлжийн цагтаа сул артистууд */
  turns?: Record<string, string[]>;
}
