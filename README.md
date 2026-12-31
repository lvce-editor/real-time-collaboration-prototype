# Real-time collaboration prototype

A runnable experiment for LVCE Editor: host a text project, share an invitation URL or UUID, approve read-only guests as writers, and edit together with colored participant cursors. Includes a collaboration output channel with persistent Off/Info/Debug/Trace verbosity, multi-client browser tests, and load benchmarks.

![The host edits a tic-tac-toe project in LVCE Editor. The labeled cursors of Alice and Bob and Bob’s selection are visible in the code, next to the shared HTML preview.](docs/demo.png)

## Run

Requires Node.js 26 and npm. Maintained executable source, tooling, protocol tests, browser tests, and benchmarks use TypeScript. Node.js 26 runs the TypeScript entry points directly with built-in type stripping, and esbuild bundles the browser modules. The JavaScript fixture remains sample project data, and the patch fragments remain JavaScript because they are injected into pinned upstream bundles.

```sh
npm ci
npm run build
npm run typecheck
npm start
```

Open http://127.0.0.1:3000 in separate browser profiles. The complete LVCE IDE loads. Select **Collaborate** in the status bar, or open the command palette (Ctrl/Cmd+Shift+P), keep the `>` command prefix, and choose **Collaboration: Session controls**. Use **Host project** for the demo or **Host folder** to import up to 100 text files / 500 kB. **Copy invitation** copies the shareable URL. Opening an invitation offers **Join**. Guests start read-only and [ask for write access](#who-can-edit). The real Explorer opens shared files. A file that the host or an approved writer creates there is shared with everyone. **Show Output** opens LVCE’s Collaboration output channel. Imported line endings are normalized to LF. Download individual edited files using **Download file**. The project of such a session stays with the host: their browser saves it and continues the session after a reload. Editing pauses for everyone while the host is away, and a server restart ends the session.

### Share an HTML preview

Choose **Host folder** and select [`examples/tic-tac-toe`](examples/tic-tac-toe), then invite someone. Open `index.html` and click **Toggle Preview** in the editor tab bar (or choose **Collaboration: Session controls → Open HTML preview**). The preview opens on the right for everyone in the session, including people who join later, and everyone can click in it: the host and an invited user play on the same board. Edits to the HTML, JavaScript and CSS files by the host or an approved writer update every preview while typing. A CSS edit keeps the running game; an HTML or JavaScript edit restarts the page.

The page's scripts run only in the host's browser. Other participants see a copy of its DOM and styles, and their clicks and keyboard input are sent to the host. Closing the preview on the host closes it for everyone. A guest can close their own copy and reopen it with **Toggle Preview**; a writer can also open a preview that the host has not opened yet. See [the design and its limits](docs/architecture.md#shared-html-preview).

For another machine on a trusted network, run `HOST=0.0.0.0 npm start` and open the host's network address. Use TLS at a reverse proxy for remote use. Invitation holders can read the entire selected project; participant credentials stay in tab session storage. The server has no access to files or terminals. It serves the built workbench and forwards messages without interpreting them.

## Who can edit

Guests can read, select and copy, but not edit, until the host allows it. The status bar shows your name and access, for example **user-2: Read-only**. Select it to open the session controls.

1. A guest who tries to edit sees why nothing happens, with a **Request write access** button. Press Tab to reach the button with the keyboard, and Escape to return to the editor.
2. The host sees who asks, and chooses **Allow** or **Decline**. A dismissed request stays available in the session controls.
3. The guest is told the answer and can type right away. To change access later, the host chooses **Participants** in the session controls and selects a person.

If the host of an invitation session is offline, writers cannot edit either, and a request is shown to the host when they return. In a development session a reloaded page is a new user, so nobody can grant access after the host leaves; restart the dev server.

## Try automatic development collaboration

```sh
npm ci
npm run dev
```

The session works on a folder on disk. By default that is `dev-project` in this repository, which Git ignores. Use another folder with `npm run dev -- --folder=/path/to/project`. A folder that is missing or has no text files receives two sample files; existing files are never replaced by them.

- Edits and files created in the workbench are written to the folder, and are still there after a restart of the server.
- Changes that other programs make in the folder appear in the workbench. They are merged with edits that were not saved yet.
- Deleting or renaming files in the Explorer does not change the folder. A file deleted on disk stays open in the running session and is written again only when somebody edits it.
- The limits are those of **Host folder**: 100 text files / 500 kB. Everybody who joins can read all of them. Binary files, symbolic links, `.git`, `node_modules` and names with characters other than ASCII letters, digits, spaces and `_ . -` are left out, and are never overwritten.

Open http://127.0.0.1:3000 in multiple tabs or browsers. This command builds the application and starts the Node.js server, and a second process that owns the folder and the shared session. Each page load gets a fresh `user-N` identity and a distinct color, including duplicated tabs. The first participant is the host; other users start read-only and can [ask the host for write access](#who-can-edit). Closing the host does not promote another user. Reloading creates a new user; restart the dev server to start a fresh session and host with the files from the folder. Temporary network reconnections within a page retain that page's identity and recover from a snapshot.

Browsers establish reliable ordered WebRTC data channels in a mesh. The relay carries SDP/ICE between them, and the folder process validates edits and signs committed edits/cursors before the originating browser passes them on to peers. Updates are also delivered over WebSocket for recovery and fallback; this is deliberately redundant prototype transport. Debug output shows peer connections and received WebRTC updates/cursors. Large payloads (over 60 kB), unavailable peers and browsers without WebRTC/secure-context crypto use WebSocket delivery. No STUN/TURN service is configured: this is intended for localhost or a reachable trusted LAN, not NAT traversal across the internet. Remote browsers need HTTPS for signature verification. The regular `npm start` invitation workflow remains available.

## How it works

Almost everything runs in an isolated LVCE extension, which is a web worker: Yjs, the protocol, permissions, presence, the status bar item and the Output channel. The extension of the host decides about every change. The server only forwards messages between the participants and cannot interpret them. The page contains a small bridge for what a worker cannot do, such as drawing cursors above the editor and opening WebRTC connections.

The extension follows the native editors through a document change listener. LVCE does not have one yet, so the build adds a small general `TextDocument` API to its copy of the editor worker. The remaining patches of that copy are [listed with their reasons](docs/architecture.md#patches-of-the-workbench). No installed package is modified.

| Package | Contents |
| --- | --- |
| `packages/collaboration` | the extension, the page bridge, and their tests |
| `packages/relay` | the message relay, which also runs alone |
| `packages/server` | static files, the relay on the same port, and the folder process of `npm run dev` |
| `packages/build` | builds the extension and the patched copy of the workbench |
| `packages/e2e`, `packages/benchmark` | browser tests and load benchmarks |

See [the design and its limits](docs/architecture.md), including what it means that the host, and not the server, enforces permissions.

## Verification

```sh
npm test
npx playwright install chromium
npm run test:e2e
npm run benchmark
```

The browser tests use the ports 3000 and 3001. Set `TEST_PORT=3100` to use 3100 and 3101 instead.

CI runs the unit tests on Linux, macOS, and Windows, plus isolated Chromium multi-client e2e tests with the built workbench and the real server. The build fails if a patch of the pinned workbench does not match. The benchmark uses real loopback WebSockets and Yjs documents, not full browser/editor instances. It attempts 10, 100, 1,000 and 10,000 participants with a 45-second deadline per level and 768 MiB JS heap per process. Capacity uses separate processes for the relay, the host and the guests with a 200-connection ramp; the original combined-process 20-connection ramp remains a diagnostic. Optional positional arguments select levels, e.g. `npm run benchmark -- 10 100`.

`npm run benchmark` writes its JSON results to `benchmark/results.json` in your working tree. That generated file is ignored by Git. To run selected workload sizes, use `npm run benchmark -- 10 100`.

To inspect CI measurements, open the **Protocol benchmarks** workflow run and download its **protocol-benchmarks** artifact. Successful runs on `main` also publish a report to [GitHub Pages](https://lvce-editor.github.io/real-time-collaboration-prototype/); pull request runs make the artifact available without publishing the report.

The benchmark uses real loopback WebSockets and Yjs documents rather than full browser/editor instances. CI requires all 10,000 protocol clients to connect and converge under the separate-process workload, with no unexpected disconnects. It also preserves the original 10/100 combined-process gates and publishes failed diagnostic levels. Full roster traffic remains quadratic; these measurements do not establish browser, WebRTC-mesh, WAN or production capacity. See [the capacity investigation](docs/capacity-investigation.md) for baseline evidence, resource limits and decoder caching.

## Published benchmark report

Successful runs on `main` publish the benchmark report and a browser recording to [GitHub Pages](https://lvce-editor.github.io/real-time-collaboration-prototype/). The report includes the commit and workflow run that produced its downloadable JSON. A failed or capacity-limited benchmark level remains visible with its observed outcome and reason. Pull request runs build and validate the static report without publishing it.
