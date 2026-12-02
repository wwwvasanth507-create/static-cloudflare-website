import { loadCatalog, saveCatalog } from './catalog.ts';
import type { BucketPoolManager } from './storage/r2-manager.ts';
import type { OrderItem, OrderRecord } from './types.ts';

const ORDERS_KEY = '_system/orders.json';

export async function listOrders(pool: BucketPoolManager): Promise<OrderRecord[]> {
  return pool.readJson<OrderRecord[]>(ORDERS_KEY, []);
}

export async function placeOrder(params: {
  pool: BucketPoolManager;
  user: { sub: string; name: string; email: string };
  items: Array<{ productId: string; quantity: number }>;
  promoCode?: string;
  paymentMethod: 'card' | 'upi' | 'cod';
  shippingAddress: OrderRecord['shippingAddress'];
}): Promise<OrderRecord> {
  if (!Array.isArray(params.items) || params.items.length === 0) {
    throw new Error('Cart is empty.');
  }

  const catalog = await loadCatalog(params.pool);
  const orderItems: OrderItem[] = [];
  let subtotal = 0;

  for (const reqItem of params.items) {
    const qty = Math.max(1, Math.floor(Number(reqItem.quantity) || 1));
    const product = catalog.find((p) => p.id === reqItem.productId);
    if (!product) {
      throw new Error(`Product "${reqItem.productId}" is no longer available.`);
    }
    if (product.stock < qty) {
      throw new Error(`Insufficient stock for "${product.title}" (available: ${product.stock}).`);
    }
    product.stock -= qty;
    subtotal += product.price * qty;
    orderItems.push({
      productId: product.id,
      title: product.title,
      brand: product.brand,
      imageUrl: product.images[0]?.url ?? null,
      price: product.price,
      quantity: qty,
      bucketId: product.bucketId,
    });
  }

  subtotal = Number(subtotal.toFixed(2));
  const cleanPromo = params.promoCode?.trim().toUpperCase() || null;
  const discount = cleanPromo === 'EDGE10' ? Number((subtotal * 0.1).toFixed(2)) : 0;
  const afterDiscount = Math.max(0, subtotal - discount);
  const shippingFee = afterDiscount >= 49 ? 0 : 4.99;
  const total = Number((afterDiscount + shippingFee).toFixed(2));

  const order: OrderRecord = {
    id: `ORD-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`,
    userId: params.user.sub,
    userName: params.user.name,
    userEmail: params.user.email,
    items: orderItems,
    subtotal,
    discount,
    shippingFee,
    total,
    promoCode: discount > 0 ? cleanPromo : null,
    paymentMethod: params.paymentMethod,
    shippingAddress: params.shippingAddress,
    status: 'Confirmed',
    createdAt: new Date().toISOString(),
  };

  await saveCatalog(params.pool, catalog);
  const orders = await listOrders(params.pool);
  orders.unshift(order);
  await params.pool.writeJson(ORDERS_KEY, orders);

  return order;
}

export async function updateOrderStatus(params: {
  pool: BucketPoolManager;
  orderId: string;
  status: OrderRecord['status'];
}): Promise<OrderRecord> {
  const orders = await listOrders(params.pool);
  const order = orders.find((o) => o.id === params.orderId);
  if (!order) throw new Error('Order not found.');
  order.status = params.status;
  await params.pool.writeJson(ORDERS_KEY, orders);
  return order;
}
