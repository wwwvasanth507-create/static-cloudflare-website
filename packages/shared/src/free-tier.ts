/**
 * VKSHOP STRICT $0 TOTAL COST — CLOUDFLARE FREE-TIER LIMITS & GUARDRAILS
 * Official Cloudflare Free Plan allowances paired with safe automatic caps
 * so the site never crosses free limits, incurs charges, or lags.
 */

export interface CloudflareFreeTierRules {
  totalProjectCostUsd: 0;
  enforceHardCaps: boolean;
  r2CatalogPrimaryEnabled: boolean;
  maxDatabases: number;
  d1DailyRowsReadCap: number;       // Official: 5,000,000/day -> Safe Cap: 4,500,000
  d1DailyRowsWrittenCap: number;    // Official: 100,000/day   -> Safe Cap: 85,000
  d1TotalStorageBytesCap: number;   // Official: 5 GB          -> Safe Cap: 4.5 GB
  r2StorageBytesCap: number;        // Official: 10 GB/mo      -> Safe Cap: 9.5 GB
  r2MonthlyClassAOpsCap: number;    // Official: 1,000,000/mo  -> Safe Cap: 900,000
  r2MonthlyClassBOpsCap: number;    // Official: 10,000,000/mo -> Safe Cap: 9,000,000
  workersDailyRequestsCap: number;  // Official: 100,000/day   -> Safe Cap: 90,000
  kvDailyReadsCap: number;          // Official: 100,000/day   -> Safe Cap: 90,000
  kvDailyWritesCap: number;         // Official: 1,000/day     -> Safe Cap: 850
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const OFFICIAL_CLOUDFLARE_FREE_LIMITS = {
  d1Databases: 10,
  d1DailyRowsRead: 5_000_000,
  d1DailyRowsWritten: 100_000,
  d1TotalStorageBytes: 5 * GB,
  r2StorageBytes: 10 * GB,
  r2MonthlyClassAOps: 1_000_000,
  r2MonthlyClassBOps: 10_000_000,
  workersDailyRequests: 100_000,
  kvDailyReads: 100_000,
  kvDailyWrites: 1_000,
} as const;

export const DEFAULT_ZERO_COST_RULES: CloudflareFreeTierRules = {
  totalProjectCostUsd: 0,
  enforceHardCaps: true,
  r2CatalogPrimaryEnabled: true,
  maxDatabases: 6, // Strictly using 6 of 10 allowed free D1 databases
  d1DailyRowsReadCap: 4_500_000,
  d1DailyRowsWrittenCap: 85_000,
  d1TotalStorageBytesCap: Math.floor(4.5 * GB),
  r2StorageBytesCap: Math.floor(9.5 * GB),
  r2MonthlyClassAOpsCap: 900_000,
  r2MonthlyClassBOpsCap: 9_000_000,
  workersDailyRequestsCap: 90_000,
  kvDailyReadsCap: 90_000,
  kvDailyWritesCap: 850,
};

export interface FreeTierUsageCounters {
  dayKey: string;   // IST YYYY-MM-DD
  monthKey: string; // IST YYYY-MM
  workersRequestsToday: number;
  d1RowsReadToday: number;
  d1RowsWrittenToday: number;
  kvReadsToday: number;
  kvWritesToday: number;
  r2ClassAOpsMonth: number;
  r2ClassBOpsMonth: number;
  r2CatalogHitsToday: number;
  lastFlushedAt: string;
}

export function getIstDateKeys(now = new Date()): { dayKey: string; monthKey: string } {
  const ist = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return {
    dayKey: ist,
    monthKey: ist.slice(0, 7),
  };
}
