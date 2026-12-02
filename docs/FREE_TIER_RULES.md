# VKSHOP $0 Total Project Cost & Cloudflare Free-Tier Rules

VKSHOP is strictly engineered to remain **$0/month** on Cloudflare's Free Plan without slowing down or exceeding resource limits.

## Enforced Free-Tier Caps (`packages/shared/src/free-tier.ts`)

| Resource | Cloudflare Official Free Limit | VKSHOP Enforced Safe Cap | Protection Action |
| :--- | :--- | :--- | :--- |
| D1 Databases | 10 databases | **6 databases** | Fixed domain shards (`control`, `customers`, `catalog`, `orders`, `inventory`, `analytics`) |
| D1 Rows Read | 5,000,000 / day | **4,500,000 / day** | Storefront reads served from Edge Cache & R2 JSON (`0` D1 reads) |
| D1 Rows Written | 100,000 / day | **85,000 / day** | `429 FREE_TIER_D1_WRITE_LIMIT` blocks write bursts before overage |
| D1 Storage | 5 GB total | **4.5 GB** | Keeps heavy media & catalog snapshots in R2 |
| R2 Storage | 10 GB / month | **9.5 GB** | `507 FREE_TIER_R2_STORAGE_LIMIT` blocks uploads above 9.5 GB |
| R2 Class A Ops | 1,000,000 / month | **900,000 / month** | `429 FREE_TIER_R2_CLASS_A_LIMIT` blocks excess PUT/LIST ops |
| R2 Class B Ops | 10,000,000 / month | **9,000,000 / month** | Mitigated via Edge Cache API (`caches.default`) |
| Workers Requests | 100,000 / day | **90,000 / day** | `429 FREE_TIER_WORKERS_LIMIT` protects non-exempt routes |
| KV Writes | 1,000 / day | **850 / day** | Rate limiting runs in isolate memory (`0` KV writes) |

## Zero-Lag R2 JSON Product Catalog (`workers/catalog-service/src/r2-catalog.ts`)
- Product listings, categories, search, sorting, and product details are pre-compiled into `catalog/snapshots/products.json` inside `R2_PRIMARY`.
- Requests read in order: **Isolate Memory Cache (30s)** → **Cloudflare Cache API (`caches.default`, $0 unlimited)** → **R2 JSON (`catalog/snapshots/products.json`)**.
- Whenever products, categories, reviews, or stock change, `syncCatalogToR2Snapshot()` updates the R2 JSON snapshot automatically.
