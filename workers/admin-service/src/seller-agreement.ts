import { formatIST } from '@vkshop/shared';

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pdfEscape(text: string): string {
  return text
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function kycDocLink(val: unknown): string | null {
  const s = String(val || '').trim();
  if (!s) return null;
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  if (s.startsWith('obj_') || !s.includes('/')) {
    return `/api/v1/storage/objects/${encodeURIComponent(s)}`;
  }
  return null;
}

export function buildSellerAgreementHtml(store: Record<string, unknown>, viewerName?: string | null): string {
  const docs = [
    { label: 'Aadhaar Front', key: store.aadhaar_front_key },
    { label: 'Aadhaar Back', key: store.aadhaar_back_key },
    { label: 'Seller Photo', key: store.photo_key },
    { label: 'Seller Signature', key: store.signature_key },
    { label: 'Payment QR Code', key: store.qr_code_key },
  ];

  const docCards = docs
    .map((d) => {
      const url = kycDocLink(d.key);
      return `<div style="border:1px solid #cbd5e1;border-radius:8px;padding:10px;background:#f8fafc">
        <div style="font-weight:700;font-size:12px;margin-bottom:6px">${escapeHtml(d.label)}</div>
        <div style="font-size:11px;color:#475569;word-break:break-all;margin-bottom:6px">Ref: <code>${escapeHtml(d.key || 'Not uploaded')}</code></div>
        ${url ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(d.label)}" style="max-width:100%;max-height:160px;object-fit:contain;border-radius:6px;background:#fff;border:1px solid #e2e8f0" />` : '<div style="font-size:11px;color:#94a3b8">Seed / File Reference Only</div>'}
      </div>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>VKSHOP Seller Legal Agreement - ${escapeHtml(store.store_name)}</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; margin: 24px; font-size: 13px; line-height: 1.5; }
  .sheet { max-width: 860px; margin: 0 auto; border: 2px solid #0f172a; border-radius: 10px; padding: 24px; }
  .head { display: flex; justify-content: space-between; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 16px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 16px; }
  .card { background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px; }
  .clause { background: #fef2f2; border: 1.5px solid #ef4444; border-radius: 8px; padding: 14px; margin: 16px 0; }
  .docs { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-top: 10px; }
  @media print { body { margin: 0; } }
</style>
</head>
<body>
<div class="sheet">
  <div class="head">
    <div>
      <h1 style="margin:0;font-size:20px">VKSHOP SELLER KYC &amp; LEGAL AGREEMENT</h1>
      <div style="color:#475569">Binding Partner Compliance &amp; Marketplace Enforcement Undertaking</div>
    </div>
    <div style="text-align:right">
      <div><strong>Store ID:</strong> ${escapeHtml(store.id)}</div>
      <div><strong>Status:</strong> ${escapeHtml(store.status)}</div>
      <div><strong>Registered:</strong> ${escapeHtml(formatIST(String(store.created_at)))}</div>
    </div>
  </div>

  <div class="grid">
    <div class="card">
      <strong>Seller Identity &amp; Contact</strong>
      <div>Store Name: <strong>${escapeHtml(store.store_name)}</strong></div>
      <div>Owner Name: ${escapeHtml(store.owner_name)}</div>
      <div>Username: ${escapeHtml(store.owner_username)}</div>
      <div>Email: ${escapeHtml(store.owner_email)}</div>
      <div>Contact Phone: <strong>${escapeHtml(store.store_contact)}</strong></div>
    </div>
    <div class="card">
      <strong>KYC, Tax &amp; Settlement Credentials</strong>
      <div>Aadhaar Number: <strong>${escapeHtml(store.aadhaar_number)}</strong></div>
      <div>Receiving UPI ID: <strong>${escapeHtml(store.upi_id)}</strong></div>
      <div>Registered Address: ${escapeHtml(store.store_address || 'Not provided')}</div>
      <div>Terms Accepted: <strong>${Number(store.agreed_to_terms) === 1 ? 'YES (Digitally Agreed)' : 'NO'}</strong></div>
    </div>
  </div>

  <div class="clause">
    <strong style="color:#991b1b;font-size:14px">BINDING LEGAL ACTION &amp; COMPLIANCE CLAUSE</strong>
    <p style="margin:8px 0 0;color:#7f1d1d">
      I, <strong>${escapeHtml(store.owner_name)}</strong> (Proprietor/Representative of <strong>${escapeHtml(store.store_name)}</strong>),
      hereby agree that all Aadhaar KYC documents, photographs, signature, bank/UPI details, and address submitted during registration are genuine and legally binding.
      If I fail to fulfill verified customer orders, engage in fraud or counterfeit sales, solicit payments outside VKSHOP platform rules, or withhold platform commissions,
      VKSHOP Super Admin is expressly authorized to suspend/delete my store permanently and initiate civil &amp; legal enforcement proceedings against my registered address, phone number, and Aadhaar credentials.
    </p>
  </div>

  <div>
    <strong>Uploaded Registration KYC Proofs (Verified During Onboarding)</strong>
    <div class="docs">${docCards}</div>
  </div>

  <div style="margin-top:20px;border-top:1px solid #cbd5e1;padding-top:12px;display:flex;justify-content:space-between;font-size:12px;color:#475569">
    <div>Reviewed By Admin: <strong>${escapeHtml(viewerName || store.agreement_viewed_by || 'Pending Review')}</strong></div>
    <div>Agreement Viewed: ${escapeHtml(store.agreement_viewed_at ? formatIST(String(store.agreement_viewed_at)) : formatIST(new Date().toISOString()))}</div>
  </div>
</div>
</body>
</html>`;
}

export function buildSellerAgreementPdf(store: Record<string, unknown>, viewerName?: string | null): Uint8Array {
  const lines: Array<{ text: string; size?: number; bold?: boolean }> = [
    { text: 'VKSHOP MARKETPLACE - SELLER KYC LEGAL AGREEMENT', size: 15, bold: true },
    { text: `Store ID: ${String(store.id)}   Status: ${String(store.status)}`, size: 10, bold: true },
    { text: `Registered On: ${formatIST(String(store.created_at))}`, size: 9.5 },
    { text: '------------------------------------------------------------------------------------', size: 9 },
    { text: 'SELLER IDENTITY & REGISTRATION DETAILS', size: 11, bold: true },
    { text: `Store Name: ${String(store.store_name || '')}`, size: 10 },
    { text: `Owner Name: ${String(store.owner_name || '')}   Username: ${String(store.owner_username || '')}`, size: 10 },
    { text: `Email: ${String(store.owner_email || '')}   Phone: ${String(store.store_contact || '')}`, size: 10 },
    { text: `Aadhaar Number: ${String(store.aadhaar_number || '')}   UPI ID: ${String(store.upi_id || '')}`, size: 10, bold: true },
    { text: `Store Address: ${String(store.store_address || 'India').slice(0, 74)}`, size: 10 },
    { text: `Terms Digitally Accepted: ${Number(store.agreed_to_terms) === 1 ? 'YES' : 'NO'}`, size: 10 },
    { text: '------------------------------------------------------------------------------------', size: 9 },
    { text: 'UPLOADED REGISTRATION KYC ARTIFACTS', size: 11, bold: true },
    { text: `1. Aadhaar Front Ref : ${String(store.aadhaar_front_key || 'N/A')}`, size: 9.5 },
    { text: `2. Aadhaar Back Ref  : ${String(store.aadhaar_back_key || 'N/A')}`, size: 9.5 },
    { text: `3. Seller Photo Ref  : ${String(store.photo_key || 'N/A')}`, size: 9.5 },
    { text: `4. Signature Ref     : ${String(store.signature_key || 'N/A')}`, size: 9.5 },
    { text: `5. Payment QR Ref    : ${String(store.qr_code_key || 'Optional / Not Uploaded')}`, size: 9.5 },
    { text: '------------------------------------------------------------------------------------', size: 9 },
    { text: 'LEGAL COMPLIANCE & ENFORCEMENT UNDERTAKING', size: 11, bold: true },
    { text: `I, ${String(store.owner_name || '')} (${String(store.store_name || '')}), certify all KYC details`, size: 9.5 },
    { text: 'uploaded during registration are genuine. If the Seller fails to fulfill orders,', size: 9.5 },
    { text: 'collects funds outside authorized VKSHOP checkout, commits fraud, or defaults on', size: 9.5 },
    { text: 'platform commission, VKSHOP Super Admin has full authority to permanently terminate', size: 9.5 },
    { text: 'the store and initiate legal action against the registered address & KYC identity.', size: 9.5 },
    { text: '------------------------------------------------------------------------------------', size: 9 },
    { text: `Admin Agreement Review: ${String(viewerName || store.agreement_viewed_by || 'Verified')}`, size: 10, bold: true },
    { text: `Timestamp (IST): ${formatIST(String(store.agreement_viewed_at || new Date().toISOString()))}`, size: 9.5 },
  ];

  const streamOps: string[] = ['BT'];
  let y = 785;
  for (const ln of lines.slice(0, 42)) {
    const font = ln.bold ? '/F2' : '/F1';
    const size = ln.size ?? 10;
    streamOps.push(`${font} ${size} Tf 1 0 0 1 42 ${y} Tm (${pdfEscape(ln.text)}) Tj`);
    y -= size + 7;
  }
  streamOps.push('ET');
  const streamContent = streamOps.join('\n');

  const enc = new TextEncoder();
  const parts: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let byteLen = enc.encode(parts[0]).byteLength;

  const pushObj = (num: number, body: string) => {
    offsets[num] = byteLen;
    const chunk = `${num} 0 obj\n${body}\nendobj\n`;
    parts.push(chunk);
    byteLen += enc.encode(chunk).byteLength;
  };

  pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  pushObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  pushObj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>');
  pushObj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pushObj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  pushObj(6, `<< /Length ${enc.encode(streamContent).byteLength} >>\nstream\n${streamContent}\nendstream`);

  const xrefOffset = byteLen;
  const xrefLines = ['xref', '0 7', '0000000000 65535 f '];
  for (let i = 1; i <= 6; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  parts.push(`\n${xrefLines.join('\n')}\ntrailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return enc.encode(parts.join(''));
}
