import { describe, expect, it } from 'vitest';
import {
  API_VERSION,
  CAPABILITIES,
  CAPABILITY_INFO,
  EVENTS,
  METHODS,
  RPC_ERROR_CODES,
  errorResponse,
  isPlainJson,
  isValidRange,
  methodDef,
  parseInbound,
  parseOrigin,
  satisfies,
  validateManifest,
  wildcardMatches,
} from './index.js';

const base = {
  manifestVersion: 1,
  id: 'acme.sync',
  displayName: 'Acme Sync',
  version: '1.2.3',
  description: 'Syncs things.',
  engines: { synqroy: '^1.0.0', api: '^1.0.0' },
  main: 'dist/extension.js',
  platforms: ['desktop'],
  capabilities: { required: ['items.create', 'network'], optional: [] },
  network: { origins: ['https://api.acme.com'] },
  privacy: {
    transmits: [
      { origin: 'https://api.acme.com', purpose: 'Fetch events', dataCategories: ['none'] },
    ],
  },
};
const with_ = (patch: Record<string, unknown>): unknown => ({ ...base, ...patch });
const errorsOf = (json: unknown, opts = {}): string[] => {
  const r = validateManifest(json, opts);
  return r.ok
    ? []
    : r.issues.filter((i) => i.severity === 'error').map((i) => `${i.path}: ${i.message}`);
};

describe('semver', () => {
  it('handles the range grammar', () => {
    expect(satisfies('1.4.0', '^1.0.0')).toBe(true);
    expect(satisfies('2.0.0', '^1.0.0')).toBe(false);
    expect(satisfies('0.2.5', '^0.2.1')).toBe(true);
    expect(satisfies('0.3.0', '^0.2.1')).toBe(false);
    expect(satisfies('1.2.9', '~1.2.0')).toBe(true);
    expect(satisfies('1.3.0', '~1.2.0')).toBe(false);
    expect(satisfies('1.5.0', '>=1.2.0 <2.0.0')).toBe(true);
    expect(satisfies('x', '*')).toBe(false);
    expect(isValidRange('nonsense')).toBe(false);
  });
});

describe('capabilities and errors', () => {
  it('describes every capability in plain language', () => {
    for (const c of CAPABILITIES) {
      expect(CAPABILITY_INFO[c].consent.length).toBeGreaterThan(3);
    }
  });
  it('has unique error codes', () => {
    expect(new Set(RPC_ERROR_CODES).size).toBe(RPC_ERROR_CODES.length);
    expect(RPC_ERROR_CODES).toContain('CAPABILITY_MISSING');
    expect(RPC_ERROR_CODES).toContain('ACL_DENIED');
  });
});

describe('manifest', () => {
  it('accepts a good manifest and fills defaults', () => {
    const r = validateManifest(base);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.contributes.commands).toEqual([]);
  });

  it('rejects unknown fields and bad ids', () => {
    expect(errorsOf(with_({ extra: 1 }))).not.toEqual([]);
    expect(errorsOf(with_({ id: 'NoDot' }))).not.toEqual([]);
    expect(errorsOf(with_({ version: '1.2' }))).not.toEqual([]);
  });

  it('checks origins', () => {
    expect(parseOrigin('https://a.example.com', false).ok).toBe(true);
    expect(parseOrigin('https://*.example.com', false)).toMatchObject({ ok: true, wildcard: true });
    for (const bad of [
      'http://a.example.com',
      'https://a.example.com/path',
      'https://user:pw@a.example.com',
      'https://127.0.0.1',
      'https://localhost',
      'https://a.example.com?x=1',
      'https://*',
    ]) {
      expect(parseOrigin(bad, false).ok, bad).toBe(false);
    }
    expect(parseOrigin('http://localhost:3000', true).ok).toBe(true);
    expect(parseOrigin('http://localhost:3000', false).ok).toBe(false);
  });

  it('requires a disclosure and the network capability', () => {
    expect(errorsOf(with_({ privacy: { transmits: [] } })).join()).toMatch(/No disclosure/);
    expect(
      errorsOf(with_({ capabilities: { required: ['items.create'], optional: [] } })).join(),
    ).toMatch(/network/);
  });

  it('rejects overlap between required and optional', () => {
    expect(
      errorsOf(with_({ capabilities: { required: ['network'], optional: ['network'] } })).join(),
    ).toMatch(/both required and optional/);
  });

  it('checks contributions', () => {
    const contributes = {
      commands: [{ id: 'other.cmd', title: 'x' }],
      jobs: [{ id: 'j', every: 'PT5M' }],
      views: [{ id: 'v', title: 'V', location: 'main', entry: 'ui/missing.html' }],
    };
    const e = errorsOf(with_({ contributes, ui: ['ui/index.html'] })).join('\n');
    expect(e).toMatch(/Command ids start with "acme.sync\."/);
    expect(e).toMatch(/15 minutes/);
    expect(e).toMatch(/not listed in "ui"/);
  });

  it('rejects activation events that point nowhere, and reserved status text', () => {
    const e = errorsOf(
      with_({
        activationEvents: ['onCommand:acme.sync.ghost'],
        contributes: { statusBar: [{ id: 's', text: 'System update' }] },
      }),
    ).join('\n');
    expect(e).toMatch(/refers to something/);
    expect(e).toMatch(/reserved/);
  });

  it('refuses a client secret in an auth provider', () => {
    const provider = {
      id: 'gh',
      label: 'GitHub',
      flow: 'device',
      tokenUrl: 'https://api.acme.com/token',
      scopes: [],
      clientId: 'abc',
      clientSecret: 'nope',
    };
    expect(errorsOf(with_({ contributes: { authProviders: [provider] } }))).not.toEqual([]);
  });

  it('turns warnings into errors under strict', () => {
    const j = with_({ contributes: { jobs: [{ id: 'j', every: 'PT1H' }] } });
    expect(validateManifest(j).ok).toBe(true);
    expect(validateManifest(j, { strict: true }).ok).toBe(false);
  });

  it('refuses paths that escape the package', () => {
    expect(errorsOf(with_({ main: '../evil.js' }))).not.toEqual([]);
    expect(errorsOf(with_({ main: '/abs.js' }))).not.toEqual([]);
    expect(errorsOf(with_({ main: 'C:\\x.js' }))).not.toEqual([]);
  });

  it('matches wildcard origins', () => {
    expect(wildcardMatches('https://*.example.com', 'https://a.example.com')).toBe(true);
    expect(wildcardMatches('https://*.example.com', 'https://example.com')).toBe(false);
    expect(wildcardMatches('https://*.example.com', 'https://evilexample.com')).toBe(false);
    expect(wildcardMatches('https://a.example.com', 'https://a.example.com:8443')).toBe(false);
  });
});

describe('places', () => {
  const places = [
    { id: 'codeforces', title: 'Codeforces', color: 'auto' },
    { id: 'notes', title: 'Notes', path: 'Work/Notes' },
  ];
  const modern = (extra: Record<string, unknown> = {}): unknown =>
    with_({
      engines: { synqroy: '^1.0.0', api: '^1.1.0' },
      capabilities: { required: ['items.provide', 'network'], optional: [] },
      contributes: { places, ...extra },
    });

  it('accepts places with a default path and an automatic colour', () => {
    expect(errorsOf(modern())).toEqual([]);
    const r = validateManifest(modern());
    expect(r.ok && r.value.contributes.places.map((p) => p.id)).toEqual(['codeforces', 'notes']);
  });

  it('wants the extension API that has them, so older apps say so plainly', () => {
    const bad = with_({
      capabilities: { required: ['items.provide', 'network'], optional: [] },
      contributes: { places },
    });
    expect(errorsOf(bad).join(' ')).toMatch(/1\.1\.0/);
  });

  it('refuses a repeated id, a bad id and an empty path segment', () => {
    expect(
      errorsOf(modern({ places: [places[0], { id: 'codeforces', title: 'Again' }] })).join(' '),
    ).toMatch(/Two places/);
    expect(errorsOf(modern({ places: [{ id: 'Bad Id', title: 'x' }] })).length).toBeGreaterThan(0);
    expect(
      errorsOf(modern({ places: [{ id: 'a', title: 'A', path: 'x//y' }] })).length,
    ).toBeGreaterThan(0);
  });

  it('keeps manifests without places as they were', () => {
    const r = validateManifest(base);
    expect(r.ok && r.value.contributes.places).toEqual([]);
  });
});

describe('shared data', () => {
  const at = (url: string) => ({
    ...base,
    capabilities: { required: ['network'], optional: [] },
    network: { origins: ['https://api.example.com'] },
    privacy: {
      transmits: [{ origin: 'https://api.example.com', purpose: 'Read', dataCategories: ['none'] }],
    },
    sharedData: [{ url, maxAgeMinutes: 60 }],
  });
  it('accepts only https addresses inside the declared origins', () => {
    expect(validateManifest(at('https://api.example.com/list?x=1')).ok).toBe(true);
    expect(validateManifest(at('https://other.example.com/list')).ok).toBe(false);
    expect(validateManifest(at('http://api.example.com/list')).ok).toBe(false);
    expect(validateManifest(at('https://a:b@api.example.com/list')).ok).toBe(false);
  });
});

describe('envelope', () => {
  it('classifies messages and never throws', () => {
    expect(parseInbound({ v: 1, id: 1, method: 'items.get', params: { id: 'x' } }).kind).toBe(
      'request',
    );
    expect(parseInbound({ v: 1, cancel: 1 }).kind).toBe('cancel');
    expect(parseInbound({ v: 2, id: 1, method: 'items.get' }).kind).toBe('bad_version');
    expect(parseInbound(null).kind).toBe('invalid');
    expect(parseInbound('x').kind).toBe('invalid');
    expect(parseInbound({ v: 1, id: 1, method: 'items.get', extra: 1 }).kind).toBe('invalid');
    expect(parseInbound({ v: 1, id: 1, method: 'items.get', params: () => 1 }).kind).toBe(
      'invalid',
    );
  });
  it('detects non-plain values', () => {
    class X {
      readonly a = 1;
    }
    expect(isPlainJson({ a: [1, 'b', null] })).toBe(true);
    expect(isPlainJson(new X())).toBe(false);
    expect(isPlainJson({ a: undefined })).toBe(false);
    expect(isPlainJson(Number.NaN)).toBe(false);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(isPlainJson(cyc)).toBe(false);
    expect(isPlainJson(Object.create({ polluted: 1 }))).toBe(false);
  });
  it('builds error responses', () => {
    expect(errorResponse(1, 'NOT_FOUND', 'x')).toEqual({
      v: 1,
      id: 1,
      error: { code: 'NOT_FOUND', message: 'x' },
    });
  });
});

describe('method catalogue', () => {
  it('looks up only own names', () => {
    expect(methodDef('items.get')?.rate).toBe('read');
    expect(methodDef('__proto__')).toBeUndefined();
    expect(methodDef('constructor')).toBeUndefined();
    expect(methodDef('toString')).toBeUndefined();
  });
  it('never lets a param schema accept an identity field', () => {
    for (const [name, m] of Object.entries(METHODS)) {
      const r = m.params.safeParse({ installationId: 'victim.ext', extensionId: 'victim.ext' });
      expect(r.success, name).toBe(false);
    }
  });
  it('gives extensions no way to see or start a screen capture', () => {
    expect(Object.keys(METHODS).filter((n) => /capture|screenshot|clipboard/i.test(n))).toEqual([]);
  });
  it('gates every item write behind a capability', () => {
    for (const n of [
      'items.create',
      'items.update',
      'items.delete',
      'items.move',
      'directories.create',
    ]) {
      expect(methodDef(n)?.requires.length, n).toBeGreaterThan(0);
    }
  });
  it('rejects unknown keys in item input', () => {
    const r = METHODS['items.create'].params.safeParse({
      title: 'x',
      temporal: { shape: 'unscheduled' },
      managedBy: 'a.b',
    });
    expect(r.success).toBe(false);
  });
  it('has an event schema per event and an api version', () => {
    expect(Object.keys(EVENTS).length).toBeGreaterThan(5);
    expect(API_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
