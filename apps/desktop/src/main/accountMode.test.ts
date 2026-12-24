import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localExists, prepareProfiles, requestOp } from './accountMode.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'synqroy-mode-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const profile = (name: string, files: Record<string, string> = { 'synqroy.db': name }): string => {
  const dir = join(root, 'profiles', name);
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
};
const text = (name: string, file = 'synqroy.db'): string =>
  readFileSync(join(root, 'profiles', name, file), 'utf8');

describe('starting', () => {
  it('asks first when there is nothing yet', () => {
    expect(prepareProfiles(root)).toEqual({ mode: 'none', profile: 'gate' });
  });

  it('keeps an old profile that was never signed in as the local account', () => {
    profile('default');
    expect(prepareProfiles(root)).toEqual({ mode: 'local', profile: 'local' });
    expect(text('local')).toBe('default');
  });

  it('sets an old signed-in profile aside and asks again, deleting nothing', () => {
    profile('default', { 'synqroy.db': 'old', 'account.json': '{}' });
    expect(prepareProfiles(root, '2026-12-25')).toEqual({ mode: 'none', profile: 'gate' });
    expect(text('default.backup-2026-12-25')).toBe('old');
  });

  it('remembers the choice', () => {
    profile('local');
    requestOp(root, 'useLocal');
    prepareProfiles(root);
    expect(prepareProfiles(root)).toEqual({ mode: 'local', profile: 'local' });
  });
});

describe('changing account', () => {
  it('turns the signed-in waiting profile into the remote copy, replacing an old copy', () => {
    prepareProfiles(root);
    profile('gate', { 'synqroy.db': 'new', 'account.json': '{}' });
    profile('remote', { 'synqroy.db': 'stale' });
    requestOp(root, 'adoptGate');
    expect(prepareProfiles(root)).toEqual({ mode: 'remote', profile: 'remote' });
    expect(text('remote')).toBe('new');
    expect(existsSync(join(root, 'profiles', 'gate'))).toBe(false);
  });

  it('copies the local account to the waiting profile and leaves the local one alone', () => {
    profile('local', { 'synqroy.db': 'mine' });
    requestOp(root, 'useLocal');
    prepareProfiles(root);
    requestOp(root, 'localToGate');
    expect(prepareProfiles(root)).toEqual({ mode: 'none', profile: 'gate' });
    expect(text('gate')).toBe('mine');
    expect(text('local')).toBe('mine');
    expect(localExists(root)).toBe(true);
  });

  it('throws the waiting profile away when the local account is chosen', () => {
    profile('local');
    profile('gate', { 'synqroy.db': 'copy' });
    requestOp(root, 'useLocal');
    expect(prepareProfiles(root).mode).toBe('local');
    expect(existsSync(join(root, 'profiles', 'gate'))).toBe(false);
  });

  it('removes the remote copy and goes back to the local account if there is one', () => {
    profile('remote');
    profile('local');
    requestOp(root, 'adoptGate');
    prepareProfiles(root);
    requestOp(root, 'removeRemote');
    expect(prepareProfiles(root)).toEqual({ mode: 'local', profile: 'local' });
    expect(existsSync(join(root, 'profiles', 'remote'))).toBe(false);
  });

  it('removes the remote copy and asks again when there is no local account', () => {
    profile('remote');
    requestOp(root, 'adoptGate');
    prepareProfiles(root);
    requestOp(root, 'removeRemote');
    expect(prepareProfiles(root).mode).toBe('none');
  });

  it('turns the remote copy into the local account without its sign-ins', () => {
    profile('remote', { 'synqroy.db': 'theirs', 'account.json': 's', 'google.json': 's' });
    profile('local', { 'synqroy.db': 'mine' });
    requestOp(root, 'adoptGate');
    prepareProfiles(root);
    requestOp(root, 'remoteToLocal');
    expect(prepareProfiles(root)).toEqual({ mode: 'local', profile: 'local' });
    expect(text('local')).toBe('theirs');
    expect(existsSync(join(root, 'profiles', 'local', 'account.json'))).toBe(false);
    expect(existsSync(join(root, 'profiles', 'local', 'google.json'))).toBe(false);
    expect(existsSync(join(root, 'profiles', 'remote'))).toBe(false);
  });
});
