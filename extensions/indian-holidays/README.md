# Indian Holidays

Public holidays, observances and festivals of India for **2026 and 2027**, on your calendar. There
are 886 of them across the country and its states, so you choose which ones you see.

Open the **Indian Holidays** tab in the side bar (or run _Indian Holidays: Open holidays_):

- **Where:** nationwide holidays on or off, and any of the 36 states and territories. You get the
  nationwide ones plus those of every state you tick.
- **Kind:** Gazetted, Government, Bank, Restricted, State holidays, observances and so on.
- **Type:** National holiday, Local holiday, Optional holiday, Hinduism, Christian, Season and so on.

Within one group a holiday needs to match any ticked box; a box left unticked in Kind or Type puts
no limit on it. Each box shows how many holidays it has. The count at the top says how many are on
your calendar now, and **Open full list** shows them by month.

The holidays appear as read-only all-day events in the **Indian Holidays** folder (you can pick
another folder in Settings → Extensions). They stay on your device and do not block your time.

No account and no network: the holidays are inside the package.

## Updating the data

`scripts/build-data.mjs` turns the yearly raw files into `src/data/holidays.json`:

```sh
pnpm data -- ../../../2026-india.json ../../../2027-india.json
```
