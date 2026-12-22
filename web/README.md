# web: Luma's PWA

The person-facing app: assistant-ui over Core's REST API and WebSocket.
Core serves the built files (`LUMA_WEB_DIR`, Task 15) under its CSP, so
nothing here may need an inline script or another origin.

```sh
pnpm --filter web test        # unit tests (node): api, service worker config, storage scan, the chat runtime
pnpm --filter web build       # dist/: the shell, sw.js, manifest.webmanifest, icons from public/icon.svg
pnpm --filter web typecheck   # strict tsc, as make lint runs it
```

## Pinned, then generated (S19)

1. `@assistant-ui/react` **0.15.29** and `@assistant-ui/react-markdown`
   **0.14.23** were pinned first. 0.14.23 shipped in the same release as
   0.15.29, a minute earlier, and its peer range (`^0.15.0`) admits it.
   `make check-versions` fails on any other `@assistant-ui/react` in the
   lockfile.
2. `pnpm dlx shadcn@4.24.1 init -t vite -b radix -p nova --no-monorepo --no-rtl`
   wrote `components.json`, `src/lib/utils.ts`, `src/components/ui/button.tsx`
   and the theme in `src/index.css`.
3. `pnpm dlx shadcn@4.24.1 add @assistant-ui/thread @assistant-ui/thread-list`
   (registry `https://r.assistant-ui.com`, read on 2026-12-22) wrote
   `src/components/assistant-ui/`, the rest of `src/components/ui/` and
   `src/hooks/`.

The registry asks for `@assistant-ui/react@^0.15.45`, so step 3 moved the
pins. They were restored to 0.15.29 and 0.14.23, `tw-shimmer` was pinned
exactly (the registry gave a range), and the `shadcn` package moved to
devDependencies (only its CSS is used, at build).

### Hand edits after generation

- `elements/thread.aui.tsx`: the composer's **Resume generating** button,
  the message error's **Refresh** and **Resume** buttons and the interrupted
  reply's **Resume** button are removed. Their primitives
  (`ComposerPrimitive.Resume`, `ActionBarPrimitive.RefreshRun`,
  `ActionBarPrimitive.Resume`, `ThreadPrimitive.Resume`) do not exist in
  0.15.29, and Luma has no resume: Core replays a turn's events, and a
  conductor restart asks the person to send again (C3
  `conductor_restarted`).
- `elements/thread.aui.tsx` (Task 23): the generic add-attachment button
  is gone from the `ComposerExtra` row, where Photo, Camera and File
  (`src/components/AttachButtons.tsx`) replace it. A `ComposerNotice`
  slot renders under the composer's attachments; Luma lists refused
  files there, because assistant-ui shows why only in a hover tooltip.
- `elements/thread.aui.tsx` (Task 24): a `Text` slot renders an assistant
  message's text parts (default `MarkdownText`); Luma passes its inert
  `Markdown`.
- `elements/markdown-text.tsx` (Task 24): `defaultComponents` is exported,
  so `src/components/Markdown.tsx` keeps its styling.
- `elements/follow-up-suggestions.aui.tsx`: `custom` is passed only when
  set (`exactOptionalPropertyTypes`).

Re-running the generator overwrites these: redo them, restore the pins,
then `pnpm install` and `make check-versions`.

## Rules the tests hold

- The service worker precaches the shell only, with no runtime caching,
  and never answers a navigation under `/auth/`, `/v1/` or `/internal/`
  with it (`test/sw-config.test.ts`). It is registered from the bundle,
  never by an inline script.
- `api()` is same-origin with the session cookie. It sends
  `Content-Type: application/json` only with a JSON body. Errors become
  `ApiError{status, code, copy}`: 401 is `unauthenticated`, a C3 code gets
  C3's copy, or Core's rendered message where that copy has placeholders
  (`test/api.test.ts`).
- The chat runtime (`src/runtime/`, Task 21) reads a conversation's tree
  once, then its active session's event stream from `last_event_ids`.
  `reduce` applies each event exactly as Core's session actor does, and
  ignores any event at or below its session's last id, so a reconnect's
  replay is harmless (`test/reducer.test.ts`). The socket resumes after the
  newest event it delivered, backing off 1 s to 30 s; 4401 goes to sign-in
  (`test/socket.test.ts`). A send's `client_id` is made once and reused by
  its retries (`test/send.test.ts`).
- The history list (Task 22) is assistant-ui's remote thread list over
  C1's roots. A new chat creates its session on the first message with
  the chosen tier (Fast or Smart; never deep) and Incognito, which resets
  after each new chat (`test/newChatParams.test.ts`). Edit and regenerate
  fork at the user message (P4); a branch switch moves the active session
  (`test/branches.test.ts`).
- Attachments (Task 23) upload to Core as they are added:
  - a file over 20 MB is refused before any request;
  - two upload at a time;
  - a removed file is deleted, or never sent;
  - a message sends its files' server ids in order (`test/attachments.test.ts`, `test/onnew.test.ts`).
- Tool parts render as Luma's cards (Task 24), in place rather than folded
  into a group:
  - a memory card's Keep and Discard act on the pending write of the same
    session, turn, op and text (`test/toolcard.test.tsx`);
  - a reply's markdown is inert: raw HTML is text, only http(s) and mailto
    links (in a new tab, `noopener noreferrer`), and images are links that are
    never fetched (`test/markdown.test.tsx`);
  - the profile saves at the version it read, and its counter counts UTF-8
    bytes (`test/profile.test.tsx`);
  - the footer and retention note are exact copy (S20).
- Tests that render React set `// @vitest-environment happy-dom` and use
  `test/dom.tsx`; the rest run in node.
- Only `luma.ui` (UI preferences, `src/app/prefs.ts`) goes into
  localStorage. A source scan fails on any other browser storage
  (`test/storage.test.ts`).
