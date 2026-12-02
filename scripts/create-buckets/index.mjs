import { execFileSync } from 'node:child_process';

const buckets = (process.env.VKSHOP_BUCKETS || 'vkshop-media-primary').split(',').map((s) => s.trim()).filter(Boolean);
const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';

for (const bucket of buckets) {
  console.log(`Provisioning R2 bucket: ${bucket}`);
  execFileSync(npxCmd, ['wrangler', 'r2', 'bucket', 'create', bucket], { stdio: 'inherit' });
}
