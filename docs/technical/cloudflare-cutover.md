# Cut over from PostgreSQL to D1

Use this procedure for the one-owner Web and Bot deployment. Confirm the operating account, exact source revision and PostgreSQL secret version reference, intended D1 and Worker version, approved outage, and rollback operator before changing production. The command cannot read Cloud Run state or prove that the operator's old-writer evidence is still true. Keep both control planes under the same change window. Suspend competing deployments, administrative D1 edits, and automatic source restarts until the window closes. The new command never changes routing or restarts the old writer. [Candidate and evidence](cloudflare-candidate.md)

## Prepare the target without public routes

1. Build and check the candidate with Node 24 and the pinned pnpm. Record the commit, Worker entry hash, and asset hashes. Use the reviewed configuration with final `APP_ORIGIN`, `MCP_ORIGIN`, Access audiences, issuer, and owner ID. Set `routes: []`, `workers_dev: false`, and `preview_urls: false` in the detached configuration. Allocate a fresh dedicated D1. Run `pnpm exec wrangler d1 migrations apply "$D1_NAME" --remote --config "$DETACHED_CONFIG"` through migration 0007. Deploy with `pnpm exec wrangler deploy --config "$DETACHED_CONFIG" --no-bundle --strict --no-autoconfig`. Compare the serving version with the build record. Keep new subscriptions and external delivery disabled during the cutover.
2. Record the release inputs in a private plan. This example uses placeholder values. Set `source.fence_sha256` after step 3 from the retained evidence of the old write fence, stopped delivery, and stable watermark. Use a new epoch for each newly staged database or restoration.

   ```json
   {
     "target": {
       "account_id": "1234567890abcdef1234567890abcdef",
       "database_id": "11111111-1111-4111-8111-111111111111",
       "database_name": "example-item-data",
       "worker": "example-item-worker",
       "worker_version": "22222222-2222-4222-8222-222222222222",
       "web_host": "items.example.test",
       "bot_host": "bot.example.test"
     },
     "source": {
       "host": "postgres.example.test",
       "port": 5432,
       "database": "example",
       "fence_sha256": "0000000000000000000000000000000000000000000000000000000000000000"
     },
     "owner_id": "example-owner",
     "epoch": "33333333-3333-4333-8333-333333333333",
     "access_issuer": "https://access.example.test",
     "web_audience": "example-web",
     "mcp_audience": "example-bot"
   }
   ```

   In a separate credential ledger set `owner_id` and `credentials`. Use the exact `item_credentials` columns: `issuer`, `subject`, `channel`, `actor_id`, `actor_kind`, `version`, `enabled`, and `can_write`. Use integers for versions and numeric booleans. The enabled Web credential is the approved person's Access subject, issued for the current Web app. Include only approved Bot service credentials and preserve any required disabled credentials. Credentials contain verified identifiers, never JWTs or client secrets.

## Stop old writes and capture once

3. Stop clients and preserve unsent changes and exact operation IDs for requests with an unknown outcome. Record old Cloud Run traffic allocations, tags, image digest, Access policies, both custom-domain associations and Cloud Tasks queue state. Keep the same legacy image. Prepare and read back the unserved blocked revision, then make it the only target.

   ```sh
	gcloud run services update "$SERVICE" --update-env-vars=WRITE_MODE=blocked --no-traffic --project "$PROJECT" --region "$REGION"
	gcloud run services update-traffic "$SERVICE" --to-revisions="$BLOCKED_REV=100" --project "$PROJECT" --region "$REGION"
   ```

   Remove any saved write-enabled tags with the same traffic command and `--remove-tags="$WRITING_TAGS"`. Restore the saved tags only in the approved rollback using `--set-tags="$OLD_TAG_MAP"`. Confirm old public and direct paths reject an authorized business mutation and the PostgreSQL watermark has stopped. Block legacy Web and MCP ingress at the approved Gateway or Worker maintenance route, preserving the authorized internal delivery path for the drain. `WRITE_MODE` leaves subscription writes and request-driven recovery available. After in-flight sends and delivery records settle, pause the named queue. Do not purge it. Check the lifetime of active subscriptions, pending database deliveries, and running tasks. A suspended queue can still accept tasks.

   ```sh
	gcloud tasks queues pause "$QUEUE" --location "$REGION" --project "$PROJECT"
	gcloud tasks list --queue "$QUEUE" --location "$REGION" --project "$PROJECT" --format='value(scheduleTime)'
   ```

   Stop if an old tag, alternate writer, shared queue, or delivery path cannot be checked. Record the actual stop, not just the commands. Preserve the evidence on which the subsequent signoff relies. [Write and delivery paths](../../lib/server/node/server.ts)

4. Copy no source data into the repository or logs. Store the plan, ledger and artifacts in the authorized encrypted private workspace. Input files must have no group or other permissions. The capture command reads the approved PostgreSQL DSN on descriptor 3 and does not fetch a secret. Supply it through an already authorized anonymous pipe. The other commands read the scoped Cloudflare management token on descriptor 3. In the commands below, the credential custodian supplies that descriptor for each invocation.

   ```sh
	pnpm db:worker:cutover capture "$PLAN" "$SOURCE"
	pnpm db:worker:cutover import "$PLAN" "$SOURCE" "$CREDENTIAL_LEDGER"
	pnpm db:worker:cutover assess "$PLAN" "$SOURCE" "$CREDENTIAL_LEDGER" "$ASSESSMENT"
   ```

   Capture requires the approved host, port and database, validated TLS and SCRAM-PLUS on pg 8.23.1. It verifies privileges, table visibility, schema and journal inside one read-only repeatable-read transaction with a 3-second connection and 30-second capture limit. The catalog size ceiling is 64 MiB, and the per-statement timeout is 5 seconds. The same transaction captures v10 business tables and the four operational tables. The export login requires administrative export privileges. A prior successful aggregate probe does not establish these privileges.

   The import uses bound statements and the existing staged importer even for small snapshots. It checks that the target has no public route, begins with the owner and closed fence, and verifies the rows before installing credentials. On interruption leave the partial DB detached. A repeat import into that DB fails. Assessment reads every table in bounded pages from the closed target, checks the owner and epoch, and compares the live credential ledger and the v5 logical digests. It preserves Item content, placement, references and View definitions. The transfer excludes Collaboration and old Undo bodies and retains independent operation IDs. Resolve active subscriptions, pending work, unknown tables and mismatches before accepting the result. [Transfer behavior](cloudflare-candidate.md#synthetic-migration-and-recovery)

## Move the routes and resume writes

5. Keep the target fence closed. Read the two current Custom Domain records and compare them with the saved old associations. For the fixed Worker version, prepare the exact approved Web and Bot hostnames and zone IDs as `origins`. Use the Cloudflare Workers service's `POST /accounts/{account}/workers/services/{worker}/environments/production/domains/changeset?replace_state=true` to review the reassignment. Then use `PUT /accounts/{account}/workers/services/{worker}/environments/production/domains/records` with the reviewed `origins` and the smallest approved overrides. The Worker version does not need to change for this association. The pinned Wrangler implements these endpoints for Custom Domains. Noninteractive Wrangler may override existing DNS records, so review the changeset before using it to move a live domain. Read back both associations via `GET /accounts/{account}/workers/domains/records`. Any DNS conflict or unexpected change to Access, routes or versions blocks release.
6. Verify the real person through the intended Web app. Verify exact issuer, subject, email and Web audience, then verify an ordinary read, multiple View pages and the blocked write. Verify the authorized Bot through the distinct service policy and audience with `pnpm bot:worker:sync "https://$BOT_HOST/mcp" "$NEW_CHECKPOINT"`. Preserve the old checkpoint. Verify fresh snapshot, denied credentials, and enabled capability. Keep business writers stopped and retain the protected operator connection until the release acknowledgement. Require the old route and delivery stop evidence to remain current.
7. Make a signoff with the assessment's exact `assessment_sha256`, `source_sha256`, `target_sha256`, `evaluated_at`, and `legacy_fence_sha256`. Set `old_write_paths_fenced` to true after rechecking both legacy writers and the delivery stop. Put its explicitly approvable dispositions in `decisions` using `user`, `key`, `code`, and `reason`. Reconcile the same snapshot and live target, then run the release once. A capture older than 30 minutes, a changed credential, wrong target or stale generation blocks release.

   ```sh
	pnpm db:worker:cutover release "$PLAN" "$SOURCE" "$CREDENTIAL_LEDGER" "$ASSESSMENT" "$SIGNOFF"
   ```

   The command requires both intended domains on the pinned Worker, compares fresh readback with the approval, then changes the closed fence with an atomic generation, revision and credential check. It reads back the committed transition. After acknowledgement, perform the approved Web write and replay check and verify Bot feed catch-up. A successful verification write counts as the first D1 business write. Resume normal callers only with the old writers still stopped.

## Stop the target and decide whether the old route can reopen

8. Run `pnpm db:worker:cutover refence "$PLAN" "$OBSERVATION"`. Supply the initial imported revision as `initial_revision`. Set `first_write` to `unknown` if a request was sent or could have been sent. If known, supply its exact `operation_id`. Use `not_attempted` only when the recorded maintenance gate proves no first write was attempted. The command closes the fence even when an operation may have committed and returns the observed revision and receipt presence. It advances the generation so an earlier release approval cannot reopen the target. A write that read the previous generation cannot commit after the target reopens at the same revision. A release with a lost response attempts to re-fence. On `cutover_release_and_refence_unknown`, keep application ingress on maintenance, leave both writers stopped, and use a fresh refence invocation and authoritative readback. A failed or ambiguous transition never authorizes reopening the legacy writer.
9. Before the first D1 business write, use `review_required` only as a cue to verify the old watermark and delivery records independently. Restore both recorded Custom Domain associations through their respective old Worker service records and read them back. Restore the recorded Access policies when changed. Restore the saved Cloud Run allocations with `gcloud run services update-traffic "$SERVICE" --to-revisions="$OLD_TRAFFIC" --project "$PROJECT" --region "$REGION"`. Resume the old queue only if it was running and its delivery ledger is reconciled.

   ```sh
	gcloud tasks queues resume "$QUEUE" --location "$REGION" --project "$PROJECT"
   ```

   For `hold`, preserve D1, the active epoch, the receipts and the delivery records. Reconcile a possibly committed operation and use a forward repair or a separately verified D1 recovery. A route change alone cannot move new D1 writes back into PostgreSQL. The old resources stay available for verification and controlled rollback. Retire them under separate approval.

The operator still needs authorized source and target credentials, both zone and Access control permissions, an agreed stopped-write and delivery procedure, and the production restore and cost decision. The Cloudflare management adapter has local contract coverage. Measure its large remote requests and actual route reassignment in an approved hosted run before the production window.
