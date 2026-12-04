import { z } from 'zod';
import {
  OFFICIAL_CLOUDFLARE_FREE_LIMITS,
  STRICT_D1_FREE_DAILY_READS,
  STRICT_D1_FREE_DAILY_WRITES,
  STRICT_D1_FREE_STORAGE_BYTES,
  STRICT_R2_BUCKET_CAP_BYTES,
} from '@vkshop/shared';

export const customerRegisterSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  email: z.string().trim().email().toLowerCase(),
  phone: z.string().trim().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number').optional(),
  password: z.string().min(8).max(128),
  language: z.enum(['en', 'ta']).default('en'),
});

export const loginSchema = z.object({
  email: z.string().trim().email().toLowerCase(),
  password: z.string().min(1).max(128),
  totpCode: z.string().trim().regex(/^\d{6}$/).optional(),
});

export const passwordResetRequestSchema = z.object({
  identifier: z.string().trim().min(2).max(160).optional(),
  email: z.string().trim().max(160).optional(),
  phone: z.string().trim().max(20).optional(),
});

export const passwordResetConfirmSchema = z.object({
  token: z.string().min(16).max(200),
  newPassword: z.string().min(8).max(128),
});

export const forceChangePasswordSchema = z.object({
  newPassword: z.string().min(8).max(128),
});

export const addressSchema = z.object({
  label: z.string().trim().min(1).max(30).default('Home'),
  recipientName: z.string().trim().min(2).max(100),
  phone: z.string().trim().regex(/^[6-9]\d{9}$/, 'Valid 10-digit Indian phone number required'),
  line1: z.string().trim().min(2).max(200),
  line2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  postalCode: z.string().trim().regex(/^\d{6}$/, 'Enter a valid 6-digit Indian PIN code'),
  isDefault: z.boolean().default(false),
  doorNo: z.string().trim().max(40).optional(),
  street: z.string().trim().max(120).optional(),
  villageCity: z.string().trim().max(80).optional(),
  postName: z.string().trim().max(80).optional(),
  talukName: z.string().trim().max(80).optional(),
  district: z.string().trim().max(80).optional(),
  landmark: z.string().trim().max(120).optional(),
  contactNumber: z.string().trim().max(20).optional(),
});

export const categoryCreateSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]+$/).min(2).max(80),
  nameEn: z.string().trim().min(2).max(80),
  nameTa: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  parentId: z.string().optional(),
  sortOrder: z.number().int().min(0).default(0),
});

export const productCreateSchema = z.object({
  categoryId: z.string().min(1),
  sku: z.string().trim().min(3).max(64),
  slug: z.string().trim().regex(/^[a-z0-9-]+$/).min(3).max(120),
  titleEn: z.string().trim().min(3).max(200),
  titleTa: z.string().trim().min(1).max(240),
  brand: z.string().trim().min(1).max(80),
  descriptionEn: z.string().trim().min(5).max(4000),
  descriptionTa: z.string().trim().min(1).max(4000),
  pricePaise: z.number().int().positive(),
  mrpPaise: z.number().int().positive(),
  gstBps: z.number().int().min(0).max(2800).default(1800),
  isFeatured: z.boolean().default(false),
  isTrending: z.boolean().default(false),
  initialStock: z.number().int().min(0).default(0),
  warehouseId: z.string().default('wh-chennai-01'),
});

export const reviewCreateSchema = z.object({
  rating: z.number().int().min(1).max(5),
  title: z.string().trim().min(2).max(120),
  comment: z.string().trim().min(3).max(1500),
});

export const cartMutateSchema = z.object({
  productId: z.string().min(1),
  variantId: z.string().optional().nullable(),
  quantity: z.number().int().min(1).max(50),
  mode: z.enum(['add', 'set']).optional(),
});

export const cartMergeSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        variantId: z.string().optional().nullable(),
        quantity: z.number().int().min(1).max(50),
      })
    )
    .max(50),
});

export const checkoutCreateSchema = z.object({
  addressId: z.string().optional(),
  shippingAddress: addressSchema.optional(),
  saveAddress: z.boolean().optional().default(false),
  couponCode: z.string().trim().max(40).optional(),
  paymentMethod: z.enum(['razorpay', 'cashfree', 'direct_upi', 'cod', 'wallet_points']),
  useWallet: z.boolean().optional().default(false),
  useRewardPoints: z.boolean().optional().default(false),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        variantId: z.string().optional().nullable(),
        quantity: z.number().int().min(1).max(50),
      })
    )
    .optional(),
});

export const upiSubmitSchema = z.object({
  paymentId: z.string().min(1),
  utrNumber: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{8,30}$/, 'UTR / Reference number must be 8-30 alphanumeric characters'),
  customerNote: z.string().trim().max(300).optional(),
});

export const verifierDecisionSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT', 'ESCALATE', 'DISPUTE']),
  reason: z.string().trim().max(500).optional(),
  internalNote: z.string().trim().max(500).optional(),
});

export const upiConfigUpdateSchema = z.object({
  upiId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9.+_-]+@[a-zA-Z0-9.-]+$/, 'Valid UPI ID required (example: name@upi)'),
  merchantName: z.string().trim().min(1).max(60).default('VKSHOP INDIA'),
  storeName: z.string().trim().min(1).max(60).optional().default('VKSHOP'),
  instructions: z
    .string()
    .trim()
    .max(500)
    .optional()
    .default('Scan QR with any UPI app and submit your 12-digit UTR for verification.'),
  expiryMinutes: z.coerce.number().int().min(5).max(120).default(20),
  minAmountPaise: z.coerce.number().int().min(100).default(100),
  maxAmountPaise: z.coerce.number().int().min(1000).default(10000000),
  manualVerificationEnabled: z.boolean().optional().default(true),
});

export const storageReserveSchema = z.object({
  category: z.enum([
    'product_image',
    'product_video',
    'product_document',
    'customer_upload',
    'order_invoice',
    'store_banner',
    'store_logo',
    'category_image',
    'other_media',
  ]),
  entityType: z.string().trim().min(1).max(50),
  entityId: z.string().trim().min(1).max(100),
  fileName: z.string().trim().min(1).max(180),
  mimeType: z.string().trim().min(3).max(120),
  sizeBytes: z.number().int().positive().max(500 * 1024 * 1024),
  checksumSha256: z.string().regex(/^[a-f0-9]{64}$/i, 'SHA-256 hex checksum required'),
  uploadMode: z.enum(['single', 'multipart']).default('single'),
});

export const accountRegisterSchema = z.object({
  accountName: z.string().trim().min(2).max(80),
  cloudflareAccountId: z.string().trim().min(6).max(80),
  credentialRef: z.string().trim().min(2).max(80),
  workerUrl: z.string().url().optional().or(z.literal('')),
  priority: z.number().int().min(1).max(1000).default(100),
});

export const bucketRegisterSchema = z.object({
  accountUuid: z.string().min(1),
  bucketName: z.string().trim().min(3).max(63),
  endpointUrl: z.string().url(),
  credentialRef: z.string().trim().min(2).max(80),
  maxCapacityBytes: z
    .number()
    .int()
    .min(1024 * 1024, 'Minimum bucket capacity is 1 MB')
    .max(STRICT_R2_BUCKET_CAP_BYTES, `Strict $0 limit: R2 bucket capacity cannot exceed 9.5 GB (${STRICT_R2_BUCKET_CAP_BYTES} bytes)`)
    .default(STRICT_R2_BUCKET_CAP_BYTES),
  priority: z.number().int().min(1).max(1000).default(100),
  isPrivate: z.boolean().default(true),
});

export const d1ShardRegisterSchema = z.object({
  accountUuid: z.string().min(1),
  domainName: z.enum(['control', 'customers', 'catalog', 'orders', 'inventory', 'analytics']),
  d1DatabaseId: z.string().trim().min(8).max(80),
  bindingName: z.string().trim().min(2).max(64).default('REMOTE_HTTP_D1'),
  isPrimary: z.boolean().default(false),
  priority: z.number().int().min(1).max(1000).default(100),
  maxRowsReadDaily: z
    .number()
    .int()
    .min(1000)
    .max(OFFICIAL_CLOUDFLARE_FREE_LIMITS.d1DailyRowsRead)
    .default(STRICT_D1_FREE_DAILY_READS),
  maxRowsWrittenDaily: z
    .number()
    .int()
    .min(500)
    .max(OFFICIAL_CLOUDFLARE_FREE_LIMITS.d1DailyRowsWritten)
    .default(STRICT_D1_FREE_DAILY_WRITES),
  maxStorageBytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(OFFICIAL_CLOUDFLARE_FREE_LIMITS.d1TotalStorageBytes)
    .default(STRICT_D1_FREE_STORAGE_BYTES),
});

export const workerNodeRegisterSchema = z.object({
  accountUuid: z.string().min(1),
  serviceName: z.string().trim().min(2).max(80),
  workerEndpoint: z.string().url(),
  credentialRef: z.string().trim().min(2).max(80),
  priority: z.number().int().min(1).max(1000).default(100),
});

export const adminCreateSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().email().toLowerCase(),
  password: z.string().min(10).max(128),
  roleCode: z.enum(['super_admin', 'admin', 'payment_verifier']),
  enableMfa: z.boolean().default(false),
});

export const stockAdjustSchema = z.object({
  inventoryId: z.string().min(1),
  quantityDelta: z.number().int().refine((n) => n !== 0, 'Delta must be non-zero'),
  reason: z.string().trim().min(3).max(200),
});
