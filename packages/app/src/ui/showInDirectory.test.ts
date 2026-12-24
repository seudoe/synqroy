import type { Directory } from '@synqroy/core';
import { describe, expect, it } from 'vitest';
import { showInDirectory } from './reveal.js';
import { useUi } from './store.js';

const dir = (id: string, parentId: string | null): Directory =>
  ({ id, parentId, name: id }) as unknown as Directory;

describe('showInDirectory', () => {
  it('opens every folder above the event, selects it and shows the folder list', () => {
    useUi.getState().set({ expanded: new Set(['elsewhere']), explorerSelection: new Set() });
    showInDirectory('event-1', 'c', [dir('a', null), dir('b', 'a'), dir('c', 'b'), dir('z', null)]);
    const s = useUi.getState();
    expect([...s.expanded].sort()).toEqual(['a', 'b', 'c', 'elsewhere']);
    expect([...s.explorerSelection]).toEqual(['event-1']);
    expect(s.folder).toBe('c');
  });

  it('selects an event that is in no folder without opening anything new', () => {
    useUi.getState().set({ expanded: new Set(), explorerSelection: new Set() });
    showInDirectory('event-2', null, [dir('a', null)]);
    expect(useUi.getState().expanded.size).toBe(0);
    expect(useUi.getState().folder).toBeNull();
  });

  it('does not loop on folders that point at each other', () => {
    showInDirectory('event-3', 'x', [dir('x', 'y'), dir('y', 'x')]);
    expect(useUi.getState().expanded.has('x')).toBe(true);
  });
});
