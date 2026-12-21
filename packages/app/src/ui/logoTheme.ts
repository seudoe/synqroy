/**
 * An extension's logo is drawn as a picture, and a picture cannot read the app's theme: the system's
 * is all it sees, which is not the one the person chose in the app. So the app settles it: a logo
 * that has `@media (prefers-color-scheme: dark)` (or `light`) rules gets them switched on or off to
 * match the theme the app is drawn in now.
 */
const HEAD = 'data:image/svg+xml;base64,';
const SCHEME = /@media\s*\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi;

/** Whether the app is drawn dark, whatever the system is. */
export function appIsDark(): boolean {
  const forced = document.documentElement.dataset.theme;
  return forced === undefined
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : forced === 'dark';
}

export function themedLogo(dataUrl: string, dark: boolean): string {
  if (!dataUrl.startsWith(HEAD)) return dataUrl;
  const bytes = Uint8Array.from(atob(dataUrl.slice(HEAD.length)), (c) => c.charCodeAt(0));
  const text = new TextDecoder().decode(bytes);
  const out = text.replace(SCHEME, (_rule, scheme: string) =>
    (scheme.toLowerCase() === 'dark') === dark ? '@media all' : '@media not all',
  );
  if (out === text) return dataUrl;
  let binary = '';
  for (const byte of new TextEncoder().encode(out)) binary += String.fromCharCode(byte);
  return HEAD + btoa(binary);
}
