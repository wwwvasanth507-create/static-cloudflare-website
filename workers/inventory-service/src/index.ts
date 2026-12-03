import { hasPermission } from '@vkshop/auth';
import { AppError, okEnvelope } from '@vkshop/shared';
import { stockAdjustSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import { syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';

export async function reserveInventoryForOrder(params: {
  db: D1Database;
  orderId: string;
  items: Array<{ productId: string; variantId?: string | null; quantity: number }>;
}): Promise<Array<{ inventoryId: string; quantity: number }>> {
  const reserved: Array<{ inventoryId: string; quantity: number }> = [];
  const expiresAt = new Date(Date.now() + 20 * 60_000).toISOString();

  try {
    for (const item of params.items) {
      const inv = item.variantId
        ? await params.db
            .prepare(
              'SELECT id, available_qty FROM inventory WHERE product_id = ? AND variant_id = ? AND available_qty >= ? ORDER BY available_qty DESC LIMIT 1'
            )
            .bind(item.productId, item.variantId, item.quantity)
            .first<{ id: string; available_qty: number }>()
        : await params.db
            .prepare(
              'SELECT id, available_qty FROM inventory WHERE product_id = ? AND available_qty >= ? ORDER BY available_qty DESC LIMIT 1'
            )
            .bind(item.productId, item.quantity)
            .first<{ id: string; available_qty: number }>();

      if (!inv) {
        throw new AppError(
          `Insufficient stock for product ${item.productId}.`,
          409,
          'INSUFFICIENT_STOCK'
        );
      }

      const upd = await params.db
        .prepare(
          `UPDATE inventory
           SET available_qty = available_qty - ?, reserved_qty = reserved_qty + ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ? AND available_qty >= ?`
        )
        .bind(item.quantity, item.quantity, inv.id, item.quantity)
        .run();

      if ((upd.meta.changes ?? 0) === 0) {
        throw new AppError(`Concurrent stock contention for product ${item.productId}.`, 409, 'STOCK_CONTENTION');
      }

      await params.db.batch([
        params.db
          .prepare(
            `INSERT INTO stock_reservations (id, order_id, inventory_id, quantity, status, expires_at)
             VALUES (?, ?, ?, ?, 'RESERVED', ?)`
          )
          .bind(`sres_${crypto.randomUUID()}`, params.orderId, inv.id, item.quantity, expiresAt),
        params.db
          .prepare(
            `INSERT INTO stock_movements (id, inventory_id, movement_type, quantity_delta, reference_type, reference_id)
             VALUES (?, ?, 'RESERVE', ?, 'order', ?)`
          )
          .bind(`smov_${crypto.randomUUID()}`, inv.id, -item.quantity, params.orderId),
      ]);

      reserved.push({ inventoryId: inv.id, quantity: item.quantity });
    }
    return reserved;
  } catch (err) {
    // Compensating rollback for any partial reservations across items
    await releaseInventoryReservation({ db: params.db, orderId: params.orderId });
    throw err;
  }
}

export async function releaseInventoryReservation(params: {
  db: D1Database;
  orderId: string;
}): Promise<void> {
  const rows = await params.db
    .prepare(
      `SELECT id, inventory_id, quantity, status FROM stock_reservations
       WHERE order_id = ? AND status IN ('RESERVED', 'COMMITTED')`
    )
    .bind(params.orderId)
    .all<{ id: string; inventory_id: string; quantity: number; status: 'RESERVED' | 'COMMITTED' }>();

  for (const row of rows.results ?? []) {
    const isReserved = row.status === 'RESERVED';
    await params.db.batch([
      params.db
        .prepare(`UPDATE stock_reservations SET status = 'RELEASED' WHERE id = ? AND status IN ('RESERVED', 'COMMITTED')`)
        .bind(row.id),
      params.db
        .prepare(
          isReserved
            ? `UPDATE inventory
               SET available_qty = available_qty + ?, reserved_qty = MAX(0, reserved_qty - ?)
               WHERE id = ?`
            : `UPDATE inventory
               SET available_qty = available_qty + ?
               WHERE id = ?`
        )
        .bind(...(isReserved ? [row.quantity, row.quantity, row.inventory_id] : [row.quantity, row.inventory_id])),
      params.db
        .prepare(
          `INSERT INTO stock_movements (id, inventory_id, movement_type, quantity_delta, reference_type, reference_id)
           VALUES (?, ?, ?, ?, 'order', ?)`
        )
        .bind(`smov_${crypto.randomUUID()}`, row.inventory_id, isReserved ? 'RELEASE' : 'RETURN', row.quantity, params.orderId),
    ]);
  }
}

export async function commitInventoryReservation(params: {
  db: D1Database;
  orderId: string;
}): Promise<void> {
  const rows = await params.db
    .prepare(`SELECT id, inventory_id, quantity FROM stock_reservations WHERE order_id = ? AND status = 'RESERVED'`)
    .bind(params.orderId)
    .all<{ id: string; inventory_id: string; quantity: number }>();

  for (const row of rows.results ?? []) {
    await params.db.batch([
      params.db
        .prepare(`UPDATE stock_reservations SET status = 'COMMITTED' WHERE id = ? AND status = 'RESERVED'`)
        .bind(row.id),
      params.db
        .prepare(`UPDATE inventory SET reserved_qty = MAX(0, reserved_qty - ?) WHERE id = ?`)
        .bind(row.quantity, row.inventory_id),
      params.db
        .prepare(
          `INSERT INTO stock_movements (id, inventory_id, movement_type, quantity_delta, reference_type, reference_id)
           VALUES (?, ?, 'COMMIT', ?, 'order', ?)`
        )
        .bind(`smov_${crypto.randomUUID()}`, row.inventory_id, -row.quantity, params.orderId),
    ]);
  }
}

export function createInventoryRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  app.get('/inventory', async (c) => {
    const productId = c.req.query('productId');
    const sql = productId
      ? 'SELECT i.*, w.code AS warehouse_code, w.city FROM inventory i JOIN warehouses w ON w.id = i.warehouse_id WHERE i.product_id = ?'
      : 'SELECT i.*, w.code AS warehouse_code, w.city FROM inventory i JOIN warehouses w ON w.id = i.warehouse_id ORDER BY i.updated_at DESC LIMIT 100';
    const res = productId
      ? await c.env.DB_INVENTORY.prepare(sql).bind(productId).all()
      : await c.env.DB_INVENTORY.prepare(sql).all();
    return c.json(okEnvelope({ items: res.results ?? [] }, c.get('requestId')));
  });

  app.post('/admin/inventory/adjust', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'inventory:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = stockAdjustSchema.parse(await c.req.json());
    const inv = await c.env.DB_INVENTORY.prepare('SELECT id, product_id, available_qty FROM inventory WHERE id = ?')
      .bind(body.inventoryId)
      .first<{ id: string; product_id: string; available_qty: number }>();
    if (!inv) throw new AppError('Inventory item not found.', 404, 'INVENTORY_NOT_FOUND');

    const nextQty = inv.available_qty + body.quantityDelta;
    if (nextQty < 0) {
      throw new AppError('Resulting available stock cannot be negative.', 400, 'NEGATIVE_STOCK');
    }

    await c.env.DB_INVENTORY.batch([
      c.env.DB_INVENTORY.prepare(
        `UPDATE inventory SET available_qty = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(nextQty, inv.id),
      c.env.DB_INVENTORY.prepare(
        `INSERT INTO stock_adjustments (id, inventory_id, adjusted_by, quantity_delta, reason) VALUES (?, ?, ?, ?, ?)`
      ).bind(`sadj_${crypto.randomUUID()}`, inv.id, session.sub, body.quantityDelta, body.reason),
      c.env.DB_INVENTORY.prepare(
        `INSERT INTO stock_movements (id, inventory_id, movement_type, quantity_delta, reference_type, reference_id)
         VALUES (?, ?, 'ADJUST', ?, 'manual_adjustment', ?)`
      ).bind(`smov_${crypto.randomUUID()}`, inv.id, body.quantityDelta, session.sub),
    ]);

    await syncCatalogToR2Snapshot(c.env);

    await publishRealtimeEvent(c.env, 'admin', 'INVENTORY_ADJUSTED', {
      inventoryId: inv.id,
      productId: inv.product_id,
      availableQty: nextQty,
    });

    return c.json(okEnvelope({ inventoryId: inv.id, availableQty: nextQty }, c.get('requestId')));
  });

  return app;
}
