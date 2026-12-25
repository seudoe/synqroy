# Concepts

## Items

Everything on the calendar is an **item**; an event is one `semanticType` of item (the others are
deadline, task, tracker, log and reminder).

## When: `temporal`

| Shape             | For                           | Build it with     |
| ----------------- | ----------------------------- | ----------------- |
| `moment`          | one point, such as a deadline | `time.moment()`   |
| `interval`        | a start and an end            | `time.interval()` |
| `calendar_period` | whole days, no time zone      | `time.allDay()`   |

The end date of `allDay` is the first day **not** included. Repetition is separate: `recurrence.rule()`
takes an RFC 5545 rule, `recurrence.every()` a fixed duration.

## Folders and your mount

Items live in directories. If your manifest declares `contributes.mount`, you get a folder of your
own (`ctx.mount`), and items you create without a `directoryId` go there.

## Two kinds of permission

A **capability** says what kind of thing you may do (`items.create`). A **grant** says where. The
user controls both and can take them back while you are running, so handle `CAPABILITY_MISSING`
and `SCOPE_DENIED`.

## You may see less than there is

Reads return a **projected item**: check `item.level` before using fields. `discover` has only an
id, `availability` adds the time, `read_basic` adds the title and a few fields, `read_full` has
everything. Items you may not see at all answer `NOT_FOUND`.

## Keeping outside data in step

Give each thing your own `externalId` and use `items.upsert` or `upsertMany`. Running a sync twice
changes nothing. With `managed: true` your extension is recorded as the item's manager.

`items.onDidChange` only says that something changed; read what changed with
`items.changesSince(cursor)`.

## Lifetime

Your worker starts when something needs it and is stopped when idle. Keep state in `api.storage`,
not in variables. Put disposables in `ctx.subscriptions`, return from `activate` quickly, and pass
the job's `signal` to long work.

## What you save for the person

`api.storage.local` stays on the device (caches, things you can fetch again). `api.storage.synced`
belongs to the person's account: it is not a database of yours, it is data you keep on their behalf,
so it follows them to a new install, another device and the web, and comes back after a sign-out.

- One small value per thing (`joined:<id>`), not one big list: two devices that change different
  things then merge, and the same key written twice keeps the later write.
- `entries(prefix?)` returns every value at once; read with it instead of one `get` per key.
- `storage.synced.onDidChange` fires when data arrived from another device or a sign-in.
- Limits: 256 KB a value, 512 KB for your extension, 8 MB for the account. Uninstalling keeps it, so a
  reinstall finds it again. A local account keeps it on the device only.
- Needs extension API 1.2: set `engines.api` to `^1.2.0`.

## Network and privacy

`api.network.fetch` reaches only the HTTPS origins in `network.origins`, and your manifest's
`privacy.transmits` must say what you send to each. The user sees that before installing.
