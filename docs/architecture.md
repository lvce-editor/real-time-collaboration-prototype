# Design

## Where the logic runs

```text
 window of the host                          relay server                window of a guest
┌───────────────────────────────┐         ┌───────────────┐         ┌────────────────────────────┐
│ page: overlay, notices, WebRTC│         │ rooms         │         │ page                       │
│   │ BroadcastChannel          │         │ credentials   │         │   │                        │
│ collaboration extension       │◄───────►│ sender ids    │◄───────►│ collaboration extension    │
│   session, Yjs, authority     │ frames  │ size limits   │ frames  │   session, Yjs             │
│   │ TextDocument commands     │         └───────────────┘         │   │                        │
│ editor worker                 │                                   │ editor worker              │
└───────────────────────────────┘                                   └────────────────────────────┘
```

| Part | Runs in | Responsibility |
| --- | --- | --- |
| `packages/collaboration/src/extension` | an isolated LVCE extension, which is a web worker of its own | the session: Yjs, protocol, permissions, connection, presence, status bar item, menus, Output channel, files |
| `authority.ts` | the extension of the host, or the folder process in development | the order of changes, roles, validation, late joins |
| `document-sync.ts` | the extension | keeps native editors and the shared document equal |
| `packages/collaboration/src/page` | the page | only what a worker cannot do: draw cursors and messages, open WebRTC connections, file dialogs, the clipboard, storage of this tab |
| `packages/relay` | Node.js | forwards messages between the members of a room |
| `packages/server` | Node.js | serves the static files and mounts the relay on the same port |
| `packages/build` | build time | copies the pinned workbench, adds the extension and applies the patches [listed below](#patches-of-the-workbench) |

An extension was chosen over a separate web worker, because LVCE already gives extensions what this needs: a worker with its own lifetime, a status bar item, quick picks, an Output channel, commands in the palette, file access and a content security policy. A plain worker would have needed a patch for each of them. The extension imports `@lvce-editor/api` and nothing from the workbench.

The page bridge has no decisions in it. It introduces itself with the command `collaboration.connect` and then exchanges the messages in `page-channel.ts` over a `BroadcastChannel` with an unguessable name.

## The relay

A member opens a room and receives its id, which is the invitation, and a secret token for reconnecting. Others join with the id and receive their own identity. A data frame is a small JSON header followed by a payload that the relay never reads. The sender names a target, and the relay replaces it with the authenticated id of the sender. That is the only statement the relay makes about a message, and receivers rely on it.

The relay enforces limits of the transport only: message size, members per room, rooms, buffered bytes of a slow receiver, authentication within five seconds, a liveness check every 30 seconds, and expiry of rooms without connections after 30 minutes. A guest may address one member per message; only the owner of the room may address several, so a guest cannot multiply traffic. The package has one dependency, `ws`. Tests forward arbitrary bytes between several members, and fail if the relay imports Yjs or code of the collaboration.

It also runs alone: `PORT=3100 ALLOWED_ORIGINS=https://editor.example node packages/relay/src/main.ts`.

## Trust and permissions

Before, the server decided who may edit. Now the host does, which is where the project comes from. This is what that means:

- **The authority runs with the host.** All changes go to it. It checks the role of the sender, which it takes from the id stamped by the relay and never from the message, applies the change and sends it to everybody.
- **Guests accept project changes only from the owner of the room.** A guest can address another guest directly, because WebRTC needs that for signaling. Everything except signaling is ignored there. A reader with a modified client can therefore change their own copy, and nothing else. `authority.test.ts` and the browser test `authority.spec.ts` send such updates past the interface, to the host and directly to another guest.
- **The relay is trusted for identity and delivery.** Whoever operates it can read the messages, drop them, or claim to be somebody. End-to-end encryption, or signatures of the host on every message, would remove that trust. Neither is implemented.
- **The host is trusted completely**, as before: it is their project.
- **Revocation takes effect in the order of the authority.** Changes that arrive before it are kept, later ones are refused.

A refused change ends with a fresh snapshot for its sender, so their window shows the project again.

## Convergence

Each file is a `Y.Text`. Concurrent changes merge through the identities of Yjs, and repeated updates have no effect. The authority applies an update to a disposable copy first, so a malformed one cannot damage the project, and limits the encoded project to 2 MB. Relative positions keep cursors and selections in place.

The native editor is not blocked while remote changes arrive. The extension registers a listener with `TextDocument.observe` and receives every change with a version number. A remote change is sent to the editor with the version it was computed for. If the user typed in between, the editor refuses it, the listener delivers the local change, and the remote one is computed again. Neither keystrokes nor remote changes are lost, and there is no echo: the editor reports its own change of an applied edit as a new version, not as input. If the two texts ever differ, the difference is replaced, so one mistake cannot spread. While somebody types without any pause, remote changes can arrive a few keystrokes late.

A remote change clears the native undo history, because its positions no longer fit. Undo that spans changes of others is outside this prototype.

The Explorer creates files in the memory filesystem of one window. When a writer opens such a file, the extension announces it with `create-file` before it sends an edit or cursor for it. A file that cannot be shared (created by a reader, unsupported path or content, or above the limit) stays local. A reader's open file is shared once the host grants write access.

## Lifetime of a session

- **The host reloads or loses the connection.** The authority saves every change to IndexedDB before it confirms or forwards it. After a reload it continues with the same files, participants and roles. Guests can read meanwhile, their editing is paused, and the status bar says why. A request for write access is kept and delivered when the host returns.
- **The host leaves or closes the window for good.** Nobody can edit any more. Guests keep the text they have and can download it. This differs from the earlier version, where the server kept the session for 30 minutes after the last participant left. There is no election of a new host, because it would give the project to somebody the host did not choose.
- **A guest joins while the host is away.** They wait, and the project opens as soon as the host returns.
- **A guest reconnects.** The window starts over with a snapshot. Changes that were not confirmed may be lost, and the Output channel says so. Offline editing is not supported.
- **The relay restarts.** Rooms are only in its memory, so a hosted session ends. The folder process of a development session opens a new one with the same folder.
- **The same participant opens a second tab.** The newer connection replaces the older one, which stays read-only and does not reconnect.

Saved sessions are removed when the host leaves, and after a day without use. If the browser offers no storage, hosting works, but a reload ends the session; this is logged.

The worker reports a silent connection as lost after six seconds and reconnects after 1.5 seconds. Queues for decoding and sending are bounded.

## Access messages

`access-view.ts` derives every message about access from the authoritative roster and the connection phase. It runs in the extension; `page/notices.ts` displays the result. The input of a reader stays read-only, so the page recognizes typed characters from key events, and the editor worker reports other edits that it blocked. Selection, scrolling and copying are neither blocked nor reported. A decline needs no message of its own: the host sets the role `reader` again, which clears the request, and the guest recognizes a request that ended without write access. The comparison also covers a change made while the guest was disconnected.

Messages reuse the styles of the workbench notifications, but not their implementation, which overlaps several notifications, is not announced to assistive technology and cannot change a message with its buttons. There is one message per topic, and the host sees one request at a time in order of arrival. The status bar item comes from the status bar API for extensions.

## Text document API

`TextDocument.*` is a small general interface to the editor worker. It contains nothing about collaboration, and is meant to become part of LVCE and its extension API:

| Command | Purpose |
| --- | --- |
| `TextDocument.observe(prefix, command)` | Calls a command of the extension with arrays of events: `open`, `change`, `close`, `selection` and `blocked`. A change has a version, an offset, the deleted length and the inserted text. One call at a time keeps them in order. |
| `TextDocument.unobserve(prefix)` | Stops that. |
| `TextDocument.applyEdits(uri, version, edits)` | Applies edits if the document still has this version. Cursors keep their place. Returns whether it was applied, and the resulting version. |
| `TextDocument.setReadOnly(prefix, readOnly)` | Blocks edits in documents below a folder. Selecting and copying still work. |
| `TextDocument.getOpen()` | The open documents and their editors. |

The code is in `packages/build/patches/text-document.js`, and `text-document.test.ts` covers it.

## Patches of the workbench

`npm run build` copies the pinned `@lvce-editor/static-server` and changes the copy. Each hook must match exactly once, otherwise the build fails. Nothing in `node_modules` is modified, and there is no postinstall script any more. The Node.js server of LVCE is not used, so its patch is gone. The patches of the renderer process, the main area, the status bar, the Output view, the command palette and the native input handling were replaced by extension APIs.

| File | Hooks | Reason |
| --- | ---: | --- |
| `index.html` | 2 | Loads the page bridge. Sets the platform to `web`, because there is no LVCE server for files and terminals. |
| `editor-worker` | 6 | The `TextDocument` commands: where the next editor state is stored, the three places that schedule an edit, disposal, and the command map. |
| `renderer-worker` | 4 | Forwards `TextDocument` commands to the editor worker, opens and closes the shared HTML preview, and does not restore a shared preview from a saved layout. |
| `preview-worker` | 11 | Shared HTML preview: publish the state of the host, render it for guests, send input to the host. |
| `preview-sandbox-worker` | 4 | Shared HTML preview: stable element ids, and no second run of inline input handlers. |
| `simple-browser-view` | 1 | Does not restore the tab of a shared preview. |

Before, there were 42 hooks in 11 files, and two installed packages were modified in place. Now there are 28 in 6 files, most of them for the shared HTML preview.

Three configuration files of the copy are written as well. `extensions.json` and `webViews.json` are missing from the package. `onLoadCommands.json`, together with the setting `application.useOnLoadJson`, is LVCE's own way to call an extension after the initial layout is loaded. The extension waits for that before it opens a folder.

What is needed in LVCE to integrate this without patches: the `TextDocument` commands in the editor worker and the extension API, decorations or an overlay API for cursors of others, and a preview that can publish and render a state. WebRTC has to stay in a page, because browsers do not offer it to workers.

### Hosting the relay elsewhere

LVCE does not allow the origin of the application in `connect-src` of an isolated extension, and it requires explicit hosts. The server of this prototype sends no such policy, so the relay can share its port. In the released application, the relay would run on its own origin, and `extension.json` would declare it: `"contentSecurityPolicy": ["default-src 'none'", "script-src 'self'", "connect-src wss://relay.example"]`.

## Shared HTML preview

The host's native LVCE preview is the only one that executes a page. Its preview worker already renders from a serialized DOM and a list of stylesheets, so each host render is published as a complete state: preview identity, increasing revision, file, CSS and DOM. The authority validates it, keeps only the latest one for late joins and reconnects, and sends it to the other participants. Their preview workers render that state with the same native view and never load the page or its scripts. States are combined to at most one per 50 ms, and to roughly 1 MB per second for large pages; a state may have up to 400,000 characters. Complete states are simpler than patches and make a late join identical to an update.

Click, pointer press, key, input and change events of guests carry the preview identity and an element id. The authority accepts them only for the preview that is currently shared. The host dispatches them to the page in arrival order. Element ids are never reused by the sandbox, so a click that was made before a page reload reaches no element instead of a wrong one. Every participant may interact, because playing does not change project files; edits still need write access. A writer who opens a preview that the host has not opened asks the host to open it. A reader sees a waiting message.

Preview refreshes come from the shared document, not from an open editor. Local and remote edits are therefore handled alike, including edits to linked files that the host never opened. Changes made during a refresh are combined into the next one. A stylesheet edit replaces the styles of the running page. An HTML or script edit loads the page again and resets its in-memory state.

The preview closes for guests when the host closes it, leaves, or disconnects, because nobody could answer input any more. An abruptly lost host connection is noticed by the relay's liveness check, like other presence. The host's page keeps running during a reconnect and is then published again. A guest who closes the preview does not get it reopened by later updates of the same preview.

Published content is treated as untrusted by guests. Embedded documents, workbench references, event handler properties, unknown attributes, script URLs and links that would navigate the workbench are removed, and form submission is prevented. Page CSS is applied like in the native preview.

Not mirrored: canvas content, `alert` dialogs (shown on the host), pointer movement, scroll positions, text selection, media playback and typed form values that the page does not write to its DOM. Only one preview is shared at a time, the one the host opened last.

## Development project folder

`npm run dev` backs its session with one folder on disk. A separate Node.js process, `folder-process.ts`, owns that folder and runs the authority. It joins the relay as the owner of the room, like the window of a host does, so the server contains no file or document logic. Browsers keep their memory filesystem as a mirror and receive no filesystem access. The Y.Doc stays the live authority. `ProjectFolder` syncs both directions in one serialized operation, at most every 200 ms after an edit or a change on disk, when the session expires and when the server is stopped with Ctrl+C or SIGTERM. If the system cannot watch the folder, for example because all inotify instances are in use, the process checks it once per second. A hard kill can lose the last moment of edits.

For every file the process remembers the text and the document state of the last sync. If the text on disk differs from it, another program changed the file. That change is applied to a copy of the remembered state and merged like an edit of another participant, so neither side is overwritten. A file that changed on disk less than 200 ms ago is left alone until then, because the other program may still be writing it. Writes go to a temporary file that is then renamed, and keep the mode, byte order mark and CRLF line endings of the file.

New file names come from participants. A write is refused if it would go through a symbolic link, into `.git` or `node_modules`, or replace something that is not shared, for example a binary file or a name that differs only in case. Such files stay in the session and the process logs the reason. Hosted and joined projects of `npm start` never touch the disk.

## Development transport

`npm run dev` gives all pages one session, whose id they read from `/api/config`. The authority names participants `user-1`, `user-2` and so on in the order in which they arrive, and the first one becomes the host. A reloaded page is a new participant. Colors use a permutation of the 24-bit RGB space instead of a repeating palette.

Participants additionally exchange changes over a full mesh of reliable, ordered WebRTC channels. The page owns the connections and moves data without reading it; the extension decides who is connected and what is accepted. The participant with the smaller id sends the offer, and one description contains all ICE candidates. Signaling goes through the relay.

The authority signs accepted changes and cursors with an Ed25519 key that exists only for the session, and sends the envelope back to the sender, who passes it on. The snapshot contains the public key. Receivers verify the signature, the session and the sender, so a peer cannot pass on something that was refused. Yjs ignores the copy that arrives second, and sequence numbers reject old cursors. Envelopes are limited to 60 kB. The relay still delivers everything, so WebRTC is an experiment here and does not reduce its traffic. It needs a secure context, for example localhost, and there is no STUN or TURN server.

## Privacy and exposure

The Output channel keeps 300 lines. Traces contain message types, cursors, permissions and sizes, but no credentials and no text. The server returns only the built workbench, and accepts WebSocket connections only at `/collaboration` and only from its own origin. This is a prototype for a trusted group, not a service for the internet: accounts, rotation of invitations, quotas per user and audit logs do not exist.

## Scope and scaling

Creating and editing text files, switching files, hosting a folder and downloading files are supported. Renaming and deleting files, sharing empty folders, binary files, terminals, debugging, saving hosted projects to disk, and offline editing are not.

The benchmark runs the relay, the host with the real authority, and the guests in three processes. The guests are protocol clients over real loopback WebSockets, not browsers. Up to ten writers insert different markers at the same time. Then every copy is compared with the authority, and any lost connection is a failure. The older diagnostic with everything in one process remains. Every level has a deadline of 45 seconds and 768 MiB of JavaScript heap per process.

Guests that arrive together share one roster message, and later changes of the roster are combined for up to 50 ms in sessions with more than 32 participants. Messages above 4 kB are compressed. The total size of all rosters still grows quadratically with the number of participants, and every edit is sent to everybody. All changes pass the window of the host and its connection, so the upload of the host is the next limit, not the relay. See [the capacity investigation](capacity-investigation.md).
