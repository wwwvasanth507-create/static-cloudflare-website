import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = process.cwd();
const domains = ['control', 'customers', 'catalog', 'orders', 'inventory', 'analytics'];

for (const domain of domains) {
  const dir = path.join(root, 'migrations', domain);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  if (files.length === 0) {
    throw new Error(`No SQL migration files found for domain "${domain}"`);
  }
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const file of files) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    db.exec(sql);
  }
  db.close();
  console.log(`✔ Validated ${domain} migrations (${files.join(', ')})`);
}
