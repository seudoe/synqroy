import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/server.ts', 'src/resetUserData.ts'],
  format: ['esm'],
  target: 'es2023',
  platform: 'node',
  dts: false,
  sourcemap: true,
  clean: true,
  // `node:sqlite` has no unprefixed name.
  removeNodeProtocol: false,
});
