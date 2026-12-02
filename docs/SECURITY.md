# VKSHOP Security Controls

- **Password & Token Security**: PBKDF2-SHA256 (100,000 iterations) with per-user random salts; SHA-256 hashed session and password-reset tokens stored in D1; HMAC-SHA256 signed session tokens in `HttpOnly; Secure; SameSite=Lax` cookies.
- **MFA & Brute-Force Protection**: Pure WebCrypto RFC 6238 TOTP MFA for Staff/Admin/Verifier accounts; automatic 15-minute lockout after 5 failed login attempts.
- **RBAC Enforcement**: Server-side permission checks separating `customer`, `payment_verifier`, `admin`, and `super_admin`. Browser-submitted role values are never trusted.
- **Transport & App Hardening**: Strict CORS, Content-Security-Policy, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, parameterized SQL queries, rate limiting, and sanitized error envelopes.
- **Secret Isolation**: API tokens, R2 S3 keys, payment secrets, and signing secrets stay strictly in Cloudflare Worker Secrets / GitHub Secrets.
