# VKSHOP Payment System (INR ₹)

VKSHOP supports three India-ready payment flows in `packages/payments` & `workers/payment-service`:

1. **Razorpay**: Server-side order creation (`/api/v1/payments/razorpay/order`), HMAC-SHA256 checkout signature verification (`/verify`), webhook verification (`/webhook`) with `webhook_events` deduplication, and refund API.
2. **Cashfree**: Server-side PG order session (`/api/v1/payments/cashfree/session`), server-side status check (`/verify`), HMAC-SHA256 timestamped webhook verification, and refund API.
3. **Direct Dynamic UPI QR + Manual Verifier**:
   - Generates per-order `upi://pay?pa=...&pn=...&am=...&cu=INR&tn=ORDER_REF` and dynamic SVG QR codes.
   - Customer UTR submission enforces uniqueness (`UNIQUE(utr_number)`) and transitions payment to `PENDING_VERIFICATION` — **never** auto-approving orders.
   - Dedicated Payment Verifiers verify actual settlement in the merchant bank/UPI app and issue atomic `APPROVE` / `REJECT` (mandatory reason) / `ESCALATE` / `DISPUTE` decisions. Self-approval and double-approval are blocked server-side.
