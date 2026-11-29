---
change: change-20261110-perspective-view-timeline
role: implementation
---

<!-- lifecycle is owned by change.md -->

# Implementation

## Domain and request contract

- `lib/data/types.ts` declares `PerspectiveView` and adds the optional `view:'timeline'` member to the perspective metadata, so the default list never needs a member.
- `lib/domain/core.ts` adds `perspectiveView`, which accepts `list` and `timeline` and rejects anything else, normalizes `list` to no member, applies it in `perspective_add` and `perspective_edit` (view-only edits included, omission preserves, `list` clears), keeps the saved view across a definition replacement, and makes `validateGraph` reject a stored value outside the contract.
- `lib/data/model/request.ts` validates `view` in `perspective_add` before any ID is generated and forwards it; `lib/domain/persisted-dto.ts` reads and writes the member, treating `NULL` as absent.

## Storage

- `db/postgres/migrations/0016_perspective_view.sql` adds a nullable `view` text column in the repository's constrained form for an optional enumerated column (`text COLLATE "C"` with a check admitting only NULL or `timeline`); `db/schema.ts`, `lib/adapters/postgres/action-store.ts`, `lib/adapters/postgres/migrations.ts` (exact schema check), `lib/adapters/postgres/transfer.ts` (version 11) and `lib/adapters/d1-action-store.ts` list it.
- `lib/data/model/storage.ts` carries the column in `SnapshotRows`, decodes `NULL` to an absent member and always writes an explicit `view` (the value or `NULL`) so both adapters agree.
- `drizzle/0019_perspective_view.sql`, the journal entry and its snapshot add the same optional column to the supplemental SQLite schema, which stores it as nullable text without repeating the PostgreSQL check.

## API surface

- `lib/mcp/tool-definitions.ts` exposes `view` on both `perspective_add` forms and on every `perspective_edit` form (a view-only edit is a complete request) and states the timeline reading, the view/edit/clear rules and the in-order application of `order_by` in the tool descriptions.
- `lib/domain/assistance.ts` states the same contract in the delivered policy text.

## UI

- `lib/ui/model/navigation.ts` reads the saved view, exposes `timelineDateField`, adds the date field to the presentation and mentions the reading view in the saved summary only when one is chosen; the outline exposes that date field instead of pre-rendering items.
- `lib/ui/model/timeline.ts` is the pure item projection: it decides the item date (null when that column is empty for the match), parses Notes through the caller's rich-text reader and composes the content signature. The adapter supplies the three decisions the model cannot own — the day text for the host timezone and locale, whether this occurrence is open, and the collaboration status the Action row derives — exactly as the Action row projection receives its formatted deadline, selection state and collaboration status, so the signature follows all three.
- `lib/ui/components/timeline-item.ts` renders the item from readonly data plus callbacks, including the collaboration status as the same named icon-only badge the Action row shows; `lib/ui/components/outline-list.ts` builds it through the existing signature-based reconciliation and replaces a changed Timeline item instead of diff-patching it, because a rich-text link's listener belongs to the node that created it and a patched node would keep opening its previous href while showing the new one. Unchanged items are still reused, so their nodes, text selection and reading position survive.
- `lib/ui/effects/dom.js` projects each match with the year-bearing day text, the open selection and the collaboration status, supplies the date formatter, host link opener and Inspector selection, and decides the open gesture: a link press never opens, a press on an item's body is ignored only while a non-empty selection lies inside that same item, and the open control always opens it. `lib/ui/effects/screen.ts` restores focus to a timeline item after a narrow detail visit.
- `lib/widget.ts` adds the Timeline layout using the existing colour tokens, a minimum-width body column and internal scrolling for code blocks.

## Documentation

`docs/technical/mcp-api.md`, `data-model.md`, `perspective-query.md`, `ui-architecture.md`, `deployment.md`, `ARCHITECTURE.md`, `PRODUCT.md`, `AGENTS.md` and the two skills describe the current contract, including the Timeline's year-bearing date, its no-date case for an empty date column and its collaboration status. The owner-approved saved-perspective sentence is in `AGENTS.md` as applied by commit `49ea579`.
