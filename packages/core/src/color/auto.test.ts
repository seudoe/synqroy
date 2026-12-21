import { describe, expect, it } from 'vitest';
import {
  PALETTE_DOTS,
  fallbackPaletteId,
  folderColors,
  nearestPaletteId,
  pickAutoColor,
  type PaletteId,
} from './auto.js';

const idOf = (hex: string): PaletteId | undefined => nearestPaletteId(hex);
const grow = (count: number): string[] => {
  const used: string[] = [];
  for (let i = 0; i < count; i++) used.push(pickAutoColor(used));
  return used;
};

describe('pickAutoColor', () => {
  it('starts at blue when there is nothing yet', () => {
    expect(pickAutoColor([])).toBe(PALETTE_DOTS.blue);
    expect(pickAutoColor([undefined, 'not a colour'])).toBe(PALETTE_DOTS.blue);
  });

  it('takes the other side of the wheel next, then the quarters between', () => {
    const [first, second, third, fourth] = grow(4) as [string, string, string, string];
    expect(idOf(first)).toBe('blue');
    // Blue is about 220 degrees; the far side is orange, amber or yellow.
    expect(['orange', 'amber', 'yellow']).toContain(idOf(second));
    // The third and fourth sit a quarter of the way round, one each side.
    const hue = (hex: string): number => {
      const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as [
        number,
        number,
        number,
      ];
      const max = Math.max(r, g, b);
      const d = max - Math.min(r, g, b);
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };
    const apart = (a: string, b: string): number => {
      const d = Math.abs(hue(a) - hue(b)) % 360;
      return d > 180 ? 360 - d : d;
    };
    expect(apart(first, second)).toBeGreaterThan(130);
    expect(apart(third, first)).toBeGreaterThan(60);
    expect(apart(third, second)).toBeGreaterThan(60);
    expect(apart(fourth, first)).toBeGreaterThan(40);
    expect(apart(fourth, third)).toBeGreaterThan(40);
    expect(new Set([first, second, third, fourth]).size).toBe(4);
  });

  it('never repeats a colour while an unused one is left, and keeps the quiet ones for later', () => {
    const used = grow(16);
    expect(new Set(used).size).toBe(16);
    // Brown and graphite only come once the hues left are too close to the ones in use.
    expect(used.slice(0, 8).map(idOf)).not.toContain('brown');
    expect(used.slice(0, 8).map(idOf)).not.toContain('graphite');
    // Everything is taken: it picks one used the fewest times, and keeps going.
    expect(grow(20)).toHaveLength(20);
  });

  it('keeps away from the colours already there, whatever they are', () => {
    // Someone's own hex colours count as the palette colours they are drawn as.
    expect(idOf(pickAutoColor(['#3f75dd']))).not.toBe('blue');
    const next = pickAutoColor(['#cb4644', '#cb4644', '#c25600']);
    expect(['red', 'orange']).not.toContain(idOf(next));
  });

  it('gives the same answer for the same colours', () => {
    const used = ['#cb4644', '#008a9d', '#a353ba'];
    expect(pickAutoColor(used)).toBe(pickAutoColor([...used].reverse()));
  });
});

describe('folderColors', () => {
  const dir = (id: string, parentId: string | null, color?: string) =>
    ({ id, parentId, ...(color === undefined ? {} : { color }) }) as never;

  it('lets a folder without a colour take the one above it, and else a steady one', () => {
    const [a, b, c] = folderColors([dir('a', null, '#cb4644'), dir('b', 'a'), dir('c', null)]);
    expect(a).toBe('#cb4644');
    expect(b).toBe('#cb4644');
    expect(c).toBe(PALETTE_DOTS[fallbackPaletteId('c')]);
  });
});
