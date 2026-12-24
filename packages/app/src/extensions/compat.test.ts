import { describe, expect, it } from 'vitest';
import { incompatibility } from './compat.js';

describe('incompatibility', () => {
  it('lets through what fits this app, and what says nothing', () => {
    expect(incompatibility({ synqroy: '>=0.0.0', api: '^1.0.0' })).toBeNull();
    expect(incompatibility({ synqroy: '^1.0.0', api: '^1.1.0' })).toBeNull();
    expect(incompatibility(undefined)).toBeNull();
  });

  it('says a newer app is needed when it asks for more than this one has', () => {
    expect(incompatibility({ synqroy: '>=0.0.0', api: '^1.9.0' })).toBe('newer-app');
    expect(incompatibility({ synqroy: '>=9.0.0', api: '^1.0.0' })).toBe('newer-app');
  });

  it('says the extension is too old when it was made for an API that is gone', () => {
    expect(incompatibility({ synqroy: '>=0.0.0', api: '^0.5.0' })).toBe('older-extension');
  });
});
