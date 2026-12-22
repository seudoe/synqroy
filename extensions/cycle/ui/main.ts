/** The Cycle page and its left-bar tab. They only draw and ask; the extension does the rest. */
import { acquireViewApi } from 'synqroy/sdk/view';
import { FLOWS, MOODS, SYMPTOMS, type DayLog } from '../src/cycle.js';
import type { Message, Request, Snapshot } from '../src/extension.js';
import './style.css';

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

function button(text: string, onClick: () => void, className = ''): HTMLButtonElement {
  const b = element('button', text, className);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

const DAY = 86_400_000;
const plain = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const at = (date: string): number => Date.parse(`${date}T00:00:00Z`);
const label = (date: string, long = false): string =>
  new Date(at(date)).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(long ? { weekday: 'long' as const } : {}),
    timeZone: 'UTC',
  });
const gap = (a: string, b: string): number => Math.round((at(b) - at(a)) / DAY);

let snap: Snapshot | undefined;
let side = false;
let status: { ok: boolean; text: string } | undefined;
/** The month on show (`YYYY-MM`), the day picked, and what is being typed for it. */
let month = '';
let picked = '';
let draft: { date: string; log: { -readonly [K in keyof DayLog]: DayLog[K] } } | undefined;
let sure = '';

const insidePeriod = (s: Snapshot): Set<string> => {
  const out = new Set<string>();
  const newest = s.periods[0]?.start;
  for (const p of s.periods) {
    // Without an end, only the latest one that is still going is shaded through today.
    const going = p.end === undefined && s.open && p.start === newest;
    const last = p.end ?? (going ? s.today : p.start);
    for (let d = at(p.start); d <= at(last); d += DAY) out.add(plain(d));
  }
  return out;
};
const range = (from: string, to: string): Set<string> => {
  const out = new Set<string>();
  for (let d = at(from); d <= at(to); d += DAY) out.add(plain(d));
  return out;
};

function describe(s: Snapshot): string[] {
  const p = s.prediction;
  if (p === undefined) {
    return s.periods.length === 0
      ? [
          'Log when your last period started, and then each new one. After two, an estimate of the next appears.',
        ]
      : ['Log one more period and an estimate of the next one appears.'];
  }
  const lines: string[] = [];
  const same = p.earliest === p.latest;
  const span = same ? label(p.expected) : `${label(p.earliest)} to ${label(p.latest)}`;
  const w = s.where;
  if (w?.kind === 'late') {
    lines.push(
      `${String(w.days)} day${w.days === 1 ? '' : 's'} later than expected (${span}). Log it when it starts.`,
    );
  } else if (w?.kind === 'within') {
    lines.push(`Expected around now: ${span}.`);
  } else {
    const days = gap(s.today, p.expected);
    lines.push(
      `Next cycle expected around ${label(p.expected)}${same ? '' : ` (somewhere from ${span})`}, in ${String(days)} day${days === 1 ? '' : 's'}.`,
    );
  }
  lines.push(
    p.few
      ? `Only ${String(p.cycles)} cycle${p.cycles === 1 ? '' : 's'} logged, so this is a rough guess.`
      : `From your last ${String(p.cycles)} cycles, ${String(p.average)} days on average.`,
  );
  return lines;
}

function today(s: Snapshot): HTMLElement {
  const box = element('section', '', 'card today');
  box.append(element('div', s.day === undefined ? 'Cycle' : `Cycle day ${String(s.day)}`, 'big'));
  for (const line of describe(s)) box.append(element('p', line, 'muted'));
  const row = element('div', '', 'bar');
  row.append(
    s.open
      ? button('Period ended today', () => {
          send({ type: 'end', date: s.today });
        })
      : button(
          'Period started today',
          () => {
            send({ type: 'start', date: s.today });
          },
          'primary',
        ),
  );
  if (side)
    row.append(
      button('Open Cycle', () => {
        send({ type: 'open' });
      }),
    );
  box.append(row);
  return box;
}

function grid(s: Snapshot): HTMLElement {
  const box = element('section', '', 'card');
  const [y, m] = month.split('-').map(Number) as [number, number];
  const first = Date.UTC(y, m - 1, 1);
  const shift = (by: number): void => {
    month = plain(Date.UTC(y, m - 1 + by, 1)).slice(0, 7);
    draw();
  };
  const head = element('div', '', 'bar');
  head.append(
    button('‹', () => {
      shift(-1);
    }),
    element(
      'strong',
      new Date(first).toLocaleDateString(undefined, {
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
      }),
      'grow',
    ),
    button('›', () => {
      shift(1);
    }),
  );
  box.append(head);
  const table = element('div', '', 'grid');
  for (const name of ['M', 'T', 'W', 'T', 'F', 'S', 'S'])
    table.append(element('span', name, 'dow'));
  const blanks = (new Date(first).getUTCDay() + 6) % 7;
  for (let i = 0; i < blanks; i++) table.append(element('span'));
  const logged = insidePeriod(s);
  const p = s.prediction;
  const expected = p === undefined ? new Set<string>() : range(p.earliest, p.latest);
  const window = p?.window === undefined ? new Set<string>() : range(p.window.start, p.window.end);
  const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  for (let d = 1; d <= count; d++) {
    const date = plain(Date.UTC(y, m - 1, d));
    const classes = ['cell'];
    if (logged.has(date)) classes.push('period');
    else if (expected.has(date)) classes.push('expected');
    if (window.has(date)) classes.push('window');
    if (date === s.today) classes.push('now');
    if (date === picked) classes.push('picked');
    if (s.days[date] !== undefined) classes.push('has');
    const b = button(
      String(d),
      () => {
        picked = date;
        draft = undefined;
        status = undefined;
        draw();
      },
      classes.join(' '),
    );
    b.setAttribute('aria-label', label(date, true));
    table.append(b);
  }
  box.append(table);
  const key = element('div', '', 'key muted');
  key.append(element('span', 'Logged', 'k period'), element('span', 'Expected', 'k expected'));
  if (s.fertile) key.append(element('span', 'Window (estimate)', 'k window'));
  box.append(key);
  return box;
}

function chips<T extends string>(
  names: readonly T[],
  has: (name: T) => boolean,
  toggle: (name: T) => void,
): HTMLElement {
  const row = element('div', '', 'chips');
  for (const name of names) {
    const b = button(
      name,
      () => {
        toggle(name);
      },
      has(name) ? 'chip on' : 'chip',
    );
    b.setAttribute('aria-pressed', String(has(name)));
    row.append(b);
  }
  return row;
}

function dayPanel(s: Snapshot): HTMLElement {
  const box = element('section', '', 'card day');
  if (picked === '') {
    box.append(element('p', 'Pick a day in the calendar to log how it went.', 'muted'));
    return box;
  }
  box.append(element('strong', label(picked, true)));
  if (picked > s.today) {
    box.append(element('p', 'That day has not come yet.', 'muted'));
    return box;
  }
  if (draft?.date !== picked) {
    draft = { date: picked, log: { ...(s.days[picked] ?? {}) } };
  }
  const log = draft.log;
  const open = (): void => {
    draw();
  };
  box.append(element('label', 'Flow', 'label'));
  box.append(
    chips(
      FLOWS,
      (n) => log.flow === n,
      (n) => {
        if (log.flow === n) delete log.flow;
        else log.flow = n;
        open();
      },
    ),
  );
  box.append(element('label', 'Symptoms', 'label'));
  box.append(
    chips(
      SYMPTOMS,
      (n) => log.symptoms?.includes(n) === true,
      (n) => {
        const now = log.symptoms ?? [];
        log.symptoms = now.includes(n) ? now.filter((x) => x !== n) : [...now, n];
        open();
      },
    ),
  );
  box.append(element('label', 'Mood', 'label'));
  box.append(
    chips(
      MOODS,
      (n) => log.mood === n,
      (n) => {
        if (log.mood === n) delete log.mood;
        else log.mood = n;
        open();
      },
    ),
  );
  const note = element('textarea');
  note.rows = 3;
  note.maxLength = 500;
  note.placeholder = 'A note, only for you';
  note.value = log.note ?? '';
  note.dataset.keep = 'note';
  note.addEventListener('input', () => {
    log.note = note.value;
  });
  box.append(element('label', 'Note', 'label'), note);
  const row = element('div', '', 'bar wrap');
  const date = picked;
  row.append(
    button(
      'Save',
      () => {
        send({ type: 'day', date, log });
      },
      'primary',
    ),
    button('Period started this day', () => {
      send({ type: 'start', date });
    }),
    button('Period ended this day', () => {
      send({ type: 'end', date });
    }),
  );
  box.append(row);
  return box;
}

function history(s: Snapshot): HTMLElement {
  const box = element('section', '', 'card');
  box.append(element('strong', 'Your periods'));
  const st = s.stats;
  const facts = [
    st.cycle === undefined
      ? ''
      : `Cycle ${String(st.cycle)} days on average (${String(st.shortest)} to ${String(st.longest)})`,
    st.length === undefined ? '' : `Period ${String(st.length)} days on average`,
  ].filter((x) => x !== '');
  if (facts.length > 0) box.append(element('p', facts.join(' · '), 'muted'));
  if (s.periods.length === 0) {
    box.append(element('p', 'Nothing logged yet.', 'muted'));
    return box;
  }
  const list = element('ul', '', 'list');
  s.periods.forEach((p, i) => {
    const before = s.periods[i + 1];
    const row = element('li', '', 'row');
    const length =
      p.end === undefined ? 'end not logged' : `${String(gap(p.start, p.end) + 1)} days`;
    const since =
      before === undefined
        ? ''
        : ` · ${String(gap(before.start, p.start))} days after the one before`;
    row.append(element('span', `${label(p.start)} · ${length}${since}`, 'grow'));
    const asked = sure === p.start;
    row.append(
      button(asked ? 'Sure?' : 'Remove', () => {
        if (asked) {
          sure = '';
          send({ type: 'remove', start: p.start });
        } else {
          sure = p.start;
          draw();
          window.setTimeout(() => {
            if (sure === p.start) {
              sure = '';
              draw();
            }
          }, 3000);
        }
      }),
    );
    list.append(row);
  });
  box.append(list);
  return box;
}

/** Redraws, keeping the cursor in the note if that is where it was. */
function draw(): void {
  if (snap === undefined) return;
  const s = snap;
  const typing = document.activeElement instanceof HTMLTextAreaElement;
  const caret = typing ? (document.activeElement as HTMLTextAreaElement).selectionStart : 0;
  const page = element('div', '', side ? 'page side' : 'page');
  if (!side) page.append(element('h2', 'Cycle'));
  page.append(today(s));
  if (status !== undefined) page.append(element('p', status.text, status.ok ? 'ok' : 'bad'));
  if (!side) {
    const cols = element('div', '', 'cols');
    cols.append(grid(s), dayPanel(s));
    page.append(cols, history(s));
  }
  page.append(
    element(
      'p',
      'Estimates come only from what you log. This is not birth control or medical advice. It all stays on this computer.',
      'fine muted',
    ),
  );
  root.replaceChildren(page);
  if (typing) {
    const again = root.querySelector<HTMLTextAreaElement>('textarea[data-keep="note"]');
    again?.focus();
    again?.setSelectionRange(caret, caret);
  }
}

synqroy.onMessage((raw) => {
  const m = raw as Message;
  if (m.kind === 'note') {
    status = { ok: m.ok, text: m.text };
    window.setTimeout(() => {
      status = undefined;
      draw();
    }, 4000);
  } else {
    side = m.kind === 'side';
    snap = m;
    if (month === '') month = m.today.slice(0, 7);
    if (picked === '' && !side) picked = m.today;
  }
  draw();
});
send({ type: 'load' });
