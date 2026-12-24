import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/** The desktop app's version: one number for both, bumped in one place. */
const version = (
  JSON.parse(readFileSync(here('../desktop/package.json'), 'utf8')) as { version: string }
).version;

/** The web app, built to `dist`, which the Synqroy server serves. */
export default defineConfig({
  plugins: [react()],
  define: { __SYNQROY_VERSION__: JSON.stringify(version) },
  resolve: {
    conditions: ['@synqroy/source'],
    // The shared data rules were written for Node; these are the browser's versions.
    alias: [
      { find: /^@synqroy\/host\/db$/, replacement: here('src/platform/db.ts') },
      { find: /^node:crypto$/, replacement: here('src/platform/crypto.ts') },
      { find: /^node:fs$/, replacement: here('src/platform/fs.ts') },
      { find: /^node:path$/, replacement: here('src/platform/path.ts') },
      { find: /^node:fs\/promises$/, replacement: here('src/platform/files.ts') },
      { find: /^node:zlib$/, replacement: here('src/platform/zlib.ts') },
      { find: /^node:net$/, replacement: here('src/platform/net.ts') },
      { find: /^node:http$/, replacement: here('src/platform/http.ts') },
    ],
  },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  build: { target: 'es2023', sourcemap: true, cssCodeSplit: false },
});
