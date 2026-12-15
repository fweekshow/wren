import { db } from "@/discovery/db.js";

/**
 * Coinbase can send `onramp.transaction.success` and an `updated` COMPLETED
 * for the same order, and retries deliveries. Each order is credited once.
 */
export class OnrampWebhookOrdersAdapter {
  static async createTable(): Promise<void> {
    await db.query(`
      CREATE TABLE IF NOT EXISTS onramp_webhook_orders (
        order_id    TEXT PRIMARY KEY NOT NULL,
        status      TEXT NOT NULL,
        sender_id   TEXT,
        created_at  TIMESTAMPTZ DEFAULT now() NOT NULL
      )
    `);
  }

  /** True the first time an order is claimed as completed; false after. */
  static async claimCompleted(orderId: string, senderId: string): Promise<boolean> {
    const r = await db.query(
      `INSERT INTO onramp_webhook_orders (order_id, status, sender_id)
       VALUES ($1, 'COMPLETED', $2)
       ON CONFLICT (order_id) DO NOTHING
       RETURNING order_id`,
      [orderId, senderId],
    );
    return (r.rowCount ?? 0) > 0;
  }
}
