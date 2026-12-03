import { formatINR, formatIST, paiseToDecimalString } from '@vkshop/shared';
import type { VkshopEnv } from '../../gateway/src/env.ts';

/**
 * Atomically credits each seller's store balance and lifetime sales at most once per order.
 */
export async function creditSellerForOrder(env: VkshopEnv, orderId: string): Promise<boolean> {
  const upd = await env.DB_ORDERS.prepare(
    `UPDATE orders
     SET seller_credited = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ? AND seller_credited = 0 AND order_status NOT IN ('CANCELLED', 'REFUNDED')`
  )
    .bind(orderId)
    .run();

  if ((upd.meta.changes ?? 0) === 0) return false;

  const oiRows = await env.DB_ORDERS.prepare(
    `SELECT COALESCE(seller_id, 'store-vkshop-official') AS sid, COALESCE(SUM(line_total_paise), 0) AS amt
     FROM order_items WHERE order_id = ? GROUP BY COALESCE(seller_id, 'store-vkshop-official')`
  )
    .bind(orderId)
    .all<{ sid: string; amt: number }>();

  const rows = oiRows.results ?? [];
  if (rows.length === 0) {
    const ord = await env.DB_ORDERS.prepare('SELECT seller_id, subtotal_paise FROM orders WHERE id = ?')
      .bind(orderId)
      .first<{ seller_id: string | null; subtotal_paise: number }>();
    if (ord && ord.subtotal_paise > 0) {
      await env.DB_CONTROL.prepare(
        `UPDATE store_profiles
         SET balance_paise = balance_paise + ?, total_sales_paise = total_sales_paise + ?,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      )
        .bind(ord.subtotal_paise, ord.subtotal_paise, ord.seller_id || 'store-vkshop-official')
        .run();
    }
    return true;
  }

  for (const row of rows) {
    if (row.amt <= 0) continue;
    await env.DB_CONTROL.prepare(
      `UPDATE store_profiles
       SET balance_paise = balance_paise + ?, total_sales_paise = total_sales_paise + ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    )
      .bind(row.amt, row.amt, row.sid)
      .run();
  }
  return true;
}

/**
 * Reverses a previously applied seller credit if an order is declined, cancelled, or refunded.
 */
export async function reverseSellerCreditForOrder(env: VkshopEnv, orderId: string): Promise<boolean> {
  const upd = await env.DB_ORDERS.prepare(
    `UPDATE orders
     SET seller_credited = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ? AND seller_credited = 1`
  )
    .bind(orderId)
    .run();

  if ((upd.meta.changes ?? 0) === 0) return false;

  const oiRows = await env.DB_ORDERS.prepare(
    `SELECT COALESCE(seller_id, 'store-vkshop-official') AS sid, COALESCE(SUM(line_total_paise), 0) AS amt
     FROM order_items WHERE order_id = ? GROUP BY COALESCE(seller_id, 'store-vkshop-official')`
  )
    .bind(orderId)
    .all<{ sid: string; amt: number }>();

  for (const row of oiRows.results ?? []) {
    if (row.amt <= 0) continue;
    await env.DB_CONTROL.prepare(
      `UPDATE store_profiles
       SET balance_paise = MAX(0, balance_paise - ?),
           total_sales_paise = MAX(0, total_sales_paise - ?),
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    )
      .bind(row.amt, row.amt, row.sid)
      .run();
  }
  return true;
}

/**
 * Reconciles any PAID non-cancelled orders for a store that have seller_credited = 0.
 */
export async function reconcileSellerCredits(env: VkshopEnv, storeId: string): Promise<void> {
  const uncredited = await env.DB_ORDERS.prepare(
    `SELECT DISTINCT o.id
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE (o.seller_id = ? OR oi.seller_id = ?)
       AND o.payment_status = 'PAID'
       AND o.seller_credited = 0
       AND o.order_status NOT IN ('CANCELLED', 'REFUNDED')
       AND o.seller_acceptance_status != 'DECLINED'`
  )
    .bind(storeId, storeId)
    .all<{ id: string }>();

  for (const row of uncredited.results ?? []) {
    await creditSellerForOrder(env, row.id);
  }
}

export interface InvoiceInput {
  order: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  store: Record<string, unknown> | null;
  verification?: Record<string, unknown> | null;
  history?: Array<Record<string, unknown>>;
  returnRequests?: Array<Record<string, unknown>>;
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseAddress(rawJson: unknown): Record<string, string> {
  try {
    return JSON.parse(String(rawJson || '{}')) as Record<string, string>;
  } catch {
    return {};
  }
}

function computeRejectionReason(order: Record<string, unknown>, verification?: Record<string, unknown> | null, returnRequests?: Array<Record<string, unknown>>): string {
  const parts: string[] = [];
  const verStatus = String(verification?.verification_status || '');
  if (verification?.decision_reason && ['REJECTED', 'DISPUTED'].includes(verStatus)) {
    parts.push(`Payment ${verStatus}: ${String(verification.decision_reason)}`);
  }
  if (order.seller_decision_reason && String(order.seller_acceptance_status) === 'DECLINED') {
    parts.push(`Seller Declined: ${String(order.seller_decision_reason)}`);
  }
  for (const r of returnRequests ?? []) {
    if (r.status === 'Rejected') {
      parts.push(`Return Rejected: ${String(r.admin_note || r.reason || 'Rejected by Admin')}`);
    }
  }
  return parts.join(' | ');
}

export function buildOrderInvoiceHtml(input: InvoiceInput): string {
  const { order, items, store, verification, history = [], returnRequests = [] } = input;
  const addr = parseAddress(order.shipping_address_json);
  const orderNum = String(order.order_number || order.id);
  const invoiceNum = `INV-${orderNum}`;
  const storeName = String(store?.store_name || 'VKSHOP Official Store');
  const storeAddr = String(store?.store_address || 'Chennai, Tamil Nadu, India');
  const storePhone = String(store?.store_contact || '');
  const utr = verification?.utr_number ? String(verification.utr_number) : '';
  const rejectionReason = computeRejectionReason(order, verification, returnRequests);

  const historyRowsHtml = history
    .map(
      (h) => `
      <tr>
        <td>${escapeHtml(formatIST(String(h.created_at)))}</td>
        <td><strong>${escapeHtml(h.to_status)}</strong>${h.from_status ? ` <small>(from ${escapeHtml(h.from_status)})</small>` : ''}</td>
        <td>${escapeHtml(h.note || 'Updated')}</td>
      </tr>`
    )
    .join('');

  const rowsHtml = items
    .map(
      (it, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td><strong>${escapeHtml(it.title_snapshot)}</strong><br><small>SKU: ${escapeHtml(it.sku)}</small></td>
        <td style="text-align:center">${Number(it.quantity)}</td>
        <td style="text-align:right">${escapeHtml(formatINR(Number(it.unit_price_paise)))}</td>
        <td style="text-align:right">${(Number(it.gst_bps_snapshot || 0) / 100).toFixed(1)}%</td>
        <td style="text-align:right"><strong>${escapeHtml(formatINR(Number(it.line_total_paise)))}</strong></td>
      </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>VKSHOP Tax Invoice - ${escapeHtml(orderNum)}</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; margin: 28px; font-size: 13px; }
  .box { max-width: 820px; margin: 0 auto; border: 1px solid #cbd5e1; border-radius: 10px; padding: 24px; }
  .head { display: flex; justify-content: space-between; border-bottom: 2px solid #0f172a; padding-bottom: 14px; margin-bottom: 16px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 18px; }
  .card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; }
  .alert { background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; font-weight: bold; }
  table { width: 100%; border-collapse: collapse; margin-top: 10px; }
  th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left; }
  th { background: #f1f5f9; font-size: 12px; text-transform: uppercase; }
  .totals { width: 300px; margin-left: auto; margin-top: 16px; }
  .totals td { border: none; padding: 4px 8px; }
  .grand { border-top: 2px solid #0f172a !important; font-size: 15px; font-weight: bold; }
  @media print { body { margin: 0; } .no-print { display: none; } }
</style>
</head>
<body>
<div class="box">
  <div class="head">
    <div>
      <h1 style="margin:0;font-size:22px">VKSHOP TAX INVOICE</h1>
      <div style="color:#475569;margin-top:4px">Sold By: <strong>${escapeHtml(storeName)}</strong></div>
      <div style="color:#475569">${escapeHtml(storeAddr)}${storePhone ? ` | Ph: ${escapeHtml(storePhone)}` : ''}</div>
    </div>
    <div style="text-align:right">
      <div><strong>Invoice #:</strong> ${escapeHtml(invoiceNum)}</div>
      <div><strong>Order #:</strong> ${escapeHtml(orderNum)}</div>
      <div><strong>Date:</strong> ${escapeHtml(formatIST(String(order.created_at)))}</div>
      <div><strong>Live Stage:</strong> ${escapeHtml(order.delivery_stage || order.order_status)}</div>
    </div>
  </div>
  ${rejectionReason ? `<div class="alert">Rejection / Cancellation Reason: ${escapeHtml(rejectionReason)}</div>` : ''}
  <div class="grid">
    <div class="card">
      <strong style="display:block;margin-bottom:6px">Billing &amp; Delivery Address (CID)</strong>
      <div><strong>${escapeHtml(addr.recipientName || order.customer_name)}</strong></div>
      <div>${escapeHtml([addr.doorNo, addr.street, addr.line1, addr.line2].filter(Boolean).join(', '))}</div>
      <div>${escapeHtml([addr.villageCity || addr.city, addr.postName, addr.talukName, addr.district].filter(Boolean).join(', '))}</div>
      <div>${escapeHtml(addr.state)} — PIN: <strong>${escapeHtml(addr.postalCode)}</strong></div>
      <div>Phone: ${escapeHtml(addr.contactNumber || addr.phone || 'N/A')} | Email: ${escapeHtml(order.customer_email)}</div>
      ${addr.landmark ? `<div>Landmark: ${escapeHtml(addr.landmark)}</div>` : ''}
    </div>
    <div class="card">
      <strong style="display:block;margin-bottom:6px">Live Payment, Verification &amp; Dispatch Status</strong>
      <div><strong>Method:</strong> ${escapeHtml(String(order.payment_channel || order.payment_method).toUpperCase())}</div>
      <div><strong>Order Status:</strong> ${escapeHtml(order.order_status)} (${escapeHtml(order.delivery_stage || order.order_status)})</div>
      <div><strong>Payment Status:</strong> ${escapeHtml(order.payment_status)}${verification?.verification_status ? ` • Verifier: ${escapeHtml(verification.verification_status)}` : ''}</div>
      <div><strong>Admin Verify:</strong> ${escapeHtml(order.admin_verified_status || 'PENDING')} • <strong>Seller Decision:</strong> ${escapeHtml(order.seller_acceptance_status || 'AWAITING_ADMIN')}</div>
      ${utr ? `<div><strong>Reference / UTR:</strong> ${escapeHtml(utr)}</div>` : ''}
      <div><strong>Tracking ID:</strong> ${escapeHtml(order.tracking_number || 'Pending')} (${escapeHtml(order.courier_partner || 'VKshop Logistics')})</div>
      ${returnRequests.length > 0 ? `<div><strong>Return Status:</strong> ${escapeHtml(returnRequests[0].status)} (${escapeHtml(returnRequests[0].reason)})</div>` : ''}
    </div>
  </div>
  <table>
    <thead>
      <tr><th>#</th><th>Item Description</th><th style="text-align:center">Qty</th><th style="text-align:right">Rate</th><th style="text-align:right">GST</th><th style="text-align:right">Total</th></tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <table class="totals">
    <tr><td>Subtotal</td><td style="text-align:right">${escapeHtml(formatINR(Number(order.subtotal_paise || 0)))}</td></tr>
    <tr><td>Discount</td><td style="text-align:right">-${escapeHtml(formatINR(Number(order.discount_paise || 0)))}</td></tr>
    <tr><td>Included GST</td><td style="text-align:right">${escapeHtml(formatINR(Number(order.tax_paise || 0)))}</td></tr>
    <tr><td>Shipping</td><td style="text-align:right">${escapeHtml(formatINR(Number(order.shipping_paise || 0)))}</td></tr>
    <tr><td class="grand">Grand Total</td><td class="grand" style="text-align:right">${escapeHtml(formatINR(Number(order.total_paise || 0)))}</td></tr>
  </table>
  ${
    historyRowsHtml
      ? `<div style="margin-top:18px">
          <strong style="display:block;margin-bottom:6px">Live Order Status Timeline</strong>
          <table>
            <thead><tr><th>Timestamp (IST)</th><th>Status</th><th>Activity Note</th></tr></thead>
            <tbody>${historyRowsHtml}</tbody>
          </table>
        </div>`
      : ''
  }
  <div style="margin-top:22px;font-size:11.5px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:10px">
    Generated live on ${escapeHtml(formatIST(new Date().toISOString()))} via VKSHOP Marketplace.
  </div>
</div>
</body>
</html>`;
}

function pdfEscape(text: string): string {
  return text
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Generates a valid single-page PDF 1.4 GST invoice document in pure TypeScript with live order statuses & timeline.
 */
export function buildOrderInvoicePdf(input: InvoiceInput): Uint8Array {
  const { order, items, store, verification, history = [], returnRequests = [] } = input;
  const addr = parseAddress(order.shipping_address_json);
  const orderNum = String(order.order_number || order.id);
  const storeName = String(store?.store_name || 'VKSHOP Official Store');
  const rejectionReason = computeRejectionReason(order, verification, returnRequests);

  const lines: Array<{ text: string; size?: number; bold?: boolean }> = [
    { text: 'VKSHOP MARKETPLACE - LIVE TAX INVOICE', size: 15, bold: true },
    { text: `Seller: ${storeName} | ${String(store?.store_address || 'India')}`, size: 10 },
    { text: `Invoice #: INV-${orderNum}   Order #: ${orderNum}`, size: 10, bold: true },
    { text: `Order Date: ${formatIST(String(order.created_at))}   Live Stage: ${String(order.delivery_stage || order.order_status)}`, size: 10 },
    { text: `Order Status: ${String(order.order_status)} | Admin Verify: ${String(order.admin_verified_status || 'PENDING')} | Seller: ${String(order.seller_acceptance_status || 'AWAITING_ADMIN')}`, size: 9.5, bold: true },
    { text: '------------------------------------------------------------------------------------', size: 9 },
    { text: `Customer: ${String(addr.recipientName || order.customer_name)} (${String(order.customer_email)})`, size: 10, bold: true },
    { text: `Phone: ${String(addr.contactNumber || addr.phone || 'N/A')}`, size: 10 },
    { text: `Address: ${[addr.doorNo, addr.street, addr.line1, addr.line2].filter(Boolean).join(', ')}`, size: 10 },
    { text: `City/Dist: ${[addr.villageCity || addr.city, addr.district, addr.state].filter(Boolean).join(', ')} - PIN: ${addr.postalCode || ''}`, size: 10 },
    { text: `Payment: ${String(order.payment_channel || order.payment_method).toUpperCase()} (${String(order.payment_status)}) ${verification?.utr_number ? `Ref: ${String(verification.utr_number)}` : ''}`, size: 10 },
    { text: `Tracking: ${String(order.tracking_number || 'Pending')} (${String(order.courier_partner || 'VKshop Logistics')})`, size: 10 },
  ];

  if (rejectionReason) {
    lines.push({ text: `REJECTION / REASON: ${rejectionReason.slice(0, 82)}`, size: 9.5, bold: true });
  }
  if (returnRequests.length > 0) {
    lines.push({ text: `RETURN STATUS: ${String(returnRequests[0].status)} - ${String(returnRequests[0].reason || '').slice(0, 56)}`, size: 9.5 });
  }

  lines.push({ text: '------------------------------------------------------------------------------------', size: 9 });
  lines.push({ text: 'ITEMS', size: 11, bold: true });

  items.forEach((it, idx) => {
    const unitRs = paiseToDecimalString(Number(it.unit_price_paise || 0));
    const lineRs = paiseToDecimalString(Number(it.line_total_paise || 0));
    lines.push({
      text: `${idx + 1}. ${String(it.title_snapshot).slice(0, 48)} (${String(it.sku)}) x${Number(it.quantity)} @ Rs.${unitRs} = Rs.${lineRs}`,
      size: 9.5,
    });
  });

  lines.push({ text: '------------------------------------------------------------------------------------', size: 9 });
  lines.push({ text: `Subtotal: Rs.${paiseToDecimalString(Number(order.subtotal_paise || 0))}  |  Discount: -Rs.${paiseToDecimalString(Number(order.discount_paise || 0))}`, size: 10 });
  lines.push({ text: `GST (Included): Rs.${paiseToDecimalString(Number(order.tax_paise || 0))}  |  Shipping: Rs.${paiseToDecimalString(Number(order.shipping_paise || 0))}`, size: 10 });
  lines.push({ text: `GRAND TOTAL: Rs.${paiseToDecimalString(Number(order.total_paise || 0))}`, size: 12, bold: true });

  if (history.length > 0) {
    lines.push({ text: '------------------------------------------------------------------------------------', size: 9 });
    lines.push({ text: 'LIVE STATUS HISTORY', size: 10.5, bold: true });
    for (const h of history.slice(-8)) {
      lines.push({
        text: `* [${formatIST(String(h.created_at))}] ${String(h.to_status)}: ${String(h.note || '').slice(0, 50)}`,
        size: 8.5,
      });
    }
  }

  const streamOps: string[] = ['BT'];
  let y = 785;
  for (const ln of lines.slice(0, 44)) {
    const font = ln.bold ? '/F2' : '/F1';
    const size = ln.size ?? 10;
    streamOps.push(`${font} ${size} Tf 45 ${y} Td (${pdfEscape(ln.text)}) Tj 0 0 Td`);
    // Reset text matrix cleanly using absolute Tm for every line
    streamOps.pop();
    streamOps.push(`${font} ${size} Tf 1 0 0 1 45 ${y} Tm (${pdfEscape(ln.text)}) Tj`);
    y -= size + 6;
  }
  streamOps.push('ET');
  const streamContent = streamOps.join('\n');

  const enc = new TextEncoder();
  const parts: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let byteLen = enc.encode(parts[0]).byteLength;

  const pushObj = (num: number, body: string) => {
    offsets[num] = byteLen;
    const chunk = `${num} 0 obj\n${body}\nendobj\n`;
    parts.push(chunk);
    byteLen += enc.encode(chunk).byteLength;
  };

  pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  pushObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  pushObj(
    3,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>'
  );
  pushObj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pushObj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  pushObj(6, `<< /Length ${enc.encode(streamContent).byteLength} >>\nstream\n${streamContent}\nendstream`);

  const xrefOffset = byteLen;
  const xrefLines = ['xref', '0 7', '0000000000 65535 f '];
  for (let i = 1; i <= 6; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  const trailer = `\n${xrefLines.join('\n')}\ntrailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(trailer);

  return enc.encode(parts.join(''));
}
