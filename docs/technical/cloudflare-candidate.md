# Cloudflare Worker candidate

The candidate runs the Item Web application, HTTP API and Remote MCP on a Worker with D1 as its only business database. It builds and runs locally without Cloud Run, Neon or Gate. Hosted staging acceptance is still open.

## Local build and verification

Install from the locked dependencies with Node 24 and the pinned pnpm version.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm build:worker
pnpm test:worker:built
```

The Worker target emits its ESM entry and Static Assets under `dist/worker/`. The build uses the Worker resolution conditions and browser platform. The test runs the artifact in local workerd with two Worker definitions sharing a D1 emulator database. It exercises the exact build, signed synthetic assertions, private assets, a concurrent revision race, replay, a rejected mismatched owner binding, authorized Bot reads and an atomic rollback. The combined suite also runs a real local PostgreSQL 17 export through the conversion CLI, SQLite readback and recovery. [Worker artifact runner](../../scripts/testing/verify-worker-built.mjs) · [Transfer test](../../tests/workers/transfer.test.mjs)

The example version configuration disables workers.dev and preview URLs and sends Web assets through the Worker. `pnpm render:worker-config private-input.json` creates `.local/cloudflare/wrangler-web.jsonc` and `.local/cloudflare/wrangler-bot.jsonc` with file mode 0600. The configs use the same D1 and preserve the two existing Worker names and public origins. Only the Web version has assets. They specify no routes or Queue triggers. The cutover uses version upload and version deploy on the existing Workers. [Configuration example](../../infra/cloudflare/wrangler.example.jsonc) · [Input shape](../../infra/cloudflare/runtime-input.example.json) · [Cutover procedure](cloudflare-cutover.md)

## One owner and authorized Bot credentials

The Worker binds one configured owner to one D1 database. Set the private renderer's `ownerId` to the database's immutable `item_head.user_id` and `ownerEmail` to the owner's signed Access email. For a v10 import, use the preserved source owner ID. The Worker rejects a missing or mismatched database binding. The [ownership decision](cloudflare-owner.md) records the source evidence and the retained constraints.

The Web origin checks a signed owner assertion against the browser audience. Every human assertion, including MCP, must carry the configured email and have a current `item_credentials` row for its issuer, subject, and channel. Browser writes also need the exact origin and a session CSRF token. MCP uses a separate audience. Managed OAuth clients send an opaque Bearer token to Access, and the Worker verifies the signed `Cf-Access-Jwt-Assertion` forwarded by Access. The Worker can verify this assertion when the request reaches it without the original Bearer header. A client using a signed Access JWT as its Bearer token can present it directly.

An authorized Bot uses a distinct MCP service credential. The signed service application assertion has an empty `sub` and identifies the service by its signed `common_name`. Add that credential as `access-service:<common_name>`, kind `bot`, under the configured issuer and `mcp` channel. The credential has no data-owner selector. Grant write capability only where required. Revoke one credential by disabling its row and incrementing its version. The D1 adapter rechecks the exact credential, permissions, and expiry on data reads and inside the write batch. For provisioned service authentication, set `WEAVE_ACCESS_SERVICE_CLIENT_ID` and `WEAVE_ACCESS_SERVICE_CLIENT_SECRET`. The local reader also accepts a signed JWT as `WEAVE_ACCESS_TOKEN`. [Worker entry](../../lib/server/worker/entry.ts) · [D1 store](../../lib/adapters/d1/item-store.ts)

`list_items` returns a revision, store scope and change cursor. Pages use Item IDs and continue with the same filter and cursor. The standard View applies containment and type-specific ranks to all loaded Items whenever a page arrives. Saved Views apply their query's display ordering with `order_by` keys in written order; a saved `view:'timeline'` renders those matches as a reading Timeline with each item's date, Title, full Notes, Tags and row attention. `get_changes` holds the revision fence across pages and requests a new snapshot after an epoch change or an expired cursor; it reports the retained start as `oldest_revision` and includes it on `cursor_reset_required`. Deploy `weave-access-router` and `weave-web` together with the matching client assets; the current client requires that field on history responses and reset errors and reports an error rather than an empty history when it is missing. A write uses schema version 2, the exact operation ID and the expected revision. `get_item_operation` resolves an uncertain result. Browser recovery stores the exact pending request for the original Item store in the current tab. The CLI `pnpm bot:worker:sync` uses an explicit HTTPS MCP endpoint and a private SQLite checkpoint. The Bot takes a read-only snapshot, applies subsequent feed pages atomically and rereads a snapshot when its cursor expires. [Item MCP operations](item-mcp-api.md) [Item service](../../lib/application/item-service.ts) · [Bot](../../scripts/item-bot.mjs)

Saved Perspectives keep their definition body unchanged beside an optional nullable `view` column; migration 0009 adds only that constrained column, so existing rows, receipts and deltas stay valid and all equal the default list. An Item has a stable ID and independent parent and membership references. Comments are flat chronological posts on an Item. Project/Action conversion retains tags, comments and placement. A stale write or an Undo that would invalidate a later Comment, graph or tag change fails before it takes effect. The candidate caps each graph collection at 2,000 rows and 4,000,000 serialized bytes, and each write at 32 changed rows and a 1,000,000-byte serialized receipt. A receipt and canonical request together must fit within 1,900,000 bytes. Tag assignments have a row-count bound. The adapter suppresses bodies for over-budget graph reads in the SQL query. The service rejects growth before committing. Listing pages use keyset reads. Graph mutation and perspective evaluation still read a bounded Item graph. The feed applies a 30-day window with a floor of 100 and cap of 5,000 retained feed entries. Physical pruning of receipts and completed delivery records remains open. [Item model](../../lib/domain/item.ts) · [D1 schema](../../db/d1/migrations/0009_perspective_view.sql)

### D1 migration order and rollback

This source version requires D1 migration 0009 (`db/d1/migrations/0009_perspective_view.sql`). Apply it with `pnpm exec wrangler d1 migrations apply "$D1_NAME" --remote --config "$WEB_CONFIG"` before uploading or serving the new Worker versions; the new Worker reads and writes the `perspectives.view` column and fails without it. After 0009 is applied, the previous Worker version still works, so rolling back to the previous Worker version is allowed and may leave the `view` column in place; no down migration is required. While an old and new Worker share the D1 during a rollback, an old-Worker perspective edit does not update the `view` column and its receipt omits `view`, so Undo of that operation after returning to the new Worker can return `undo_conflict`; the conflict is safe and preserves data.

Normal Bot snapshot and feed synchronization use MCP and D1 without a Queue. Optional webhook delivery uses the existing outbox, which records the change in the commit batch. A subsequent authenticated request can retry a failed enqueue. The consumer checks the subscription generation and enabled state and sends a signed revision hint to an operator-configured HTTPS receiver. Parallel recovery can enqueue the same outbox row twice, and a retry or overlapping consumer can deliver the same hint twice. A receiver deduplicates by the stable webhook ID. The Worker can record dead letters from a separately attached DLQ consumer. A supported dead letter is acknowledged only after its attempt is stored in D1. An operator requests a specific epoch, revision and attempt using the private redrive transaction. Publish retries retain that attempt and the same webhook ID. Hosted attachment, malformed-message handling, delivery metrics and backlog alarms require an operational decision. With request-driven recovery, enqueue latency after a Worker interruption depends on the next authenticated request. [Queue consumer](../../lib/server/worker/events.ts)

## Item app and live change hints

Call `open_items` from an MCP Apps host. The tool reads the same first page as `list_items`. Its `_meta.ui.resourceUri` links to `ui://action-tools/items` with media type `text/html;profile=mcp-app`. The tool metadata also declares ChatGPT global and thread entrypoints. The resource bundles the shared Item form, lists, and Comments view. It calls Item tools through the host bridge and has no direct network access. The Web installation uses the same view with its HTTP and CSRF adapter.

The app binds subsequent calls to the `store_scope` returned by its first read. The service rejects a request scoped to a different Item store. The view preserves proposals and keeps the exact operation ID and arguments after an unknown result. If a host sandbox denies session storage, the pending operation lasts for the lifetime of that frame. Keep the frame open until you resolve the operation.

For a live hint, use MCP 2026-07-28 `subscriptions/listen` with `notifications.resourceSubscriptions: ["item-state://current"]` and accept `text/event-stream`. The POST response acknowledges the accepted resource and sends an initial `notifications/resources/updated` hint. Later messages carry the latest committed revision and its owner-and-epoch-bound change cursor. Hints can coalesce. Reread `item-state://current` for the first page, or continue with the existing `get_changes` cursor if you need each receipt. Reconnect with a new listen request after a disconnect.

A stream checks credential status and expiry on each D1 read. It closes after 25 seconds, on credential revocation, or when its epoch changes. The Worker holds the filter in the request and stores no subscription rows. The candidate provides its Item App through the established MCP initialize and tool-call flow. Live notifications use the 2026-07-28 POST contract. [MCP subscriptions](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions)

## Synthetic migration and recovery

Use private paths and a synthetic version-10 export plus its matching manifest. Supply an explicit timestamp for perspective comparison.

```sh
pnpm db:worker:transfer convert synthetic-export.json candidate.sqlite 2026-12-16T09:00:00Z
pnpm db:worker:transfer backup candidate.sqlite backup.json
pnpm db:worker:transfer restore backup.json restored.sqlite current-credentials.json
pnpm db:worker:transfer backup restored.sqlite restored-backup.json
pnpm db:worker:transfer sql restored-backup.json restored.sql
```

The converter checks the source digest, table counts, retained revision continuity and source watermark. It rejects missing or mixed source owners and Action/Project ID collisions. It preserves Item fields, placement, relationships and saved View definitions, and compares fixed-time membership of v1/v2 Views with the legacy evaluator. Target manifests use counts and canonical table digests so physical row order has no effect on readback or reconciliation. [Item data model](item-data-model.md)

The converter reads persisted Items, including completed Actions, and validates the full source operation watermark before keeping independent operation IDs for deduplication. Source operation bodies and inverse deltas are excluded. Collaboration heads, history and mixed receipts are also excluded, including their operation IDs. Cutover still checks the old delivery ledger and assigned-work subscriptions for in-flight work, and assessment reports the intentional Collaboration and notification exclusions. Only operations committed in the Item store can be undone. [Transfer CLI](../../scripts/cloudflare-transfer.mjs)

The SQL output targets an empty database with all migrations applied. The renderer rejects statements above 100,000 bytes. The offline `applyD1Backup` helper imports bound parameters, rejects a populated target and verifies foreign keys and full readback. A transfer that exceeds the batch budget requires an unreleased fence for its current epoch. It stages the owner and fence first, inserts in bounded batches and verifies all stored rows before installing application credentials. Use an authorized handle to an isolated target. A failed or unconfirmed staged transfer can leave partial rows under the unreleased fence. Discard that isolated target and start on a fresh database. [Transfer CLI](../../scripts/cloudflare-transfer.mjs)

Use logical backup version 5 for staging and recovery. Regenerate a version 4 staging image from an authorized source export when available. For an existing D1 database, migration 0006 removes the old Undo plans and source operation bodies, keeping independent legacy IDs and the Item store's own receipts. Generate a new logical backup from the upgraded database.

Restore takes a private current credential ledger separately from the backup. The ledger contains `owner_id` and a `credentials` array with the current `item_credentials` rows. Restore requires the same owner ID, refuses stale credential versions, disables credentials present only in the backup, rotates the epoch and disables restored subscriptions. The caller must use a fresh output path. A restore brings back the recorded watermark and cannot include writes after the backup's consistent read. Before a hosted recovery publishes traffic, reconcile operation IDs and deliveries after that watermark and require consumers to refresh from the new epoch. The local recovery runner captures D1 in a consistent batch, publishes a checksum-bound R2 object and a completion marker, and restores into a second D1 with the independent current credential ledger. Hosted Time Travel, large R2 logical backup and restore, and the cutover exercise remain open. [Transfer CLI](../../scripts/cloudflare-transfer.mjs)

## Cutover reconciliation

Use the [operator cutover commands](cloudflare-cutover.md) for scoped capture, staged D1 import, live assessment and checked fence changes. Migration 0007 adds an operational fence generation to reject an approval issued before re-fencing. A fresh v5 backup or restore keeps business data and the recorded fence state. A restoration rotates the epoch and starts a new generation.

Capture the legacy export and its four operational ledger tables in the same read-only PostgreSQL snapshot. The capture records the schema census, keyed rows and seals. It excludes session and login-attempt contents, callback destinations, secret fields and delivery payloads. The loopback-only capture command is `pnpm db:worker:capture:local SOURCE.json`. A fresh hosted capture requires an authorized snapshot reader. Use private paths for all outputs.

```sh
pnpm db:worker:transfer stage SOURCE.json CANDIDATE.sqlite 2026-12-16T09:00:00Z
pnpm db:worker:transfer backup CANDIDATE.sqlite CANDIDATE.json
pnpm db:worker:transfer assess SOURCE.json ASSESSMENT.json CANDIDATE.json 2026-12-16T09:00:00Z
pnpm db:worker:transfer release SOURCE.json RELEASED.json CANDIDATE.json SIGNOFF.json
```

A stage or restore starts with a durable D1 write fence for the current epoch. The Worker rechecks the fence inside its write transaction and when choosing events. Reconciliation compares readback with the expected normalized state and the operation and delivery ledgers. It refuses unknown schema, missing rows, active old subscriptions and unresolved delivery. An explicit signoff binds `source_sha256` and `target_sha256` from that assessment, `evaluated_at` for the cutover projection, `old_write_paths_fenced` and one `decisions` entry with `user`, `key`, `code` and `reason` for each finding marked for approval. The release command recomputes the assessment and produces a new offline image. Hosting that image or changing live writers is a separate operation. [Reconciliation and blocking conditions](../../scripts/cloudflare-reconcile.mjs)

For recovery, assess the readback with `assess-recovery DOSSIER.json ASSESSMENT.json RESTORED.json`. The dossier contains the original `backup`, the current `credential_ledger` and an independent `observed_head` object with `user_id` and `revision`. A missing or advanced owner revision blocks release. An undelivered event expected by an active subscription requires an explicit recovery disposition. Original outbox, receipt and dead-letter records are retained. A restored epoch renders old messages ineligible for delivery and old subscriptions start disabled. The gated image can be released by `release-recovery DOSSIER.json RELEASED.json RESTORED.json SIGNOFF.json` after reconciliation of post-backup evidence.

For a known local dead letter, `pnpm db:worker:redrive candidate.sqlite EPOCH REVISION ATTEMPT` registers the intended attempt without resubmitting past requests on repetition. The next authenticated request recovers the publish. Keep the target webhook consumer's event-ID deduplication enabled because Queue and HTTP acknowledgments can be lost. [Redrive selection](../../scripts/cloudflare-redrive.mjs) · [Outbox and dead-letter adapter](../../lib/adapters/d1/item-events.ts)

## Existing infrastructure inventory

The baseline checkout matched main and the approved plan's source commit. These are source dependencies. Hosted instances and ownership were outside the local verification.

| Existing responsibility | Repository evidence |
| --- | --- |
| API and persistence | Cloud Run starts the Node API and creates a PostgreSQL pool. [Node composition](../../lib/server/node/main.ts) · [Cloud Run Terraform](../../infra/main.tf) |
| Browser and MCP identity | Access uses the documented Gateway and SPA proxy in the existing deployment. Gate configuration remains in the Node path. [Access deployment](access-deployment.md) · [Node configuration](../../lib/server/node/config.ts) |
| Build and deployment | Artifact Registry, WIF, service accounts, versioned Secret Manager settings and the GCS Terraform backend are part of existing infrastructure. [Delivery identity](../../infra/identity.tf) · [State](../../infra/versions.tf) |
| Event delivery and recovery | Cloud Tasks and Google OIDC authenticate delivery. The legacy backup uses a Cloud Run job, Scheduler and GCS. [Task adapter](../../lib/server/node/cloud-tasks.ts) · [Backup code](../../scripts/backup.ts) |
| Operations | Cloud Logging, Monitoring and Billing Budget are declared in Terraform. [Monitoring](../../infra/monitoring.tf) |

## Managed OAuth acceptance

Managed OAuth discovery identifies the registration, authorization, token, and revocation endpoints. Cloudflare documents session revocation for a specific Access app. OAuth token revocation and Access session revocation do not establish that the dynamically registered client was deleted. Public Cloudflare documentation did not establish an RFC 7592 client configuration URI and registration access token that operators can use to delete and read back an individual Managed OAuth registration. Verify the registration and grant cleanup with the provider or a disposable test tenant before the hosted flow. [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) · [Access session revocation](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#revoke-user-sessions) · [OAuth token revocation](https://www.rfc-editor.org/rfc/rfc7009) · [DCR management](https://www.rfc-editor.org/rfc/rfc7592#section-2.3)

For hosted acceptance, use an isolated app with a synthetic subject that can log in without sending external email. Allow only the intended test callback. Confirm that the client performs DCR and S256 code exchange, reaches the correct owner, refreshes, and loses access after revocation. Repeat with the intended MCP Apps host and a client that supports the 2026-07-28 stream. Verify fresh snapshots after reconnect, credential revocation and epoch rotation. Local tests establish the protocol and Item behavior under synthetic authentication. Cloudflare token lifecycle and managed MCP host behavior require a separate hosted run. The cutover still requires workload capacity, operational RPO and RTO, and source inventory reconciliation. [Existing testing boundaries](testing.md)
