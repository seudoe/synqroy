import { synqroyVitestConfig } from '@synqroy/config/vitest';
import { defineConfig } from 'vitest/config';

const config = synqroyVitestConfig({ name: '@synqroy/ext-indian-holidays' });

// `synqroy test` runs Vitest with --dir test/unit, so the pattern cannot start at the root.
export default defineConfig({ ...config, test: { ...config.test, include: ['**/*.test.ts'] } });
