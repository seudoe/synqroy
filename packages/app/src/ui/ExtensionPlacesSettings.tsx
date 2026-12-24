/**
 * Settings → Extensions: for every extension that lists places in its manifest, where the events
 * of each place go. Choosing another folder can take what is already there along.
 */
import { useCallback, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertDialog, Button, Checkbox, DirectoryPicker, InlineMessage } from '@synqroy/ui-kit';
import type { DirectoryId } from '@synqroy/core';
import type { ExtensionPlaceDto, ExtensionPlacesDto } from '../ipc/contract.js';
import { attempt } from './actions.js';
import { api, unwrap } from './api.js';
import { t } from './i18n.js';
import { queryClient, useDirectories } from './queries.js';

const quiet = { margin: 0, fontSize: 12, opacity: 0.75 } as const;
const line = '1px solid color-mix(in srgb, currentColor 12%, transparent)';

/** A change waiting for the person to confirm how to treat what is already in the old folder. */
interface Pending {
  readonly ext: ExtensionPlacesDto;
  readonly place: ExtensionPlaceDto;
  /** The new folder, the top level (`null`) or the default. */
  readonly to: string | null;
}

export function ExtensionPlacesSettings(): ReactNode {
  const dirs = useDirectories().data ?? [];
  const q = useQuery({
    queryKey: ['extension-places'],
    queryFn: () => unwrap(api.extensions.places({})),
  });
  const [pending, setPending] = useState<Pending>();
  const [move, setMove] = useState(true);
  const [onlyOwn, setOnlyOwn] = useState(true);
  const [done, setDone] = useState<number>();

  /** Asks how to treat what is already there; moving it is the usual wish when there is any. */
  const ask = (p: Pending): void => {
    setDone(undefined);
    setMove(p.place.count > 0);
    setOnlyOwn(true);
    setPending(p);
  };

  const apply = useCallback((p: Pending, moveThem: boolean, own: boolean) => {
    void attempt(async () => {
      const r = await unwrap(
        api.extensions.setPlace({
          id: p.ext.id,
          place: p.place.id,
          dirId: p.to,
          move: moveThem,
          onlyOwn: own,
        }),
      );
      setDone(r.moved);
      await queryClient.invalidateQueries();
    });
  }, []);

  const list = q.data ?? [];
  if (list.length === 0) {
    return <p style={quiet}>{t('places.none')}</p>;
  }

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <p style={quiet}>{t('places.intro')}</p>
      {done !== undefined && (
        <InlineMessage tone="info">{t('places.moved', { count: done })}</InlineMessage>
      )}
      {list.map((ext) => (
        <section key={ext.id} style={{ display: 'grid', gap: 8 }} aria-label={ext.name}>
          <h3 style={{ margin: 0, fontSize: 13 }}>{ext.name}</h3>
          {ext.places.map((place) => (
            <div
              key={place.id}
              style={{ display: 'grid', gap: 6, paddingBlock: 8, borderBlockStart: line }}
            >
              <strong style={{ fontSize: 13 }}>{place.title}</strong>
              <span style={quiet}>
                {t('places.summary', {
                  kind: place.isDefault ? t('places.default') : t('places.custom'),
                  path: place.path.length > 0 ? place.path.join(' / ') : t('places.top'),
                  count: place.count,
                })}
              </span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'end', flexWrap: 'wrap' }}>
                <DirectoryPicker
                  label={t('places.where')}
                  directories={dirs}
                  value={(place.dirId as DirectoryId | null) ?? null}
                  onChange={(x) => {
                    ask({ ext, place, to: x });
                  }}
                />
                {!place.isDefault && (
                  <Button
                    variant="secondary"
                    onPress={() => {
                      ask({ ext, place, to: 'default' });
                    }}
                  >
                    {t('places.reset')}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </section>
      ))}
      <AlertDialog
        title={t('places.confirmTitle')}
        isOpen={pending !== undefined}
        onOpenChange={(open) => {
          if (!open) setPending(undefined);
        }}
        confirmLabel={t('places.confirm')}
        onConfirm={() => {
          if (pending !== undefined) apply(pending, move, onlyOwn);
          setPending(undefined);
        }}
      >
        {pending !== undefined && (
          <div style={{ display: 'grid', gap: 10 }}>
            <p style={{ margin: 0 }}>
              {t('places.confirmBody', { place: pending.place.title, name: pending.ext.name })}
            </p>
            <Checkbox isSelected={move} isDisabled={pending.place.count === 0} onChange={setMove}>
              {t('places.moveThem', { count: pending.place.count })}
            </Checkbox>
            <Checkbox isSelected={onlyOwn} isDisabled={!move} onChange={setOnlyOwn}>
              {t('places.onlyOwn')}
            </Checkbox>
          </div>
        )}
      </AlertDialog>
    </div>
  );
}
