/** Set by the build from the desktop app's `package.json`, so web and desktop show one number. */
declare const __SYNQROY_VERSION__: string | undefined;

export const APP_VERSION: string =
  typeof __SYNQROY_VERSION__ === 'string' ? __SYNQROY_VERSION__ : '0.0.0';
