import { Injectable } from '@nestjs/common';
import { AppDB } from 'src/core/db/pg/app.db';
import { SqlCondition, SqlBuilder } from 'src/core/db/pg/sql.builder';
import { Branch } from './branch.entity';
import { STATUS } from 'src/base/constants';

const tableName = 'branches';

@Injectable()
export class BranchDao {
  constructor(private readonly _db: AppDB) {}

  async add(data: Branch) {
    return await this._db.insert(tableName, data, [
      'id',
      'merchant_id',
      'name',
      'user_id',
      'address',
      'status',
      'order_days',
    ]);
  }

  async update(data: any, attr: string[]): Promise<number> {
    return await this._db.update(tableName, data, attr, [
      new SqlCondition('id', '=', data.id),
    ]);
  }

  /** availability_slots VIEW-ийн ерөнхий цонхыг салбарын хоногийг багтаахаар сунгана (хэзээ ч богиносгохгүй). */
  async extendAvailabilityDays(days: number) {
    return await this._db._update(
      `UPDATE app_config SET "value" = GREATEST("value", $1) WHERE "key" = 'availability_days'`,
      [days],
    );
  }

  async updateStatus(id: string, status: number): Promise<number> {
    return await this._db._update(
      `UPDATE "${tableName}" SET "status"=$1 WHERE "id"=$2`,
      [status, id],
    );
  }

  public async remove(branchId: string) {
    return this._db.withTransaction(async (trx) => {
      // 1️⃣ Branch hidden
      await trx.query(`UPDATE branches SET status = $1 WHERE id = $2`, [
        STATUS.Hidden,
        branchId,
      ]);

      // 2️⃣ Schedules
      await trx.query(
        `delete from schedules
       WHERE branch_id = $1`,
        [branchId],
      );
      await trx.query(
        `delete from bookings
       WHERE branch_id = $1`,
        [branchId],
      );

      await trx.query(
        `UPDATE branch_services
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );
      await trx.query(
        `UPDATE costs
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );
      await trx.query(
        `UPDATE discounts
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );
      await trx.query(
        `UPDATE product_transactions
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );
      await trx.query(
        `UPDATE users
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );
      await trx.query(
        `UPDATE user_products
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );
      await trx.query(
        `UPDATE user_services
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );
      await trx.query(
        `UPDATE orders
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );
      await trx.query(
        `UPDATE orders
       SET status = $1
       WHERE branch_id = $2`,
        [STATUS.Hidden, branchId],
      );

      // 4️⃣ Orders (ХАМГИЙН ЧУХАЛ)
      await trx.query(
        `UPDATE order_details od
       SET view_status = $1
       FROM orders o
       WHERE o.id = od.order_id
         AND o.branch_id = $2
`,
        [STATUS.Hidden, branchId],
      );

      return true;
    });
  }

  async getById(id: string) {
    return await this._db.selectOne(
      `SELECT * FROM "${tableName}" WHERE "id"=$1`,
      [id],
    );
  }
  async getByMerchant(id: string) {
    return await this._db.select(
      `SELECT * FROM "${tableName}" WHERE "merchant_id"=$1`,
      [id],
    );
  }

  async list(query) {
    if (query.id) {
      query.id = `%${query.id}%`;
    }
    if (query.name) {
      query.name = `%${query.name}%`;
    }
    if (query.address) {
      query.address = `%${query.address}%`;
    }

    const builder = new SqlBuilder(query);
    const criteria = builder
      .conditionIfNotEmpty('id', 'ILIKE', query.id)
      .conditionIfNotEmpty('merchant_id', '=', query.merchant_id)
      .conditionIfNotEmpty('address', 'lIKE', query.address)
      .conditionIfNotEmpty('name', 'ILIKE', query.name)
      .conditionIfNotEmpty('status', '=', query.status)

      .criteria();

    let sql = `SELECT * FROM "${tableName}" ${criteria} order by created_at ${query.sort === 'false' ? 'asc' : 'desc'} `;
    if (query.limit) sql += ` ${query.limit ? `limit ${query.limit}` : ''}`;
    if (query.skip) ` offset ${+query.skip * +(query.limit ?? 0)}`;
    const countSql = `SELECT COUNT(*) FROM "${tableName}" ${criteria}`;
    const count = await this._db.count(countSql, builder.values);
    const items = await this._db.select(sql, builder.values);
    return { count, items };
  }

  async search(filter: any): Promise<any[]> {
    const term = ((filter.id ?? filter.name ?? '') + '').trim().toLowerCase();
    const builder = new SqlBuilder(filter);
    if (term) {
      builder.conditionIfNotEmpty('LOWER("name")', 'ILIKE', `%${term}%`);
    }
    const criteria = builder.criteria();
    return await this._db.select(
      ` SELECT "id",
           CONCAT(COALESCE("name", ''), '') AS "value"
        FROM "${tableName}" ${criteria}`,
      builder.values,
    );
  }
}
