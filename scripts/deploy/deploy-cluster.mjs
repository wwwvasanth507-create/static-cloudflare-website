#!/usr/bin/env node
/**
 * VKSHOP Multi-Account Free-Tier Cluster Auto-Provisioner & Deployer
 *
 * Deploys VKSHOP across N separate Cloudflare Accounts ($0 Free Tier each):
 * - Creates/reuses up to 6 D1 databases per account (within 10/acct free limit)
 * - Creates/reuses strictly 1 R2 bucket per account (capped at 9.5 GB free limit)
 * - Creates/reuses 1 KV namespace per account
 * - Deploys the gateway + SPA assets to each account's Worker
 * - Automatically calls /api/v1/cluster/announce + syncs data across all connected Workers
 * - Users continue accessing ONE single primary domain with zero lag & automatic free-limit failover.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.cwd();
const DOMAINS = [
  { domain: 'control', binding: 'DB_CONTROL', suffix: 'control', dir: 'migrations/control' },
  { domain: 'customers', binding: 'DB_CUSTOMERS', suffix: 'customers', dir: 'migrations/customers' },
  { domain: 'catalog', binding: 'DB_CATALOG', suffix: 'catalog', dir: 'migrations/catalog' },
  { domain: 'orders', binding: 'DB_ORDERS', suffix: 'orders', dir: 'migrations/orders' },
  { domain: 'inventory', binding: 'DB_INVENTORY', suffix: 'inventory', dir: 'migrations/inventory' },
  { domain: 'analytics', binding: 'DB_ANALYTICS', suffix: 'analytics', dir: 'migrations/analytics' },
];

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

const configPath = path.resolve(ROOT, parseArg('--config') || 'deploy-accounts.json');
if (!fs.existsSync(configPath)) {
  console.error(`Missing ${configPath}. Copy deploy-accounts.example.json -> deploy-accounts.json and fill your Cloudflare Account IDs + API Token env vars.`);
  process.exit(1);
}

const clusterCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const nodes = clusterCfg.nodes || [];
if (!Array.isArray(nodes) || nodes.length === 0) {
  console.error('No nodes defined in deploy config.');
  process.exit(1);
}

const baseWrangler = JSON.parse(fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8'));
const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

console.log('1) Building VKSHOP assets & bundled migrations...');
execFileSync(npmCmd, ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });

async function signClusterReq(secret, method, urlPath, bodyText = '') {
  const ts = String(Date.now());
  const bodyHash = crypto.createHash('sha256').update(bodyText).digest('hex');
  const canonical = `${method.toUpperCase()}\n${urlPath}\n${ts}\n${bodyHash}`;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(canonical)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return { 'X-VKShop-Timestamp': ts, 'X-VKShop-Signature': sig };
}

function runWrangler(args, envVars) {
  const res = spawnSync(npxCmd, ['wrangler', ...args], {
    cwd: ROOT,
    env: { ...process.env, ...envVars },
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`wrangler ${args.join(' ')} failed:\n${res.stderr || res.stdout}`);
  }
  return `${res.stdout}\n${res.stderr}`;
}

async function cfApi(token, url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const json = await res.json();
  if (!res.ok || !json.success) {
    throw new Error(json.errors?.[0]?.message || `Cloudflare API error (${res.status}) for ${url}`);
  }
  return json.result;
}

const sharedSecret = clusterCfg.clusterJoinSecret || process.env.INTERNAL_SERVICE_SIGNING_SECRET;
if (!sharedSecret || sharedSecret.includes('REPLACE_WITH')) {
  console.error('Set clusterJoinSecret in deploy config (or INTERNAL_SERVICE_SIGNING_SECRET env) so Workers authenticate mesh sync safely.');
  process.exit(1);
}

let hubUrl = (clusterCfg.primaryDomain || '').replace(/\/+$/, '');
const deployedNodes = [];

for (const node of nodes) {
  const token = process.env[node.apiTokenEnv] || node.apiToken;
  if (!token) {
    console.error(`Missing Cloudflare API token for node ${node.name} (env: ${node.apiTokenEnv})`);
    process.exit(1);
  }
  const accId = node.cloudflareAccountId;
  const cfEnv = { CLOUDFLARE_ACCOUNT_ID: accId, CLOUDFLARE_API_TOKEN: token };
  console.log(`\n2) Provisioning node "${node.name}" on Cloudflare Account ${accId}...`);

  // Ensure D1 DBs
  const existingD1s = await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/d1/database?per_page=50`);
  const d1Configs = [];
  for (const d of DOMAINS) {
    const dbName = `${node.workerName}-${d.suffix}`;
    let found = existingD1s.find((x) => x.name === dbName);
    if (!found) {
      found = await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/d1/database`, {
        method: 'POST',
        body: JSON.stringify({ name: dbName }),
      });
      console.log(`  + Created D1 ${dbName} (${found.uuid})`);
    }
    d1Configs.push({ binding: d.binding, database_name: dbName, database_id: found.uuid, migrations_dir: d.dir, domain: d.domain });
  }

  // Ensure strictly 1 R2 bucket
  const r2List = await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/r2/buckets`);
  const bucketsArr = r2List.buckets || r2List || [];
  if (!bucketsArr.some((b) => b.name === node.r2BucketName)) {
    await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/r2/buckets`, {
      method: 'POST',
      body: JSON.stringify({ name: node.r2BucketName }),
    });
    console.log(`  + Created R2 bucket ${node.r2BucketName} (capped <= 9.5 GB)`);
  }

  // Ensure KV namespace
  const kvs = await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/storage/kv/namespaces?per_page=50`);
  let kv = kvs.find((k) => k.title === node.kvNamespaceTitle);
  if (!kv) {
    kv = await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/storage/kv/namespaces`, {
      method: 'POST',
      body: JSON.stringify({ title: node.kvNamespaceTitle }),
    });
    console.log(`  + Created KV namespace ${node.kvNamespaceTitle} (${kv.id})`);
  }

  const nodeConfig = {
    ...baseWrangler,
    name: node.workerName,
    d1_databases: d1Configs.map(({ binding, database_name, database_id, migrations_dir }) => ({
      binding,
      database_name,
      database_id,
      migrations_dir,
    })),
    r2_buckets: [{ binding: 'R2_PRIMARY', bucket_name: node.r2BucketName }],
    kv_namespaces: [{ binding: 'KV_CACHE', id: kv.id }],
    vars: {
      ...baseWrangler.vars,
      CF_ACCOUNT_ID: accId,
      NODE_SERVICE_NAME: node.workerName,
      R2_BUCKET_NAME: node.r2BucketName,
      APP_BASE_URL: hubUrl || undefined,
      CLUSTER_HUB_URL: hubUrl || undefined,
    },
  };

  const tmpCfgPath = path.join(ROOT, `.wrangler.${node.workerName}.json`);
  fs.writeFileSync(tmpCfgPath, JSON.stringify(nodeConfig, null, 2));

  try {
    // Push secret for peer HMAC auth
    spawnSync(npxCmd, ['wrangler', 'secret', 'put', 'INTERNAL_SERVICE_SIGNING_SECRET', '--config', tmpCfgPath], {
      cwd: ROOT,
      env: { ...process.env, ...cfEnv },
      input: `${sharedSecret}\n`,
      encoding: 'utf8',
    });

    const out = runWrangler(['deploy', '--config', tmpCfgPath], cfEnv);
    const match = out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
    const deployedUrl = (match ? match[0] : `https://${node.workerName}.workers.dev`).replace(/\/+$/, '');
    if (!hubUrl && node.role === 'hub') hubUrl = deployedUrl;

    console.log(`  ✓ Deployed ${node.workerName} -> ${deployedUrl}`);
    deployedNodes.push({ node, accId, deployedUrl, d1Configs });
  } finally {
    if (fs.existsSync(tmpCfgPath)) fs.unlinkSync(tmpCfgPath);
  }
}

// 3) Automatically announce every Worker + Account + 1 R2 Bucket + 6 D1s into the Cluster Hub & replicate snapshots!
if (hubUrl) {
  console.log(`\n3) Auto-connecting all ${deployedNodes.length} Workers into Hub: ${hubUrl}...`);
  for (const item of deployedNodes) {
    const payload = JSON.stringify({
      accountName: item.node.name,
      cloudflareAccountId: item.accId,
      serviceName: item.node.workerName,
      workerEndpoint: item.deployedUrl,
      nodeKey: `self:${item.accId}:${item.node.workerName}`,
      clusterRole: item.node.role === 'hub' ? 'hub' : 'peer',
      isPrimaryHub: item.node.role === 'hub',
      priority: item.node.priority ?? 100,
      r2Bucket: { bucketName: item.node.r2BucketName },
      d1Databases: item.d1Configs.map((d) => ({
        domainName: d.domain,
        d1DatabaseId: d.database_id,
        bindingName: d.binding,
        priority: item.node.priority ?? 100,
      })),
    });
    const hdrs = await signClusterReq(sharedSecret, 'POST', '/api/v1/cluster/announce', payload);
    const res = await fetch(`${hubUrl}/api/v1/cluster/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...hdrs },
      body: payload,
    });
    if (!res.ok) {
      console.warn(`  ! Announce warning for ${item.node.workerName}: HTTP ${res.status}`);
    } else {
      console.log(`  ✓ Connected ${item.node.workerName} (D1 + R2 pooled automatically)`);
    }
  }
}

console.log('\n✓ Multi-Account Cluster Deployment Complete! All users can access:', hubUrl || clusterCfg.primaryDomain);
