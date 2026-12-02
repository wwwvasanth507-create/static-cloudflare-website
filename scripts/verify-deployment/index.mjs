const baseUrl = (process.env.APP_BASE_URL || '').replace(/\/+$/, '');
if (!baseUrl) {
  console.error('APP_BASE_URL must be set to verify a live deployment.');
  process.exit(1);
}

const checks = ['/api/v1/health', '/', '/admin/', '/verifier/'];
for (const path of checks) {
  const res = await fetch(`${baseUrl}${path}`);
  if (!res.ok) {
    console.error(`Check failed for ${path}: HTTP ${res.status}`);
    process.exit(1);
  }
  if (path === '/api/v1/health') {
    const json = await res.json();
    if (!json?.data?.shardsHealthy) {
      console.error('Health check reported unhealthy D1 shards.');
      process.exit(1);
    }
  }
  console.log(`✔ ${path} -> HTTP ${res.status}`);
}
