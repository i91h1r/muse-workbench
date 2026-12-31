export interface PastelTheme {
  key: string;
  label: string;
  /** Primary card surface fill (macaron pastel) */
  bg: string;
  /** Subtle deeper organic wave/duotone accent inside card */
  wave: string;
  /** Soft orb surface for slim rail & avatars */
  orbBg: string;
  /** Deep crisp ink/dot accent for high readability */
  accent: string;
}

export const PASTEL_THEMES: PastelTheme[] = [
  {
    key: '#f4b8c7',
    label: '樱粉',
    bg: '#FBDCE4',
    wave: '#F5C4D2',
    orbBg: '#FAD5DF',
    accent: '#C93B6B',
  },
  {
    key: '#f7c99b',
    label: '杏桃',
    bg: '#FDE4C8',
    wave: '#FAD2A8',
    orbBg: '#FCE0C0',
    accent: '#C76912',
  },
  {
    key: '#cfc7fa',
    label: '丁香',
    bg: '#E5E0FE',
    wave: '#D4CCFC',
    orbBg: '#E0DAFD',
    accent: '#6344DC',
  },
  {
    key: '#b2ecc8',
    label: '薄荷',
    bg: '#D2F6E1',
    wave: '#B6ECCD',
    orbBg: '#CBF3DC',
    accent: '#0E8A55',
  },
  {
    key: '#b9e0fd',
    label: '晴空',
    bg: '#D8EEFF',
    wave: '#BFE1FE',
    orbBg: '#D1EBFF',
    accent: '#1868D6',
  },
  {
    key: '#fbe396',
    label: '奶黄',
    bg: '#FEF1C3',
    wave: '#FBE498',
    orbBg: '#FDEEB9',
    accent: '#B57B05',
  },
];

// Map legacy hex colorTags or new pastel keys seamlessly onto our curated macaron themes
export function resolvePastelTheme(colorTag?: string | null, index = 0): PastelTheme {
  if (colorTag) {
    const normalized = colorTag.toLowerCase();
    const direct = PASTEL_THEMES.find((t) => t.key === normalized || t.bg.toLowerCase() === normalized);
    if (direct) return direct;
    // Legacy vivid color tags from earlier versions -> map cleanly to matching pastel family
    if (normalized.includes('ec4899') || normalized.includes('f472b6') || normalized.includes('d9468f') || normalized.includes('fb7185') || normalized.includes('dc3545') || normalized.includes('ef4444')) {
      return PASTEL_THEMES[0];
    }
    if (normalized.includes('f59e0b') || normalized.includes('fbbf24') || normalized.includes('d97706')) {
      return PASTEL_THEMES[1];
    }
    if (normalized.includes('8b5cf6') || normalized.includes('a78bfa') || normalized.includes('7c5cdb')) {
      return PASTEL_THEMES[2];
    }
    if (normalized.includes('10b981') || normalized.includes('34d399') || normalized.includes('0f9d66')) {
      return PASTEL_THEMES[3];
    }
    if (normalized.includes('3b82f6') || normalized.includes('60a5fa') || normalized.includes('2563eb') || normalized.includes('06b6d4')) {
      return PASTEL_THEMES[4];
    }
  }
  return PASTEL_THEMES[Math.abs(index) % PASTEL_THEMES.length]!;
}

export function getAccountShortGlyph(name: string): string {
  const trimmed = name.trim();
  const numMatch = trimmed.match(/(\d{1,2})\b/);
  if (numMatch) return numMatch[1].padStart(2, '0');
  return (trimmed[0] || 'M').toUpperCase();
}
