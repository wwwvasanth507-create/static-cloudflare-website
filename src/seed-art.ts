export function buildProductArtworkSvg(params: {
  title: string;
  subtitle: string;
  accentA: string;
  accentB: string;
  glyph: string;
}): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${esc(params.accentA)}"/>
      <stop offset="100%" stop-color="${esc(params.accentB)}"/>
    </linearGradient>
  </defs>
  <rect width="800" height="600" rx="28" fill="url(#bg)"/>
  <circle cx="670" cy="120" r="140" fill="rgba(255,255,255,0.08)"/>
  <circle cx="140" cy="490" r="180" fill="rgba(0,0,0,0.14)"/>
  <text x="400" y="265" text-anchor="middle" font-size="132" font-family="Segoe UI, Arial, sans-serif" fill="#ffffff">${esc(params.glyph)}</text>
  <text x="400" y="385" text-anchor="middle" font-size="34" font-weight="700" font-family="Segoe UI, Arial, sans-serif" fill="#ffffff">${esc(params.title)}</text>
  <text x="400" y="430" text-anchor="middle" font-size="22" font-family="Segoe UI, Arial, sans-serif" fill="rgba(255,255,255,0.85)">${esc(params.subtitle)}</text>
  <rect x="285" y="475" width="230" height="36" rx="18" fill="rgba(0,0,0,0.28)"/>
  <text x="400" y="499" text-anchor="middle" font-size="15" font-weight="600" font-family="Segoe UI, Arial, sans-serif" fill="#f8fafc">Stored in Cloudflare R2</text>
</svg>`;
}
