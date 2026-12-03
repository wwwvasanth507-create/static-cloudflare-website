# VKSHOP Architecture

VKSHOP runs completely on Cloudflare-native serverless infrastructure with zero always-on VMs or external databases:

- **Frontend Applications (React + TypeScript + Vite -> Cloudflare Workers Static Assets)**:
  - `/` (`apps/storefront`): Customer PWA storefront (English & Tamil, INR ₹, Asia/Kolkata).
  - `/admin/` (`apps/admin`): Enterprise Super Admin console.
  - `/verifier/` (`apps/verifier`): Dedicated Payment Verifier workbench.
- **Central API Gateway (`workers/gateway`)**: Hono-based router enforcing authentication, RBAC, rate limiting, security headers, CORS, and `/api/v1/*` routing.
- **Domain Services (`workers/*`)**: Independently structured Hono modules (`customer-service`, `catalog-service`, `order-service`, `inventory-service`, `storage-service`, `payment-service`, `seller-service`, `admin-service`, `infra-service`, `notification-service`).
- **Real-Time Hub (`RealtimeHub` Durable Object)**: Authenticated WebSocket broadcast channels (`verifier`, `admin`, `customer:<id>`) with polling fallback.
- **Multi-Account Cloudflare Resource Registry**: Managed centrally by Super Admin in the Control D1 database (`cloudflare_accounts`, `database_shards`, `storage_buckets`, `service_registry`). Connects `N` Cloudflare Accounts, strictly `1` R2 bucket (`<= 9.5 GB`) per account, `N` shared D1 SQL databases (via bindings + `RemoteD1Database` Cloudflare D1 HTTP API under free limits), and `N` Worker nodes without hardcoding account limits or leaking credentials.
