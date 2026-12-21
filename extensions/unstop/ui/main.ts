/** The Unstop page. It only draws and asks; the extension does the downloading and the writing. */
import { acquireViewApi } from 'synqroy/sdk/view';
import type { Message, Request, Row } from '../src/extension.js';
import './style.css';

type Kind = Extract<Request, { type: 'search' }>['kind'];
type Where = Extract<Request, { type: 'search' }>['where'];

const synqroy = acquireViewApi();
const root = document.querySelector('#root') ?? document.body;
const send = (request: Request): void => {
  void synqroy.postMessage(request);
};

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

/** What the person has chosen. The server-side parts start a new search; the rest only redraw. */
const view = {
  tab: 'hackathons' as Kind | 'joined',
  text: '',
  openOnly: true,
  where: 'any' as Where,
  city: '',
  team: 0,
  latestFirst: false,
};
let tabs: Extract<Message, { kind: 'init' }>['tabs'] = [];
let mine: readonly Row[] = [];
let rows: Row[] = [];
let page = 0;
let lastPage = 1;
let total = 0;
let seq = 0;
let status = '';
let timer: number | undefined;

const when = (epoch: number): string =>
  new Date(epoch * 1000).toLocaleString(synqroy.environment?.locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: synqroy.environment?.zone,
  });

function ask(next: number): void {
  if (view.tab === 'joined') return;
  seq += 1;
  status = 'Loading…';
  send({
    type: 'search',
    seq,
    kind: view.tab,
    text: view.text,
    openOnly: view.openOnly,
    where: view.where,
    page: next,
  });
  if (next === 1) {
    rows = [];
    page = 0;
  }
  draw();
}

const fresh = (): void => {
  window.clearTimeout(timer);
  ask(1);
};

function select<T extends string>(
  choices: readonly (readonly [T, string])[],
  value: T,
  change: (value: T) => void,
  label: string,
): HTMLSelectElement {
  const made = element('select');
  made.setAttribute('aria-label', label);
  for (const [v, name] of choices) {
    const option = element('option', name);
    option.value = v;
    option.selected = v === value;
    made.append(option);
  }
  made.addEventListener('change', () => {
    change(made.value as T);
  });
  return made;
}

function field(
  label: string,
  value: string,
  change: (value: string) => void,
  type = 'text',
): HTMLInputElement {
  const made = element('input');
  made.type = type;
  made.value = value;
  made.placeholder = label;
  made.setAttribute('aria-label', label);
  made.addEventListener('input', () => {
    change(made.value);
  });
  return made;
}

/** The ones the client-side choices keep, soonest (or latest) closing first. */
function shown(): Row[] {
  const list = view.tab === 'joined' ? [...mine] : rows;
  const city = view.city.trim().toLowerCase();
  return list
    .filter((r) => view.tab === 'joined' || city === '' || r.city.toLowerCase().includes(city))
    .filter(
      (r) =>
        view.tab === 'joined' ||
        view.team <= 0 ||
        r.teamMax === 0 ||
        (r.teamMin <= view.team && view.team <= r.teamMax),
    )
    .sort((a, b) => (view.latestFirst ? b.closes - a.closes : a.closes - b.closes));
}

function card(r: Row): HTMLLIElement {
  const what = element('span', r.title, 'what');
  const place = r.region === '' ? '' : `${r.region[0]?.toUpperCase() ?? ''}${r.region.slice(1)}`;
  const team =
    r.teamMax === 0
      ? ''
      : r.teamMax === 1
        ? 'Solo'
        : `Team of ${String(r.teamMin)}–${String(r.teamMax)}`;
  const meta = [r.org, place + (r.city === '' ? '' : ` · ${r.city}`), team]
    .filter((t) => t.trim() !== '')
    .join(' · ');
  what.append(
    element('span', meta, 'when'),
    element('span', `Registration closes ${when(r.closes)}`, 'when'),
  );
  const button = element('button', r.joined ? "✓ I'm participating" : "I'm participating");
  button.setAttribute('aria-pressed', String(r.joined));
  button.setAttribute('aria-label', `Participating in ${r.title}`);
  button.addEventListener('click', () => {
    send({ type: 'join', kind: r.kind, id: r.id, on: !r.joined });
  });
  const row = element('li');
  row.append(what, button);
  return row;
}

function draw(): void {
  const heading = element('div', '', 'bar');
  const refresh = element('button', 'Update joined dates');
  refresh.addEventListener('click', () => {
    send({ type: 'refresh' });
  });
  heading.append(element('h2', 'Unstop'), refresh);

  const bar = element('div', '', 'tabs');
  for (const t of tabs.filter((x) => x.on)) {
    const button = element('button', t.name, 'tab');
    button.setAttribute('aria-current', String(view.tab === t.kind));
    button.addEventListener('click', () => {
      view.tab = t.kind;
      fresh();
    });
    bar.append(button);
  }
  const joined = element('button', `Participating (${String(mine.length)})`, 'tab');
  joined.setAttribute('aria-current', String(view.tab === 'joined'));
  joined.addEventListener('click', () => {
    view.tab = 'joined';
    draw();
  });
  bar.append(joined);

  const sort = select(
    [
      ['soon', 'Closing soonest'],
      ['late', 'Closing latest'],
    ] as const,
    view.latestFirst ? 'late' : 'soon',
    (v) => {
      view.latestFirst = v === 'late';
      draw();
    },
    'Sort',
  );
  const parts: HTMLElement[] = [heading, bar];
  if (view.tab !== 'joined') {
    const filters = element('div', '', 'filters');
    const open = element('label');
    const box = element('input');
    box.type = 'checkbox';
    box.checked = view.openOnly;
    box.addEventListener('change', () => {
      view.openOnly = box.checked;
      fresh();
    });
    open.append(box, ' Open registration only');
    filters.append(
      field('Search', view.text, (v) => {
        view.text = v;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          ask(1);
        }, 500);
      }),
      select(
        [
          ['any', 'Anywhere'],
          ['online', 'Online'],
          ['offline', 'In person'],
          ['hybrid', 'Hybrid'],
        ] as const,
        view.where,
        (v) => {
          view.where = v;
          fresh();
        },
        'Where',
      ),
      field('City', view.city, (v) => {
        view.city = v;
        draw();
      }),
      field(
        'Team size',
        view.team > 0 ? String(view.team) : '',
        (v) => {
          view.team = Math.max(0, Math.floor(Number(v)) || 0);
          draw();
        },
        'number',
      ),
      open,
      sort,
    );
    parts.push(filters);
  } else {
    parts.push(sort);
  }

  const list = shown();
  const ul = element('ul');
  ul.append(...list.map(card));
  parts.push(ul);
  const note =
    view.tab === 'joined'
      ? mine.length === 0
        ? "Nothing yet. Press “I'm participating” on something to put its dates on your calendar."
        : ''
      : status !== ''
        ? status
        : list.length === 0
          ? 'Nothing matches.'
          : `Showing ${String(rows.length)} of ${String(total)}.`;
  if (note !== '') parts.push(element('p', note, 'note'));
  if (view.tab !== 'joined' && status === '' && page > 0 && page < lastPage) {
    const more = element('button', 'Load more');
    more.addEventListener('click', () => {
      ask(page + 1);
    });
    parts.push(more);
  }
  root.replaceChildren(...parts);
}

synqroy.onMessage((raw) => {
  const message = raw as Message;
  if (message.kind === 'init') {
    const first = tabs.length === 0;
    tabs = message.tabs;
    mine = message.mine;
    const shownTab = tabs.find((t) => t.kind === view.tab);
    if (view.tab !== 'joined' && shownTab?.on !== true) {
      view.tab = tabs.find((t) => t.on)?.kind ?? 'joined';
      if (view.tab === 'joined') draw();
      else fresh();
      return;
    }
    // Joining or leaving changes the buttons, not the list.
    rows = rows.map((r) => ({
      ...r,
      joined: mine.some((m) => m.kind === r.kind && m.id === r.id),
    }));
    if (first) fresh();
    else draw();
  } else if (message.seq === seq) {
    if (message.kind === 'results') {
      rows = message.page <= 1 ? [...message.rows] : [...rows, ...message.rows];
      page = message.page;
      lastPage = message.lastPage;
      total = message.total;
      status = '';
    } else {
      status = `Could not load: ${message.message}`;
    }
    draw();
  }
});
send({ type: 'load' });
