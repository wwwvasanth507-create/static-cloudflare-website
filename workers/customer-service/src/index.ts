import {
  generateTotpSecret,
  hashPassword,
  sha256Hex,
  signSessionToken,
  verifyPassword,
  verifyTotpCode,
} from '@vkshop/auth';
import { AppError, okEnvelope } from '@vkshop/shared';
import {
  addressSchema,
  customerRegisterSchema,
  loginSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
} from '@vkshop/validation';
import { Hono } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { resolveSessionSecret } from '../../gateway/src/session-secret.ts';

function cookieHeader(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${maxAgeSeconds}`;
}

interface StaffRow {
  id: string;
  name: string;
  email: string;
  role_code: 'super_admin' | 'admin' | 'payment_verifier';
  password_hash: string;
  password_salt: string;
  mfa_enabled: number;
  mfa_secret: string | null;
  is_active: number;
  failed_login_count: number;
  locked_until: string | null;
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

  const sessionId = `csess_${crypto.randomUUID()}`;
  const token = await signSessionToken(
    {
      sub: customer.id,
      sid: sessionId,
      email: customer.email,
      name: customer.full_name,
      role: 'customer',
      kind: 'customer',
      exp: Date.now() + 24 * 3600 * 1000,
    },
    await resolveSessionSecret(env)
  );
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

  await env.DB_CUSTOMERS.batch([
    env.DB_CUSTOMERS.prepare('UPDATE customers SET failed_login_count = 0, locked_until = NULL WHERE id = ?').bind(
      customer.id
    ),
    env.DB_CUSTOMERS.prepare(
      `INSERT INTO customer_sessions (id, customer_id, token_hash, ip_address, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(sessionId, customer.id, tokenHash, params.ip, expiresAt),
  ]);

  return {
    user: { id: customer.id, name: customer.full_name, fullName: customer.full_name, email: customer.email, role: 'customer' as const },
    token,
    maxAge: 24 * 3600,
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

  const sessionId = `asess_${crypto.randomUUID()}`;
  const token = await signSessionToken(
    {
      sub: staff.id,
      sid: sessionId,
      email: staff.email,
      name: staff.name,
      role: staff.role_code,
      kind: 'staff',
      exp: Date.now() + 12 * 3600 * 1000,
    },
    await resolveSessionSecret(env)
  );

  await env.DB_CONTROL.batch([
    env.DB_CONTROL.prepare(
      `UPDATE admin_users SET failed_login_count = 0, locked_until = NULL, last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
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
      new Date(Date.now() + 12 * 3600 * 1000).toISOString()
    ),
    env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json, ip_address)
       VALUES (?, ?, ?, 'STAFF_LOGIN_SUCCESS', 'admin_user', ?, '{}', ?)`
    ).bind(`aud_${crypto.randomUUID()}`, staff.id, staff.role_code, staff.id, params.ip),
  ]);

  return {
    user: { id: staff.id, name: staff.name, email: staff.email, role: staff.role_code },
    token,
    maxAge: 12 * 3600,
    redirectTo: staff.role_code === 'payment_verifier' ? '/verifier/' : '/admin/',
  };
}

export function createAuthAndCustomerRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Customer Registration
  app.post('/auth/register', async (c) => {
    const body = customerRegisterSchema.parse(await c.req.json());
    const existing = await c.env.DB_CUSTOMERS.prepare('SELECT id FROM customers WHERE email = ?')
      .bind(body.email)
      .first();
    if (existing) {
      throw new AppError('An account with this email already exists.', 409, 'EMAIL_EXISTS');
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
        exp: Date.now() + 24 * 3600 * 1000,
      },
      await resolveSessionSecret(c.env)
    );
    const tokenHash = await sha256Hex(token);
    const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

    await c.env.DB_CUSTOMERS.batch([
      c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO customers (id, full_name, email, phone, password_hash, password_salt)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(customerId, body.fullName, body.email, body.phone ?? null, hash, salt),
      c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO customer_preferences (customer_id, language, currency) VALUES (?, ?, 'INR')`
      ).bind(customerId, body.language),
      c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO customer_sessions (id, customer_id, token_hash, ip_address, expires_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(sessionId, customerId, tokenHash, c.req.header('CF-Connecting-IP') ?? null, expiresAt),
    ]);

    c.header('Set-Cookie', cookieHeader('vkshop_session', token, 24 * 3600));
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

  // Unified Role-Based Login (Customer, Payment Verifier, Admin, Super Admin)
  app.post('/auth/unified-login', async (c) => {
    const body = loginSchema.parse(await c.req.json());
    const ip = c.req.header('CF-Connecting-IP') ?? null;
    const ua = c.req.header('User-Agent') ?? 'Browser';

    const staff = await c.env.DB_CONTROL.prepare(
      `SELECT id, name, email, role_code, password_hash, password_salt, mfa_enabled, mfa_secret, is_active, failed_login_count, locked_until
       FROM admin_users WHERE email = ?`
    )
      .bind(body.email)
      .first<StaffRow>();

    if (staff) {
      const result = await completeStaffLogin({
        env: c.env,
        staff,
        password: body.password,
        totpCode: body.totpCode,
        ip,
        userAgent: ua,
      });
      c.header('Set-Cookie', cookieHeader('vkshop_session', result.token, result.maxAge));
      return c.json(
        okEnvelope({ user: result.user, token: result.token, redirectTo: result.redirectTo }, c.get('requestId'))
      );
    }

    const customer = await c.env.DB_CUSTOMERS.prepare(
      `SELECT id, full_name, email, password_hash, password_salt, is_active, failed_login_count, locked_until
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
      ip,
    });
    c.header('Set-Cookie', cookieHeader('vkshop_session', result.token, result.maxAge));
    return c.json(
      okEnvelope({ user: result.user, token: result.token, redirectTo: result.redirectTo }, c.get('requestId'))
    );
  });

  // Customer Login with brute-force lockout
  app.post('/auth/login', async (c) => {
    const body = loginSchema.parse(await c.req.json());
    const customer = await c.env.DB_CUSTOMERS.prepare(
      `SELECT id, full_name, email, password_hash, password_salt, is_active, failed_login_count, locked_until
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
    c.header('Set-Cookie', cookieHeader('vkshop_session', result.token, result.maxAge));
    return c.json(okEnvelope({ user: result.user, token: result.token }, c.get('requestId')));
  });

  // Password Reset Request & Confirm
  app.post('/auth/password-reset/request', async (c) => {
    const body = passwordResetRequestSchema.parse(await c.req.json());
    const customer = await c.env.DB_CUSTOMERS.prepare('SELECT id FROM customers WHERE email = ?')
      .bind(body.email)
      .first<{ id: string }>();

    let resetToken: string | undefined;
    if (customer) {
      resetToken = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      const tokenHash = await sha256Hex(resetToken);
      const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
      await c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO account_verification_tokens (id, customer_id, token_type, token_hash, expires_at)
         VALUES (?, ?, 'password_reset', ?, ?)`
      )
        .bind(`tok_${crypto.randomUUID()}`, customer.id, tokenHash, expiresAt)
        .run();
    }

    // Never leak whether email exists; in non-production/test environments email provider isn't attached
    return c.json(
      okEnvelope(
        {
          message: 'If the account exists, a password reset link has been issued.',
          ...(c.env.CASHFREE_ENV === 'sandbox' && resetToken ? { sandboxResetToken: resetToken } : {}),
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
        exp: Date.now() + 12 * 3600 * 1000,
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
        new Date(Date.now() + 12 * 3600 * 1000).toISOString()
      )
      .run();

    c.header('Set-Cookie', cookieHeader('vkshop_session', token, 12 * 3600));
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
    c.header('Set-Cookie', cookieHeader('vkshop_session', result.token, result.maxAge));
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
      } else {
        await c.env.DB_CUSTOMERS.prepare(
          `UPDATE customer_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
        )
          .bind(session.sid)
          .run();
      }
    }
    c.header('Set-Cookie', cookieHeader('vkshop_session', '', 0));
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

  app.post('/customers/addresses', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'customer') {
      throw new AppError('Customer authentication required.', 401, 'UNAUTHORIZED');
    }
    const addr = addressSchema.parse(await c.req.json());
    const id = `addr_${crypto.randomUUID()}`;
    if (addr.isDefault) {
      await c.env.DB_CUSTOMERS.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?')
        .bind(session.sub)
        .run();
    }
    await c.env.DB_CUSTOMERS.prepare(
      `INSERT INTO customer_addresses
       (id, customer_id, label, recipient_name, phone, line1, line2, city, state, postal_code, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        addr.isDefault ? 1 : 0
      )
      .run();
    return c.json(okEnvelope({ id, ...addr }, c.get('requestId')), 201);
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
