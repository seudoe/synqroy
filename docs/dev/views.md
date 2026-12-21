# Views

A view is a page in an isolated frame: no network, no Node, and no access to the app around it. It
talks to your worker by messages. Use the `view` template: React and Vite are set up there, with
accessibility lint rules.

```ts
import { acquireViewApi } from 'synqroy/sdk/view';

const view = acquireViewApi(); // once per page
view.onMessage((message) => {
  document.body.textContent = JSON.stringify(message);
});
void view.postMessage({ type: 'load' }); // your worker receives this
```

In the worker: `api.views.onDidReceiveMessage(viewId, handler)` and
`api.views.postMessage(viewId, data)`. A view can read; the worker does the writing.

- Style with the `--synqroy-*` variables so both themes work. See [theming](theming.md).
- A hidden view is unloaded after two minutes. Keep what it needs with `view.setState`.
- Every control needs a label, and the page must work with the keyboard alone.

## Where a view goes

```json
"views": [
  { "id": "agenda", "title": "Agenda", "location": "sidebar", "entry": "ui/agenda.html", "icon": "ui/agenda.svg" }
]
```

| `location` | What the person sees                                                                   |
| ---------- | -------------------------------------------------------------------------------------- |
| `sidebar`  | A tab that starts in the side bar.                                                     |
| `panel`    | A tab that starts in the panel, whose title bar shows the view's title.                |
| `main`     | A page that fills the main area, with a button back to the calendar. It does not move. |

`sidebar` and `panel` only say where a tab starts. People can drag it elsewhere, or use its "Move
to" menu, and Synqroy remembers the choice on their account. Design for both a narrow tall space and
a wide short one.

`icon` is an `.svg` file in your package, at most 8 KB, with no scripts, images or outside links. It
is drawn in one colour (as a mask), so use shapes, not colours. Without it the tab shows your
extension's own `icon` from the manifest, in colour, and without that a default icon.

The manifest's `icon` is also drawn as a small mark on the events your extension makes, and as your
extension's logo in the app. It is shown as a picture, so it cannot read the app's theme itself. The
app does it for you: put `@media (prefers-color-scheme: dark) { … }` rules in the `.svg` for the dark
version, and the app switches them on or off to match the theme it is drawn in, not the system's.

`api.views.reveal(viewId)` brings your view forward, wherever the person has put it.
