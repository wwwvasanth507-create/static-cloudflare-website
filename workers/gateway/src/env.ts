import type { SessionClaims } from '@vkshop/auth';

export interface VkshopEnv {
  ASSETS?: Fetcher;
  DB_CONTROL: D1Database;
  DB_CUSTOMERS: D1Database;
  DB_CATALOG: D1Database;
  DB_ORDERS: D1Database;
  DB_INVENTORY: D1Database;
  DB_ANALYTICS: D1Database;
  R2_PRIMARY?: R2Bucket;
  KV_CACHE?: KVNamespace;
  REALTIME_HUB?: DurableObjectNamespace;

  APP_NAME?: string;
  APP_BASE_URL?: string;
  SESSION_SIGNING_SECRET?: string;
  INTERNAL_SERVICE_SIGNING_SECRET?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  CASHFREE_APP_ID?: string;
  CASHFREE_SECRET_KEY?: string;
  CASHFREE_WEBHOOK_SECRET?: string;
  CASHFREE_ENV?: string;
  R2_ACCESS_KEY_IDS?: string;
  R2_SECRET_ACCESS_KEYS?: string;
  CF_API_TOKENS?: string;
  WHATSAPP_CLOUD_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_WEBHOOK_URL?: string;
  [key: string]: unknown;
}

export interface GatewayVariables {
  requestId: string;
  session: SessionClaims | null;
}
