const academicSuffixes: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:^|[\s,])s\s*\.?\s*pd\s*\.?\s*i\s*\.?\s*$/i, label: 'S.Pd.I.' },
  { pattern: /(?:^|[\s,])m\s*\.?\s*kom\s*\.?\s*$/i, label: 'M.Kom.' },
  { pattern: /(?:^|[\s,])m\s*\.?\s*pd\s*\.?\s*$/i, label: 'M.Pd.' },
  { pattern: /(?:^|[\s,])s\s*\.?\s*kom\s*\.?\s*$/i, label: 'S.Kom.' },
  { pattern: /(?:^|[\s,])s\s*\.?\s*sos\s*\.?\s*$/i, label: 'S.Sos.' },
  { pattern: /(?:^|[\s,])s\s*\.?\s*si\s*\.?\s*$/i, label: 'S.Si.' },
  { pattern: /(?:^|[\s,])s\s*\.?\s*pd\s*\.?\s*$/i, label: 'S.Pd.' },
  { pattern: /(?:^|[\s,])s\s*\.?\s*e\s*\.?\s*$/i, label: 'S.E.' },
  { pattern: /(?:^|[\s,])s\s*\.?\s*h\s*\.?\s*$/i, label: 'S.H.' },
  { pattern: /(?:^|[\s,])s\s*\.?\s*kep\s*\.?\s*$/i, label: 'S.Kep.' },
];

function titleCaseWord(value: string) {
  if (/^[\p{L}]\.?$/u.test(value)) return `${value[0].toLocaleUpperCase('id-ID')}.`;
  return value.split(/([-'])/).map((part) =>
    part === '-' || part === "'" || !part
      ? part
      : part[0].toLocaleUpperCase('id-ID') + part.slice(1).toLocaleLowerCase('id-ID'),
  ).join('');
}

export function formatDisplayName(value: unknown): string {
  const original = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!original) return '—';

  let name = original;
  const suffixes: string[] = [];
  for (let count = 0; count < 3; count += 1) {
    const suffix = academicSuffixes
      .map((item) => ({ ...item, match: name.match(item.pattern) }))
      .find((item) => item.match);
    if (!suffix?.match) break;
    name = name.slice(0, suffix.match.index).replace(/[.,\s]+$/g, '').trim();
    suffixes.unshift(suffix.label);
  }

  const prefixes: string[] = [];
  const prefixLabels: Record<string, string> = {
    dr: 'Dr.',
    prof: 'Prof.',
    hj: 'Hj.',
    h: 'H.',
    kh: 'KH.',
  };
  while (name) {
    const match = name.match(/^(dr|prof|hj|h|kh)\.?\s+/i);
    if (!match) break;
    const key = match[1].toLocaleLowerCase('id-ID');
    prefixes.push(prefixLabels[key]);
    name = name.slice(match[0].length).trim();
  }

  const formattedName = name
    .replace(/[.,]+$/g, '')
    .split(/\s+/)
    .map(titleCaseWord)
    .join(' ');
  return [...prefixes, formattedName, ...suffixes].filter(Boolean).join(' ');
}

export function formatPhoneNumber(value: unknown): { text: string; valid: boolean | null } {
  const original = String(value ?? '').trim();
  const digits = original.replace(/\D/g, '');
  if (!digits) return { text: '-', valid: null };

  const international = digits.startsWith('62');
  const localDigits = international
    ? digits.slice(2)
    : digits.startsWith('0')
      ? digits.slice(1)
      : digits;
  const displayDigits = international
    ? localDigits
    : digits.startsWith('0')
      ? digits
      : `0${digits}`;
  const groups = displayDigits.match(/.{1,4}/g) ?? [displayDigits];
  return {
    text: `${international ? '+62 ' : ''}${groups.join('-')}`,
    valid: /^8\d{8,11}$/.test(localDigits),
  };
}
