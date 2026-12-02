/**
 * Validates configured Cloudflare accounts without printing API tokens.
 * Usage: CLOUDFLARE_API_TOKEN=... node scripts/provision-accounts/index.mjs
 */
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error('CLOUDFLARE_API_TOKEN is required.');
  process.exit(1);
}

const res = await fetch('https://api.cloudflare.com/client/v4/accounts', {
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
});
if (!res.ok) {
  console.error(`Cloudflare Accounts API returned HTTP ${res.status}`);
  process.exit(1);
}
const json = await res.json();
console.log(`Verified ${json.result?.length ?? 0} Cloudflare account(s):`);
for (const acc of json.result ?? []) {
  console.log(`- ${acc.name} (${acc.id})`);
}
