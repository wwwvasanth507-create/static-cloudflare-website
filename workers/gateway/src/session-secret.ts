import { toHex } from '@vkshop/auth';
import type { VkshopEnv } from './env.ts';

let cachedAutoSecret: string | null = null;

/**
 * Uses SESSION_SIGNING_SECRET from Worker secrets whenever configured.
 * If unset on initial auto-provisioned Cloudflare deploy, generates and persists
 * a random 256-bit secret in DB_CONTROL.system_settings (never hardcoded).
 */
export async function resolveSessionSecret(env: VkshopEnv): Promise<string> {
  if (env.SESSION_SIGNING_SECRET && env.SESSION_SIGNING_SECRET.length >= 16) {
    return env.SESSION_SIGNING_SECRET;
  }
  if (cachedAutoSecret) return cachedAutoSecret;

  const existing = await env.DB_CONTROL.prepare(
    "SELECT setting_value_json FROM system_settings WHERE setting_key = 'auto_session_secret'"
  )
    .first<{ setting_value_json: string }>()
    .catch(() => null);

  if (existing?.setting_value_json) {
    try {
      const parsed = JSON.parse(existing.setting_value_json) as { secret?: string };
      if (parsed.secret && parsed.secret.length >= 32) {
        cachedAutoSecret = parsed.secret;
        return cachedAutoSecret;
      }
    } catch {
      // regenerate below
    }
  }

  const generated = toHex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB_CONTROL.prepare(
    `INSERT OR IGNORE INTO system_settings (setting_key, setting_value_json, updated_by)
     VALUES ('auto_session_secret', ?, 'system-bootstrap')`
  )
    .bind(JSON.stringify({ secret: generated }))
    .run()
    .catch(() => {});

  const finalRow = await env.DB_CONTROL.prepare(
    "SELECT setting_value_json FROM system_settings WHERE setting_key = 'auto_session_secret'"
  )
    .first<{ setting_value_json: string }>()
    .catch(() => null);

  if (finalRow?.setting_value_json) {
    const parsed = JSON.parse(finalRow.setting_value_json) as { secret?: string };
    if (parsed.secret) {
      cachedAutoSecret = parsed.secret;
      return cachedAutoSecret;
    }
  }

  cachedAutoSecret = generated;
  return cachedAutoSecret;
}
