# Locked and provided events

By default the user can edit anything on their calendar, including events your extension created.
There are two ways to keep some events yours to change.

|                             | Normal     | Locked               | Provided               |
| --------------------------- | ---------- | -------------------- | ---------------------- |
| User can edit time and text | Yes        | No, they make a copy | No, they make a copy   |
| Saved in                    | Account    | Account              | The user's device only |
| Synced between devices      | Yes        | Yes                  | No                     |
| Works offline               | Yes        | Yes                  | Yes                    |
| After uninstall             | Stays      | Stays, and unlocks   | Removed                |
| Capability                  | none extra | `items.lock`         | `items.provide`        |

## Locked events

Use these for events that are about this user, and that would be wrong if moved by accident: a
contest they registered for, an interview slot, a flight.

Add `items.lock` to your manifest and set `locked: true` on the events that need it. It is decided
per event, so leave it off anything the user should be free to reschedule.

```ts
import { time, type ExtensionContext } from 'synqroy/sdk';

export async function save(
  { api, mount }: ExtensionContext,
  rounds: { id: string; name: string; start: string; end: string }[],
): Promise<void> {
  await api.items.upsertMany(
    rounds.map((round) => ({
      externalId: round.id,
      title: round.name,
      managed: true,
      locked: true,
      directoryId: mount?.directoryId ?? null,
      temporal: time.interval(round.start, round.end, 'UTC'),
    })),
  );
}
```

On a locked event, only your extension can change the title, time, description, location, link and
repeat rule. The user can still set its colour and reminders, move it to a folder, mark it done and
delete it. If they try to edit it, the app explains why and offers to make a copy. The copy is an
ordinary event of theirs, and your event is unchecked so that they don't see both; your updates
don't check it again.

## Provided events

Use these for a list that is the same for everyone and that you can fetch or ship again at any
time: public holidays, exam dates, a league's fixtures. They are kept on the user's device and are
never sent to the Synqroy server.

Add `items.provide` to your manifest, then hand over the whole list:

```ts
import { time, type ExtensionContext } from 'synqroy/sdk';

export async function refresh({ api }: ExtensionContext): Promise<void> {
  const response = await api.network.fetch('https://example.com/holidays.json');
  if (response.status !== 200) return; // keep what the user already has
  const list = (await response.json()) as { id: string; name: string; at: string; to: string }[];

  await api.provided.set(
    'india-holidays',
    list.map((day) => ({
      id: day.id, // stable: "diwali-2027", not a random value
      title: day.name,
      temporal: time.interval(day.at, day.to, 'Asia/Kolkata'),
    })),
  );
}
```

`set(collection, events)` makes the collection match the list you pass:

- A new `id` is added, a changed one is updated, and one that is missing is removed.
- Keep each `id` the same between runs. That is how a user's reminders and colour stay on the right
  event, and how an event they deleted stays deleted.
- An empty list is refused, because it usually means a fetch went wrong. Pass
  `{ allowEmpty: true }` if the collection really is empty now.
- `{ folder: 'Holidays' }` puts the collection in a folder of that name inside your extension's own.
  The user can rename it or untick it. It is removed once it is empty.
- A folder takes the colour of your extension's own, so everything you make looks alike. If you make
  several folders and want them told apart, pass `folderColor: 'auto'` as well. A folder made by that
  call gets a colour that looks as different as it can from every colour in the calendar (folders and
  items): with one other colour, the opposite side of the colour wheel; with two opposite ones, the
  quarter between them; and so on. The colour is chosen once, when the folder is made. The user can
  change it, and it is never changed for them. A folder the user makes themselves is coloured the
  same way unless they pick a colour.
- **Places** are the better way to sort events into folders (API 1.1.0 and newer). List them in the
  manifest and name one on each event, and the person decides where each goes:

  ```json
  "engines": { "synqroy": ">=0.0.0", "api": "^1.1.0" },
  "contributes": {
    "places": [
      { "id": "codeforces", "title": "Codeforces", "color": "auto" },
      { "id": "notes", "title": "Notes", "path": "Work/Notes" }
    ]
  }
  ```

  ```ts
  await ctx.api.provided.set('contests', events, { place: 'codeforces' }); // for the whole call
  // or per event: { id: 'a', title: 'Round 9', temporal, place: 'notes' }
  ```

  - `path` is the default, inside your extension's own folder (`/` separates levels; it is the title
    when left out). `color: 'auto'` colours a folder made for it like `folderColor: 'auto'`.
  - In **Settings → Extensions** the person picks another folder for any place, or sends it back to
    the default. They can move what is already there along, either every event in that folder or
    only the ones your extension made. New events of the place are made in the folder they chose.
  - The app remembers the folder, so renaming or moving it never makes a second one. If the person
    deletes it, the default is made again. Your own folder is made again too, and never replaced by
    the top level.
  - A place you did not list is refused. `place` and `folder` should not be mixed: pick one way.

- What the person puts in the Trash stays there, and the result says how many in `trashed`. If you
  want to offer to put them back (a button in your view, say), call again with `bringBack: true`
  once they ask. The events return to their folder, which is made again if it was deleted too.
- A collection holds up to 2000 events. Use more than one collection for unrelated lists.

Call it from a [job](items-and-jobs.md#jobs) to keep the list fresh. The app shows the user when you
last delivered it.

Each event may carry `checked`. `false` unticks it in Directories (off the calendar), `true` ticks
it, and leaving it out keeps whatever the person chose. Send it only when they asked your extension
to manage the boxes.

Folders and `checked` need an app release newer than 0.2.1. Older apps refuse fields they do not
know, so be ready to send the events again without them.

## Which one

- Specific to the user, and they would be upset to lose it: **locked**.
- The same for everyone, and you can get it again: **provided**.
- Anything they are expected to plan around or reschedule: **normal**.
