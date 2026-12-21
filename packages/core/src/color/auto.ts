/**
 * Choosing a colour for a new folder: one that looks as different as it can from every colour
 * already in the calendar, on the 16-colour palette the app draws with.
 *
 * It works on the hue wheel. With nothing there it starts at blue; with one colour it takes the
 * opposite side of the wheel; with two opposite ones, the quarter between them; and so on, always
 * the middle of the widest empty stretch. When every hue is taken it falls back to brown and
 * graphite (the low-intensity ones), and after that to whichever colour is used least.
 *
 * A folder keeps the colour it was given: nothing here runs again for a folder that has one.
 */
import type { Directory } from '../model/index.js';

/** The palette's colours as hex (the `dot` shade of the light theme), in the order of the kit. */
export const PALETTE_DOTS = {
  red: '#cb4644',
  orange: '#c25600',
  amber: '#a76c00',
  yellow: '#8d7a00',
  lime: '#678800',
  green: '#009342',
  teal: '#008e7d',
  cyan: '#008a9d',
  sky: '#0083bd',
  blue: '#3f75dd',
  indigo: '#6a69db',
  violet: '#885ed0',
  purple: '#a353ba',
  pink: '#c04688',
  brown: '#9e6e4d',
  graphite: '#727b87',
} as const;

export type PaletteId = keyof typeof PALETTE_DOTS;
const IDS = Object.keys(PALETTE_DOTS) as PaletteId[];

/** Low-intensity colours: they have no hue of their own to keep apart. */
const QUIET: ReadonlySet<PaletteId> = new Set<PaletteId>(['brown', 'graphite']);
/** A quiet colour is picked once no hue is further than this from one in use. */
const CROWDED = 12;

const rgb = (hex: string): [number, number, number] => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

function hueOf(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

const HUES = Object.fromEntries(IDS.map((id) => [id, hueOf(PALETTE_DOTS[id])])) as Record<
  PaletteId,
  number
>;

/** How far apart two hues are on the wheel, 0 to 180 degrees. */
const apart = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/** The palette colour a hex colour is drawn as (the app shows any colour as its nearest one). */
export function nearestPaletteId(hex: string): PaletteId | undefined {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return undefined;
  const [r, g, b] = rgb(hex);
  let best: PaletteId | undefined;
  let bestD = Infinity;
  for (const id of IDS) {
    const [pr, pg, pb] = rgb(PALETTE_DOTS[id]);
    const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (d < bestD) {
      bestD = d;
      best = id;
    }
  }
  return best;
}

const AUTOMATIC = IDS.filter((id) => !QUIET.has(id));

/** A steady palette colour for something that has none of its own, from a key such as its id. */
export function fallbackPaletteId(key: string): PaletteId {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return AUTOMATIC[h % AUTOMATIC.length] ?? 'blue';
}

/**
 * The colour each folder is drawn with: its own, else the nearest one above it that has any, else
 * the steady one of the top folder of its chain. Deleted folders are not asked about.
 */
export function folderColors(
  directories: readonly Pick<Directory, 'id' | 'parentId' | 'color'>[],
): string[] {
  const byId = new Map(directories.map((d) => [d.id as string, d]));
  return directories.map((d) => {
    let at: Pick<Directory, 'id' | 'parentId' | 'color'> | undefined = d;
    let top: string = d.id;
    for (let guard = 0; at !== undefined && guard < 64; guard++) {
      top = at.id;
      if (at.color !== undefined) return at.color;
      at = at.parentId === null ? undefined : byId.get(at.parentId);
    }
    return PALETTE_DOTS[fallbackPaletteId(top)];
  });
}

/**
 * A palette colour (as hex) far from every colour in `used`, which may be any hex colours (the
 * calendar's folders and items). The same input always gives the same colour.
 */
export function pickAutoColor(used: readonly (string | undefined)[]): string {
  const taken = used.flatMap((hex) => {
    const id = hex === undefined ? undefined : nearestPaletteId(hex);
    return id === undefined ? [] : [id];
  });
  if (taken.length === 0) return PALETTE_DOTS.blue;
  const hues = taken.filter((id) => !QUIET.has(id)).map((id) => HUES[id]);
  const times = (id: PaletteId): number => taken.filter((t) => t === id).length;
  // Blue first, so that an empty calendar and a tie both start from the same place.
  const order = ['blue', ...IDS.filter((id) => id !== 'blue')] as PaletteId[];
  let best: PaletteId = 'blue';
  let bestScore = -1;
  let bestTimes = Infinity;
  for (const id of order) {
    const score = QUIET.has(id)
      ? times(id) === 0
        ? CROWDED
        : 0
      : hues.length === 0
        ? 180
        : Math.min(...hues.map((h) => apart(HUES[id], h)));
    const n = times(id);
    if (score > bestScore || (score === bestScore && n < bestTimes)) {
      best = id;
      bestScore = score;
      bestTimes = n;
    }
  }
  return PALETTE_DOTS[best];
}
