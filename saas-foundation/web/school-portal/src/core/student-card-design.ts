export interface CardPosition {
  x: number;
  y: number;
}

export interface StudentCardDesignSide {
  background_color: string;
  background_image_data_url: string | null;
  positions: Record<string, CardPosition>;
}

export interface StudentCardDesign {
  width_cm: number;
  height_cm: number;
  front: StudentCardDesignSide;
  back: StudentCardDesignSide;
}

export const DEFAULT_STUDENT_CARD_DESIGN: StudentCardDesign = {
  width_cm: 8.6,
  height_cm: 5.4,
  front: {
    background_color: '#ffffff',
    background_image_data_url: null,
    positions: {
      school_header: { x: 50, y: 13 },
      title: { x: 50, y: 29 },
      photo: { x: 13, y: 66 },
      name: { x: 60, y: 42 },
      nisn: { x: 60, y: 53 },
      birth: { x: 60, y: 63 },
      gender: { x: 60, y: 73 },
      address: { x: 60, y: 84 },
    },
  },
  back: {
    background_color: '#ffffff',
    background_image_data_url: null,
    positions: {
      school_header: { x: 50, y: 13 },
      title: { x: 50, y: 34 },
      guidance: { x: 34, y: 64 },
      qr: { x: 83, y: 64 },
    },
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

function normalizedSide(
  value: unknown,
  fallback: StudentCardDesignSide,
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

  return {
    background_color: backgroundColor,
    background_image_data_url: backgroundImage,
    positions: Object.fromEntries(
      Object.entries(fallback.positions).map(([key, position]) => [
        key,
        normalizedPosition(positions[key], position),
      ]),
    ),
  };
}

export function normalizeStudentCardDesign(value: unknown): StudentCardDesign {
  if (!isRecord(value)) return DEFAULT_STUDENT_CARD_DESIGN;
  return {
    width_cm: 8.6,
    height_cm: 5.4,
    front: normalizedSide(value.front, DEFAULT_STUDENT_CARD_DESIGN.front),
    back: normalizedSide(value.back, DEFAULT_STUDENT_CARD_DESIGN.back),
  };
}
