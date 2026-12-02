# VKSHOP Distributed D1 Database Architecture

VKSHOP uses domain-based sharding with explicit ownership across 6 independent Cloudflare D1 SQLite databases:

| Shard | Migration Path | Binding | Purpose |
| :--- | :--- | :--- | :--- |
| Control | `migrations/control` | `DB_CONTROL` | Resource registry, R2 buckets/reservations, staff RBAC, audit logs, backups |
| Customers | `migrations/customers` | `DB_CUSTOMERS` | Customer accounts, addresses, sessions, preferences, devices, reset tokens |
| Catalog | `migrations/catalog` | `DB_CATALOG` | Bilingual categories, products, variants, media links, attributes, reviews |
| Orders & Payments | `migrations/orders` | `DB_ORDERS` | Carts, coupons, orders, immutable order_items, payments, verifications, webhooks, refunds, outbox |
| Inventory | `migrations/inventory` | `DB_INVENTORY` | Warehouses, stock levels, reservations, stock movements, adjustments |
| Analytics | `migrations/analytics` | `DB_ANALYTICS` | Events, daily sales, customer/product/payment metrics |

## Design Guarantees
- **Integer Paise**: All monetary columns store integer paise (`price_paise`, `total_paise`).
- **No Cross-DB Atomicity Assumptions**: Order creation reserves inventory first and runs compensating release if order persistence fails; cross-shard events use `outbox_events`.
- **Migration Safety**: Every applied SQL file records its SHA-256 checksum in `migration_versions`.
