import { describe, expect, it } from 'vitest';
import { PALETTE_DOTS } from '@synqroy/core';
import { ITEM_COLOR_HEX, ITEM_COLOR_IDS } from '@synqroy/ui-kit';

describe('the colours a new folder is chosen from', () => {
  it('are the colours the app draws with, so a chosen colour is shown as chosen', () => {
    expect(Object.keys(PALETTE_DOTS)).toEqual([...ITEM_COLOR_IDS]);
    for (const id of ITEM_COLOR_IDS) expect(PALETTE_DOTS[id]).toBe(ITEM_COLOR_HEX.light[id].dot);
  });
});
