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

const useEnvConfig = process.argv.includes('--from-env');
let clusterCfg;
if (useEnvConfig) {
  const rawJson = (process.env.CLUSTER_CONFIG_JSON || '').trim().replace(/^\uFEFF/, '');
  if (!rawJson) {
    console.error('Missing CLUSTER_CONFIG_JSON environment variable when --from-env is specified.');
    process.exit(1);
  }
  clusterCfg = JSON.parse(rawJson);
} else {
  const configPath = path.resolve(ROOT, parseArg('--config') || 'deploy-accounts.json');
  if (!fs.existsSync(configPath)) {
    console.error(`Missing ${configPath}. Copy deploy-accounts.example.json -> deploy-accounts.json and fill your Cloudflare Account IDs + API Token env vars.`);
    process.exit(1);
  }
  clusterCfg = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
}

const nodes = clusterCfg.nodes || [];
if (!Array.isArray(nodes) || nodes.length === 0) {
  console.error('No nodes defined in deploy config.');
  process.exit(1);
}

const baseWrangler = JSON.parse(fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8'));
const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const winShell = process.platform === 'win32';
console.log('1) Building VKSHOP assets & bundled migrations...');
execFileSync(npmCmd, ['run', 'build'], { cwd: ROOT, stdio: 'inherit', shell: winShell });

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
    shell: winShell,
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

const sharedSecret =
  clusterCfg.clusterJoinSecret ||
  process.env.CLUSTER_JOIN_SECRET ||
  process.env.INTERNAL_SERVICE_SIGNING_SECRET;
if (!sharedSecret || sharedSecret.includes('REPLACE_WITH')) {
  console.error('Set clusterJoinSecret in deploy config (or INTERNAL_SERVICE_SIGNING_SECRET env) so Workers authenticate mesh sync safely.');
  process.exit(1);
}

let hubUrl = (clusterCfg.primaryDomain || '').replace(/\/+$/, '');
const deployedNodes = [];

async function fetchWithRetry(url, opts = {}, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i += 1) {
    try {
      return await fetch(url, opts);
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw lastErr;
}

// Pre-write zero-Worker-cost static /cluster-nodes.json manifest into dist/client before wrapping static ASSETS
const manifestWorkers = nodes.map((n) => {
  const explicit = typeof n.workerEndpoint === 'string' && n.workerEndpoint.trim() ? n.workerEndpoint.trim().replace(/\/+$/, '') : '';
  const url = explicit || (n.role === 'hub' && hubUrl ? hubUrl : `https://${n.workerName}.workers.dev`);
  return {
    serviceName: n.workerName,
    role: n.role === 'hub' ? 'hub' : 'peer',
    priority: n.priority ?? 100,
    url,
  };
});
const staticManifestPath = path.join(ROOT, 'dist', 'client', 'cluster-nodes.json');
fs.mkdirSync(path.dirname(staticManifestPath), { recursive: true });
fs.writeFileSync(
  staticManifestPath,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      primaryDomain: hubUrl || manifestWorkers[0]?.url || '',
      workers: manifestWorkers,
    },
    null,
    2
  )
);
console.log(`✓ Wrote static zero-cost failover manifest -> ${staticManifestPath}`);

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
  const d1Prefix = node.d1Prefix || node.workerName;
  const explicitIds = node.d1DatabaseIds || {};
  const d1Configs = [];
  for (const d of DOMAINS) {
    const dbName = `${d1Prefix}-${d.suffix}`;
    let foundId = explicitIds[d.domain];
    let resolvedName = dbName;
    if (!foundId) {
      let found = existingD1s.find((x) => x.name === dbName);
      if (!found) {
        found = await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/d1/database`, {
          method: 'POST',
          body: JSON.stringify({ name: dbName }),
        });
        console.log(`  + Created D1 ${dbName} (${found.uuid})`);
      }
      foundId = found.uuid;
      resolvedName = found.name;
    } else {
      const matched = existingD1s.find((x) => x.uuid === foundId);
      if (matched) resolvedName = matched.name;
    }
    d1Configs.push({ binding: d.binding, database_name: resolvedName, database_id: foundId, migrations_dir: d.dir, domain: d.domain });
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
  let kvId = node.kvNamespaceId;
  if (!kvId) {
    const kvs = await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/storage/kv/namespaces?per_page=50`);
    let kv = kvs.find((k) => k.title === node.kvNamespaceTitle);
    if (!kv) {
      kv = await cfApi(token, `https://api.cloudflare.com/client/v4/accounts/${accId}/storage/kv/namespaces`, {
        method: 'POST',
        body: JSON.stringify({ title: node.kvNamespaceTitle }),
      });
      console.log(`  + Created KV namespace ${node.kvNamespaceTitle} (${kv.id})`);
    }
    kvId = kv.id;
  }

  const { build: _skipBuild, ...wranglerWithoutBuild } = baseWrangler;
  const nodeConfig = {
    ...wranglerWithoutBuild,
    name: node.workerName,
    d1_databases: d1Configs.map(({ binding, database_name, database_id, migrations_dir }) => ({
      binding,
      database_name,
      database_id,
      migrations_dir,
    })),
    r2_buckets: [{ binding: 'R2_PRIMARY', bucket_name: node.r2BucketName }],
    kv_namespaces: [{ binding: 'KV_CACHE', id: kvId }],
    vars: {
      ...baseWrangler.vars,
      CF_ACCOUNT_ID: accId,
      NODE_SERVICE_NAME: node.workerName,
      R2_BUCKET_NAME: node.r2BucketName,
      ...(node.workerEndpoint ? { NODE_PUBLIC_URL: node.workerEndpoint.replace(/\/+$/, '') } : {}),
      ...(hubUrl ? { APP_BASE_URL: hubUrl, CLUSTER_HUB_URL: hubUrl } : {}),
    },
  };

  const tmpCfgFile = `.wrangler.${node.workerName}.json`;
  const tmpCfgPath = path.join(ROOT, tmpCfgFile);
  fs.writeFileSync(tmpCfgPath, JSON.stringify(nodeConfig, null, 2));

  try {
    const out = runWrangler(['deploy', '--config', tmpCfgFile], cfEnv);
    const escapedWorker = node.workerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const explicitEndpoint =
      typeof node.workerEndpoint === 'string' && node.workerEndpoint.trim()
        ? node.workerEndpoint.trim().replace(/\/+$/, '')
        : '';
    const match = out.match(new RegExp(`https://${escapedWorker}\\.[a-z0-9-]+\\.workers\\.dev`, 'i'));
    const deployedUrl = (explicitEndpoint || (match ? match[0] : `https://${node.workerName}.workers.dev`)).replace(/\/+$/, '');
    if (!hubUrl && node.role === 'hub') hubUrl = deployedUrl;

    // Push secret for peer HMAC auth AFTER Worker exists
    const secRes = spawnSync(npxCmd, ['wrangler', 'secret', 'put', 'INTERNAL_SERVICE_SIGNING_SECRET', '--config', tmpCfgFile], {
      cwd: ROOT,
      env: { ...process.env, ...cfEnv },
      input: `${sharedSecret}\n`,
      encoding: 'utf8',
      shell: winShell,
    });
    if (secRes.status !== 0) {
      console.warn(`  ! Secret warning for ${node.workerName}:`, secRes.stderr || secRes.stdout);
    }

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
    await fetch(`${item.deployedUrl}/api/v1/health`).catch(() => {});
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

  // Bidirectional Sync (Phase 4a: Pull Peer -> Hub first so Peer writes are preserved; Phase 4b: Push merged Hub -> Peers)
  const peers = deployedNodes.filter((d) => d.deployedUrl !== hubUrl);
  if (peers.length > 0) {
    console.log(`\n4) Running bidirectional D1 merge sync across Hub <-> ${peers.length} Peer Worker(s)...`);
    const domains = ['control', 'catalog', 'customers', 'orders', 'inventory'];
    for (const peer of peers) {
      for (const domain of domains) {
        const snapPath = `/api/v1/cluster/snapshot/${domain}`;
        const snapHdr = await signClusterReq(sharedSecret, 'GET', snapPath);
        const snapRes = await fetchWithRetry(`${peer.deployedUrl}${snapPath}`, { headers: snapHdr }).catch(() => null);
        if (!snapRes || !snapRes.ok) continue;
        const snapJson = await snapRes.json().catch(() => null);
        if (!snapJson?.data?.snapshot) continue;
        const repBody = JSON.stringify({ domain, snapshot: snapJson.data.snapshot });
        const repHdr = await signClusterReq(sharedSecret, 'POST', '/api/v1/cluster/replicate', repBody);
        const mergeRes = await fetchWithRetry(`${hubUrl}/api/v1/cluster/replicate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...repHdr },
          body: repBody,
        }).catch(() => null);
        console.log(`  ${mergeRes?.ok ? '✓' : '!'} [${domain}] ${peer.node.workerName} -> Hub merge: HTTP ${mergeRes?.status ?? 'ERR'}`);
      }
    }
    for (const domain of domains) {
      const snapPath = `/api/v1/cluster/snapshot/${domain}`;
      const snapHdr = await signClusterReq(sharedSecret, 'GET', snapPath);
      const snapRes = await fetchWithRetry(`${hubUrl}${snapPath}`, { headers: snapHdr }).catch(() => null);
      if (!snapRes || !snapRes.ok) continue;
      const snapJson = await snapRes.json().catch(() => null);
      if (!snapJson?.data?.snapshot) continue;
      const repBody = JSON.stringify({ domain, snapshot: snapJson.data.snapshot });
      for (const peer of peers) {
        const repHdr = await signClusterReq(sharedSecret, 'POST', '/api/v1/cluster/replicate', repBody);
        const repRes = await fetchWithRetry(`${peer.deployedUrl}/api/v1/cluster/replicate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...repHdr },
          body: repBody,
        }).catch(() => null);
        console.log(`  ${repRes?.ok ? '✓' : '!'} [${domain}] Hub -> ${peer.node.workerName}: HTTP ${repRes?.status ?? 'ERR'}`);
      }
    }
    const r2SyncHdr = await signClusterReq(sharedSecret, 'POST', '/api/v1/cluster/sync-r2', '');
    const r2SyncRes = await fetchWithRetry(`${hubUrl}/api/v1/cluster/sync-r2`, {
      method: 'POST',
      headers: r2SyncHdr,
    }).catch(() => null);
    console.log(`  ${r2SyncRes?.ok ? '✓' : '!'} [R2 Media Mirror] Hub <-> Peers: HTTP ${r2SyncRes?.status ?? 'ERR'}`);
  }
}

console.log('\n✓ Multi-Account Cluster Deployment Complete! All users can access:', hubUrl || clusterCfg.primaryDomain);
