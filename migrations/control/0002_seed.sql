-- VKSHOP CONTROL DATABASE: Seed 0002
INSERT OR IGNORE INTO admin_roles (id, role_code, display_name, permissions_json) VALUES
  ('role-super-admin', 'super_admin', 'Super Administrator', '["*"]'),
  ('role-admin', 'admin', 'Store Administrator', '["catalog:*","orders:read","orders:update","inventory:*","customers:read","coupons:*","analytics:read"]'),
  ('role-verifier', 'payment_verifier', 'Payment Verifier', '["payments:read","payments:verify","payments:reject","payments:escalate"]');

INSERT OR IGNORE INTO system_settings (setting_key, setting_value_json, updated_by) VALUES
  ('store_profile', '{"brand":"VKSHOP","country":"India","currency":"INR","timezone":"Asia/Kolkata","languages":["en","ta"],"freeShippingThresholdPaise":99900,"standardShippingPaise":4900}', 'system'),
  ('security_policy', '{"maxFailedLogins":5,"lockoutMinutes":15,"sessionTtlHours":24,"requireVerifierMfa":false}', 'system');

INSERT OR IGNORE INTO payment_provider_configs (id, provider, is_enabled, mode, public_config_json, updated_by) VALUES
  ('pay-cfg-razorpay', 'razorpay', 1, 'sandbox', '{"displayName":"Razorpay (Cards, Netbanking, Wallets, UPI)"}', 'system'),
  ('pay-cfg-cashfree', 'cashfree', 1, 'sandbox', '{"displayName":"Cashfree Payments (UPI, Cards, Netbanking)"}', 'system'),
  ('pay-cfg-upi', 'direct_upi', 1, 'live', '{"upiId":"vkshop@upi","merchantName":"VKSHOP INDIA","storeName":"VKSHOP","instructions":"Scan QR with any UPI app (GPay, PhonePe, Paytm, BHIM), complete payment, and submit your 12-digit UTR for verification.","expiryMinutes":20,"minAmountPaise":1000,"maxAmountPaise":10000000,"manualVerificationEnabled":true}', 'system');
