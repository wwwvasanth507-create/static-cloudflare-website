# VKSHOP — Multi-Account Cloudflare E-Commerce Platform

Complete production-oriented e-commerce platform built for India (**INR ₹**, **English & Tamil**, **Asia/Kolkata**) running entirely on **Cloudflare Workers, Static Assets, D1, R2, KV, and Durable Objects**.

## Applications & Endpoints
- **Customer Storefront & PWA (`/`)**: React + TypeScript + Vite (`apps/storefront`)
- **Super Admin Dashboard (`/admin/`)**: React + TypeScript + Vite (`apps/admin`)
- **Payment Verifier Workbench (`/verifier/`)**: React + TypeScript + Vite (`apps/verifier`)
- **Central API Gateway (`/api/v1/*`, `/ws/realtime`)**: Hono + Zod (`workers/gateway`)

## Verification Commands
```bash
npm install
npm run typecheck
npm run verify:migrations
npm test
npm run build
npx wrangler deploy --dry-run --config wrangler.jsonc
```

## Documentation
- [Architecture](docs/ARCHITECTURE.md)
- [Distributed D1 Databases](docs/DATABASE.md)
- [Multi-Account R2 Storage Router](docs/STORAGE.md)
- [Payments (Razorpay, Cashfree, Direct UPI)](docs/PAYMENTS.md)
- [Security Controls](docs/SECURITY.md)
- [$0 Free-Tier Guardrails & R2 JSON Catalog](docs/FREE_TIER_RULES.md)
- [Production Deployment Guide](docs/DEPLOYMENT.md)
- [Backup & Disaster Recovery](docs/RECOVERY.md)
