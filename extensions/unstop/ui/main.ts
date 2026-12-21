/** The Unstop page and its left-bar tab. They only draw and ask; the extension does the rest. */
import { acquireViewApi } from 'synqroy/sdk/view';
import type { Message, Request, Row } from '../src/extension.js';
import './style.css';

type Kind = Extract<Request, { type: 'search' }>['kind'];
type Where = Extract<Request, { type: 'search' }>['where'];
type Side = Extract<Message, { kind: 'side' }>;
type Tab = Kind | 'joined';
type Part = 'all' | 'in' | 'out';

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
  tab: 'hackathons' as Tab,
  text: '',
  openOnly: true,
  where: 'any' as Where,
  city: '',
  team: 0,
  part: 'all' as Part,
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

const DAY = 86_400;

const when = (epoch: number): string =>
  new Date(epoch * 1000).toLocaleString(synqroy.environment?.locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: synqroy.environment?.zone,
  });

/** "closes today", "closes in 3 days": the thing you most want to know about a deadline. */
function left(epoch: number): { text: string; soon: boolean } {
  const days = (epoch - Date.now() / 1000) / DAY;
  if (days < 0) return { text: 'Registration closed', soon: false };
  if (days < 1) return { text: 'Closes today', soon: true };
  const whole = Math.floor(days);
  return { text: `Closes in ${String(whole)} day${whole === 1 ? '' : 's'}`, soon: days < 3 };
}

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
  const browsing = view.tab !== 'joined';
  return list
    .filter((r) => !browsing || city === '' || r.city.toLowerCase().includes(city))
    .filter(
      (r) =>
        !browsing ||
        view.team <= 0 ||
        r.teamMax === 0 ||
        (r.teamMin <= view.team && view.team <= r.teamMax),
    )
    .filter((r) => !browsing || view.part === 'all' || r.joined === (view.part === 'in'))
    .sort((a, b) => (view.latestFirst ? b.closes - a.closes : a.closes - b.closes));
}

const cap = (text: string): string => `${text[0]?.toUpperCase() ?? ''}${text.slice(1)}`;

function card(r: Row): HTMLLIElement {
  const closing = left(r.closes);
  const title = element('span', r.title, 'title');
  const badges = element('span', '', 'badges');
  if (r.joined) badges.append(element('span', '✓ Participating', 'badge yes'));
  if (r.region !== '') badges.append(element('span', cap(r.region), 'badge'));
  if (r.teamMax > 0) {
    badges.append(
      element(
        'span',
        r.teamMax === 1 ? 'Solo' : `Team of ${String(r.teamMin)}–${String(r.teamMax)}`,
        'badge',
      ),
    );
  }
  const meta = [r.org, r.city].filter((t) => t !== '').join(' · ');
  const deadline = element('span', `${closing.text} · ${when(r.closes)}`, 'deadline');
  if (closing.soon) deadline.classList.add('soon');
  const what = element('span', '', 'what');
  what.append(title, badges);
  if (meta !== '') what.append(element('span', meta, 'meta'));
  what.append(deadline);
  const button = element(
    'button',
    r.joined ? 'Leave' : "I'm participating",
    r.joined ? '' : 'primary',
  );
  button.setAttribute(
    'aria-label',
    `${r.joined ? 'Stop participating in' : 'Participate in'} ${r.title}`,
  );
  button.addEventListener('click', () => {
    send({ type: 'join', kind: r.kind, id: r.id, on: !r.joined });
  });
  const visit = element('button', 'Open on Unstop ↗');
  visit.setAttribute('aria-label', `Open ${r.title} on Unstop in your browser`);
  visit.addEventListener('click', () => {
    send({ type: 'visit', kind: r.kind, id: r.id });
  });
  const actions = element('span', '', 'actions');
  actions.append(button, visit);
  const row = element('li', '', r.joined ? 'card joined' : 'card');
  row.append(what, actions);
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
  bar.setAttribute('role', 'tablist');
  const tabButton = (name: string, current: boolean, go: () => void): HTMLButtonElement => {
    const button = element('button', name, 'tab');
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(current));
    button.addEventListener('click', go);
    return button;
  };
  for (const t of tabs.filter((x) => x.on)) {
    bar.append(
      tabButton(t.name, view.tab === t.kind, () => {
        view.tab = t.kind;
        fresh();
      }),
    );
  }
  bar.append(
    tabButton(`Participating (${String(mine.length)})`, view.tab === 'joined', () => {
      view.tab = 'joined';
      draw();
    }),
  );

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
    const open = element('label', '', 'check');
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
      select(
        [
          ['all', 'All'],
          ['in', 'Participating'],
          ['out', 'Not participating'],
        ] as const,
        view.part,
        (v) => {
          view.part = v;
          draw();
        },
        'Participation',
      ),
      sort,
      open,
    );
    parts.push(filters);
  } else {
    const filters = element('div', '', 'filters');
    filters.append(sort);
    parts.push(filters);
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
          : `Showing ${String(list.length)} of ${String(total)}.`;
  if (note !== '') parts.push(element('p', note, 'note'));
  if (view.tab !== 'joined' && status === '' && page > 0 && page < lastPage) {
    const more = element('button', 'Load more');
    more.addEventListener('click', () => {
      ask(page + 1);
    });
    parts.push(more);
  }
  const wrap = element('div', '', 'page');
  wrap.append(...parts);
  root.replaceChildren(wrap);
}

/** The left-bar tab: each kind with how many you joined, and what you joined. */
function drawSide(side: Side): void {
  const go = (tab: Tab): void => {
    send({ type: 'open', tab });
  };
  const item = (name: string, count: number, tab: Tab, off = false): HTMLLIElement => {
    const button = element('button', '', 'side-item');
    button.append(element('span', name), element('span', String(count), 'count'));
    button.addEventListener('click', () => {
      go(tab);
    });
    if (off) button.title = 'Switched off in the settings';
    const li = element('li');
    li.append(button);
    return li;
  };
  const list = element('ul', '', 'side');
  list.append(
    ...side.tabs.filter((t) => t.on).map((t) => item(t.name, t.joined, t.kind)),
    item('Participating', side.joined, 'joined'),
  );
  root.replaceChildren(
    element('h2', 'Unstop', 'side-title'),
    element('p', 'Numbers are what you joined.', 'note'),
    list,
  );
}

synqroy.onMessage((raw) => {
  const message = raw as Message;
  if (message.kind === 'side') {
    drawSide(message);
  } else if (message.kind === 'show') {
    view.tab = message.tab;
    if (message.tab === 'joined') draw();
    else fresh();
  } else if (message.kind === 'init') {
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
