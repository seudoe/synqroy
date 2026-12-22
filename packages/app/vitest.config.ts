import { synqroyVitestConfig } from '@synqroy/config/vitest';
import { defineConfig } from 'vitest/config';

export default defineConfig(
  synqroyVitestConfig({
    name: '@synqroy/app',
    // React views and their stores need a browser (both apps run them for real). The account
    // controller, sync and extension
    // records are tested in apps/desktop, against the real server and extension manager.
    coverageExclude: [
      'src/ui/**/*.tsx',
      'src/ui/{actions,api,commands,editing,entries,i18n,queries,store,time,viewer}.ts',
      // Needs a microphone; the preview timing in recorder.ts is tested.
      'src/ui/assistantVoice.ts',
      'src/ui/{installFlow,layoutActions,layoutSync,pageTitle,viewIcons,views}.ts',
      'src/control/{account,accountIpc,alerts,files,gcalIpc}.ts',
      'src/data/{syncData,extAdmin}.ts',
      'src/data/{rpc,handlers}.ts',
      // Tested in apps/desktop (installer, manager, supervisor) and in real runs of both apps.
      'src/extensions/**',
    ],
  }),
);
