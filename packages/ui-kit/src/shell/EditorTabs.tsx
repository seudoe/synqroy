import {
  type MouseEvent,
  type ReactNode,
  type WheelEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Icon, type IconName } from '../icons/Icon.js';
import { useI18n } from '../i18n/I18nProvider.js';
import { useContextMenu } from '../menus/ContextMenu.js';
import type { MenuEntry } from '../menus/Menu.js';
import { MaskIcon } from './MaskIcon.js';
import styles from './shell.module.css';

/** One open page of the main view. */
export interface EditorTab {
  readonly id: string;
  readonly title: string;
  readonly icon: IconName;
  /** An extension's own icon, drawn instead of `icon`. */
  readonly iconUrl?: string | undefined;
  /** An extension's logo as it is, in colour, for a page whose view drew no icon of its own. */
  readonly logoUrl?: string | undefined;
  readonly pinned: boolean;
  /** Unloaded after not being looked at; choosing it loads it again. */
  readonly asleep: boolean;
}

export interface EditorTabsProps {
  /** The first tab: always there, never scrolled away, cannot be closed. */
  readonly home: { readonly id: string; readonly title: string; readonly icon: IconName };
  /** Pinned ones first. */
  readonly tabs: readonly EditorTab[];
  readonly activeId: string;
  readonly onSelect: (id: string) => void;
  readonly onClose: (id: string) => void;
  readonly onTogglePin: (id: string) => void;
  readonly onCloseOthers: (id: string) => void;
}

/**
 * The tabs of the main view, in the title bar. The home tab stays put; the others shrink to a
 * minimum width and then scroll. Each has a pin and a close button, a middle click closes it, and
 * the context menu (right click, Shift+F10) is the keyboard path to the same actions.
 */
export function EditorTabs({
  home,
  tabs,
  activeId,
  onSelect,
  onClose,
  onTogglePin,
  onCloseOthers,
}: EditorTabsProps): ReactNode {
  const { t } = useI18n();
  const strip = useRef<HTMLUListElement>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const target = tabs.find((x) => x.id === menuFor);
  const entries: MenuEntry[] = [
    { id: 'pin', label: t(target?.pinned === true ? 'tabs.unpin' : 'tabs.pin') },
    { id: 'close', label: t('tabs.close') },
    { id: 'others', label: t('tabs.closeOthers') },
  ];
  const context = useContextMenu(entries, t('tabs.options'), (action) => {
    if (menuFor === null) return;
    if (action === 'pin') onTogglePin(menuFor);
    else if (action === 'close') onClose(menuFor);
    else onCloseOthers(menuFor);
  });

  // The tab being shown is never left scrolled out of sight.
  useEffect(() => {
    strip.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId, tabs.length]);

  // A mouse wheel moves up and down; the strip only goes sideways.
  const onWheel = (e: WheelEvent<HTMLUListElement>): void => {
    if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY;
  };

  const button = (id: string, title: string, icon: ReactNode): ReactNode => (
    <button
      type="button"
      className={styles.editorTabName}
      aria-current={id === activeId ? 'page' : undefined}
      title={title}
      onClick={() => {
        onSelect(id);
      }}
    >
      {icon}
      <span className={styles.editorTabTitle}>{title}</span>
    </button>
  );

  return (
    <nav className={styles.editorTabs} aria-label={t('tabs.label')}>
      <div className={styles.editorTab} data-active={home.id === activeId || undefined}>
        {button(home.id, home.title, <Icon name={home.icon} size="sm" />)}
      </div>
      <ul ref={strip} className={styles.editorStrip} onWheel={onWheel}>
        {tabs.map((tab) => (
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the tab’s buttons are the focusable parts; this adds the middle click and the menu
          <li
            key={tab.id}
            className={styles.editorTab}
            data-active={tab.id === activeId || undefined}
            data-pinned={tab.pinned || undefined}
            data-asleep={tab.asleep || undefined}
            onAuxClick={(e: MouseEvent) => {
              if (e.button === 1) onClose(tab.id);
            }}
            onContextMenu={(e) => {
              setMenuFor(tab.id);
              context.targetProps.onContextMenu(e);
            }}
            onKeyDown={(e) => {
              setMenuFor(tab.id);
              context.targetProps.onKeyDown(e);
            }}
          >
            {button(
              tab.id,
              tab.title,
              tab.iconUrl !== undefined ? (
                <MaskIcon url={tab.iconUrl} />
              ) : tab.logoUrl !== undefined ? (
                <img src={tab.logoUrl} alt="" width={16} height={16} style={{ display: 'block' }} />
              ) : (
                <Icon name={tab.icon} size="sm" />
              ),
            )}
            <button
              type="button"
              className={`${styles.editorTabAction} ${styles.editorTabPin}`}
              aria-label={t(tab.pinned ? 'tabs.unpinNamed' : 'tabs.pinNamed', { title: tab.title })}
              aria-pressed={tab.pinned}
              onClick={() => {
                onTogglePin(tab.id);
              }}
            >
              <Icon name="pin" size="xs" />
            </button>
            <button
              type="button"
              className={styles.editorTabAction}
              aria-label={t('tabs.closeNamed', { title: tab.title })}
              onClick={() => {
                onClose(tab.id);
              }}
            >
              <Icon name="x" size="xs" />
            </button>
          </li>
        ))}
      </ul>
      {context.menu}
    </nav>
  );
}
