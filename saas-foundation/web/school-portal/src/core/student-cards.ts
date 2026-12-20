import QRCode from 'qrcode';
import {
  createDefaultStudentCardHeader,
  type StudentCardDesign,
  type StudentCardDesignSide,
} from './student-card-design';

export interface PrintableStudentCard {
  id: string;
  name: string;
  nisn: string;
  birth_place: string;
  birth_date: string;
  gender: string;
  address: string;
  code: string;
  photo_data: string | null;
}

interface StudentCardBranding {
  application_name: string;
  logo_data_url: string | null;
  card_back_text: string;
  card_design: StudentCardDesign;
}

interface StudentCardSchoolDetails {
  npsn: string;
  address: string;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] ?? character);
}

function formatBirthDate(value: string) {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  if (!year || !month || !day) return '';
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(year, month - 1, day));
}

function positionStyle(side: StudentCardDesignSide, key: string) {
  const position = side.positions[key] ?? { x: 50, y: 50 };
  const x = Number.isFinite(position.x) ? Math.min(100, Math.max(0, position.x)) : 50;
  const y = Number.isFinite(position.y) ? Math.min(100, Math.max(0, position.y)) : 50;
  return `left:${x}%;top:${y}%`;
}

function guidancePositionStyle(side: StudentCardDesignSide) {
  const position = side.positions.guidance ?? { x: 50, y: 50 };
  const x = Number.isFinite(position.x) ? Math.min(71, Math.max(29, position.x)) : 50;
  const y = Number.isFinite(position.y) ? Math.min(66, Math.max(34, position.y)) : 50;
  return `left:${x}%;top:${y}%`;
}

function backgroundStyle(side: StudentCardDesignSide) {
  const color = /^#[0-9a-f]{6}$/i.test(side.background_color) ? side.background_color : '#ffffff';
  const image = side.background_image_data_url
    ? `;background-image:url(&quot;${escapeHtml(side.background_image_data_url)}&quot;)`
    : '';
  return `background-color:${color}${image}`;
}

function cardFooterHtml(side: StudentCardDesignSide) {
  if (side.background_image_data_url) return '';
  const startColor = /^#[0-9a-f]{6}$/i.test(side.footer_start_color)
    ? side.footer_start_color
    : '#ff9d12';
  const endColor = /^#[0-9a-f]{6}$/i.test(side.footer_end_color)
    ? side.footer_end_color
    : '#f26e0d';
  return `<svg class="card-footer" viewBox="0 0 860 90" preserveAspectRatio="none" aria-hidden="true">
    <path d="M0 28 C100 56 184 45 280 24 C388 0 466 18 564 43 C674 72 770 45 860 18 V90 H0Z" fill="${startColor}"/>
    <path d="M0 55 C110 78 210 66 314 47 C426 26 506 40 604 62 C706 84 792 63 860 45 V90 H0Z" fill="${endColor}"/>
  </svg>`;
}

function textStyle(side: StudentCardDesignSide, key: string) {
  const style = side.text_styles[key];
  if (!style) return '';
  return `font-size:${style.font_size_pt}pt;font-weight:${style.bold ? 700 : 400};font-style:${style.italic ? 'italic' : 'normal'}`;
}

function cardHeaderHtml(
  branding: StudentCardBranding,
  school: StudentCardSchoolDetails,
  side: StudentCardDesignSide,
) {
  const header = branding.card_design.header ?? createDefaultStudentCardHeader(
    branding.application_name,
    school.npsn,
    school.address,
    branding.logo_data_url,
  );
  const logo = header.logo_data_url
    ? `<img class="school-logo" src="${escapeHtml(header.logo_data_url)}" alt="">`
    : '';
  const lines = header.lines
    .filter((line) => line.text)
    .map((line) => `<span style="font-size:${line.font_size_pt}pt;font-weight:${line.bold ? 700 : 400};font-style:${line.italic ? 'italic' : 'normal'}">${escapeHtml(line.text)}</span>`)
    .join('');
  return `<header class="card-header card-positioned" style="${positionStyle(side, 'school_header')}">${logo}<div class="school-title">${lines}</div></header>`;
}

export async function renderStudentCards(
  printWindow: Window,
  students: PrintableStudentCard[],
  branding: StudentCardBranding,
  school: StudentCardSchoolDetails,
) {
  const backText = branding.card_back_text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const sheets: string[] = [];

  for (let offset = 0; offset < students.length; offset += 5) {
    const sheetStudents = students.slice(offset, offset + 5);
    const cards = await Promise.all(sheetStudents.map(async (student) => {
      const qrImage = await QRCode.toDataURL(student.code, {
        width: 240,
        margin: 1,
        errorCorrectionLevel: 'M',
      });
      const photo = student.photo_data
        ? `<img class="student-photo" src="${escapeHtml(student.photo_data)}" alt="">`
        : '<div class="student-photo photo-empty">FOTO 3 × 4</div>';
      const details = [
        ['name', 'Nama', student.name],
        ['nisn', 'NISN', student.nisn || '—'],
        ['birth', 'TTL', [student.birth_place, formatBirthDate(student.birth_date)].filter(Boolean).join(', ') || '—'],
        ['gender', 'Jenis Kelamin', student.gender || '—'],
        ['address', 'Alamat', student.address || '—'],
      ].map(([key, label, value]) => `<div class="detail-row detail-${key} card-positioned" style="${positionStyle(branding.card_design.front, key)};${textStyle(branding.card_design.front, key)}"><span>${label}</span><b>:</b><strong>${escapeHtml(value)}</strong></div>`).join('');
      const rules = backText.map((line) => `<li>${escapeHtml(line)}</li>`).join('');

      return `<div class="card-pair">
        <article class="student-card front" style="${backgroundStyle(branding.card_design.front)}">
          ${branding.card_design.front.show_header ? cardHeaderHtml(branding, school, branding.card_design.front) : ''}
          <h2 class="card-positioned" style="${positionStyle(branding.card_design.front, 'title')};${textStyle(branding.card_design.front, 'title')}">KARTU TANDA PELAJAR</h2>
          <div class="photo-positioned card-positioned" style="${positionStyle(branding.card_design.front, 'photo')}">${photo}</div>
          ${details}
          ${cardFooterHtml(branding.card_design.front)}
        </article>
        <article class="student-card back" style="${backgroundStyle(branding.card_design.back)}">
          ${branding.card_design.back.show_header ? cardHeaderHtml(branding, school, branding.card_design.back) : ''}
          <h2 class="card-positioned" style="${positionStyle(branding.card_design.back, 'title')};${textStyle(branding.card_design.back, 'title')}">KETERANGAN</h2>
          <div class="back-guidance card-positioned" style="${guidancePositionStyle(branding.card_design.back)};${textStyle(branding.card_design.back, 'guidance')}"><ol>${rules}</ol></div>
          <img class="card-qr card-positioned" style="${positionStyle(branding.card_design.back, 'qr')};width:${branding.card_design.back.qr_size_mm}mm;height:${branding.card_design.back.qr_size_mm}mm" src="${qrImage}" alt="QR siswa ${escapeHtml(student.name)}">
          ${cardFooterHtml(branding.card_design.back)}
        </article>
      </div>`;
    }));
    sheets.push(`<section class="sheet">${cards.join('')}</section>`);
  }

  printWindow.document.open();
  printWindow.document.write(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Cetak Kartu Siswa</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&amp;display=swap" rel="stylesheet"><style>
    @page{size:A4 portrait;margin:8mm}*{box-sizing:border-box}
    html,body{margin:0;padding:0;color:#231f20;font-family:Inter,Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    body{background:#e8e8e8}.sheet{width:194mm;height:281mm;margin:10mm auto;display:grid;grid-template-columns:1fr;grid-template-rows:repeat(5,54mm);align-content:center;justify-items:center;gap:2mm;break-after:page;page-break-after:always}
    .sheet:last-child{break-after:auto;page-break-after:auto}.card-pair{width:176mm;height:54mm;display:grid;grid-template-columns:86mm 86mm;gap:4mm}
    .student-card{position:relative;width:86mm;height:54mm;overflow:hidden;border:.35mm solid #ed7a13;border-radius:2mm;background-color:#fff;background-position:center;background-repeat:no-repeat;background-size:cover}
    .card-positioned{position:absolute;z-index:1;transform:translate(-50%,-50%)}
    .card-header{width:92%;height:12mm;display:flex;align-items:center;gap:1.5mm;padding:1mm 2mm;border-radius:1.5mm;background:linear-gradient(108deg,#f36d0d,#ffa212);color:#fff}
    .school-logo{width:8mm;height:8mm;flex:0 0 8mm;object-fit:contain}.logo-empty{display:grid;place-items:center;border:.3mm solid rgba(255,255,255,.8);border-radius:50%;font-size:4pt;font-weight:700}
    .school-title{display:flex;min-width:0;flex-direction:column;overflow:hidden;line-height:1.05}.school-title span{overflow:hidden;max-width:100%;text-overflow:ellipsis;white-space:nowrap}
    .student-card h2{width:92%;margin:0;text-align:center;text-decoration:underline;font-size:6.2pt;line-height:1.15}
    .photo-positioned{width:17mm;height:22.7mm}.student-photo{display:block;width:17mm;height:22.7mm;object-fit:cover;border-radius:1mm;background:#f2f2f2}.photo-empty{display:grid;place-items:center;color:#8b8b8b;font-size:4pt}
    .detail-row{width:64%;display:grid;grid-template-columns:15mm 1.5mm minmax(0,1fr);gap:1.25px;align-items:start;font-size:4.5pt;line-height:1.1;text-align:left}
    .detail-row span,.detail-row b,.detail-row strong{font-weight:inherit}.detail-row strong{min-width:0;overflow-wrap:anywhere}
    .detail-name{font-size:6pt;line-height:1.05}
    .card-footer{position:absolute;z-index:0;right:0;bottom:0;left:0;width:100%;height:9mm;pointer-events:none}
    .back-guidance{width:58%;max-height:68%;overflow:hidden;text-align:left}.back-guidance ol{margin:0;padding-left:4mm;font-size:inherit;line-height:1.35}.back-guidance li{padding-left:.4mm;margin-bottom:.6mm}
    .card-qr{width:17mm;height:17mm;object-fit:contain}
    @media screen{.sheet{background:#fff;box-shadow:0 2mm 8mm rgba(0,0,0,.2)}}
    @media print{body{background:#fff}.sheet{height:276mm;margin:0;gap:1.5mm;align-content:start;break-inside:avoid;page-break-inside:avoid}.card-pair{break-inside:avoid;page-break-inside:avoid}.student-card{break-inside:avoid;page-break-inside:avoid}}
  </style></head><body>${sheets.join('')}</body></html>`);
  printWindow.document.close();
  await Promise.all(Array.from(printWindow.document.images, (image) => image.decode()));
  await printWindow.document.fonts.ready;
  printWindow.focus();
  printWindow.print();
}
