# Item data model

The [Cloudflare Worker candidate](cloudflare-candidate.md) stores both Actions and Projects as Items in D1. A type conversion updates one Item and preserves its ID. The Web API, Remote MCP, and Bot use the same Item and revision.

## Identity and relationships

```mermaid
erDiagram
  ITEM_HEAD ||--o{ ITEM : owns
  ITEM_HEAD ||--o{ TAG : owns
  ITEM_HEAD ||--o{ PERSPECTIVE : owns
  ITEM_HEAD ||--o{ OPERATION_RECEIPT : owns
  ITEM o|--o{ ITEM : "contains via parent_id"
  ITEM o|--o{ ITEM : "groups via project_id"
  ITEM ||--o{ COMMENT : holds
  ITEM ||--o{ TAG_ASSIGNMENT : receives
  TAG ||--o{ TAG_ASSIGNMENT : labels
  TAG o|--o{ TAG : contains
  OPERATION_RECEIPT ||--|| OUTBOX_EVENT : records
```

The Item ID identifies a record in the owner’s store. `type` classifies the record as an `action` or a `project`. Both types have their own title, status, notes, metadata, description, dates, flag, and provenance. An Action has an Action rank and can retain a Project rank after conversion. A Project has both ranks. Each type uses its own rank for ordering.

`parent_id` establishes containment. `project_id` records explicit membership. Either reference can point to either Item type. Changing one reference leaves the other intact. An Item keeps both references when a target changes type. The union of both edges must be acyclic. Projects under the same parent have distinct titles.

An active or on-hold Action with no explicit membership qualifies for Inbox. Containment does not imply membership. Completing an Item completes its descendants through `parent_id`. A completed Item cannot have an unfinished immediate child. Defer affects the read projection of descendants and preserves their dates. A date-only Defer resolves to 09:00 in the supplied time zone. Dropping an Item preserves its identity, Comments, and relationships.

Comments belong to their Item as a flat chronological list of posts. The verified actor authors each comment; comments have no reply reference. A Tag has an optional parent Tag. A Tag assignment references an Item and a Tag. Assignments are direct. Type conversion preserves them.

A Perspective saves a query, an optional Item type and an optional `view` of list or timeline. `list` is the default and is stored as no member; only `timeline` is stored in the nullable `perspectives.view` column added by migration 0009, constrained to NULL or `timeline`. Existing rows keep NULL, their bodies and retained receipts/deltas stay unchanged, and they read as the default list without rewriting. Apply migration 0009 before uploading or serving a Worker version that reads the `view` column; once applied, the previous Worker still works and a rollback may retain the column. Evaluation reads the current Item graph, Tag assignments, and the supplied instant. A query can match explicit membership or Tags and include descendants of its reference; its `order_by` keys apply in written order. A timeline Perspective renders the same evaluated matches in that order with each item's date, Title, full Notes, Tags and row attention. Results keep stable Item IDs. A saved query can continue to reference an Item after the target changes type.

## Writes, Undo, and the change feed

Web and MCP writes use schema version 2, an operation ID, and the expected store revision. A preview reads the same planner at one revision without saving. A write can contain an ordered batch with one receipt. The service checks the current receipt before planning a change. A replay with the same canonical input returns the saved receipt. Different input with the same operation ID fails.

A commit advances the store revision and saves changed records, record version markers, the receipt, and the outbox event in one transaction. The receipt records the actor and before and after values, including an optional Perspective `view`; identical replay returns the recorded receipt, a changed request under the same operation ID is rejected, and Undo restores the prior view or clears it. Undo applies to changes committed in the Item store. It checks the relevant record versions and current references and writes a new receipt. Undo fails when it would discard a later edit or leave a Comment, Tag assignment, Perspective reference, or Item edge dangling. The change feed's advisory `undo_conflict` checks only the record-version condition (the latest `item_versions` revision matches the receipt); a mismatch between current state and the receipt's `after` value is detected when Undo is attempted.

`list_items` returns a store scope, revision, and change cursor. Subsequent snapshot pages use the same cursor. `get_changes` returns contiguous receipts through a fixed upper revision. A stale epoch or missing history requires a new snapshot. The Bot applies the Item deltas and advances its local cursor in one SQLite transaction. A Queue webhook or MCP live notification hints that a caller should reread the feed. The notification contains the committed revision. A live notification also includes the owner- and epoch-scoped cursor.

See the [Item MCP operations](item-mcp-api.md) for tool arguments and workflows.

## D1 tables

| Model | Storage and constraints |
| --- | --- |
| Store and credentials | The singleton `item_head` binds the immutable source owner ID to one revision and epoch. `item_credentials` records the issuer, subject, channel, actor, version, status, and write capability of each allowed credential. `migration_fences` blocks writes for an unreconciled epoch. |
| Item | `items` has a composite primary key on `(user_id, id)`. Same-owner foreign keys protect `parent_id` and `project_id`. Partial unique indexes protect Project titles under a parent or at the root. Indexed columns support owner reads and graph lookups. The body holds the full typed record. |
| Comment | `comments` uses `(user_id, item_id, id)` with a created-at, revision, ID timeline index and an owner-scoped foreign key to its Item. The body holds text and actor information. Migration 0008 renames the old `thread_posts` rows into flat comments, dropping reply references while keeping text, author, time, and ID. |
| Tags | `tags` holds definitions and their parent IDs. `tag_assignments` uses `(user_id, item_id, tag_id)` with owner-scoped foreign keys. |
| Perspective | `perspectives` stores the definition body (with its optional Item type) and its owner, ID, revision and nullable `view` column. Migration 0009 adds that column with a check admitting only NULL or `timeline`; the body keeps its existing shape and list stores NULL. The domain validates the referenced Items and Tags. |
| Receipt and event | `operation_receipts` stores the canonical request and deltas. `item_versions` records the most recent revision by entity key. `item_outbox` stores enqueuing state. `item_subscriptions`, `item_deliveries`, and `item_dead_letters` track delivery and redrive. |
| Import archive | `legacy_records` preserves retained v10 rows. `imported_operation_ids` reserves independent legacy operation IDs for deduplication. |

D1 retains source owner provenance in business, archive, and delivery keys. Foreign keys bind those records to the one owner and prevent importing unrelated rows. The pure transition code also checks compound cycles, lifecycle, and downstream references. The planner limits collection counts to 2,000 and a commit to 32 changed records or a 1,000,000-byte receipt. Large changes fail before commit.

## One-way import

Import maps an Action and a Project to the same Item shape. Both retain their source ID. An ID collision between the source tables blocks import. A mixed-owner export blocks import. The converter maps project name to title, preserves source ranks, placement, and Action fields, and records retained source rows separately. It translates a legacy Perspective filter to a query and compares membership with the source evaluator at a fixed instant. The View determines display order from its rules and explicit placement. Snapshot pages use Item IDs for stable traversal. Migration verifies the records and definitions independently of storage and retrieval order.

The Item migration reserves independent legacy operation IDs to prevent reapplication. Runtime receipt lookup identifies these IDs with status `imported`. The migration discards old operation payloads, results, and inverse deltas. The staging assessment reports counts of excluded Collaboration records, mixed operation receipts, and notification rows. [Offline transfer](cloudflare-candidate.md#synthetic-migration-and-recovery)

## Effect boundaries

`lib/domain/item.ts` plans transitions and evaluates views from values. It receives the actor, revision, and time explicitly. `lib/application/item-service.ts` coordinates the `ItemStore` port. It uses the port to distinguish replay, conflict, and a lost commit response. The in-memory Fake and D1 adapter run the same use-case contract tests. The D1 adapter owns SQL, credential checks, and atomic batches.

The Worker entry verifies identity and chooses the adapter. The Web client sends Item requests and retains unresolved requests in its session storage. The MCP dispatcher publishes the Item tools and the Item App. The app shares the Web view and reaches the same Item tools through its host. The Bot uses MCP for reads and a separate SQLite checkpoint for its own progress. Queue and webhook effects run outside the Item transition.
