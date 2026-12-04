import {
  generateTotpSecret,
  hashPassword,
  sha256Hex,
  signSessionToken,
  verifyPassword,
  verifyTotpCode,
} from '@vkshop/auth';
import { buildUpiPaymentUri, generateDynamicUpiQrSvg, type DirectUpiConfig } from '@vkshop/payments';
import { AppError, formatINR, okEnvelope } from '@vkshop/shared';
import {
  addressSchema,
  customerRegisterSchema,
  forceChangePasswordSchema,
  loginSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
} from '@vkshop/validation';
import { Hono } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { resolveSessionSecret } from '../../gateway/src/session-secret.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';
import { enqueueLiveWhatsAppActivity } from '../../notification-service/src/whatsapp.ts';

const PERSISTENT_SESSION_MAX_AGE_SEC = 365 * 24 * 3600;
const PERSISTENT_SESSION_MS = PERSISTENT_SESSION_MAX_AGE_SEC * 1000;

function cookieHeader(name: string, value: string, maxAgeSeconds: number): string {
  const expires =
    maxAgeSeconds > 0
      ? new Date(Date.now() + maxAgeSeconds * 1000).toUTCString()
      : 'Thu, 01 Jan 1970 00:00:00 GMT';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${maxAgeSeconds}; Expires=${expires}`;
}

function setSessionCookies(
  c: { header: (name: string, value: string, options?: { append?: boolean }) => void },
  token: string,
  maxAgeSeconds: number
): void {
  c.header('Set-Cookie', cookieHeader('vkshop_session', token, maxAgeSeconds));
  const hint = maxAgeSeconds > 0 ? '1' : '';
  const expires =
    maxAgeSeconds > 0
      ? new Date(Date.now() + maxAgeSeconds * 1000).toUTCString()
      : 'Thu, 01 Jan 1970 00:00:00 GMT';
  c.header(
    'Set-Cookie',
    `vkshop_logged_in=${hint}; Path=/; SameSite=Lax; Secure; Max-Age=${maxAgeSeconds}; Expires=${expires}`,
    {
      append: true,
    }
  );
}

interface StaffRow {
  id: string;
  name: string;
  email: string;
  role_code: 'super_admin' | 'admin' | 'payment_verifier';
  staff_type?: string;
  custom_permissions_json?: string;
  password_hash: string;
  password_salt: string;
  mfa_enabled: number;
  mfa_secret: string | null;
  is_active: number;
  failed_login_count: number;
  locked_until: string | null;
  must_change_password?: number;
  temp_password_claimed?: number;
}

interface CustomerRow {
  id: string;
  full_name: string;
  email: string;
  password_hash: string;
  password_salt: string;
  is_active: number;
  failed_login_count: number;
  locked_until: string | null;
  must_change_password?: number;
  temp_password_claimed?: number;
}

async function completeCustomerLogin(params: {
  env: VkshopEnv;
  customer: CustomerRow;
  password: string;
  ip: string | null;
}) {
  const { customer, env } = params;
  if (!customer.is_active) {
    throw new AppError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
  }
  if (customer.locked_until && new Date(customer.locked_until).getTime() > Date.now()) {
    throw new AppError('Account temporarily locked due to failed logins. Try again later.', 429, 'ACCOUNT_LOCKED');
  }

  const ok = await verifyPassword(params.password, customer.password_hash, customer.password_salt);
  if (!ok) {
    const nextCount = customer.failed_login_count + 1;
    const lockUntil = nextCount >= 5 ? new Date(Date.now() + 15 * 60_000).toISOString() : null;
    await env.DB_CUSTOMERS.prepare('UPDATE customers SET failed_login_count = ?, locked_until = ? WHERE id = ?')
      .bind(nextCount, lockUntil, customer.id)
      .run();
    throw new AppError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
  }

  const mustChangePassword = Boolean(customer.must_change_password);
  if (mustChangePassword && customer.temp_password_claimed) {
    throw new AppError(
      'This one-time temporary password has already been used. Finish setting your new password or ask Admin for a new one.',
      403,
      'TEMP_PASSWORD_ALREADY_USED'
    );
  }

  const sessionId = `csess_${crypto.randomUUID()}`;
  const token = await signSessionToken(
    {
      sub: customer.id,
      sid: sessionId,
      email: customer.email,
      name: customer.full_name,
      role: 'customer',
      kind: 'customer',
      ...(mustChangePassword ? { mustChangePassword: true } : {}),
      exp: Date.now() + PERSISTENT_SESSION_MS,
    },
    await resolveSessionSecret(env)
  );
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + PERSISTENT_SESSION_MS).toISOString();

  await env.DB_CUSTOMERS.batch([
    env.DB_CUSTOMERS.prepare(
      mustChangePassword
        ? 'UPDATE customers SET failed_login_count = 0, locked_until = NULL, temp_password_claimed = 1 WHERE id = ?'
        : 'UPDATE customers SET failed_login_count = 0, locked_until = NULL WHERE id = ?'
    ).bind(customer.id),
    env.DB_CUSTOMERS.prepare(
      `INSERT INTO customer_sessions (id, customer_id, token_hash, ip_address, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(sessionId, customer.id, tokenHash, params.ip, expiresAt),
  ]);

  return {
    user: {
      id: customer.id,
      name: customer.full_name,
      fullName: customer.full_name,
      email: customer.email,
      role: 'customer' as const,
      mustChangePassword,
    },
    token,
    maxAge: PERSISTENT_SESSION_MAX_AGE_SEC,
    redirectTo: '/',
  };
}

async function completeStaffLogin(params: {
  env: VkshopEnv;
  staff: StaffRow;
  password: string;
  totpCode?: string;
  ip: string | null;
  userAgent: string;
}) {
  const { staff, env } = params;
  if (!staff.is_active) {
    throw new AppError('Invalid credentials.', 401, 'INVALID_CREDENTIALS');
  }
  if (staff.locked_until && new Date(staff.locked_until).getTime() > Date.now()) {
    throw new AppError('Staff account locked temporarily.', 429, 'ACCOUNT_LOCKED');
  }

  const ok = await verifyPassword(params.password, staff.password_hash, staff.password_salt);
  if (!ok) {
    const count = staff.failed_login_count + 1;
    const lock = count >= 5 ? new Date(Date.now() + 15 * 60_000).toISOString() : null;
    await env.DB_CONTROL.prepare('UPDATE admin_users SET failed_login_count = ?, locked_until = ? WHERE id = ?')
      .bind(count, lock, staff.id)
      .run();
    await env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json, ip_address)
       VALUES (?, ?, ?, 'STAFF_LOGIN_FAILED', 'admin_user', ?, '{}', ?)`
    )
      .bind(`aud_${crypto.randomUUID()}`, staff.id, staff.role_code, staff.id, params.ip)
      .run();
    throw new AppError('Invalid credentials.', 401, 'INVALID_CREDENTIALS');
  }

  if (staff.mfa_enabled && staff.mfa_secret) {
    if (!params.totpCode || !(await verifyTotpCode(staff.mfa_secret, params.totpCode))) {
      throw new AppError('Valid 6-digit MFA TOTP code required.', 401, 'MFA_REQUIRED');
    }
  }

  const mustChangePassword = Boolean(staff.must_change_password);
  if (mustChangePassword && staff.temp_password_claimed) {
    throw new AppError(
      'This one-time temporary password has already been used. Finish setting your new password or ask Admin for a new one.',
      403,
      'TEMP_PASSWORD_ALREADY_USED'
    );
  }

  const effectiveRole = staff.staff_type === 'sub_admin' ? 'sub_admin' : staff.role_code;
  let customPerms: string[] | undefined;
  if (effectiveRole === 'sub_admin' && staff.custom_permissions_json) {
    try {
      customPerms = JSON.parse(staff.custom_permissions_json) as string[];
    } catch {
      customPerms = [];
    }
  }

  const sessionId = `asess_${crypto.randomUUID()}`;
  const token = await signSessionToken(
    {
      sub: staff.id,
      sid: sessionId,
      email: staff.email,
      name: staff.name,
      role: effectiveRole,
      kind: 'staff',
      permissions: customPerms,
      ...(mustChangePassword ? { mustChangePassword: true } : {}),
      exp: Date.now() + PERSISTENT_SESSION_MS,
    },
    await resolveSessionSecret(env)
  );

  await env.DB_CONTROL.batch([
    env.DB_CONTROL.prepare(
      mustChangePassword
        ? `UPDATE admin_users SET failed_login_count = 0, locked_until = NULL, temp_password_claimed = 1, last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
        : `UPDATE admin_users SET failed_login_count = 0, locked_until = NULL, last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
    ).bind(staff.id),
    env.DB_CONTROL.prepare(
      `INSERT INTO admin_sessions (id, admin_user_id, token_hash, device_label, ip_address, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(
      sessionId,
      staff.id,
      await sha256Hex(token),
      params.userAgent,
      params.ip,
      new Date(Date.now() + PERSISTENT_SESSION_MS).toISOString()
    ),
    env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json, ip_address)
       VALUES (?, ?, ?, 'STAFF_LOGIN_SUCCESS', 'admin_user', ?, '{}', ?)`
    ).bind(`aud_${crypto.randomUUID()}`, staff.id, effectiveRole, staff.id, params.ip),
  ]);

  return {
    user: { id: staff.id, name: staff.name, email: staff.email, role: effectiveRole, permissions: customPerms, mustChangePassword },
    token,
    maxAge: PERSISTENT_SESSION_MAX_AGE_SEC,
    redirectTo: effectiveRole === 'payment_verifier' ? '/verifier/' : '/admin/',
  };
}

export function createAuthAndCustomerRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Customer Registration (supports optional username & CID delivery address)
  app.post('/auth/register', async (c) => {
    const raw = (await c.req.json()) as Record<string, unknown>;
    const body = customerRegisterSchema.parse(raw);
    const username = raw.username ? String(raw.username).trim() : null;
    const existing = await c.env.DB_CUSTOMERS.prepare(
      'SELECT id FROM customers WHERE email = ? OR (? IS NOT NULL AND username = ?)'
    )
      .bind(body.email, username, username)
      .first();
    if (existing) {
      throw new AppError('An account with this email or username already exists.', 409, 'EMAIL_EXISTS');
    }

    const customerId = `cust_${crypto.randomUUID()}`;
    const sessionId = `csess_${crypto.randomUUID()}`;
    const { hash, salt } = await hashPassword(body.password);
    const token = await signSessionToken(
      {
        sub: customerId,
        sid: sessionId,
        email: body.email,
        name: body.fullName,
        role: 'customer',
        kind: 'customer',
        exp: Date.now() + PERSISTENT_SESSION_MS,
      },
      await resolveSessionSecret(c.env)
    );
    const tokenHash = await sha256Hex(token);
    const expiresAt = new Date(Date.now() + PERSISTENT_SESSION_MS).toISOString();

    const stmts: D1PreparedStatement[] = [
      c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO customers (id, full_name, username, email, phone, password_hash, password_salt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(customerId, body.fullName, username, body.email, body.phone ?? null, hash, salt),
      c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO customer_preferences (customer_id, language, currency) VALUES (?, ?, 'INR')`
      ).bind(customerId, body.language),
      c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO customer_sessions (id, customer_id, token_hash, ip_address, expires_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(sessionId, customerId, tokenHash, c.req.header('CF-Connecting-IP') ?? null, expiresAt),
    ];

    const cid = raw.address as Record<string, string> | undefined;
    if (cid && (cid.postalCode || cid.pin_code || cid.villageCity || cid.village_city || cid.line1)) {
      const doorNo = cid.doorNo ?? cid.door_no ?? '';
      const street = cid.street ?? '';
      const villageCity = cid.villageCity ?? cid.village_city ?? cid.city ?? '';
      const pinCode = cid.postalCode ?? cid.pin_code ?? '600001';
      const contactNum = cid.contactNumber ?? cid.contact_number ?? body.phone ?? '9876543210';
      stmts.push(
        c.env.DB_CUSTOMERS.prepare(
          `INSERT INTO customer_addresses (
            id, customer_id, label, recipient_name, phone, line1, line2, city, state, postal_code, country, is_default,
            door_no, street, village_city, post_name, taluk_name, district, landmark, contact_number
          ) VALUES (?, ?, 'Primary', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          `addr_${crypto.randomUUID()}`,
          customerId,
          body.fullName,
          contactNum,
          cid.line1 || `${doorNo} ${street}`.trim() || villageCity || 'Primary Address',
          cid.landmark ?? '',
          villageCity || cid.district || 'Chennai',
          cid.state || 'Tamil Nadu',
          pinCode,
          cid.country || 'India',
          doorNo,
          street,
          villageCity,
          cid.postName ?? cid.post_name ?? '',
          cid.talukName ?? cid.taluk_name ?? '',
          cid.district ?? '',
          cid.landmark ?? '',
          contactNum
        )
      );
    }

    await c.env.DB_CUSTOMERS.batch(stmts);

    setSessionCookies(c, token, PERSISTENT_SESSION_MAX_AGE_SEC);
    return c.json(
      okEnvelope(
        {
          user: { id: customerId, fullName: body.fullName, email: body.email, role: 'customer', language: body.language },
          token,
        },
        c.get('requestId')
      ),
      201
    );
  });

  // Unified Role-Based Login (Customer, Seller, Seller/Platform Verifier, Sub-Admin, Admin, Super Admin by Email OR Username)
  app.post('/auth/unified-login', async (c) => {
    const raw = (await c.req.json()) as { email?: string; identifier?: string; password?: string; totpCode?: string };
    const identifier = (raw.identifier ?? raw.email ?? '').trim().toLowerCase();
    const password = String(raw.password ?? '');
    if (!identifier || !password) {
      throw new AppError('Username/Email and password are required.', 400, 'INVALID_CREDENTIALS');
    }
    const ip = c.req.header('CF-Connecting-IP') ?? null;
    const ua = c.req.header('User-Agent') ?? 'Browser';

    const staff = await c.env.DB_CONTROL.prepare(
      `SELECT id, name, email, role_code, staff_type, custom_permissions_json, password_hash, password_salt, mfa_enabled, mfa_secret, is_active, failed_login_count, locked_until,
              COALESCE(must_change_password, 0) AS must_change_password, COALESCE(temp_password_claimed, 0) AS temp_password_claimed
       FROM admin_users WHERE LOWER(email) = ? OR LOWER(IFNULL(username,'')) = ?`
    )
      .bind(identifier, identifier)
      .first<StaffRow>();

    if (staff) {
      const result = await completeStaffLogin({
        env: c.env,
        staff,
        password,
        totpCode: raw.totpCode,
        ip,
        userAgent: ua,
      });
      setSessionCookies(c, result.token, result.maxAge);
      return c.json(
        okEnvelope({ user: result.user, token: result.token, redirectTo: result.redirectTo }, c.get('requestId'))
      );
    }

    const seller = await c.env.DB_CONTROL.prepare(
      `SELECT id, owner_email, owner_username, owner_name, store_name, password_hash, password_salt, status, is_active,
              COALESCE(must_change_password, 0) AS must_change_password, COALESCE(temp_password_claimed, 0) AS temp_password_claimed
       FROM store_profiles WHERE LOWER(owner_email) = ? OR LOWER(owner_username) = ?`
    )
      .bind(identifier, identifier)
      .first<{
        id: string;
        owner_email: string;
        owner_username: string;
        owner_name: string;
        store_name: string;
        password_hash: string;
        password_salt: string;
        status: string;
        is_active: number;
        must_change_password: number;
        temp_password_claimed: number;
      }>();

    if (seller) {
      if (!seller.is_active) throw new AppError('Seller account is disabled.', 401, 'INVALID_CREDENTIALS');
      const ok = await verifyPassword(password, seller.password_hash, seller.password_salt);
      if (!ok) throw new AppError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
      const mustChangePassword = Boolean(seller.must_change_password);
      if (mustChangePassword && seller.temp_password_claimed) {
        throw new AppError(
          'This one-time temporary password has already been used. Finish setting your new password or ask Admin for a new one.',
          403,
          'TEMP_PASSWORD_ALREADY_USED'
        );
      }
      const sessionId = `ssess_${crypto.randomUUID()}`;
      const token = await signSessionToken(
        {
          sub: seller.id,
          sid: sessionId,
          email: seller.owner_email,
          name: seller.store_name,
          role: 'seller',
          kind: 'seller',
          storeId: seller.id,
          ...(mustChangePassword ? { mustChangePassword: true } : {}),
          exp: Date.now() + PERSISTENT_SESSION_MS,
        },
        await resolveSessionSecret(c.env)
      );
      const sellerStmts: D1PreparedStatement[] = [
        c.env.DB_CONTROL.prepare(
          `INSERT INTO portal_sessions (id, actor_id, actor_kind, token_hash, device_label, ip_address, expires_at)
           VALUES (?, ?, 'seller', ?, ?, ?, ?)`
        ).bind(
          sessionId,
          seller.id,
          await sha256Hex(token),
          ua,
          ip,
          new Date(Date.now() + PERSISTENT_SESSION_MS).toISOString()
        ),
      ];
      if (mustChangePassword) {
        sellerStmts.push(
          c.env.DB_CONTROL.prepare('UPDATE store_profiles SET temp_password_claimed = 1 WHERE id = ?').bind(seller.id)
        );
      }
      await c.env.DB_CONTROL.batch(sellerStmts);
      setSessionCookies(c, token, PERSISTENT_SESSION_MAX_AGE_SEC);
      return c.json(
        okEnvelope(
          {
            user: {
              id: seller.id,
              name: seller.store_name,
              email: seller.owner_email,
              role: 'seller',
              storeId: seller.id,
              storeStatus: seller.status,
              mustChangePassword,
            },
            token,
            redirectTo: '/?view=seller',
          },
          c.get('requestId')
        )
      );
    }

    const sver = await c.env.DB_CONTROL.prepare(
      `SELECT id, store_id, username, email, name, password_hash, password_salt, is_suspended, is_active,
              COALESCE(must_change_password, 0) AS must_change_password, COALESCE(temp_password_claimed, 0) AS temp_password_claimed
       FROM seller_verifiers WHERE LOWER(email) = ? OR LOWER(username) = ?`
    )
      .bind(identifier, identifier)
      .first<{
        id: string;
        store_id: string;
        username: string;
        email: string;
        name: string;
        password_hash: string;
        password_salt: string;
        is_suspended: number;
        is_active: number;
        must_change_password: number;
        temp_password_claimed: number;
      }>();

    if (sver) {
      if (!sver.is_active || sver.is_suspended) {
        throw new AppError('Your verifier account has been suspended by the seller.', 403, 'ACCOUNT_SUSPENDED');
      }
      const ok = await verifyPassword(password, sver.password_hash, sver.password_salt);
      if (!ok) throw new AppError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
      const mustChangePassword = Boolean(sver.must_change_password);
      if (mustChangePassword && sver.temp_password_claimed) {
        throw new AppError(
          'This one-time temporary password has already been used. Finish setting your new password or ask Admin for a new one.',
          403,
          'TEMP_PASSWORD_ALREADY_USED'
        );
      }
      const sessionId = `vsess_${crypto.randomUUID()}`;
      const token = await signSessionToken(
        {
          sub: sver.id,
          sid: sessionId,
          email: sver.email,
          name: sver.name,
          role: 'verifier',
          kind: 'verifier',
          storeId: sver.store_id,
          ...(mustChangePassword ? { mustChangePassword: true } : {}),
          exp: Date.now() + PERSISTENT_SESSION_MS,
        },
        await resolveSessionSecret(c.env)
      );
      const verStmts: D1PreparedStatement[] = [
        c.env.DB_CONTROL.prepare(
          `INSERT INTO portal_sessions (id, actor_id, actor_kind, token_hash, device_label, ip_address, expires_at)
           VALUES (?, ?, 'verifier', ?, ?, ?, ?)`
        ).bind(
          sessionId,
          sver.id,
          await sha256Hex(token),
          ua,
          ip,
          new Date(Date.now() + PERSISTENT_SESSION_MS).toISOString()
        ),
      ];
      if (mustChangePassword) {
        verStmts.push(
          c.env.DB_CONTROL.prepare('UPDATE seller_verifiers SET temp_password_claimed = 1 WHERE id = ?').bind(sver.id)
        );
      }
      await c.env.DB_CONTROL.batch(verStmts);
      setSessionCookies(c, token, PERSISTENT_SESSION_MAX_AGE_SEC);
      return c.json(
        okEnvelope(
          {
            user: {
              id: sver.id,
              name: sver.name,
              email: sver.email,
              role: 'verifier',
              storeId: sver.store_id,
              mustChangePassword,
            },
            token,
            redirectTo: '/verifier/',
          },
          c.get('requestId')
        )
      );
    }

    const customer = await c.env.DB_CUSTOMERS.prepare(
      `SELECT id, full_name, email, password_hash, password_salt, is_active, failed_login_count, locked_until,
              COALESCE(must_change_password, 0) AS must_change_password, COALESCE(temp_password_claimed, 0) AS temp_password_claimed
       FROM customers WHERE LOWER(email) = ? OR LOWER(IFNULL(username,'')) = ?`
    )
      .bind(identifier, identifier)
      .first<CustomerRow>();

    if (!customer) {
      throw new AppError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
    }

    const result = await completeCustomerLogin({
      env: c.env,
      customer,
      password,
      ip,
    });
    setSessionCookies(c, result.token, result.maxAge);
    return c.json(
      okEnvelope({ user: result.user, token: result.token, redirectTo: result.redirectTo }, c.get('requestId'))
    );
  });

  // Customer Login with brute-force lockout
  app.post('/auth/login', async (c) => {
    const body = loginSchema.parse(await c.req.json());
    const customer = await c.env.DB_CUSTOMERS.prepare(
      `SELECT id, full_name, email, password_hash, password_salt, is_active, failed_login_count, locked_until,
              COALESCE(must_change_password, 0) AS must_change_password, COALESCE(temp_password_claimed, 0) AS temp_password_claimed
       FROM customers WHERE email = ?`
    )
      .bind(body.email)
      .first<CustomerRow>();

    if (!customer) {
      throw new AppError('Invalid email or password.', 401, 'INVALID_CREDENTIALS');
    }
    const result = await completeCustomerLogin({
      env: c.env,
      customer,
      password: body.password,
      ip: c.req.header('CF-Connecting-IP') ?? null,
    });
    setSessionCookies(c, result.token, result.maxAge);
    return c.json(okEnvelope({ user: result.user, token: result.token }, c.get('requestId')));
  });

  // Password Reset Request (All Roles -> Admin Issues One-Time Temp Password on WhatsApp)
  app.post('/auth/password-reset/request', async (c) => {
    const body = passwordResetRequestSchema.parse(await c.req.json());
    const rawId = (body.identifier || body.email || '').trim().toLowerCase();
    const submittedPhone = (body.phone || '').trim() || null;
    if (!rawId) {
      throw new AppError('Enter your registered email, username, or phone number.', 400, 'INVALID_REQUEST');
    }

    let target: {
      userId: string;
      userRole: string;
      actorKind: 'customer' | 'seller' | 'verifier' | 'staff';
      userName: string;
      email: string;
      username: string | null;
      phone: string | null;
    } | null = null;

    const staff = await c.env.DB_CONTROL.prepare(
      `SELECT id, name, email, username, role_code, staff_type
       FROM admin_users WHERE LOWER(email) = ? OR LOWER(IFNULL(username,'')) = ?`
    )
      .bind(rawId, rawId)
      .first<{ id: string; name: string; email: string; username: string | null; role_code: string; staff_type?: string }>();
    if (staff) {
      target = {
        userId: staff.id,
        userRole: staff.staff_type === 'sub_admin' ? 'sub_admin' : staff.role_code,
        actorKind: 'staff',
        userName: staff.name,
        email: staff.email,
        username: staff.username,
        phone: submittedPhone,
      };
    }

    if (!target) {
      const seller = await c.env.DB_CONTROL.prepare(
        `SELECT id, owner_name, store_name, owner_email, owner_username, store_contact
         FROM store_profiles WHERE LOWER(owner_email) = ? OR LOWER(owner_username) = ? OR store_contact = ?`
      )
        .bind(rawId, rawId, rawId)
        .first<{ id: string; owner_name: string; store_name: string; owner_email: string; owner_username: string; store_contact: string }>();
      if (seller) {
        target = {
          userId: seller.id,
          userRole: 'seller',
          actorKind: 'seller',
          userName: `${seller.store_name} (${seller.owner_name})`,
          email: seller.owner_email,
          username: seller.owner_username,
          phone: submittedPhone || seller.store_contact || null,
        };
      }
    }

    if (!target) {
      const sver = await c.env.DB_CONTROL.prepare(
        `SELECT id, name, email, username FROM seller_verifiers WHERE LOWER(email) = ? OR LOWER(username) = ?`
      )
        .bind(rawId, rawId)
        .first<{ id: string; name: string; email: string; username: string }>();
      if (sver) {
        target = {
          userId: sver.id,
          userRole: 'verifier',
          actorKind: 'verifier',
          userName: sver.name,
          email: sver.email,
          username: sver.username,
          phone: submittedPhone,
        };
      }
    }

    let resetToken: string | undefined;
    if (!target) {
      const cust = await c.env.DB_CUSTOMERS.prepare(
        `SELECT id, full_name, email, username, phone FROM customers WHERE LOWER(email) = ? OR LOWER(IFNULL(username,'')) = ? OR phone = ?`
      )
        .bind(rawId, rawId, rawId)
        .first<{ id: string; full_name: string; email: string; username: string | null; phone: string | null }>();
      if (cust) {
        let fallbackPhone = cust.phone;
        if (!fallbackPhone) {
          const addr = await c.env.DB_CUSTOMERS.prepare(
            'SELECT phone, contact_number FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC LIMIT 1'
          )
            .bind(cust.id)
            .first<{ phone: string | null; contact_number: string | null }>();
          fallbackPhone = addr?.contact_number || addr?.phone || null;
        }
        target = {
          userId: cust.id,
          userRole: 'customer',
          actorKind: 'customer',
          userName: cust.full_name,
          email: cust.email,
          username: cust.username,
          phone: submittedPhone || fallbackPhone,
        };

        resetToken = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
        const tokenHash = await sha256Hex(resetToken);
        const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
        await c.env.DB_CUSTOMERS.prepare(
          `INSERT INTO account_verification_tokens (id, customer_id, token_type, token_hash, expires_at)
           VALUES (?, ?, 'password_reset', ?, ?)`
        )
          .bind(`tok_${crypto.randomUUID()}`, cust.id, tokenHash, expiresAt)
          .run();
      }
    }

    if (target) {
      const reqId = `prq_${crypto.randomUUID()}`;
      await c.env.DB_CONTROL.batch([
        c.env.DB_CONTROL.prepare(
          `INSERT INTO password_reset_requests
           (id, user_id, user_role, actor_kind, user_name, email, username, phone, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`
        ).bind(reqId, target.userId, target.userRole, target.actorKind, target.userName, target.email, target.username, target.phone),
        c.env.DB_CONTROL.prepare(
          `INSERT INTO admin_notifications (id, title, message, notif_type, related_id)
           VALUES (?, ?, ?, 'password_reset_request', ?)`
        ).bind(
          `notif_${crypto.randomUUID()}`,
          `🔑 Password Reset (${target.userRole.toUpperCase()})`,
          `${target.userName} (${target.email}) requested a temporary WhatsApp password.`,
          reqId
        ),
      ]);
      await publishRealtimeEvent(c.env, 'admin:all', 'PASSWORD_RESET_REQUESTED', {
        id: reqId,
        userName: target.userName,
        email: target.email,
        userRole: target.userRole,
      });
    }

    // Never leak whether email/username exists
    return c.json(
      okEnvelope(
        {
          message:
            'If your account exists, your password reset request has been sent to Admin. You will receive a one-time temporary password on your registered WhatsApp number.',
          ...(c.env.CASHFREE_ENV === 'sandbox' && resetToken ? { sandboxResetToken: resetToken } : {}),
        },
        c.get('requestId')
      )
    );
  });

  // Mandatory New Password Setup Right After One-Time Temporary Password Login (ALL Roles & Portals)
  app.post('/auth/force-change-password', async (c) => {
    const session = c.get('session');
    if (!session) {
      throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    }
    const body = forceChangePasswordSchema.parse(await c.req.json());
    const newPassword = body.newPassword;

    let currentHash = '';
    let currentSalt = '';
    if (session.kind === 'staff') {
      const row = await c.env.DB_CONTROL.prepare('SELECT password_hash, password_salt FROM admin_users WHERE id = ?')
        .bind(session.sub)
        .first<{ password_hash: string; password_salt: string }>();
      if (!row) throw new AppError('Account not found.', 404, 'NOT_FOUND');
      currentHash = row.password_hash;
      currentSalt = row.password_salt;
    } else if (session.kind === 'seller') {
      const row = await c.env.DB_CONTROL.prepare('SELECT password_hash, password_salt FROM store_profiles WHERE id = ?')
        .bind(session.sub)
        .first<{ password_hash: string; password_salt: string }>();
      if (!row) throw new AppError('Seller account not found.', 404, 'NOT_FOUND');
      currentHash = row.password_hash;
      currentSalt = row.password_salt;
    } else if (session.kind === 'verifier') {
      const row = await c.env.DB_CONTROL.prepare('SELECT password_hash, password_salt FROM seller_verifiers WHERE id = ?')
        .bind(session.sub)
        .first<{ password_hash: string; password_salt: string }>();
      if (!row) throw new AppError('Verifier account not found.', 404, 'NOT_FOUND');
      currentHash = row.password_hash;
      currentSalt = row.password_salt;
    } else {
      const row = await c.env.DB_CUSTOMERS.prepare('SELECT password_hash, password_salt FROM customers WHERE id = ?')
        .bind(session.sub)
        .first<{ password_hash: string; password_salt: string }>();
      if (!row) throw new AppError('Customer account not found.', 404, 'NOT_FOUND');
      currentHash = row.password_hash;
      currentSalt = row.password_salt;
    }

    if (await verifyPassword(newPassword, currentHash, currentSalt)) {
      throw new AppError('Your new password must be different from your temporary password.', 400, 'SAME_AS_TEMP_PASSWORD');
    }

    const { hash, salt } = await hashPassword(newPassword);
    const ip = c.req.header('CF-Connecting-IP') ?? null;
    const ua = c.req.header('User-Agent') ?? 'Browser';
    const maxAge = PERSISTENT_SESSION_MAX_AGE_SEC;
    const newSid = `${session.kind[0]}sess_${crypto.randomUUID()}`;
    const newToken = await signSessionToken(
      {
        sub: session.sub,
        sid: newSid,
        email: session.email,
        name: session.name,
        role: session.role,
        kind: session.kind,
        storeId: session.storeId ?? null,
        permissions: session.permissions,
        mustChangePassword: false,
        exp: Date.now() + maxAge * 1000,
      },
      await resolveSessionSecret(c.env)
    );
    const tokenHash = await sha256Hex(newToken);
    const expiresAt = new Date(Date.now() + maxAge * 1000).toISOString();

    if (session.kind === 'customer') {
      await c.env.DB_CUSTOMERS.batch([
        c.env.DB_CUSTOMERS.prepare(
          'UPDATE customers SET password_hash = ?, password_salt = ?, must_change_password = 0, temp_password_claimed = 0, temp_password_issued_at = NULL WHERE id = ?'
        ).bind(hash, salt, session.sub),
        c.env.DB_CUSTOMERS.prepare(
          `UPDATE customer_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE customer_id = ?`
        ).bind(session.sub),
        c.env.DB_CUSTOMERS.prepare(
          `INSERT INTO customer_sessions (id, customer_id, token_hash, ip_address, expires_at) VALUES (?, ?, ?, ?, ?)`
        ).bind(newSid, session.sub, tokenHash, ip, expiresAt),
      ]);
    } else if (session.kind === 'staff') {
      await c.env.DB_CONTROL.batch([
        c.env.DB_CONTROL.prepare(
          'UPDATE admin_users SET password_hash = ?, password_salt = ?, must_change_password = 0, temp_password_claimed = 0, temp_password_issued_at = NULL WHERE id = ?'
        ).bind(hash, salt, session.sub),
        c.env.DB_CONTROL.prepare(
          `UPDATE admin_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE admin_user_id = ?`
        ).bind(session.sub),
        c.env.DB_CONTROL.prepare(
          `INSERT INTO admin_sessions (id, admin_user_id, token_hash, device_label, ip_address, expires_at) VALUES (?, ?, ?, ?, ?, ?)`
        ).bind(newSid, session.sub, tokenHash, ua, ip, expiresAt),
      ]);
    } else {
      const table = session.kind === 'seller' ? 'store_profiles' : 'seller_verifiers';
      await c.env.DB_CONTROL.batch([
        c.env.DB_CONTROL.prepare(
          `UPDATE ${table} SET password_hash = ?, password_salt = ?, must_change_password = 0, temp_password_claimed = 0, temp_password_issued_at = NULL WHERE id = ?`
        ).bind(hash, salt, session.sub),
        c.env.DB_CONTROL.prepare(
          `UPDATE portal_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE actor_id = ?`
        ).bind(session.sub),
        c.env.DB_CONTROL.prepare(
          `INSERT INTO portal_sessions (id, actor_id, actor_kind, token_hash, device_label, ip_address, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(newSid, session.sub, session.kind, tokenHash, ua, ip, expiresAt),
      ]);
    }

    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE password_reset_requests
         SET status = 'COMPLETED', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE user_id = ? AND status IN ('PENDING', 'TEMP_SENT')`
      ).bind(session.sub),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json, ip_address)
         VALUES (?, ?, ?, 'FORCE_PASSWORD_CHANGED', ?, ?, '{}', ?)`
      ).bind(`aud_${crypto.randomUUID()}`, session.sub, session.role, session.kind, session.sub, ip),
    ]);

    const redirectTo =
      session.role === 'seller'
        ? '/?view=seller'
        : session.role === 'verifier' || session.role === 'payment_verifier'
          ? '/verifier/'
          : session.kind === 'staff'
            ? '/admin/'
            : '/';

    setSessionCookies(c, newToken, maxAge);
    return c.json(
      okEnvelope(
        {
          passwordUpdated: true,
          user: { ...session, sid: newSid, mustChangePassword: false },
          token: newToken,
          redirectTo,
        },
        c.get('requestId')
      )
    );
  });

  app.post('/auth/password-reset/confirm', async (c) => {
    const body = passwordResetConfirmSchema.parse(await c.req.json());
    const tokenHash = await sha256Hex(body.token);
    const rec = await c.env.DB_CUSTOMERS.prepare(
      `SELECT id, customer_id, expires_at, used_at FROM account_verification_tokens
       WHERE token_hash = ? AND token_type = 'password_reset'`
    )
      .bind(tokenHash)
      .first<{ id: string; customer_id: string; expires_at: string; used_at: string | null }>();

    if (!rec || rec.used_at || new Date(rec.expires_at).getTime() < Date.now()) {
      throw new AppError('Reset token is invalid or expired.', 400, 'INVALID_RESET_TOKEN');
    }

    const { hash, salt } = await hashPassword(body.newPassword);
    await c.env.DB_CUSTOMERS.batch([
      c.env.DB_CUSTOMERS.prepare('UPDATE customers SET password_hash = ?, password_salt = ? WHERE id = ?').bind(
        hash,
        salt,
        rec.customer_id
      ),
      c.env.DB_CUSTOMERS.prepare(
        `UPDATE account_verification_tokens SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(rec.id),
      c.env.DB_CUSTOMERS.prepare(
        `UPDATE customer_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE customer_id = ?`
      ).bind(rec.customer_id),
    ]);

    return c.json(okEnvelope({ passwordUpdated: true }, c.get('requestId')));
  });

  // One-time Super Admin Bootstrap (only allowed when 0 super_admin accounts exist)
  app.get('/auth/staff/bootstrap-status', async (c) => {
    const existing = await c.env.DB_CONTROL.prepare(
      "SELECT id FROM admin_users WHERE role_code = 'super_admin' LIMIT 1"
    ).first();
    return c.json(okEnvelope({ superAdminExists: Boolean(existing) }, c.get('requestId')));
  });

  app.post('/auth/staff/bootstrap', async (c) => {
    const existing = await c.env.DB_CONTROL.prepare(
      "SELECT id FROM admin_users WHERE role_code = 'super_admin' LIMIT 1"
    ).first();
    if (existing) {
      throw new AppError('Super Admin already exists.', 409, 'BOOTSTRAP_ALREADY_DONE');
    }
    const raw = (await c.req.json()) as { name?: string; email?: string; password?: string };
    const email = (raw.email ?? '').trim().toLowerCase();
    const name = (raw.name ?? 'VKSHOP Super Admin').trim();
    const password = raw.password ?? '';
    if (!email || password.length < 10) {
      throw new AppError('Valid email and password (min 10 chars) required.', 400, 'INVALID_BOOTSTRAP');
    }

    const id = `adm_${crypto.randomUUID()}`;
    const { hash, salt } = await hashPassword(password);
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO admin_users (id, name, email, role_code, password_hash, password_salt)
       VALUES (?, ?, ?, 'super_admin', ?, ?)`
    )
      .bind(id, name, email, hash, salt)
      .run();

    const sessionId = `asess_${crypto.randomUUID()}`;
    const token = await signSessionToken(
      {
        sub: id,
        sid: sessionId,
        email,
        name,
        role: 'super_admin',
        kind: 'staff',
        exp: Date.now() + PERSISTENT_SESSION_MS,
      },
      await resolveSessionSecret(c.env)
    );
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO admin_sessions (id, admin_user_id, token_hash, device_label, ip_address, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(
        sessionId,
        id,
        await sha256Hex(token),
        c.req.header('User-Agent') ?? 'Browser',
        c.req.header('CF-Connecting-IP') ?? null,
        new Date(Date.now() + PERSISTENT_SESSION_MS).toISOString()
      )
      .run();

    setSessionCookies(c, token, PERSISTENT_SESSION_MAX_AGE_SEC);
    return c.json(okEnvelope({ user: { id, name, email, role: 'super_admin' }, token }, c.get('requestId')), 201);
  });

  // Staff Login (delegates to shared completeStaffLogin helper)
  app.post('/auth/staff/login', async (c) => {
    const body = loginSchema.parse(await c.req.json());
    const staff = await c.env.DB_CONTROL.prepare(
      `SELECT id, name, email, role_code, password_hash, password_salt, mfa_enabled, mfa_secret, is_active, failed_login_count, locked_until
       FROM admin_users WHERE email = ?`
    )
      .bind(body.email)
      .first<StaffRow>();

    if (!staff) {
      throw new AppError('Invalid staff credentials.', 401, 'INVALID_CREDENTIALS');
    }
    const result = await completeStaffLogin({
      env: c.env,
      staff,
      password: body.password,
      totpCode: body.totpCode,
      ip: c.req.header('CF-Connecting-IP') ?? null,
      userAgent: c.req.header('User-Agent') ?? 'Browser',
    });
    setSessionCookies(c, result.token, result.maxAge);
    return c.json(okEnvelope({ user: result.user, token: result.token }, c.get('requestId')));
  });

  app.post('/auth/staff/mfa/setup', async (c) => {
    const session = c.get('session');
    if (!session || session.kind !== 'staff') {
      throw new AppError('Staff authentication required.', 401, 'UNAUTHORIZED');
    }
    const secret = generateTotpSecret();
    await c.env.DB_CONTROL.prepare('UPDATE admin_users SET mfa_secret = ?, mfa_enabled = 1 WHERE id = ?')
      .bind(secret, session.sub)
      .run();
    return c.json(
      okEnvelope(
        {
          mfaEnabled: true,
          otpauthUri: `otpauth://totp/VKSHOP:${encodeURIComponent(session.email)}?secret=${secret}&issuer=VKSHOP`,
          secret,
        },
        c.get('requestId')
      )
    );
  });

  app.post('/auth/logout', async (c) => {
    const session = c.get('session');
    if (session) {
      if (session.kind === 'staff') {
        await c.env.DB_CONTROL.prepare(
          `UPDATE admin_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
        )
          .bind(session.sid)
          .run();
      } else if (session.kind === 'seller' || session.kind === 'verifier') {
        await c.env.DB_CONTROL.prepare(
          `UPDATE portal_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
        )
          .bind(session.sid)
          .run();
      } else {
        await c.env.DB_CUSTOMERS.prepare(
          `UPDATE customer_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
        )
          .bind(session.sid)
          .run();
      }
    }
    setSessionCookies(c, '', 0);
    return c.json(okEnvelope({ loggedOut: true }, c.get('requestId')));
  });

  app.get('/auth/me', async (c) => {
    return c.json(okEnvelope({ user: c.get('session') }, c.get('requestId')));
  });

  // Customer Profile, Addresses, Wishlist, Support
  app.get('/customers/me', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const profile = await c.env.DB_CUSTOMERS.prepare(
      'SELECT id, full_name, email, phone, is_email_verified, created_at FROM customers WHERE id = ?'
    )
      .bind(session.sub)
      .first();
    const prefs = await c.env.DB_CUSTOMERS.prepare('SELECT * FROM customer_preferences WHERE customer_id = ?')
      .bind(session.sub)
      .first();
    const addresses = await c.env.DB_CUSTOMERS.prepare(
      'SELECT * FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC'
    )
      .bind(session.sub)
      .all();
    return c.json(
      okEnvelope(
        { profile, preferences: prefs, addresses: addresses.results ?? [] },
        c.get('requestId')
      )
    );
  });

  app.patch('/customers/me', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const body = (await c.req.json()) as { fullName?: string; phone?: string; language?: 'en' | 'ta' };
    if (body.fullName) {
      await c.env.DB_CUSTOMERS.prepare('UPDATE customers SET full_name = ?, phone = COALESCE(?, phone) WHERE id = ?')
        .bind(body.fullName.trim(), body.phone ?? null, session.sub)
        .run();
    }
    if (body.language === 'en' || body.language === 'ta') {
      await c.env.DB_CUSTOMERS.prepare(
        'UPDATE customer_preferences SET language = ? WHERE customer_id = ?'
      )
        .bind(body.language, session.sub)
        .run();
    }
    return c.json(okEnvelope({ updated: true }, c.get('requestId')));
  });

  app.get('/customers/addresses', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const rows = await c.env.DB_CUSTOMERS.prepare(
      'SELECT * FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC'
    )
      .bind(session.sub)
      .all();
    return c.json(okEnvelope({ addresses: rows.results ?? [] }, c.get('requestId')));
  });

  app.post('/customers/addresses', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const addr = addressSchema.parse(await c.req.json());
    const id = `addr_${crypto.randomUUID()}`;
    const countRow = await c.env.DB_CUSTOMERS.prepare(
      'SELECT COUNT(*) AS cnt FROM customer_addresses WHERE customer_id = ?'
    )
      .bind(session.sub)
      .first<{ cnt: number }>();
    const makeDefault = addr.isDefault || (countRow?.cnt ?? 0) === 0;
    if (makeDefault) {
      await c.env.DB_CUSTOMERS.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?')
        .bind(session.sub)
        .run();
    }
    await c.env.DB_CUSTOMERS.prepare(
      `INSERT INTO customer_addresses
       (id, customer_id, label, recipient_name, phone, line1, line2, city, state, postal_code, is_default,
        door_no, street, village_city, post_name, taluk_name, district, landmark, contact_number)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        session.sub,
        addr.label,
        addr.recipientName,
        addr.phone,
        addr.line1,
        addr.line2 ?? null,
        addr.city,
        addr.state,
        addr.postalCode,
        makeDefault ? 1 : 0,
        addr.doorNo ?? '',
        addr.street ?? '',
        addr.villageCity ?? addr.city,
        addr.postName ?? '',
        addr.talukName ?? '',
        addr.district ?? addr.city,
        addr.landmark ?? '',
        addr.contactNumber ?? addr.phone
      )
      .run();
    const created = await c.env.DB_CUSTOMERS.prepare('SELECT * FROM customer_addresses WHERE id = ?')
      .bind(id)
      .first();
    return c.json(okEnvelope({ id, address: created, ...addr, isDefault: makeDefault }, c.get('requestId')), 201);
  });

  const handleUpdateAddress = async (c: {
    get: (k: 'session' | 'requestId') => unknown;
    env: VkshopEnv;
    req: { param: (k: string) => string; json: () => Promise<unknown> };
    json: (d: unknown, s?: number) => Response;
  }) => {
    const session = c.get('session') as GatewayVariables['session'];
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const addrId = c.req.param('id');
    const existing = await c.env.DB_CUSTOMERS.prepare(
      'SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ?'
    )
      .bind(addrId, session.sub)
      .first<Record<string, unknown>>();
    if (!existing) throw new AppError('Saved address not found.', 404, 'ADDRESS_NOT_FOUND');

    const parsed = addressSchema.parse(await c.req.json());
    if (parsed.isDefault) {
      await c.env.DB_CUSTOMERS.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?')
        .bind(session.sub)
        .run();
    }
    await c.env.DB_CUSTOMERS.prepare(
      `UPDATE customer_addresses
       SET label = ?, recipient_name = ?, phone = ?, line1 = ?, line2 = ?, city = ?, state = ?, postal_code = ?,
           is_default = ?, door_no = ?, street = ?, village_city = ?, post_name = ?, taluk_name = ?,
           district = ?, landmark = ?, contact_number = ?
       WHERE id = ? AND customer_id = ?`
    )
      .bind(
        parsed.label,
        parsed.recipientName,
        parsed.phone,
        parsed.line1,
        parsed.line2 ?? null,
        parsed.city,
        parsed.state,
        parsed.postalCode,
        parsed.isDefault ? 1 : Number(existing.is_default ?? 0),
        parsed.doorNo ?? '',
        parsed.street ?? '',
        parsed.villageCity ?? parsed.city,
        parsed.postName ?? '',
        parsed.talukName ?? '',
        parsed.district ?? parsed.city,
        parsed.landmark ?? '',
        parsed.contactNumber ?? parsed.phone,
        addrId,
        session.sub
      )
      .run();

    const updated = await c.env.DB_CUSTOMERS.prepare('SELECT * FROM customer_addresses WHERE id = ?')
      .bind(addrId)
      .first();
    return c.json(okEnvelope({ id: addrId, address: updated }, String(c.get('requestId'))));
  };
  app.put('/customers/addresses/:id', handleUpdateAddress);
  app.patch('/customers/addresses/:id', handleUpdateAddress);

  app.post('/customers/addresses/:id/default', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const addrId = c.req.param('id');
    const existing = await c.env.DB_CUSTOMERS.prepare(
      'SELECT id FROM customer_addresses WHERE id = ? AND customer_id = ?'
    )
      .bind(addrId, session.sub)
      .first();
    if (!existing) throw new AppError('Saved address not found.', 404, 'ADDRESS_NOT_FOUND');

    await c.env.DB_CUSTOMERS.batch([
      c.env.DB_CUSTOMERS.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?').bind(session.sub),
      c.env.DB_CUSTOMERS.prepare('UPDATE customer_addresses SET is_default = 1 WHERE id = ? AND customer_id = ?').bind(addrId, session.sub),
    ]);
    return c.json(okEnvelope({ id: addrId, isDefault: true }, c.get('requestId')));
  });

  app.delete('/customers/addresses/:id', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const addrId = c.req.param('id');
    const existing = await c.env.DB_CUSTOMERS.prepare(
      'SELECT id, is_default FROM customer_addresses WHERE id = ? AND customer_id = ?'
    )
      .bind(addrId, session.sub)
      .first<{ id: string; is_default: number }>();
    if (!existing) throw new AppError('Saved address not found.', 404, 'ADDRESS_NOT_FOUND');

    await c.env.DB_CUSTOMERS.prepare('DELETE FROM customer_addresses WHERE id = ? AND customer_id = ?')
      .bind(addrId, session.sub)
      .run();

    if (existing.is_default === 1) {
      const next = await c.env.DB_CUSTOMERS.prepare(
        'SELECT id FROM customer_addresses WHERE customer_id = ? ORDER BY created_at DESC LIMIT 1'
      )
        .bind(session.sub)
        .first<{ id: string }>();
      if (next) {
        await c.env.DB_CUSTOMERS.prepare('UPDATE customer_addresses SET is_default = 1 WHERE id = ?').bind(next.id).run();
      }
    }
    return c.json(okEnvelope({ deleted: true, id: addrId }, c.get('requestId')));
  });

  app.post('/customers/wallet/topup', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const body = (await c.req.json()) as { amountRupees?: number; amountPaise?: number };
    const amountPaise = body.amountPaise
      ? Math.round(Number(body.amountPaise))
      : Math.round(Number(body.amountRupees || 0) * 100);
    if (!Number.isFinite(amountPaise) || amountPaise < 1000 || amountPaise > 10_000_000) {
      throw new AppError('Wallet top-up amount must be between ₹10 and ₹1,00,000.', 400, 'INVALID_AMOUNT');
    }

    const [cust, upiRow] = await Promise.all([
      c.env.DB_CUSTOMERS.prepare('SELECT id, full_name, email, phone FROM customers WHERE id = ?')
        .bind(session.sub)
        .first<{ id: string; full_name: string; email: string; phone: string | null }>(),
      c.env.DB_CONTROL.prepare(
        "SELECT is_enabled, public_config_json FROM payment_provider_configs WHERE provider = 'direct_upi'"
      ).first<{ is_enabled: number; public_config_json: string }>(),
    ]);
    if (!cust) throw new AppError('Customer not found.', 404, 'CUSTOMER_NOT_FOUND');

    const cfg: DirectUpiConfig = upiRow?.public_config_json
      ? (JSON.parse(upiRow.public_config_json) as DirectUpiConfig)
      : {
          upiId: 'vkshop@upi',
          merchantName: 'VKSHOP INDIA',
          storeName: 'VKSHOP Official',
          manualVerificationEnabled: true,
          minAmountPaise: 1000,
          maxAmountPaise: 10_000_000,
          expiryMinutes: 20,
          instructions: 'Scan QR or tap GPay/PhonePe and submit your 12-digit UTR for verification.',
        };

    const orderId = `ord_topup_${crypto.randomUUID()}`;
    const orderNumber = `WAL-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
    const paymentId = `pay_${crypto.randomUUID()}`;
    const verifId = `ver_${crypto.randomUUID()}`;
    const upiUri = buildUpiPaymentUri({
      upiId: cfg.upiId,
      merchantName: cfg.merchantName,
      amountPaise,
      orderReference: orderNumber,
    });
    const qrSvg = await generateDynamicUpiQrSvg(upiUri);
    const expiresAt = new Date(Date.now() + (cfg.expiryMinutes || 20) * 60_000).toISOString();

    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare(
        `INSERT INTO orders
         (id, order_number, customer_id, customer_name, customer_email, shipping_address_json,
          subtotal_paise, discount_paise, tax_paise, shipping_paise, total_paise, currency,
          payment_method, payment_channel, payment_status, order_status, delivery_stage,
          seller_id, tracking_number, courier_partner, admin_verified_status, seller_acceptance_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, 'INR', 'direct_upi', 'wallet_topup', 'PENDING', 'PAYMENT_PENDING', 'Wallet Top-Up Initiated', 'platform-wallet', ?, 'VKSHOP Wallet', 'PENDING', 'ACCEPTED')`
      ).bind(
        orderId,
        orderNumber,
        cust.id,
        cust.full_name,
        cust.email,
        JSON.stringify({ recipientName: cust.full_name, phone: cust.phone || '', label: 'Wallet Top-Up' }),
        amountPaise,
        amountPaise,
        orderNumber
      ),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, NULL, 'PAYMENT_PENDING', ?, ?)`
      ).bind(`osh_${crypto.randomUUID()}`, orderId, cust.id, `Wallet Top-Up requested for ${formatINR(amountPaise)}`),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO payments (id, order_id, customer_id, provider, amount_paise, currency, status, upi_uri, expires_at)
         VALUES (?, ?, ?, 'direct_upi', ?, 'INR', 'CREATED', ?, ?)`
      ).bind(paymentId, orderId, cust.id, amountPaise, upiUri, expiresAt),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO payment_verifications (id, payment_id, order_id, customer_id, utr_number, customer_note, verification_status)
         VALUES (?, ?, ?, ?, ?, 'Wallet Top-Up — awaiting UTR submission', 'PENDING')`
      ).bind(verifId, paymentId, orderId, cust.id, `AWAITING-UTR-${orderNumber}`),
    ]);

    await publishRealtimeEvent(c.env, 'verifier', 'NEW_PENDING_VERIFICATION', {
      verificationId: verifId,
      orderId,
      orderNumber,
      amountPaise,
      paymentChannel: 'wallet_topup',
      customerName: cust.full_name,
    });

    return c.json(
      okEnvelope(
        {
          orderId,
          orderNumber,
          paymentId,
          amountPaise,
          amountFormatted: formatINR(amountPaise),
          upiId: cfg.upiId,
          merchantName: cfg.merchantName,
          instructions: cfg.instructions,
          upiUri,
          qrSvg,
          expiresAt,
        },
        c.get('requestId')
      ),
      201
    );
  });

  app.get('/customers/dashboard', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const [walletRes, rewardsRes, addressesRes, wishlistRes, ticketsRes, recentRes, ordersRes, topupsRes, complaintsRes, rewardSetRow] =
      await Promise.all([
        c.env.DB_CUSTOMERS.prepare('SELECT * FROM wallet_transactions WHERE customer_id = ? ORDER BY created_at DESC LIMIT 50')
          .bind(session.sub)
          .all<{ amount_paise: number; tx_type: 'credit' | 'debit' }>(),
        c.env.DB_CUSTOMERS.prepare('SELECT * FROM reward_points WHERE customer_id = ? ORDER BY created_at DESC LIMIT 50')
          .bind(session.sub)
          .all<{ points: number; tx_type: 'credit' | 'debit' }>(),
        c.env.DB_CUSTOMERS.prepare('SELECT * FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC')
          .bind(session.sub)
          .all(),
        c.env.DB_CUSTOMERS.prepare('SELECT product_id, created_at FROM customer_wishlists WHERE customer_id = ? ORDER BY created_at DESC')
          .bind(session.sub)
          .all(),
        c.env.DB_CUSTOMERS.prepare('SELECT * FROM support_tickets WHERE customer_id = ? ORDER BY created_at DESC LIMIT 30')
          .bind(session.sub)
          .all(),
        c.env.DB_CUSTOMERS.prepare('SELECT product_id, viewed_at FROM recently_viewed WHERE customer_id = ? ORDER BY viewed_at DESC LIMIT 10')
          .bind(session.sub)
          .all(),
        c.env.DB_ORDERS.prepare(
          `SELECT o.*,
                  pv.decision_reason AS payment_rejection_reason,
                  pv.verification_status AS payment_verification_status,
                  pv.verifier_name AS payment_verifier_name,
                  (SELECT rr.status FROM return_requests rr WHERE rr.order_id = o.id ORDER BY rr.created_at DESC LIMIT 1) AS return_status,
                  (SELECT rr.reason FROM return_requests rr WHERE rr.order_id = o.id ORDER BY rr.created_at DESC LIMIT 1) AS return_reason,
                  (SELECT rr.admin_note FROM return_requests rr WHERE rr.order_id = o.id ORDER BY rr.created_at DESC LIMIT 1) AS return_admin_note,
                  (SELECT osh.note FROM order_status_history osh WHERE osh.order_id = o.id ORDER BY osh.created_at DESC LIMIT 1) AS latest_status_note
           FROM orders o
           LEFT JOIN payment_verifications pv ON pv.order_id = o.id
           WHERE o.customer_id = ? AND o.payment_channel != 'wallet_topup'
           ORDER BY o.created_at DESC
           LIMIT 50`
        )
          .bind(session.sub)
          .all<Record<string, unknown>>(),
        c.env.DB_ORDERS.prepare(
          `SELECT o.id, o.order_number, o.total_paise, o.payment_status, o.order_status, o.delivery_stage, o.created_at,
                  p.id AS payment_id, pv.utr_number, pv.verification_status, pv.decision_reason
           FROM orders o
           LEFT JOIN payments p ON p.order_id = o.id
           LEFT JOIN payment_verifications pv ON pv.order_id = o.id
           WHERE o.customer_id = ? AND o.payment_channel = 'wallet_topup'
           ORDER BY o.created_at DESC LIMIT 30`
        )
          .bind(session.sub)
          .all(),
        c.env.DB_CONTROL.prepare(
          `SELECT cmp.*, sp.store_name
           FROM complaints cmp
           LEFT JOIN store_profiles sp ON sp.id = cmp.seller_id
           WHERE cmp.customer_id = ? ORDER BY cmp.created_at DESC LIMIT 50`
        )
          .bind(session.sub)
          .all(),
        c.env.DB_CONTROL.prepare("SELECT setting_value_json FROM system_settings WHERE setting_key = 'reward_settings'")
          .first<{ setting_value_json: string }>(),
      ]);

    const walletBalancePaise = (walletRes.results ?? []).reduce(
      (sum, t) => (t.tx_type === 'credit' ? sum + t.amount_paise : sum - t.amount_paise),
      0
    );
    const rewardPointsBalance = (rewardsRes.results ?? []).reduce(
      (sum, t) => (t.tx_type === 'credit' ? sum + t.points : sum - t.points),
      0
    );
    const rewardSettings = rewardSetRow?.setting_value_json
      ? (JSON.parse(rewardSetRow.setting_value_json) as Record<string, unknown>)
      : { enableRewards: true, pointsPer100Inr: 1, pointValuePaise: 100, maxRedeemPercent: 100, minOrderForRewardsPaise: 0 };

    const orderNumberById = new Map<string, string>(
      ((ordersRes.results ?? []) as Array<Record<string, unknown>>).map((o) => [String(o.id), String(o.order_number || '')])
    );
    const enrichedComplaints = ((complaintsRes.results ?? []) as Array<Record<string, unknown>>).map((cmp) => ({
      ...cmp,
      order_number: cmp.order_id ? (orderNumberById.get(String(cmp.order_id)) ?? null) : null,
    }));

    return c.json(
      okEnvelope(
        {
          walletBalancePaise: Math.max(0, walletBalancePaise),
          walletTransactions: walletRes.results ?? [],
          walletTopups: topupsRes.results ?? [],
          rewardPointsBalance: Math.max(0, rewardPointsBalance),
          rewardTransactions: rewardsRes.results ?? [],
          rewardSettings,
          addresses: addressesRes.results ?? [],
          wishlist: wishlistRes.results ?? [],
          tickets: ticketsRes.results ?? [],
          recentlyViewed: recentRes.results ?? [],
          orders: ordersRes.results ?? [],
          complaints: enrichedComplaints,
        },
        c.get('requestId')
      )
    );
  });

  app.post('/customers/complaints', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as { sellerId?: string; orderId?: string; subject: string; description: string };
    if (!body.subject?.trim() || !body.description?.trim()) {
      throw new AppError('Subject and description required.', 400, 'INVALID_COMPLAINT');
    }
    let resolvedSellerId = body.sellerId || null;
    let orderNumber = body.orderId || 'GENERAL';
    if (body.orderId) {
      const ord = await c.env.DB_ORDERS.prepare('SELECT id, order_number, seller_id FROM orders WHERE id = ? OR order_number = ?')
        .bind(body.orderId, body.orderId)
        .first<{ id: string; order_number: string; seller_id: string | null }>();
      if (ord) {
        orderNumber = ord.order_number;
        if (!resolvedSellerId) resolvedSellerId = ord.seller_id;
      }
    }
    const cust = await c.env.DB_CUSTOMERS.prepare('SELECT email, phone FROM customers WHERE id = ?')
      .bind(session.sub)
      .first<{ email: string | null; phone: string | null }>();
    const store = resolvedSellerId
      ? await c.env.DB_CONTROL.prepare('SELECT id, store_name, store_contact FROM store_profiles WHERE id = ?')
          .bind(resolvedSellerId)
          .first<{ id: string; store_name: string; store_contact: string }>()
      : null;

    const id = `cmp_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `INSERT INTO complaints (id, customer_id, customer_name, customer_email, customer_phone, seller_id, order_id, subject, description)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        id,
        session.sub,
        session.name,
        cust?.email ?? session.email,
        cust?.phone ?? null,
        resolvedSellerId,
        body.orderId ?? null,
        body.subject.trim(),
        body.description.trim()
      ),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO admin_notifications (id, title, message, notif_type, related_id)
         VALUES (?, 'Order Complaint Raised', ?, 'complaint_raised', ?)`
      ).bind(`notif_${crypto.randomUUID()}`, `${session.name} raised complaint on #${orderNumber}: ${body.subject.trim()}`, id),
    ]);

    const waPromises: Array<Promise<unknown>> = [
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'COMPLAINT_RAISED',
        orderId: body.orderId || id,
        orderNumber,
        customerId: session.sub,
        customerName: session.name,
        customerPhone: cust?.phone ?? null,
        sellerId: resolvedSellerId,
        messageText: `VKSHOP Complaint Registered (#${orderNumber}): "${body.subject.trim()}" — Our Super Admin and Seller (${store?.store_name || 'Concern Store'}) have been notified.`,
        metadata: { complaintId: id, target: 'customer_and_admin' },
      }),
      publishRealtimeEvent(c.env, 'admin:all', 'COMPLAINT_RAISED', { id, orderId: body.orderId, orderNumber, sellerId: resolvedSellerId }),
    ];
    if (store) {
      waPromises.push(
        enqueueLiveWhatsAppActivity(c.env, {
          eventType: 'COMPLAINT_RAISED',
          orderId: body.orderId || id,
          orderNumber,
          customerName: store.store_name,
          customerPhone: store.store_contact,
          sellerId: store.id,
          messageText: `VKSHOP Seller Alert: Customer ${session.name} raised a complaint on order #${orderNumber}: "${body.subject.trim()}" - ${body.description.trim()}. Please review & reply from your Seller Portal.`,
          metadata: { complaintId: id, target: 'seller' },
        }),
        publishRealtimeEvent(c.env, `seller:${store.id}`, 'COMPLAINT_RAISED', { id, orderId: body.orderId, orderNumber, subject: body.subject.trim() })
      );
    }
    await Promise.all(waPromises);
    return c.json(okEnvelope({ id, status: 'Open', sellerId: resolvedSellerId }, c.get('requestId')), 201);
  });

  app.get('/customers/wishlist', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const rows = await c.env.DB_CUSTOMERS.prepare(
      'SELECT product_id, created_at FROM customer_wishlists WHERE customer_id = ? ORDER BY created_at DESC'
    )
      .bind(session.sub)
      .all();
    return c.json(okEnvelope({ items: rows.results ?? [] }, c.get('requestId')));
  });

  app.post('/customers/wishlist/:productId', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const productId = c.req.param('productId');
    await c.env.DB_CUSTOMERS.prepare(
      'INSERT OR IGNORE INTO customer_wishlists (customer_id, product_id) VALUES (?, ?)'
    )
      .bind(session.sub, productId)
      .run();
    return c.json(okEnvelope({ saved: true, productId }, c.get('requestId')), 201);
  });

  app.delete('/customers/wishlist/:productId', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    await c.env.DB_CUSTOMERS.prepare(
      'DELETE FROM customer_wishlists WHERE customer_id = ? AND product_id = ?'
    )
      .bind(session.sub, c.req.param('productId'))
      .run();
    return c.json(okEnvelope({ removed: true }, c.get('requestId')));
  });

  app.post('/customers/support', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as { subject?: string; message?: string; orderId?: string };
    if (!body.subject?.trim() || !body.message?.trim()) {
      throw new AppError('Subject and message are required.', 400, 'INVALID_TICKET');
    }
    const id = `tkt_${crypto.randomUUID()}`;
    await c.env.DB_CUSTOMERS.prepare(
      'INSERT INTO support_tickets (id, customer_id, order_id, subject, message) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(id, session.sub, body.orderId ?? null, body.subject.trim(), body.message.trim())
      .run();
    return c.json(okEnvelope({ ticketId: id, status: 'OPEN' }, c.get('requestId')), 201);
  });

  return app;
}
