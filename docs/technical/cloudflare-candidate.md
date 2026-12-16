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

The Worker target emits its ESM entry and Static Assets under `dist/worker/`. The build uses the Worker resolution conditions and browser platform. The test runs the artifact in local workerd with two Worker definitions sharing a D1 emulator database. It exercises the exact build, signed synthetic assertions, private assets, a concurrent revision race, replay, cross-user reads and an atomic rollback. The combined suite also runs a real local PostgreSQL 17 export through the conversion CLI, SQLite readback and recovery. [Worker artifact runner](../../scripts/testing/verify-worker-built.mjs) · [Transfer test](../../tests/workers/transfer.test.mjs)

The example configuration turns off both Workers developer URLs and preview URLs, sends all assets through the Worker and starts with writes blocked. `pnpm render:worker-config private-input.json` validates an explicit private input matching the example and creates the ignored `.local/cloudflare/wrangler.jsonc` with file mode 0600. It refuses to overwrite an existing file. Provisioning D1, Access, domains, Queues and secrets is a separate environment operation. [Configuration example](../../infra/cloudflare/wrangler.example.jsonc) · [Input shape](../../infra/cloudflare/runtime-input.example.json)

## Authentication and state

The Web origin admits an Access assertion through a browser-only audience. A browser write also needs the exact origin and a CSRF token from its session. The MCP origin requires a Bearer credential and verifies the MCP audience. When Access forwards a signed MCP assertion alongside an opaque bearer, the signed assertion provides the identity. The issuer and subject resolve through an enabled admission to a stable user ID and actor. The D1 adapter rechecks that admission, including its version and credential expiry, inside a write batch. A Bot may have an independent read-only admission. [Worker entry](../../lib/server/worker/entry.ts) · [D1 store](../../lib/adapters/d1/item-store.ts)

`list_items` returns a revision, account scope and change cursor. A snapshot page continues with the same filter and cursor. `get_changes` holds the revision fence across pages and requests a new snapshot after an epoch change or an expired cursor. A write uses schema version 2, the exact operation ID and the expected revision. `get_item_operation` resolves an uncertain result. Browser recovery stores the exact pending request for the original account in the current tab. The CLI `pnpm bot:worker:sync` uses an explicit HTTPS MCP endpoint and a private SQLite checkpoint. The Bot takes a read-only snapshot, applies subsequent feed pages atomically and rereads a snapshot when its cursor expires. [Item service](../../lib/application/item-service.ts) · [Bot](../../scripts/item-bot.mjs)

An Item has a stable ID and independent parent and membership references. Thread replies need a parent post on the same Item. Project/Action conversion retains tags, posts and placement. A stale write or an Undo that would invalidate a later Thread, graph or tag change fails before it takes effect. The candidate caps graph collections at 2,000 rows and a write at 16 changed rows and a 1,000,000-byte serialized receipt. Listing pages use keyset reads. Graph mutation and perspective evaluation still read a bounded user graph. The feed applies a 30-day window with a floor of 100 and cap of 5,000 retained feed entries. Physical pruning of receipts and completed delivery records remains open. [Item model](../../lib/domain/item.ts) · [D1 schema](../../db/d1/migrations/0001_items.sql)

The outbox records the change in the commit batch. A subsequent authenticated request can retry a failed enqueue. The consumer checks the subscription generation and enabled state and sends a signed revision hint to an operator-configured HTTPS receiver. A receiver deduplicates by webhook ID. Codes and paths for hosted DLQ redrive, delivery metrics and backlog alarms remain open. With request-driven recovery, enqueue latency after a Worker interruption depends on the next authenticated request for that user. [Queue consumer](../../lib/server/worker/events.ts)

## Synthetic migration and recovery

Use private paths and a synthetic version-10 export plus its matching manifest. Supply an explicit timestamp for perspective comparison.

```sh
pnpm db:worker:transfer convert synthetic-export.json candidate.sqlite 2026-12-16T09:00:00Z
pnpm db:worker:transfer backup candidate.sqlite backup.json
pnpm db:worker:transfer restore backup.json restored.sqlite current-admissions.json
pnpm db:worker:transfer backup restored.sqlite restored-backup.json
pnpm db:worker:transfer sql restored-backup.json restored.sql
```

The converter checks the source digest, table counts, retained revision continuity and source watermark. It rejects same-user Action/Project ID collisions and compares fixed-time v1/v2 perspective results with the legacy evaluator. The target readback verifies foreign keys, table digests and counts. Every v10 record is also archived under its source table and key. Existing Collaboration and historical Undo are archive-only in this build. Importing, continuing those records online, and interpreting old pending operations require explicit decisions before cutover. The SQL output is for an empty, already-migrated local staging target and has been exercised with SQLite fixtures. Large hosted imports still need validation against D1 statement and transaction limits. [Transfer CLI](../../scripts/cloudflare-transfer.mjs)

Restore takes the current admissions ledger separately from the backup. It refuses stale and reassigned admissions, disables admissions present only in the backup, rotates the epoch and disables restored subscriptions. The caller must use a fresh output path. A restore brings back the recorded watermark and cannot include writes after the backup's consistent read. Before a hosted recovery publishes traffic, reconcile operation IDs and deliveries after that watermark and require consumers to refresh from the new epoch. Hosted Time Travel, R2 object backup and restore, and the cutover exercise remain open. [Transfer CLI](../../scripts/cloudflare-transfer.mjs)

## Existing infrastructure inventory

The baseline checkout matched main and the approved plan's source commit. These are source dependencies. Hosted instances and ownership were outside the local verification.

| Existing responsibility | Repository evidence |
| --- | --- |
| API and persistence | Cloud Run starts the Node API and creates a PostgreSQL pool. [Node composition](../../lib/server/node/main.ts) · [Cloud Run Terraform](../../infra/main.tf) |
| Browser and MCP identity | Access uses the documented Gateway and SPA proxy in the existing deployment. Gate configuration remains in the Node path. [Access deployment](access-deployment.md) · [Node configuration](../../lib/server/node/config.ts) |
| Build and deployment | Artifact Registry, WIF, service accounts, versioned Secret Manager settings and the GCS Terraform backend are part of existing infrastructure. [Delivery identity](../../infra/identity.tf) · [State](../../infra/versions.tf) |
| Event delivery and recovery | Cloud Tasks and Google OIDC authenticate delivery. The legacy backup uses a Cloud Run job, Scheduler and GCS. [Task adapter](../../lib/server/node/cloud-tasks.ts) · [Backup code](../../scripts/backup.ts) |
| Operations | Cloud Logging, Monitoring and Billing Budget are declared in Terraform. [Monitoring](../../infra/monitoring.tf) |

The next hosted acceptance must exercise Managed OAuth discovery, DCR/PKCE and refresh with the intended MCP clients, live Access JWT claims for Bot identities, revocation and host URL checks. MCP Apps, SSE and existing client compatibility require separate coverage. The isolated deployment and restore exercise also needs actual hosted D1/Queues/R2, workload capacity, RPO/RTO, notifications, and source inventory reconciliation before a cutover decision. [Existing testing boundaries](testing.md)
