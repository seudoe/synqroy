import { beforeEach, describe, expect, it, vi } from 'vitest';

const deleted: string[] = [];
vi.mock('./api.js', () => ({
  ApiError: class extends Error {},
  unwrap: (r: Promise<unknown>) => r,
  api: {
    directories: {
      delete: ({ id }: { id: string }) => {
        deleted.push(id);
        return Promise.resolve({ directories: 1, items: 0 });
      },
    },
  },
}));

const { deleteDirectories } = await import('./actions.js');

const tree: Record<string, string | null> = { a: null, b: 'a', c: 'b', d: null };

describe('deleteDirectories', () => {
  beforeEach(() => {
    deleted.length = 0;
  });

  it('trashes every chosen folder, one call each', async () => {
    await deleteDirectories(['a', 'd'], (id) => tree[id]);
    expect(deleted).toEqual(['a', 'd']);
  });

  it('leaves out a folder whose parent is chosen too, as it goes with the parent', async () => {
    await deleteDirectories(['a', 'b', 'c', 'd'], (id) => tree[id]);
    expect(deleted).toEqual(['a', 'd']);
  });
});
