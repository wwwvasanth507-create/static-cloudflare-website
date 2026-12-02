# VKSHOP Architecture

VKSHOP runs completely on Cloudflare-native serverless infrastructure with zero always-on VMs or external databases:

- **Frontend Applications (React + TypeScript + Vite -> Cloudflare Workers Static Assets)**:
  - `/` (`apps/storefront`): Customer PWA storefront (English & Tamil, INR ₹, Asia/Kolkata).
  - `/admin/` (`apps/admin`): Enterprise Super Admin console.
  - `/verifier/` (`apps/verifier`): Dedicated Payment Verifier workbench.
- **Central API Gateway (`workers/gateway`)**: Hono-based router enforcing authentication, RBAC, rate limiting, security headers, CORS, and `/api/v1/*` routing.
- **Domain Services (`workers/*`)**: Independently structured Hono modules (`customer-service`, `catalog-service`, `order-service`, `inventory-service`, `storage-service`, `payment-service`, `notification-service`).
- **Real-Time Hub (`RealtimeHub` Durable Object)**: Authenticated WebSocket broadcast channels (`verifier`, `admin`, `customer:<id>`) with polling fallback.
- **Multi-Account Cloudflare Resource Registry**: Stored in the Control D1 database (`cloudflare_accounts`, `database_shards`, `storage_buckets`, `service_registry`) without hardcoding account counts or leaking credentials to clients.
