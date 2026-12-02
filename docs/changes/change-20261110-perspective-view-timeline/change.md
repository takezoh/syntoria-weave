---
id: change-20261110-perspective-view-timeline
kind: change
title: Saved perspective view and reading Timeline
status: draft
created: '2026-11-10'
profile: sdd@1
intent: Let a saved perspective choose the default Action List or a reading Timeline
  beside its filter or query, and keep multi-key sorting authoritative for both the
  API and the displayed order.
outcomes:
- A saved perspective accepts view list or timeline; list is the default and is stored
  and returned as no member, so existing rows, receipts and deltas stay valid.
- A timeline perspective renders the evaluated matches in the saved sort order with
  each match's date (no date when its date column is empty), Title, full Notes, Tags
  and the collaboration attention the Action row shows, opening the existing Inspector.
- Multi-key order_by is applied in the written order through both query_perspective
  and the shared UI projection.
scope:
- lib/data/types.ts
- lib/domain/**
- lib/data/model/**
- lib/adapters/**
- db/schema.ts
- db/postgres/migrations/0016_perspective_view.sql
- drizzle/**
- lib/mcp/tool-definitions.ts
- lib/ui/**
- lib/widget.ts
- tests/**
- skills/**
- docs/**
- ARCHITECTURE.md
- PRODUCT.md
- AGENTS.md
non_goals:
- A dedicated perspective editing UI, or hard-coding any particular perspective,
  deployment identifier or real content.
- Adding a structured publication-date field, changing the target reading perspective's data, or deploying.
- Changing the v2 query evaluator; its ordering semantics already satisfied the
  multi-key requirement.
change_classes: []
governance:
  gate: auto
  reasons: []
members:
- role: requirements
  path: changes/change-20261110-perspective-view-timeline/requirements.md
  required: true
- role: implementation
  path: changes/change-20261110-perspective-view-timeline/implementation.md
  required: true
- role: verification
  path: changes/change-20261110-perspective-view-timeline/verification.md
  required: true
promotion: []
unresolved_decisions: []
tags: []
owners: []
relations: []
source_paths:
- lib/domain/core.ts
- lib/domain/persisted-dto.ts
- lib/data/model/storage.ts
- lib/adapters/postgres/action-store.ts
- lib/adapters/postgres/transfer.ts
- lib/adapters/d1-action-store.ts
- lib/ui/model/navigation.ts
- lib/ui/model/timeline.ts
- lib/ui/model/outline.ts
- lib/ui/components/timeline-item.ts
- lib/ui/components/outline-list.ts
- lib/ui/effects/dom.js
- lib/widget.ts
summary: A perspective carries an optional timeline view stored as nullable text constrained
  to NULL or timeline in PostgreSQL and rendered as a reading Timeline; list remains
  the unstored default.
---

## Summary

A saved perspective now separates "which Actions match" from "how they are read". The definition (`filter` or `query`) keeps owning extraction and order; an optional top-level `view` member of the perspective record owns presentation. `view` is `list` (the current Action List) or `timeline` (a reading Timeline), and `list` is normalized to an absent member so a perspective saved without a view and one saved as `list` are indistinguishable in storage, snapshots, receipts and deltas.

## Decisions and rationale

- **View lives outside the definition.** `filter`/`query` stay the exact extraction contract that `query_perspective` evaluates; putting `view` beside them keeps the v2 evaluator and every caller's query meaning unchanged, and lets a view-only edit be an ordinary `perspective_edit` without rewriting a definition.
- **The default is stored as nothing.** Normalizing `list` to an absent member keeps Undo's canonical comparison, receipts written before the column existed and change deltas valid without migration of stored JSON, and makes a `NULL` column mean exactly the default.
- **Additive storage.** Migration `0016_perspective_view.sql` adds a nullable `view` text column whose check admits only NULL or `timeline`, and nothing else; existing rows keep `NULL`, no applied migration is edited and grants are unchanged because the table grant covers new columns. Logical transfer moves to version 11 to carry the column.
- **Timeline dates.** The item date is the leading `order_by` key when it is a date field (`due_at`, `defer_until`, `created_at`, `updated_at`), otherwise the Action's `created_at`. A match whose date column is empty for that key shows no date instead of presenting another field's date as that column's date, and the visible label names the year so items of different years are distinguishable. This reuses saved values and needs no structured publication-date field. The order itself is never re-sorted: the query's saved order is the reading order.
- **The reading view keeps the row's attention.** Each item carries the collaboration status the Action row already derives for that Action, so a stop request, an unknown outcome, a response waiting on the person or a pending proposal is as visible while reading as in the list, and a change to it re-renders the item.
- **Reuse rather than a second list.** `model/timeline.ts` is a pure projection, `components/timeline-item.ts` renders readonly item data with callbacks, and `components/outline-list.ts` builds timeline items through its existing per-occurrence node maps and signatures. Unchanged items therefore keep their DOM nodes, so a redraw or refresh preserves text selection and reading position; switching views replaces the previous view's elements through the same reconciliation. Notes reuse the existing rich-text model and component, and links use the existing host `ui/open-link` path.
- **No gestures in a Timeline.** The order belongs to the saved sort, so timeline items carry no drag handle and no swipe or hold arbitration; the item opens the existing Inspector through the same controller path, and lifecycle changes keep using the ordinary operation lane.

## Closure Notes
