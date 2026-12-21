import { synqroyVitestConfig } from '@synqroy/config/vitest';
import { defineConfig } from 'vitest/config';

export default defineConfig(
  synqroyVitestConfig({
    name: '@synqroy/desktop',
    // Shells that need a real Electron (windows, tray, IPC wiring). They are
    // covered by `pnpm e2e` against the packaged app; the logic behind them lives
    // in @synqroy/app and stays under the coverage gate.
    coverageExclude: [
      'src/renderer/main.tsx',
      'src/main/{alerts,captureShell,dataClient,icon,protocol,router,voiceShell}.ts',
      'src/data/entry.ts',
      'src/speech/entry.ts',
      // Electron-only; exercised for real by test/attack.test.ts and test/runtime.test.ts.
      'src/extensions/{runtime,runtimeRunner,attackRunner,hostWindow,hostPreload,register}.ts',
      'src/extensions/host/**',
    ],
  }),
);
