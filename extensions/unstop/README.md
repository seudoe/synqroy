# Unstop

Find hackathons, internships, competitions and jobs on [Unstop](https://unstop.com), and put the ones you join on
your calendar.

- Open it from the **Unstop** tab in the left bar (each kind, with how many you joined in it, opens the page on that
  kind), the status bar, or the command "Open Unstop". The page has tabs for Hackathons, Internships,
  Competitions and Jobs; search, place (online, in person, hybrid) and "open registration only" are answered by
  Unstop; city and team size narrow what is already loaded. "Closing soonest" sorts what is loaded; press
  **Load more** for the next 30.
- Every row says whether you are participating (a green "✓ Participating" mark and a highlighted card), how long
  until registration closes (orange when under 3 days), and the filter "All / Participating / Not participating"
  narrows the list. The **Participating** tab lists only what you joined.
- Click a title for its own page: the events joining adds to your calendar (or the ones already there), the
  prizes, who can take part, skills, job facts (work from home, duration, openings, paid) and the start of the
  description. Everything there is plain text from Unstop. Joined events also say, in the calendar's Details
  panel, how many events the item added and which.
- **Open on Unstop ↗** on a row opens that page in your browser (the extension uses `window.openExternal`, which only
  opens `https` addresses on a site listed in the manifest's `network.origins`).
- Press **I'm participating** on something: its registration deadline and each round go on your calendar as events
  only this extension can change. You can still colour them, set reminders and untick them. Press again to take
  them off.
- Unstop's own bookkeeping rounds ("Application Screening", "Offer & Hire") are left out. A round that simply runs
  until registration closes is not shown twice, and one longer than three days shows the day it ends.
- Each item you join has its own folder under Unstop, named after it; untick a kind to hide all of its items.
- The dates of what you joined are read again every 6 hours (or "Unstop: Update joined dates now"), so a round that
  moves on Unstop moves on your calendar. Things that ended more than 30 days ago leave the calendar.
- Settings: switch kinds on and off, and choose how many days before a registration closes you get a popup
  (0 = never).
- The page cannot open links; open an event on the calendar for its Unstop link.
- No account. It only reads Unstop's public listing at `unstop.com/api/public`. The words you search for are sent to
  Unstop. That interface is not documented by Unstop, so it can change; the extension then says it could not read it
  and leaves your calendar as it was.

It does not use anything from the app except the extension interface, so it can be developed and packaged alone
(`pnpm dev` here uses `appPath` in `synqroy.config.json` to find the app).
