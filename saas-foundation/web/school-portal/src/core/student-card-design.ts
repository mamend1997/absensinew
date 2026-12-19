export interface CardPosition {
  x: number;
  y: number;
}

export interface CardTextStyle {
  font_size_pt: number;
  bold: boolean;
  italic: boolean;
}

export interface StudentCardHeaderLine extends CardTextStyle {
  text: string;
}

export interface StudentCardHeaderDesign {
  logo_data_url: string | null;
  lines: StudentCardHeaderLine[];
}

export interface StudentCardDesignSide {
  background_color: string;
  background_image_data_url: string | null;
  footer_start_color: string;
  footer_end_color: string;
  show_header: boolean;
  positions: Record<string, CardPosition>;
  text_styles: Record<string, CardTextStyle>;
  qr_size_mm: number;
}

export interface StudentCardDesign {
  width_cm: number;
  height_cm: number;
  header: StudentCardHeaderDesign | null;
  front: StudentCardDesignSide;
  back: StudentCardDesignSide;
  employee: StudentCardDesignSide;
  employee_width_cm: number;
  employee_height_cm: number;
}

const regularTextStyle = (font_size_pt: number): CardTextStyle => ({
  font_size_pt,
  bold: false,
  italic: false,
});

const LEGACY_DEFAULT_TEXT_STYLES: Record<string, CardTextStyle[]> = {
  title: [
    { font_size_pt: 6.2, bold: true, italic: false },
    { font_size_pt: 12, bold: true, italic: false },
  ],
  name: [{ font_size_pt: 6, bold: true, italic: false }],
  nisn: [{ font_size_pt: 4.5, bold: false, italic: false }],
  birth: [{ font_size_pt: 4.5, bold: false, italic: false }],
  gender: [{ font_size_pt: 4.5, bold: false, italic: false }],
  address: [{ font_size_pt: 4.5, bold: false, italic: false }],
  guidance: [{ font_size_pt: 4.7, bold: false, italic: false }],
};

export const DEFAULT_STUDENT_CARD_DESIGN: StudentCardDesign = {
  width_cm: 8.6,
  height_cm: 5.4,
  employee_width_cm: 5.4,
  employee_height_cm: 8.6,
  header: null,
  front: {
    background_color: '#ffffff',
    background_image_data_url: null,
    footer_start_color: '#ff9d12',
    footer_end_color: '#f26e0d',
    show_header: true,
    positions: {
      school_header: { x: 50, y: 13 },
      title: { x: 50, y: 29 },
      photo: { x: 16, y: 62 },
      name: { x: 60, y: 42 },
      nisn: { x: 60, y: 53 },
      birth: { x: 60, y: 63 },
      gender: { x: 60, y: 73 },
      address: { x: 60, y: 84 },
    },
    text_styles: {
      title: { font_size_pt: 9, bold: true, italic: false },
      name: regularTextStyle(6),
      nisn: regularTextStyle(6),
      birth: regularTextStyle(6),
      gender: regularTextStyle(6),
      address: regularTextStyle(6),
    },
    qr_size_mm: 21,
  },
  back: {
    background_color: '#ffffff',
    background_image_data_url: null,
    footer_start_color: '#ff9d12',
    footer_end_color: '#f26e0d',
    show_header: true,
    positions: {
      school_header: { x: 50, y: 13 },
      title: { x: 50, y: 34 },
      guidance: { x: 34, y: 64 },
      qr: { x: 83, y: 64 },
    },
    text_styles: {
      title: { font_size_pt: 9, bold: true, italic: false },
      guidance: regularTextStyle(6),
    },
    qr_size_mm: 21,
  },
  employee: {
    background_color: '#ffffff',
    background_image_data_url: null,
    footer_start_color: '#ff9d12',
    footer_end_color: '#f26e0d',
    show_header: true,
    positions: {
      school_header: { x: 50, y: 11 },
      photo: { x: 50, y: 40 },
      name: { x: 50, y: 60 },
      position: { x: 50, y: 64 },
      qr: { x: 50, y: 80 },
    },
    text_styles: {
      name: { font_size_pt: 7, bold: true, italic: false },
      position: regularTextStyle(6),
    },
    qr_size_mm: 20,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedPosition(value: unknown, fallback: CardPosition): CardPosition {
  if (!isRecord(value)) return fallback;
  const x = Number(value.x);
  const y = Number(value.y);
  return {
    x: Number.isFinite(x) ? Math.min(100, Math.max(0, x)) : fallback.x,
    y: Number.isFinite(y) ? Math.min(100, Math.max(0, y)) : fallback.y,
  };
}

function normalizedTextStyle(value: unknown, fallback: CardTextStyle): CardTextStyle {
  if (!isRecord(value)) return fallback;
  const fontSize = Number(value.font_size_pt);
  return {
    font_size_pt: Number.isFinite(fontSize) ? Math.min(24, Math.max(3, fontSize)) : fallback.font_size_pt,
    bold: typeof value.bold === 'boolean' ? value.bold : fallback.bold,
    italic: typeof value.italic === 'boolean' ? value.italic : fallback.italic,
  };
}

function normalizedSide(
  value: unknown,
  fallback: StudentCardDesignSide,
  migrateLegacyDefaults = true,
): StudentCardDesignSide {
  if (!isRecord(value)) return fallback;
  const positions = isRecord(value.positions) ? value.positions : {};
  const backgroundColor = typeof value.background_color === 'string' &&
    /^#[0-9a-f]{6}$/i.test(value.background_color)
    ? value.background_color
    : fallback.background_color;
  const backgroundImage = typeof value.background_image_data_url === 'string' &&
    /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value.background_image_data_url) &&
    value.background_image_data_url.length <= 550_000
    ? value.background_image_data_url
    : null;
  const footerStartColor = typeof value.footer_start_color === 'string' &&
    /^#[0-9a-f]{6}$/i.test(value.footer_start_color)
    ? value.footer_start_color
    : fallback.footer_start_color;
  const footerEndColor = typeof value.footer_end_color === 'string' &&
    /^#[0-9a-f]{6}$/i.test(value.footer_end_color)
    ? value.footer_end_color
    : fallback.footer_end_color;
  const textStyles = isRecord(value.text_styles) ? value.text_styles : {};
  const qrSize = Number(value.qr_size_mm);

  return {
    background_color: backgroundColor,
    background_image_data_url: backgroundImage,
    footer_start_color: footerStartColor,
    footer_end_color: footerEndColor,
    show_header: typeof value.show_header === 'boolean' ? value.show_header : fallback.show_header,
    positions: Object.fromEntries(
      Object.entries(fallback.positions).map(([key, position]) => [
        key,
        migrateLegacyDefaults && key === 'photo' &&
          isRecord(positions[key]) &&
          Number(positions[key].x) === 13 &&
          Number(positions[key].y) === 66
          ? position
          : normalizedPosition(positions[key], position),
      ]),
    ),
    text_styles: Object.fromEntries(
      Object.entries(fallback.text_styles).map(([key, textStyle]) => {
        const candidate = textStyles[key];
        const usesLegacyDefault = migrateLegacyDefaults && isRecord(candidate) &&
          (LEGACY_DEFAULT_TEXT_STYLES[key] ?? []).some((legacyStyle) =>
            Number(candidate.font_size_pt) === legacyStyle.font_size_pt &&
            candidate.bold === legacyStyle.bold &&
            candidate.italic === legacyStyle.italic);
        return [
          key,
          usesLegacyDefault ? textStyle : normalizedTextStyle(candidate, textStyle),
        ];
      }),
    ),
    qr_size_mm: !Number.isFinite(qrSize) || (migrateLegacyDefaults && qrSize === 17)
      ? fallback.qr_size_mm
      : Math.min(35, Math.max(10, qrSize)),
  };
}

function normalizedEmployeeSide(value: unknown): StudentCardDesignSide {
  const fallback = DEFAULT_STUDENT_CARD_DESIGN.employee;
  const side = normalizedSide(value, fallback, false);
  if (!isRecord(value)) return side;
  const oldDefaultPositions: Record<string, CardPosition> = {
    school_header: { x: 50, y: 12 },
    photo: { x: 50, y: 36 },
    name: { x: 50, y: 60 },
    position: { x: 50, y: 70 },
    qr: { x: 50, y: 85 },
  };
  const suppliedPositions = isRecord(value.positions) ? value.positions : {};
  const positions = { ...side.positions };
  for (const [key, oldDefault] of Object.entries(oldDefaultPositions)) {
    const supplied = suppliedPositions[key];
    if (isRecord(supplied) &&
        Number(supplied.x) === oldDefault.x &&
        Number(supplied.y) === oldDefault.y) {
      positions[key] = fallback.positions[key];
    }
  }
  return {
    ...side,
    positions,
    qr_size_mm: Number(value.qr_size_mm) === 13 ? fallback.qr_size_mm : side.qr_size_mm,
  };
}

function normalizedHeader(value: unknown): StudentCardHeaderDesign | null {
  if (!isRecord(value)) return null;
  const lines = Array.isArray(value.lines) ? value.lines : [];
  const logo = typeof value.logo_data_url === 'string' &&
    /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value.logo_data_url) &&
    value.logo_data_url.length <= 550_000
    ? value.logo_data_url
    : null;
  return {
    logo_data_url: logo,
    lines: Array.from({ length: 5 }, (_, index) => {
      const line = lines[index];
      const style = normalizedTextStyle(line, { font_size_pt: index === 0 ? 10 : 6, bold: index === 0, italic: false });
      return {
        ...style,
        text: isRecord(line) && typeof line.text === 'string' ? line.text.slice(0, 120) : '',
      };
    }),
  };
}

export function createDefaultStudentCardHeader(
  schoolName: string,
  npsn: string,
  schoolAddress: string,
  logoDataUrl: string | null,
): StudentCardHeaderDesign {
  return {
    logo_data_url: logoDataUrl,
    lines: [
      { text: schoolName, font_size_pt: 10, bold: true, italic: false },
      { text: npsn ? `NPSN: ${npsn}` : '', font_size_pt: 6, bold: false, italic: false },
      { text: schoolAddress, font_size_pt: 6, bold: false, italic: false },
      { text: '', font_size_pt: 6, bold: false, italic: false },
      { text: '', font_size_pt: 6, bold: false, italic: false },
    ],
  };
}

export function fitStudentCardHeaderLine(
  line: StudentCardHeaderLine,
  availableWidthMm: number,
  context: CanvasRenderingContext2D | null,
): number {
  if (!line.text || !context) return line.font_size_pt;
  const fontSizePx = line.font_size_pt * 96 / 72;
  context.font = `${line.italic ? 'italic ' : ''}${line.bold ? 'bold ' : ''}${fontSizePx}px Arial`;
  const textWidth = context.measureText(line.text).width;
  const availableWidthPx = availableWidthMm * 96 / 25.4;
  if (!textWidth || textWidth <= availableWidthPx) return line.font_size_pt;
  return line.font_size_pt * availableWidthPx / textWidth;
}

export function normalizeStudentCardDesign(value: unknown): StudentCardDesign {
  if (!isRecord(value)) return DEFAULT_STUDENT_CARD_DESIGN;
  return {
    width_cm: 8.6,
    height_cm: 5.4,
    employee_width_cm: 5.4,
    employee_height_cm: 8.6,
    header: normalizedHeader(value.header),
    front: normalizedSide(value.front, DEFAULT_STUDENT_CARD_DESIGN.front),
    back: normalizedSide(value.back, DEFAULT_STUDENT_CARD_DESIGN.back),
    employee: normalizedEmployeeSide(value.employee),
  };
}
