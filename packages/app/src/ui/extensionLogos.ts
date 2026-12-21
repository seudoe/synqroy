/** The name and logo of each extension that made an event, for the mark drawn on its events. */
import { useMemo, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';
import { api, unwrap } from './api.js';
import { appIsDark, themedLogo } from './logoTheme.js';

/** Re-reads the theme whenever the app's or the system's changes. */
function watchTheme(onChange: () => void): () => void {
  const attributes = new MutationObserver(onChange);
  attributes.observe(document.documentElement, { attributeFilter: ['data-theme'] });
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  system.addEventListener('change', onChange);
  return () => {
    attributes.disconnect();
    system.removeEventListener('change', onChange);
  };
}

export interface ExtensionLogo {
  readonly name: string;
  readonly logo: string | null;
}

export type ExtensionLogos = ReadonlyMap<string, ExtensionLogo>;

export function useExtensionLogos(ids: readonly (string | null | undefined)[]): ExtensionLogos {
  const key = [...new Set(ids.filter((id): id is string => typeof id === 'string'))]
    .sort()
    .join('\n');
  const unique = useMemo(() => (key === '' ? [] : key.split('\n')), [key]);
  const results = useQueries({
    queries: unique.map((id) => ({
      queryKey: ['extension-logo', id],
      queryFn: () => unwrap(api.extensions.icon({ id })),
      staleTime: 5 * 60_000,
    })),
  });
  const found = JSON.stringify(results.map((r) => r.data ?? null));
  const dark = useSyncExternalStore(watchTheme, appIsDark);
  return useMemo(() => {
    const data = JSON.parse(found) as ({ name: string | null; dataUrl: string | null } | null)[];
    return new Map(
      unique.map((id, i) => {
        const url = data[i]?.dataUrl ?? null;
        return [
          id,
          { name: data[i]?.name ?? id, logo: url === null ? null : themedLogo(url, dark) },
        ];
      }),
    );
  }, [found, unique, dark]);
}

/** The cue fields of a tree row or calendar entry for something an extension made. */
export function madeBy(
  logos: ExtensionLogos,
  id: string | null | undefined,
): { managedBy?: string; logo?: string } {
  if (id === null || id === undefined) return {};
  const found = logos.get(id);
  return {
    managedBy: found?.name ?? id,
    ...(found?.logo === null || found?.logo === undefined ? {} : { logo: found.logo }),
  };
}
