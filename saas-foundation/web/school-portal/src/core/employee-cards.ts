import QRCode from 'qrcode';
import {
  fitStudentCardHeaderLine,
  type StudentCardDesignSide,
  type StudentCardHeaderDesign,
} from './student-card-design';

export interface PrintableEmployeeCard {
  id: string;
  name: string;
  position: string;
  code: string;
  photo_data: string | null;
}

interface EmployeeCardBranding {
  header: StudentCardHeaderDesign;
  employee_design: StudentCardDesignSide;
  employee_width_cm: number;
  employee_height_cm: number;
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

function positionStyle(side: StudentCardDesignSide, key: string) {
  const position = side.positions[key] ?? { x: 50, y: 50 };
  const x = Number.isFinite(position.x) ? Math.min(100, Math.max(0, position.x)) : 50;
  const y = Number.isFinite(position.y) ? Math.min(100, Math.max(0, position.y)) : 50;
  return `left:${x}%;top:${y}%`;
}

function textStyle(side: StudentCardDesignSide, key: string) {
  const style = side.text_styles[key];
  if (!style) return '';
  return `font-size:${style.font_size_pt}pt;font-weight:${style.bold ? 700 : 400};font-style:${style.italic ? 'italic' : 'normal'}`;
}

function backgroundStyle(side: StudentCardDesignSide) {
  const backgroundColor = /^#[0-9a-f]{6}$/i.test(side.background_color)
    ? side.background_color
    : '#ffffff';
  const backgroundImage = side.background_image_data_url
    ? `;background-image:url(&quot;${escapeHtml(side.background_image_data_url)}&quot;)`
    : '';
  return `background-color:${backgroundColor}${backgroundImage}`;
}

function cardWaveHtml(side: StudentCardDesignSide) {
  if (side.background_image_data_url) return '';
  const start = /^#[0-9a-f]{6}$/i.test(side.footer_start_color)
    ? side.footer_start_color
    : '#ff9d12';
  const end = /^#[0-9a-f]{6}$/i.test(side.footer_end_color)
    ? side.footer_end_color
    : '#f26e0d';
  return `<svg class="card-wave" viewBox="0 0 450 90" preserveAspectRatio="none" aria-hidden="true">
    <path d="M0 28 C65 56 98 45 150 24 C205 0 245 18 296 43 C354 72 405 45 450 18 V90 H0Z" fill="${start}"/>
    <path d="M0 55 C60 78 110 66 164 47 C220 26 267 40 319 62 C370 84 414 63 450 45 V90 H0Z" fill="${end}"/>
  </svg>`;
}

export async function renderEmployeeCards(
  printWindow: Window,
  employees: PrintableEmployeeCard[],
  branding: EmployeeCardBranding,
) {
  const side = branding.employee_design;
  const cardWidthMm = branding.employee_width_cm * 10;
  const cardHeightMm = branding.employee_height_cm * 10;
  const sheetWidthMm = 287;
  const sheetHeightMm = 200;
  const gapMm = 2;
  const columns = Math.floor((sheetWidthMm + gapMm) / (cardWidthMm + gapMm));
  const rows = Math.floor((sheetHeightMm + gapMm) / (cardHeightMm + gapMm));
  const cardsPerSheet = columns * rows;
  const photoWidthMm = cardWidthMm * 0.42;
  const photoHeightMm = photoWidthMm * 4 / 3;
  const headerTextWidthMm = cardWidthMm * 0.88 - 2 - 6 - 1.5;
  const headerMeasureContext = printWindow.document.createElement('canvas').getContext('2d');
  const sheets: string[] = [];

  for (let offset = 0; offset < employees.length; offset += cardsPerSheet) {
    const sheetEmployees = employees.slice(offset, offset + cardsPerSheet);
    const cards = await Promise.all(sheetEmployees.map(async (employee) => {
      const qrImage = await QRCode.toDataURL(employee.code, {
        width: 240,
        margin: 1,
        errorCorrectionLevel: 'M',
      });
      const photo = employee.photo_data
        ? `<img class="employee-photo" src="${escapeHtml(employee.photo_data)}" alt="">`
        : '<div class="employee-photo photo-empty">FOTO</div>';
      const logo = branding.header.logo_data_url
        ? `<img class="school-logo" src="${escapeHtml(branding.header.logo_data_url)}" alt="">`
        : '';
      const headerLines = branding.header.lines
        .filter((line) => line.text)
        .map((line) => `<span style="font-size:${fitStudentCardHeaderLine(line, headerTextWidthMm, headerMeasureContext)}pt;font-weight:${line.bold ? 700 : 400};font-style:${line.italic ? 'italic' : 'normal'}">${escapeHtml(line.text)}</span>`)
        .join('');
      return `<article class="employee-card" style="${backgroundStyle(side)}">
        ${side.show_header ? `<header class="card-header card-positioned" style="${positionStyle(side, 'school_header')}">${logo}<div class="school-title">${headerLines}</div></header>` : ''}
        <div class="photo-positioned card-positioned" style="${positionStyle(side, 'photo')}">${photo}</div>
        <strong class="employee-name card-positioned" style="${positionStyle(side, 'name')};${textStyle(side, 'name')}">${escapeHtml(employee.name)}</strong>
        <span class="employee-position card-positioned" style="${positionStyle(side, 'position')};${textStyle(side, 'position')}">${escapeHtml(employee.position)}</span>
        <img class="employee-qr card-positioned" style="${positionStyle(side, 'qr')};width:${side.qr_size_mm}mm;height:${side.qr_size_mm}mm" src="${qrImage}" alt="Barcode ${escapeHtml(employee.name)}">
        ${cardWaveHtml(side)}
      </article>`;
    }));
    sheets.push(`<section class="sheet">${cards.join('')}</section>`);
  }

  printWindow.document.open();
  printWindow.document.write(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Cetak Kartu Pegawai</title><style>
    @page{size:A4 landscape;margin:5mm}*{box-sizing:border-box}
    html,body{margin:0;padding:0;color:#231f20;font-family:Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    body{background:#e8e8e8}.sheet{width:${sheetWidthMm}mm;height:${sheetHeightMm}mm;margin:8mm auto;display:grid;grid-template-columns:repeat(${columns},${cardWidthMm}mm);grid-template-rows:repeat(${rows},${cardHeightMm}mm);align-content:center;justify-content:center;gap:${gapMm}mm;break-after:page;page-break-after:always}
    .sheet:last-child{break-after:auto;page-break-after:auto}.employee-card{position:relative;width:${cardWidthMm}mm;height:${cardHeightMm}mm;overflow:hidden;border:.35mm solid #ed7a13;border-radius:2mm;background-color:#fff;background-position:center;background-repeat:no-repeat;background-size:cover}
    .card-positioned{position:absolute;z-index:1;transform:translate(-50%,-50%)}
    .card-header{display:flex;width:88%;height:16mm;align-items:center;justify-content:center;gap:1.5mm;overflow:hidden;border-radius:1.5mm;background:linear-gradient(108deg,#f36d0d,#ffa212);padding:1mm;color:white}
    .school-logo{width:6mm;height:6mm;flex:0 0 6mm;object-fit:contain}.school-title{display:flex;width:0;min-width:0;flex:1 1 0;flex-direction:column;overflow:hidden;line-height:1.05}.school-title span{display:block;width:100%;min-width:0;overflow:hidden;white-space:nowrap}
    .photo-positioned{width:${photoWidthMm}mm;height:${photoHeightMm}mm}.employee-photo{display:block;width:${photoWidthMm}mm;height:${photoHeightMm}mm;object-fit:cover;border-radius:2mm;background:#f2f2f2}.photo-empty{display:grid;place-items:center;color:#8b8b8b;font-size:5pt}
    .employee-name,.employee-position{width:90%;overflow:hidden;text-align:center;text-overflow:ellipsis;white-space:nowrap}.employee-qr{object-fit:contain}.card-wave{position:absolute;z-index:0;right:0;bottom:0;left:0;width:100%;height:8mm;pointer-events:none}
    @media screen{.sheet{background:#fff;box-shadow:0 2mm 8mm rgba(0,0,0,.2)}}
    @media print{body{background:#fff}.sheet{margin:0}.employee-card{break-inside:avoid;page-break-inside:avoid}}
  </style></head><body>${sheets.join('')}</body></html>`);
  printWindow.document.close();
  await Promise.all(Array.from(printWindow.document.images, (image) => image.decode()));
  printWindow.focus();
  printWindow.print();
}
