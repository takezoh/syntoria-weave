# Item MCP operations

The Item Worker serves these tools on `/mcp`. Call `tools/list` to discover the input and structured-output schemas. Web, the MCP App and remote callers share the same Item store and transitions. The signed credential selects the owner and write capability. On a tool failure, `isError` is true and structured content contains `error.code` and `error.message`.

## Read the current state

| Intent | Operation | Result and use |
| --- | --- | --- |
| Browse Items, including completed and withdrawn records | `list_items` | Returns a page, a revision, a change cursor, the store scope, write availability and `next_id`. Set `inbox: true` for project-unassigned active or on-hold Actions. For continuation, keep the original filter and `change_cursor` as `snapshot_cursor` and pass `next_id` as `after_id`. A concurrent write invalidates the snapshot. |
| Check Tag definitions and their direct assignments | `list_item_tags` | Returns `tags`, `assignments` and their shared revision. Match `assignments[].item_id` and `tag_id` against Item and Tag IDs. |
| Inspect and evaluate a saved View | `list_item_perspectives`, then `query_item_perspective {id}` | View definitions contain the stored condition and order; a saved View carries `view:'timeline'` only when the reading Timeline is selected, and omits it for the default list. Evaluation returns matching Items with derived `is_deferred`, the revision and `evaluated_at`; a saved query also returns its saved `perspective`, including its optional `view`. |
| Filter or order a temporary view | `query_item_perspective {query, type?, at?}` | Evaluates the same query language without saving a definition. Set `type` to `action` or `project` to narrow the result. Use an explicit `at` when comparing two views at the same instant. `order_by` keys apply in the written order, so a later key decides ties left by earlier keys. |
| Read an Item's comments | `list_item_comments {item_id}` | Returns flat `comments` with verified authors in creation order. Follow `next_id` using `after_id` for the next page. |
| Resume an incremental reader | `get_changes {cursor}` | Reads whole committed operations through a fixed upper revision and reports `oldest_revision`, the earliest retained receipt for this store (null when none); start a retained history read at `oldest_revision - 1`. Continue with `next_cursor` and start again with a fresh Item snapshot on `cursor_reset_required`. |
| Open the Item MCP App | `open_items` | Returns the first Item page and advertises the App resource. |

A temporary or saved query accepts recursive `and`, `or` and `not`. Predicates use `field`, `op` and `value` or `values`. Status and classification support equality and inclusion comparisons, including their negations. `flagged` and `is_deferred` support equality and inequality. Classification conditions include descendants by default. Pass `include_descendants: false` for exact matching. A null `project_id` or `tag_id` matches unassigned or untagged Items. Optional `order_by` applies a global sort to matching rows, applying its keys in the written order so a later key separates rows an earlier key left tied. The standard View uses placement to determine display order independently of the ID order of `list_items`. A saved `view:'timeline'` renders the same evaluated matches in that exact saved order as a reading Timeline: each item shows its date, Title, full Notes, Tags and the same row attention, opens through the existing Inspector, and never re-sorts by date. The item date is the leading `order_by` field when it is `due_at`, `defer_until`, `created_at` or `updated_at`, otherwise `created_at`; an empty date column shows no date rather than another column's date.

## Preview, apply and recover an edit

Send `schemaVersion: 2`, the read revision as `expected_revision` and either one `change` or an ordered `changes` array to `preview_item_change`. The preview checks write capability, revision, references and write limits. It returns the base `revision`, `evaluated_at` and before/after deltas. It reserves no IDs, writes no records and triggers no delivery. The operation's final commit time is chosen at apply.

Apply the same proposed input and revision with a new `operation_id` using `apply_item_change`. On success, read the affected Items, Views, Tags or Comments again if you need current state. On `revision_conflict`, read the new revision and review the proposal again. For a lost response, use `get_item_operation {operation_id}` and retain the exact arguments for replay. `committed` includes the receipt, `imported` identifies a reserved pre-migration ID, and `unknown` leaves the result unconfirmed. Use `undo_item_change` with a new operation ID, the current expected revision and `undo_of` set to the committed Item operation. Undo can reverse a batch and refuses conflicting later edits or dangling references.

| Intent | Change input |
| --- | --- |
| Create or edit an Action or Project | `put_item` with explicit `id`; set `title` on creation and send only the fields to edit on update. Preserve original input in `notes`. |
| Move an Item or change membership | `put_item {id, parent_id}` for containment or `put_item {id, project_id}` for explicit membership. Null clears the chosen link. To keep a particular placement, set the appropriate rank. |
| Convert an Action to a Project or back | `put_item {id, type}` preserves the ID, references, tags, notes and Comments. |
| Complete, reopen, withdraw, flag or set dates | `put_item {id, status?, flagged?, due_at?, defer_until?}`. Completion includes containment descendants in the same operation. For a calendar-day Defer, supply `defer_date` and `timezone` together for 09:00 local time. |
| Create, edit, assign or remove a Tag | `put_tag`, `set_item_tag {item_id, tag_id, assigned}` or `remove_tag {id}`. Removal requires clearing references from child Tags, assignments and saved Views first. |
| Save, edit or remove a View | `put_perspective {id, name?, description?, type?, query?, view?}` or `remove_perspective {id}`. Supply a name on creation. `view` is `list` (the default, stored as no member) or `timeline`; omitting `view` on edit preserves it, `list` clears it, and a view-only edit is complete. Only an edit that supplies `query` replaces the definition with a version 2 query and upgrades a v1 definition; metadata-only and view-only edits keep the current definition version and filter/query. `list_item_perspectives`, the saved query response's `perspective`, preview and receipt/change-feed deltas report the stored `view`. |
| Post a comment | `post_comment {id, item_id, text}`. A comment belongs to one Item; there is no reply target. |

Use one ordered batch to create related Items, apply classification, or save other related edits at one revision. Put referenced records first and combine edits to the same record into one instruction. Cascaded rows also count toward the limit. A batch accepts up to 32 instructions and up to 32 changed rows, a 1,000,000-byte serialized receipt and at most 1,900,000 bytes for the receipt and canonical request together. An invalid step rejects the whole batch. Item withdrawal records `dropped` and retains the record and its relationships.

[Item data model](item-data-model.md) · [Worker candidate](cloudflare-candidate.md)
