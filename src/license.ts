import type { LicenseClassification, LicenseInfo } from './types.ts';

interface LicensePattern {
  pattern: RegExp;
  classification: LicenseClassification;
  defaultName: string;
  downloadAllowed: boolean;
  commercialUse: boolean | null;
}

const LICENSE_PATTERNS: LicensePattern[] = [
  {
    pattern: /zero\/1\.0|\bcc0\b/i,
    classification: 'cc0',
    defaultName: 'CC0 1.0 Universal',
    downloadAllowed: true,
    commercialUse: true,
  },
  {
    pattern: /public\s*domain|publicdomain|mark\/1\.0|\bpd\b|pd-self|pd-usgov|nasa/i,
    classification: 'public-domain',
    defaultName: 'Public Domain',
    downloadAllowed: true,
    commercialUse: true,
  },
  {
    pattern: /by-sa|cc[\s-]*by[\s-]*sa/i,
    classification: 'cc-by-sa',
    defaultName: 'Creative Commons Attribution-ShareAlike',
    downloadAllowed: true,
    commercialUse: true,
  },
  {
    pattern: /by-nc-nd|by-nc-sa|by-nc/i,
    classification: 'cc-other',
    defaultName: 'Creative Commons NonCommercial',
    downloadAllowed: true,
    commercialUse: false,
  },
  {
    pattern: /by-nd/i,
    classification: 'cc-other',
    defaultName: 'Creative Commons NoDerivs',
    downloadAllowed: true,
    commercialUse: true,
  },
  {
    pattern: /licenses\/by\/|\bcc[\s-]*by\b/i,
    classification: 'cc-by',
    defaultName: 'Creative Commons Attribution',
    downloadAllowed: true,
    commercialUse: true,
  },
  {
    pattern: /creativecommons\.org/i,
    classification: 'cc-other',
    defaultName: 'Creative Commons',
    downloadAllowed: true,
    commercialUse: null,
  },
];

export function classifyOpenLicense(params: {
  licenseName?: string | null;
  licenseUrl?: string | null;
  title: string;
  creator: string;
  sourceLabel: string;
}): LicenseInfo {
  const combined = `${params.licenseName ?? ''} ${params.licenseUrl ?? ''}`.trim();

  if (/all rights reserved|copyrighted|inlibrary|printdisabled/i.test(combined)) {
    return {
      name: params.licenseName?.trim() || 'Restricted / Rights Reserved',
      classification: 'unknown',
      url: params.licenseUrl ?? null,
      attributionText: `${params.title} — ${params.creator} (${params.sourceLabel})`,
      downloadAllowed: false,
      commercialUse: false,
    };
  }

  for (const entry of LICENSE_PATTERNS) {
    if (entry.pattern.test(combined)) {
      const name = params.licenseName?.trim() || entry.defaultName;
      return {
        name,
        classification: entry.classification,
        url: params.licenseUrl ?? null,
        attributionText: `"${params.title}" by ${params.creator} — ${name} (${params.sourceLabel})`,
        downloadAllowed: entry.downloadAllowed,
        commercialUse: entry.commercialUse,
      };
    }
  }

  const fallbackName = params.licenseName?.trim() || 'Open Archive Collection';
  return {
    name: fallbackName,
    classification: 'unknown',
    url: params.licenseUrl ?? null,
    attributionText: `"${params.title}" by ${params.creator} (${params.sourceLabel})`,
    downloadAllowed: false,
    commercialUse: null,
  };
}

export function stripHtml(input: string | undefined | null): string {
  if (!input) return '';
  return input
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}
