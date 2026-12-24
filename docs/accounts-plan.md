# Local account and remote account (desktop)

Status: plan written 2026-12-25, implementation in progress. Web is unchanged (it always needs a sign-in).

## The idea

The desktop app cannot be used until the person picks how it stores data:

- **Local account**: everything stays in a database on this computer. No server.
- **Remote account**: the real account on the server. This computer keeps a _copy_ of it and syncs.

The two never share a database. A local account has no copy of any remote account, and a remote
account never touches the local database.

## How it is built

Everything per account already lives in one folder, `userData/profiles/<name>` (database,
`account.json`, `google.json`, `gmail.json`, `assistant.json`, extension storage). So the two accounts are
just two profile folders, and switching is a relaunch into the other folder.

| Folder               | Holds                                                                     |
| -------------------- | ------------------------------------------------------------------------- |
| `profiles/local`     | the local account's database and its extension data                       |
| `profiles/remote`    | this computer's copy of the remote account, and its sign-in               |
| `profiles/gate`      | a throw-away empty profile the app runs on while the welcome window is up |
| `userData/mode.json` | `{ "mode": "local" \| "remote" }`. Missing means "ask"                    |

Start-up: read `mode.json`. Missing -> run on `gate` and show the blocking welcome window. Otherwise run
on the named profile. Development windows (`--profile`) keep their own behaviour and skip all of this.

### Welcome window (blocks the whole app, cannot be closed or skipped)

1. **Use a local account** -> write `mode=local`, relaunch.
2. **Sign in** with email and password (new account or existing) -> the sign-in happens on the `gate`
   profile using the normal account service; on success its `account.json` moves to `profiles/remote`,
   write `mode=remote`, relaunch. The remote profile then does its first full sync (pull).

### Local -> remote (Settings, Account, "Move to a remote account")

Sign in first (on `gate`-style scratch, same as above), then:

- **New account**: _Start from new_ (empty remote) or _Copy my local data_ (copy `profiles/local` database
  into `profiles/remote` before its first sync, so every change is pushed).
- **Account already exists**: _Merge_ (copy local database in, then sync pulls and pushes both ways),
  _Delete remote and use local_ (server wipes that account's data, local database is pushed), or
  _Ignore local_ (remote copy starts empty and pulls).
- The local database is never deleted by any of these.

### Remote -> signed out (Settings, Account, "Sign out")

- **Remove the copy** -> delete `profiles/remote`, `mode` removed, relaunch to the welcome window.
- **Turn it into a local account** -> copy the remote copy's database into `profiles/local` (if the local
  account already has data: ask _Replace_ or _Keep what is there_), delete `profiles/remote`, `mode=local`.
- The server's data is never deleted by signing out.

### Upgrading from 0.6.8 and earlier (`profiles/default`)

- Signed in (`account.json` present): it is only a cache of the server. Rename to `profiles/default.backup-<date>`
  (never deleted), then the welcome window shows and the person signs in again.
- Not signed in: keep the data. Rename to `profiles/local`, `mode=local`.

## Server

- `POST /v1/account/reset-data` (signed in): deletes the account's synced data but keeps the sign-in.
  Used by _Delete remote and use local_. Bumps a per-account epoch so other devices drop their copies.
- Script `apps/backend/scripts/reset-user-data.ts` (dry run unless `--apply`): clears user-side tables
  (accounts' data, devices, installs), keeps developer and admin tables and the marketplace. **Not run
  without the owner confirming the exact scope.**

## Open points to settle while reading the sync code

- Does the sync protocol already carry an epoch / resync signal? If not, add the smallest one.
- Where the account service signs in and registers (so the welcome window can reuse it).

## Findings that shaped the plan (read from the code, 2026-12-25)

- Sign-in is a browser flow (PKCE loopback): `AccountController.signIn(server)` opens the server's own page,
  which takes the email and password. The welcome window only needs a button that starts it.
- `AccountController.finishSignIn` already decides: same account as the device's data -> joined; empty device ->
  `choose('merge')`; otherwise phase `'choose'` (merge / replace / later). `SyncData.link(userId, mode)`:
  `merge` queues every local thing for upload then pulls from 0; `replace` backs up, deletes local synced data and pulls.
  So merge = "copy local data in", replace = "ignore local / start from the account".
- Server `pull` answers `resync` when the device cursor is older than `pruned_seq` or newer than `seq`;
  the sync engine then calls `store.reset()` and pulls from 0. A reset that bumps both counters past every
  cursor therefore makes every device drop its copy and re-pull. That is how the user-side reset stays coherent.

## Progress

- [x] Server: `UserData.resetData()` + `POST /v1/sync/reset` + test; `api-client` `resetData()`.
- [x] A reset is remembered (a `sync_ops` row `__wiped__`), so a device that held the old position is
      answered `ACCOUNT_RESET` and drops its synced data (after a backup) instead of only re-pulling.
      A plain "start again" (position too old) still keeps local data.
- [x] Desktop main: `accountMode.ts` (mode file, pending file operations, upgrade from `default`),
      profile chosen from the mode in `index.ts`; relaunch after each operation.
- [x] `AccountController`: `device` hooks, `remoteIsEmpty`, choice `overwrite`, `adoptGate` after sign-in.
- [x] Renderer: blocking `WelcomeGate`; Settings -> Account for local (move to a remote account) and
      remote (sign out: remove the copy / keep it as the local account).
- [x] `apps/backend/src/resetUserData.ts` (`pnpm --filter @synqroy/backend reset:user-data [--apply]`):
      dry run by default. NOT run against production: needs the owner's go-ahead.
- [x] Tests: mode operations (10), overwrite + gate flows against the real server, wiped answer.
- [x] Desktop 0.7.0.

## Order for the production reset

1. Ship the 0.7.0 installer and install it (older apps would re-upload their old data after a reset).
2. Run `reset:user-data` without `--apply` and read the counts.
3. Run it with `--apply`; every device then drops its old data on the next sync.
4. Open the app so the extensions deliver their events again.
