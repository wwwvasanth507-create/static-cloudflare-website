import { execFileSync } from 'node:child_process';

const dbs = [
  'vkshop-control',
  'vkshop-customers',
  'vkshop-catalog',
  'vkshop-orders',
  'vkshop-inventory',
  'vkshop-analytics',
];

const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
for (const name of dbs) {
  console.log(`Provisioning D1 database: ${name}`);
  execFileSync(npxCmd, ['wrangler', 'd1', 'create', name], { stdio: 'inherit' });
}
