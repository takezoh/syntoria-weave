---
change: change-20261110-perspective-view-timeline
role: verification
---

<!-- lifecycle is owned by change.md -->

# Verification

Local evidence in the implementing sandbox (uncommitted working tree; dependencies installed with the lockfile unchanged, scripts skipped because `node` is not on the sandbox `PATH` and the platform packages ship prebuilt binaries):

- `scripts/generate-widget-client.mjs`: exit 0.
- `node node_modules/eslint/bin/eslint.js . --max-warnings=0`: exit 0.
- `node node_modules/typescript/bin/tsc --noEmit`: exit 0.
- `node scripts/testing/run-tests.mjs adapters application data domain harness mcp ui webhook`: 731 tests, 730 passed, 1 failed, 0 cancelled/skipped/todo. The one failure is `tests/mcp/cloud-plugin.test.mjs`, which spawns the `pnpm` executable (absent here, so `spawnSync` reports `status: null`); it touches none of the changed paths and is an environment gap, not a defect of this change. Per suite: `ui` 341 tests, `application` 40, `adapters` 151.
- Not executed: the `postgres` suite (the packaged PostgreSQL 17 cluster cannot start in this sandbox: "PostgreSQL exited before readiness", the documented socket restriction) and `pnpm build`. The requester runs `pnpm check` including real PostgreSQL and `pnpm build` outside the sandbox, and CI re-runs them.

## Review findings addressed in this round

- **The two PostgreSQL transfer assertions expected version 10.** `lib/adapters/postgres/transfer.ts` exports and imports version 11, so `tests/postgres/user-identity-migration.test.mjs` and `tests/postgres/collaboration-metadata.test.mjs` now expect 11 and keep every other assertion. `tests/postgres/transfer.test.mjs` still rejects versions 4–10, so the older current version is not accepted anywhere.
- **No DOM test pinned the saved sort order against the displayed date order.** `tests/ui/dom.test.mjs` renders a title-ordered Timeline whose items carry creation times in a non-monotonic date sequence: the rendered order is the title order, so re-sorting the Timeline by date fails it.
- **`query_perspective`'s multi-key test used random IDs.** `tests/application/perspective-sort.test.mjs` now injects every generated identity. Delta holds a lower Action ID than Alpha although Alpha sorts first by title, and Twin holds a higher ID than First twin although its higher saved order sorts it first; an implementation that ignores the second or third key falls back to the ID tie-breaker and returns a different order on every run.
- **The view-store tests claimed replay and user scope without checking them.** `tests/adapters/perspective-view-store.test.mjs` is now three tests per adapter whose names state only what they check: storing/reading/clearing/Undo, identical replay plus `idempotency_conflict` for the same operation ID with a different view, and a stale-revision `conflict` plus another user neither reading nor editing the perspective. `tests/postgres/perspective-view.test.mjs` observes the same four guarantees against the real adapter, and its name states the other saved perspective's invariance, which it asserts after every operation.
- **The Timeline open button was blocked by any document-wide text selection.** `lib/ui/effects/dom.js` no longer treats a selection as the gesture unless a non-empty selection lies inside the pressed item, and the open control is exempt. Observation: with text selected in one item, pressing another item's open control opens it, and pressing its own open control opens it while a press on the body of the item that holds the selection does not.
- **A Timeline dated an item by `created_at` when its date column was empty.** `model/timeline.ts` now returns no date for an empty date column, `components/timeline-item.ts` omits the date element, and the adapter's Timeline label names the year. Observation: a match whose `due_at` is empty renders no `<time>` and never shows its creation instant, items in 2025 and 2026 show distinguishable labels, and the Action List's deadline formatting (`Deadline Mar 8, 2026, 1:00 AM`) is unchanged.
- **A Timeline item did not show the collaboration attention the Action row shows.** The item projection takes the status `model/collaboration.ts` derives for that Action, renders it as the same named icon-only badge, and includes it in the signature. Observation: for one proposal the row badge and the Timeline badge carry the same label, and changing the record to an accepted run with a stop request, then to an unknown outcome, updates the Timeline badge to `alert` with its label.
- **Documentation did not match the code.** `docs/technical/data-model.md` states the current transfer version 11; the `docs/technical/mcp-api.md` `perspective_add` row no longer contains an unescaped pipe; the change scope lists `PRODUCT.md` and `AGENTS.md`; `implementation.md` and this file no longer describe `AGENTS.md` as unchanged or blocked; `perspective-query.md`, `ui-architecture.md` and `skills/action-tools/references/operations.md` describe the date behaviour as implemented.
- **The perspective-migration test lost its receipt-crossing-`0017` observation.** See below.

## The perspective-migration test

`tests/adapters/perspective-migration.test.mjs` used to write a legacy `perspective_edit` receipt before `0017` rebuilt the `perspectives` table. The current store reads the `view` column that `0019` adds, so a receipt can no longer be committed on the pre-`0017` schema. The test therefore performs the legacy edit on the migrated schema and then applies the same `0017` rebuild and the `0019` column addition again: the saved perspective rows and the retained receipt are asserted unchanged across the rebuild, and the receipt is replayed with its original operation ID afterwards, so the observation that a receipt crossing the table rebuild still replays identically is restored rather than dropped. The rebuild it applies is the repository's migration file itself, so the reconstructed state is the state `0017` produces.

## Earlier rounds' findings (still addressed)

- **A reused Timeline item opened its previous link.** `components/outline-list.ts` replaces a changed Timeline item instead of diff-patching it, so the anchors inside its Notes always belong to the node that rendered the current `href`. Observation: an item whose Notes change from `https://example.test/docs` to `https://example.test/changed` sends the new URL to `ui/open-link` (one request, new URL).
- **The open occurrence was not marked.** The open selection and the formatted day are inputs to the pure item projection and both participate in its signature, exactly as the Action row signature carries its selection and formatted deadline. Observation: after opening an item only that item has `.selected` and `aria-pressed="true"`, and closing clears it.
- **A host timezone change did not re-render the day.** The day text is in the signature. Observation: switching `Pacific/Kiritimati` → `Pacific/Pago_Pago` changes the day from `Fri, Oct 2, 2026` to `Thu, Oct 1, 2026` while `time[datetime]` keeps the saved instant.
- **Unknown-result recovery in a Timeline was untested.** Observation: after a lost write the unknown panel appears, a read keeps it and the exact request with the unsaved reading edit, and Retry re-sends the identical arguments and clears the panel.
- **Synthetic names only.** The domain test and the change record no longer use the target perspective's name.
- **`mcp-api.md` wording.** The paragraph again says definitions store no grouping or display settings and now states that `where`/`order_by` are the definition while `view` sits beside it.

The Timeline DOM fixture builds every write response through the window's JSON (`snapshot()`), so host payloads cross the realm boundary the way a real `postMessage` does; before that, perspectives in write responses were rejected by the widget's plain-record check and the write was reported as unverified. This is a fixture correction, not a product change.

## New and changed tests

- `tests/domain/perspective-view.test.mjs`: view optionality and rejection, `list` stored as no member, view-only and combined edits, omitted view preserved, invalid stored view rejected without mutation, receipts written before the column still replay/diff/undo, and view present in snapshot, `list_perspectives`, `query_perspective`, preview and delta responses.
- `tests/adapters/perspective-view-store.test.mjs`: the six view-guarantee tests described above, and a forward-migration test proving `0019` only adds a nullable column, leaves saved rows and receipt bytes unchanged and reads pre-existing rows as the default list.
- `tests/adapters/perspective-migration.test.mjs`: the migrated rows and a retained legacy receipt cross a `0017` rebuild and the receipt still replays.
- `tests/postgres/perspective-view.test.mjs`: real-adapter save/read/replay/idempotency-conflict/clear/Undo including the physical `state.perspectives.view` value, a rejected stale revision, another user neither reading nor editing, and the other saved perspective's name, view, definition version and revision unchanged after every operation. **Not executed** here.
- `tests/postgres/user-identity-migration.test.mjs`, `tests/postgres/collaboration-metadata.test.mjs`: the transfer version assertions name 11. **Not executed** here.
- `tests/application/perspective-sort.test.mjs`: `query_perspective` applies `created_at desc → title asc` in the written order with injected IDs, a reversed key pair changes the result, a third key decides the tie the first two leave, and two keys leave that tie to the stable ID.
- `tests/ui/navigation.test.mjs`: the displayed perspective applies every `order_by` key in the saved order for the same composite data, exposes the timeline date field and adds the reading-view note to the summary only when chosen.
- `tests/ui/timeline.test.mjs`: date choice with the empty-column case carrying no date, item content (full parsed Notes, Tags, status labels), the same collaboration status the Action row derives, a signature that follows content, host day, open selection and collaboration, and the outline exposing the date field only for a timeline perspective in the evaluated order.
- `tests/ui/dom.test.mjs`: a timeline perspective renders items in the saved order with `time[datetime]`, full rich Notes (headings, lists, links, code; raw HTML stays text) and Tags; a title-ordered Timeline renders the title order although its displayed dates are not in date order; a Timeline whose `due_at` is empty for a match shows no date while items of different years are distinguishable; the open control opens with or without a foreign text selection; the collaboration badge matches the Action row's and follows its changes; an item opens the existing Inspector with only that item marked open and a status change through the ordinary write; a link press opens through `ui/open-link` and an active text selection in the item's body is not the open gesture; refresh keeps unchanged item and Notes nodes, the text selection and the list scroll position, and a changed Notes link opens its new URL; switching views removes the timeline elements; a Timeline exposes no draggable row, no hold-to-move gesture and no swipe target; the host timezone updates the day; a lost result keeps its exact request across a read and retries unchanged; and the narrow layout renders the same items and returns from Detail to the list.

Existing tests were not weakened: expected values were extended only where a current-schema SQLite database now needs the new column (`sqliteFixture`, the forward-migration tests that build a modern schema by hand), where the transfer version, the transfer-policy text and the Timeline day label grew, and where the DOM fixture emits realm-correct write responses.

## Not verified here

- Real PostgreSQL execution (see above), including the four view guarantees in `tests/postgres/perspective-view.test.mjs`, Neon and hosted behaviour. The requester runs `pnpm check` outside the sandbox and CI re-runs it.
- Browser rendering: no browser harness exists in this environment, so the light/dark and ≤850 px visual result, the absence of page-level horizontal scrolling with long URLs and code blocks, and computed focus/scroll geometry are not observed. DOM tests cover structure, retained nodes, scroll-owner values and the shipped CSS rules; actual rendering needs a real browser host observation. The new collaboration badge is styled by the existing `.badge` rules; its rendered appearance is part of that gap.

## AGENTS.md

The owner-approved saved-perspective sentence was applied in commit `49ea579`, so `AGENTS.md` is not a blocked or outstanding change:

- Current: `Saved perspectives are supported filter-or-query data definitions with an optional list or reading Timeline view; dedicated perspective editing controls remain outside current scope.`
