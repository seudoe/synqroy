/** The Indian Holidays tab and page. They only draw; the extension does the saving. */
import { acquireViewApi } from 'synqroy/sdk/view';
import type { Filters } from '../src/filter.js';
import type { Message, Request, Row } from '../src/extension.js';
import './style.css';

const synqroy = acquireViewApi();
const root = document.querySelector('#root') ?? document.body;
const send = (request: Request): void => {
  void synqroy.postMessage(request);
};

type Tab = Extract<Message, { kind: 'tab' }>;
type Page = Extract<Message, { kind: 'page' }>;
type Group = 'states' | 'primary' | 'types';

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  made.textContent = text;
  made.className = className;
  return made;
}

function button(text: string, onClick: () => void, label?: string): HTMLButtonElement {
  const made = element('button', text);
  made.type = 'button';
  if (label !== undefined) made.setAttribute('aria-label', label);
  made.addEventListener('click', onClick);
  return made;
}

const plural = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/** Formats `YYYY-MM-DD` without letting the time zone move the day. */
const day = (iso: string, options: Intl.DateTimeFormatOptions): string =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString(synqroy.environment?.locale, {
    ...options,
    timeZone: 'UTC',
  });

// ---------------------------------------------------------------- the filter tab

const tab = {
  built: false,
  filters: undefined as Filters | undefined,
  boxes: new Map<string, HTMLInputElement>(),
  summary: element('p', '', 'summary'),
  next: element('ul'),
  nextTitle: element('h3', 'Coming up'),
};

/** What every box says now. The extension is sent all of it, so the last message always wins. */
function chosen(): Filters {
  const picked = (group: Group): string[] =>
    [...tab.boxes]
      .filter(([key, box]) => key.startsWith(`${group}:`) && box.checked)
      .map(([key]) => key.slice(group.length + 1));
  return {
    nationwide: tab.boxes.get('nationwide')?.checked ?? true,
    states: picked('states'),
    primary: picked('primary'),
    types: picked('types'),
  };
}

function choice(key: string, label: string, count: number, hint?: string): HTMLLabelElement {
  const box = element('input');
  box.type = 'checkbox';
  box.addEventListener('change', () => {
    send({ type: 'filters', filters: chosen() });
  });
  tab.boxes.set(key, box);
  const made = element('label', '', 'choice');
  made.append(box, element('span', label), element('span', String(count), 'count'));
  if (hint !== undefined) made.title = hint;
  return made;
}

function group(
  name: Group,
  title: string,
  options: Tab['options'][Group],
  scroll = false,
): HTMLFieldSetElement {
  const set = element('fieldset');
  set.append(element('legend', title));
  const list = element('div', '', scroll ? 'choices scroll' : 'choices');
  const rows = options.map((o) => choice(`${name}:${o.id}`, o.label, o.count));
  list.append(...rows);
  const tools = element('div', '', 'tools');
  const setAll = (on: boolean): void => {
    for (const row of rows) {
      const box = row.querySelector('input');
      if (box !== null && !row.hidden) box.checked = on;
    }
    send({ type: 'filters', filters: chosen() });
  };
  tools.append(
    button(
      'Select all',
      () => {
        setAll(true);
      },
      `Select all in ${title}`,
    ),
    button(
      'Clear',
      () => {
        setAll(false);
      },
      `Clear ${title}`,
    ),
  );
  if (name === 'states') {
    const search = element('input');
    search.type = 'search';
    search.setAttribute('aria-label', 'Search states and territories');
    search.placeholder = 'Search states…';
    search.addEventListener('input', () => {
      const text = search.value.trim().toLowerCase();
      for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(text);
    });
    set.append(search, tools, list);
  } else {
    set.append(tools, list);
  }
  return set;
}

function buildTab(m: Tab): void {
  const head = element('div', '', 'bar');
  head.append(Object.assign(element('h2', 'Indian Holidays'), { className: 'grow' }));
  const actions = element('div', '', 'bar');
  actions.append(
    button('Open full list', () => {
      send({ type: 'open' });
    }),
    button(
      'Reset',
      () => {
        send({ type: 'reset' });
      },
      'Reset filters',
    ),
  );
  const where = element('fieldset');
  where.append(element('legend', 'Where'));
  const nationwide = element('div', '', 'choices');
  nationwide.append(
    choice('nationwide', 'Nationwide holidays', m.nationwide, 'Holidays observed all over India'),
  );
  where.append(nationwide);
  root.replaceChildren(
    head,
    actions,
    tab.summary,
    where,
    group('states', 'States and territories', m.options.states, true),
    group('primary', 'Kind', m.options.primary),
    group('types', 'Type', m.options.types),
    tab.nextTitle,
    tab.next,
  );
  tab.built = true;
}

function rowItem(r: Row): HTMLLIElement {
  const li = element('li');
  const what = element('span', r.name, 'what');
  what.append(element('span', r.where, 'muted'));
  li.append(element('span', day(r.date, { day: 'numeric', month: 'short' }), 'when'), what);
  return li;
}

function drawTab(m: Tab): void {
  if (!tab.built) buildTab(m);
  tab.filters = m.filters;
  const on = (key: string, value: boolean): void => {
    const box = tab.boxes.get(key);
    if (box !== undefined) box.checked = value;
  };
  on('nationwide', m.filters.nationwide);
  for (const [name, list] of [
    ['states', m.options.states],
    ['primary', m.options.primary],
    ['types', m.options.types],
  ] as const) {
    for (const o of list) on(`${name}:${o.id}`, m.filters[name].includes(o.id));
  }
  tab.summary.textContent = `${plural(m.matched, 'holiday', 'holidays')} of ${String(m.total)} on your calendar`;
  tab.summary.setAttribute('role', 'status');
  tab.nextTitle.hidden = m.next.length === 0;
  tab.next.replaceChildren(...m.next.map(rowItem));
  tab.next.className = 'next';
}

// ---------------------------------------------------------------- the full list

let year: string | null = (synqroy.getState() as { year?: string | null } | null)?.year ?? null;
let lastPage: Page | undefined;

function drawPage(m: Page): void {
  lastPage = m;
  const years = [...new Set(m.rows.map((r) => r.date.slice(0, 4)))];
  if (year !== null && !years.includes(year)) year = null;
  const shown = year === null ? m.rows : m.rows.filter((r) => r.date.startsWith(year ?? ''));

  const page = element('div', '', 'page');
  const bar = element('div', '', 'bar');
  const title = element('h2', 'Indian Holidays', 'grow');
  bar.append(
    title,
    button('Update now', () => {
      send({ type: 'refresh' });
    }),
  );
  const status = element(
    'p',
    `${plural(m.matched, 'holiday', 'holidays')} of ${String(m.total)} match your filters. Change them in the Indian Holidays tab.`,
    'muted',
  );
  status.setAttribute('role', 'status');
  page.append(bar, status);

  const tabs = element('div', '', 'years');
  for (const label of ['All', ...years]) {
    const value = label === 'All' ? null : label;
    const pick = button(label, () => {
      year = value;
      synqroy.setState({ year });
      if (lastPage !== undefined) drawPage(lastPage);
    });
    pick.setAttribute('aria-pressed', String(year === value));
    tabs.append(pick);
  }
  page.append(tabs);

  if (shown.length === 0) {
    page.append(
      element(
        'p',
        'No holidays match. Pick more states or kinds in the Indian Holidays tab.',
        'empty',
      ),
    );
  }
  let month = '';
  let list: HTMLUListElement | undefined;
  for (const r of shown) {
    if (r.date.slice(0, 7) !== month) {
      month = r.date.slice(0, 7);
      page.append(element('h3', day(`${month}-01`, { month: 'long', year: 'numeric' })));
      list = element('ul');
      list.className = 'month';
      page.append(list);
    }
    const li = element('li');
    const what = element('span', r.name, 'what');
    what.append(element('span', r.where, 'muted'));
    li.append(
      element('span', day(r.date, { weekday: 'short', day: 'numeric' }), 'when'),
      what,
      element('span', r.primary, 'badge'),
    );
    list?.append(li);
  }
  root.replaceChildren(page);
}

synqroy.onMessage((raw) => {
  const message = raw as Message;
  if (message.kind === 'tab') drawTab(message);
  else drawPage(message);
});
send({ type: 'load' });
