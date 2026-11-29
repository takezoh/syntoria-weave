---
change: change-20261110-perspective-view-timeline
role: verification
---

<!-- lifecycle is owned by change.md -->

# Verification

Local evidence in the implementing sandbox (uncommitted working tree, dependencies installed with the lockfile unchanged; a fresh sandbox required reinstalling them):

- `pnpm lint`: exit 0.
- `pnpm typecheck`: exit 0.
- All suites except `tests/postgres`: 721 tests, 721 passed, 0 failed/cancelled/skipped/todo (domain, application, data, harness, ui, webhook, mcp, adapters).
- `pnpm build`: exit 0 (Node service, SPA, local MCP bundle and noninstallable plugin template verified).

## Review findings addressed in this round

- **A reused Timeline item opened its previous link.** `components/outline-list.ts` now replaces a changed Timeline item instead of diff-patching it, so the anchors inside its Notes always belong to the node that rendered the current `href`. Observation: an item whose Notes change from `https://example.test/docs` to `https://example.test/changed` sends the new URL to `ui/open-link` (one request, new URL).
- **The open occurrence was not marked.** The open selection and the formatted day are now inputs to the pure item projection and both participate in its signature, exactly as the Action row signature carries its selection and formatted deadline. Observation: after opening an item only that item has `.selected` and `aria-pressed="true"`, and closing clears it.
- **A host timezone change did not re-render the day.** The day text is in the signature. Observation: switching `Pacific/Kiritimati` → `Pacific/Pago_Pago` changes `Fri, Oct 2` to `Thu, Oct 1` while `time[datetime]` keeps the saved instant.
- **Unknown-result recovery in a Timeline was untested.** Observation: after a lost write the unknown panel appears, a read keeps it and the exact request with the unsaved reading edit, and Retry re-sends the identical arguments and clears the panel.
- **Synthetic names only.** The domain test and the change record no longer use the target perspective's name.
- **`mcp-api.md` wording.** The paragraph again says definitions store no grouping or display settings and now states that `where`/`order_by` are the definition while `view` sits beside it.

The Timeline DOM fixture now builds every write response through the window's JSON (`snapshot()`), so host payloads cross the realm boundary the way a real `postMessage` does; before that, perspectives in write responses were rejected by the widget's plain-record check and the write was reported as unverified. This is a fixture correction, not a product change.

## New and changed tests

- `tests/domain/perspective-view.test.mjs`: view optionality and rejection, `list` stored as no member, view-only and combined edits, omitted view preserved, invalid stored view rejected without mutation, receipts written before the column still replay/diff/undo, and view present in snapshot, `list_perspectives`, `query_perspective`, preview and delta responses.
- `tests/adapters/perspective-view-store.test.mjs`: timeline save, read-back, clearing to the default and Undo for the memory store and the SQLite D1 adapter; a forward-migration test proving `0019` only adds a nullable column, leaves saved rows and receipt bytes unchanged and reads pre-existing rows as the default list.
- `tests/postgres/perspective-view.test.mjs`: real-adapter save/read/clear/Undo of `view` including the physical `state.perspectives.view` value. **Not executed**: this sandbox cannot start the packaged PostgreSQL 17 cluster ("PostgreSQL exited before readiness", the documented socket restriction). `tests/postgres/transfer.test.mjs` was updated to transfer version 11 and asserts the column round-trips; also unexecuted here.
- `tests/application/perspective-sort.test.mjs`: `query_perspective` applies `created_at desc → title asc` in the written order, a reversed key pair changes the result, and a third key decides a remaining tie.
- `tests/ui/navigation.test.mjs`: the displayed perspective applies every `order_by` key in the saved order for the same composite data, exposes the timeline date field and adds the reading-view note to the summary only when chosen.
- `tests/ui/timeline.test.mjs`: date choice with the `created_at` fallback, item content (full parsed Notes, Tags, status labels), a signature that follows content, host day and open selection, and the outline exposing the date field only for a timeline perspective in the evaluated order.
- `tests/ui/dom.test.mjs`: a timeline perspective renders items in the saved order with `time[datetime]`, full rich Notes (headings, lists, links, code; raw HTML stays text) and Tags; an item opens the existing Inspector with only that item marked open and a status change through the ordinary write; a link press opens through `ui/open-link` and an active text selection is not the open gesture; refresh keeps unchanged item and Notes nodes, the text selection and the list scroll position, and a changed Notes link opens its new URL; switching views removes the timeline elements; a Timeline exposes no draggable row, no hold-to-move gesture and no swipe target; the host timezone updates the day; a lost result keeps its exact request across a read and retries unchanged; and the narrow layout renders the same items and returns from Detail to the list.

Existing tests were not weakened: expected values were extended only where a current-schema SQLite database now needs the new column (`sqliteFixture`, the forward-migration tests that build a modern schema by hand), where the transfer version and policy text grew, and where the DOM fixture now emits realm-correct write responses.

## Not verified here

- Real PostgreSQL execution (see above), including Neon and hosted behaviour. The requester runs `pnpm check` outside the sandbox and CI re-runs it.
- Browser rendering: no browser harness exists in this environment, so the light/dark and ≤850 px visual result, the absence of page-level horizontal scrolling with long URLs and code blocks, and computed focus/scroll geometry are not observed. DOM tests cover structure, retained nodes, scroll-owner values and the shipped CSS rules; actual rendering needs a real browser host observation.

## Blocked: AGENTS.md

`AGENTS.md` is bind-mounted read-only in this sandbox (`/proc/mounts` shows the ro bind; writes fail with `EROFS`), and two host-side write attempts (python and sed) failed in automatic approval review with "incomplete or invalid response", so the file is unchanged. The required replacement is:

- Old: `Saved perspectives are supported filter-only data definitions; dedicated perspective UI controls remain outside current scope.`
- New: `Saved perspectives are supported filter-or-query data definitions with an optional list or reading Timeline view; dedicated perspective editing controls remain outside current scope.`
