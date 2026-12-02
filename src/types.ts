export type UserRole = 'customer' | 'seller' | 'super_admin';

export interface UserRecord {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  passwordHash: string;
  passwordSalt: string;
  createdAt: string;
}

export interface PublicUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

export interface SessionTokenPayload {
  sub: string;
  email: string;
  name: string;
  role: UserRole;
  exp: number;
}

export type BucketDriver = 'binding' | 's3';

export interface ConfiguredBucket {
  /** Unique internal bucket ID used in URLs & routing */
  id: string;
  /** Human-readable name displayed in Super Admin Console */
  label: string;
  /** Cloudflare Account ID — strictly 1 bucket allowed per accountId */
  accountId: string;
  /** R2 bucket name inside that Cloudflare account */
  bucketName: string;
  /** 'binding' uses Wrangler r2_buckets binding; 's3' uses R2 S3 API via WebCrypto SigV4 */
  driver: BucketDriver;
  /** Env binding name when driver === 'binding' (e.g. 'R2_BUCKET_1') */
  bindingName?: string;
  /** Env secret prefix when driver === 's3' (reads <PREFIX>_ACCESS_KEY_ID & <PREFIX>_SECRET_ACCESS_KEY) */
  s3SecretPrefix?: string;
  /** Default storage cap in bytes (Super Admin can change this at runtime) */
  defaultMaxBytes: number;
}

export interface BucketQuotaOverride {
  maxBytes: number;
  enabled: boolean;
  updatedAt: string;
  updatedBy: string;
}

export interface BucketUsageStats {
  usedBytes: number;
  objectCount: number;
  productCount: number;
}

export interface BucketStatusView {
  id: string;
  label: string;
  accountId: string;
  bucketName: string;
  driver: BucketDriver;
  configured: boolean;
  enabled: boolean;
  maxBytes: number;
  usedBytes: number;
  remainingBytes: number;
  utilizationPercent: number;
  objectCount: number;
  productCount: number;
  updatedAt: string | null;
}

export interface ProductMediaAsset {
  key: string;
  bucketId: string;
  url: string;
  mimeType: string;
  sizeBytes: number;
  originalName: string;
}

export interface ProductReview {
  id: string;
  userId: string;
  userName: string;
  rating: number;
  title: string;
  comment: string;
  createdAt: string;
}

export type ProductCategory =
  | 'Electronics'
  | 'Fashion'
  | 'Home & Kitchen'
  | 'Books & Media'
  | 'Beauty & Care'
  | 'Sports & Fitness'
  | 'Gaming'
  | 'Grocery & Essentials';

export interface Product {
  id: string;
  slug: string;
  title: string;
  brand: string;
  category: ProductCategory;
  description: string;
  highlights: string[];
  price: number;
  mrp: number;
  stock: number;
  bucketId: string;
  metadataKey: string;
  metadataBytes: number;
  images: ProductMediaAsset[];
  sellerId: string;
  sellerName: string;
  ratingAvg: number;
  reviewCount: number;
  reviews: ProductReview[];
  featured: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OrderItem {
  productId: string;
  title: string;
  brand: string;
  imageUrl: string | null;
  price: number;
  quantity: number;
  bucketId: string;
}

export interface OrderRecord {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  items: OrderItem[];
  subtotal: number;
  discount: number;
  shippingFee: number;
  total: number;
  promoCode: string | null;
  paymentMethod: 'card' | 'upi' | 'cod';
  shippingAddress: {
    fullName: string;
    phone: string;
    line1: string;
    city: string;
    state: string;
    postalCode: string;
  };
  status: 'Confirmed' | 'Packed' | 'Shipped' | 'Delivered';
  createdAt: string;
}

export interface SystemStateDocument {
  bucketOverrides: Record<string, BucketQuotaOverride>;
  bucketUsage: Record<string, BucketUsageStats>;
}

export interface Env {
  ASSETS?: Fetcher;
  APP_NAME?: string;
  PRIMARY_ACCOUNT_ID?: string;
  AUTH_SECRET?: string;
  SUPER_ADMIN_EMAIL?: string;
  SUPER_ADMIN_PASSWORD?: string;
  R2_BUCKET_1?: R2Bucket;
  [key: string]: unknown;
}
