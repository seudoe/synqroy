/**
 * Turns the raw yearly files (`2026-india.json`, `2027-india.json`) into `src/data/holidays.json`,
 * the only data the extension ships. Run it again when a new year's file arrives:
 *
 *   node scripts/build-data.mjs <raw.json> [<raw.json> ...]
 *
 * A raw file is either `{ holidays: [...] }` or `{ response: { holidays: [...] } }`.
 * The same festival can be listed more than once on one day (a national optional holiday and a
 * state holiday in some states): those are different entries and are kept apart.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const inputs = process.argv.slice(2);
if (inputs.length === 0) {
  console.error('Usage: node scripts/build-data.mjs <raw.json> [<raw.json> ...]');
  process.exit(1);
}

const plain = (text) =>
  text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
const slug = (text) =>
  plain(text)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const raw = [];
for (const file of inputs) {
  const json = JSON.parse(readFileSync(file, 'utf8'));
  const list = json.holidays ?? json.response?.holidays;
  if (!Array.isArray(list)) throw new Error(`${file}: no holidays list`);
  raw.push(...list);
}

// State names by code: the most common spelling, without accents.
const names = new Map();
for (const h of raw) {
  if (!Array.isArray(h.states)) continue;
  for (const s of h.states) {
    const counts = names.get(s.abbrev) ?? new Map();
    counts.set(plain(s.name), (counts.get(plain(s.name)) ?? 0) + 1);
    names.set(s.abbrev, counts);
  }
}
const states = [...names]
  .map(([code, counts]) => ({
    code,
    name: [...counts].sort((a, b) => b[1] - a[1])[0][0],
  }))
  .sort((a, b) => a.name.localeCompare(b.name));

const entries = raw.map((h) => {
  const everywhere = h.states === 'All';
  const regions = {};
  const codes = [];
  if (!everywhere) {
    for (const s of h.states) {
      if (!codes.includes(s.abbrev)) codes.push(s.abbrev);
      if (s.exception) regions[s.abbrev] = [...(regions[s.abbrev] ?? []), plain(s.exception)];
    }
    codes.sort();
  }
  return {
    date: h.date.iso,
    name: h.name.trim(),
    primary: h.primary_type,
    types: [...h.type].sort(),
    states: everywhere ? 'all' : codes,
    ...(Object.keys(regions).length > 0 ? { regions } : {}),
    key: `${slug(h.urlid.replace(/^india\//, ''))}-${h.date.iso}-${slug(h.primary_type)}`,
  };
});

// Stable ids: the festival, the day and the kind. If that is still shared, the entry with the
// alphabetically first states gets none, the next -2, and so on.
entries.sort(
  (a, b) =>
    a.date.localeCompare(b.date) ||
    a.key.localeCompare(b.key) ||
    JSON.stringify(a.states).localeCompare(JSON.stringify(b.states)),
);
const used = new Map();
const holidays = entries.map(({ key, ...rest }) => {
  const n = (used.get(key) ?? 0) + 1;
  used.set(key, n);
  return { id: n === 1 ? key : `${key}-${String(n)}`, ...rest };
});

const out = {
  states,
  primaryTypes: [...new Set(holidays.map((h) => h.primary))].sort(),
  types: [...new Set(holidays.flatMap((h) => h.types))].sort(),
  holidays,
};
const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'holidays.json');
writeFileSync(target, `${JSON.stringify(out)}\n`);
console.log(
  `${String(holidays.length)} holidays, ${String(states.length)} states, ` +
    `${String(out.primaryTypes.length)} primary types, ${String(out.types.length)} types -> ${target}`,
);
