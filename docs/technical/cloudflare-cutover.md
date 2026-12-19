# Cut over from PostgreSQL to D1

Use this procedure for the one-owner Web and Bot deployment. Confirm the operating account, exact source revision and PostgreSQL secret version reference, intended D1 and both Worker versions, approved outage, and rollback operator before changing production. The command cannot read Cloud Run state or prove that the operator's old-writer evidence is still true. Keep both control planes under the same change window. Suspend competing deployments, administrative D1 edits, and automatic source restarts until the window closes. The cutover CLI reads Worker versions and routes. The operator deploys or restores the exact versions separately. [Candidate and evidence](cloudflare-candidate.md)

## Prepare versions for the existing entrances

1. Build and check the candidate with Node 24 and pinned pnpm. Record the source commit, Worker entry hash, and asset hashes. Record the current deployment, exact serving version, and Custom Domain on each existing Worker, with the Web and Bot Access apps and audiences. Confirm these Workers have no other routes or triggers that need to stay on the legacy implementation. Keep the same public URLs and assignments. Render the two version configs from the private input, using both existing Worker names, the same fresh dedicated D1, the final origins, and the existing issuer and audiences. Allocate that D1 explicitly and apply through migration 0009. Upload one version to each Worker while both old versions still serve.

   ```sh
   pnpm render:worker-config "$PRIVATE_INPUT"
   WEB_CONFIG=.local/cloudflare/wrangler-web.jsonc
   BOT_CONFIG=.local/cloudflare/wrangler-bot.jsonc
   pnpm exec wrangler d1 migrations apply "$D1_NAME" --remote --config "$WEB_CONFIG"
   pnpm exec wrangler versions upload --config "$WEB_CONFIG" --no-bundle
   pnpm exec wrangler versions upload --config "$BOT_CONFIG" --no-bundle
   ```

   Use the returned version IDs. Verify both old versions still serve at 100%. The workers.dev production URL and workers.dev preview URLs must each be disabled on both Workers. The rendered configs contain no domain, route, or Queue triggers. Use version commands for the existing Workers and leave their triggers in place. Keep new subscriptions and external delivery disabled during cutover. Bot snapshot and change-feed synchronization use MCP and D1. Review callers of the old MCP tools using available aggregate traffic and the operators' active configurations. The public URL can stay the same while existing callers need new tool names, arguments, credentials, and a fresh cursor. Resolve active dependencies before stopping the legacy service.
2. Record the release inputs in a private plan. This example uses placeholder values. Set `source.fence_sha256` after step 3 from the retained evidence of the old write fence, stopped delivery, and stable watermark. Use a new epoch for each newly staged database or restoration.

   ```json
   {
     "target": {
       "account_id": "1234567890abcdef1234567890abcdef",
       "database_id": "11111111-1111-4111-8111-111111111111",
       "database_name": "example-item-data",
       "web": {
         "worker": "example-items-web",
         "host": "items.example.test",
         "old_version": "44444444-4444-4444-8444-444444444444",
         "new_version": "55555555-5555-4555-8555-555555555555"
       },
       "bot": {
         "worker": "example-items-bot",
         "host": "bot.example.test",
         "old_version": "66666666-6666-4666-8666-666666666666",
         "new_version": "77777777-7777-4777-8777-777777777777",
         "domain_mode": "preview_only",
         "route": {
           "id": "11111111222222223333333344444444",
           "zone_id": "55555555666666667777777788888888",
           "pattern": "bot.example.test/*"
         },
         "preview": {
           "id": "99999999000000001111111122222222",
           "deployment_id": "88888888-8888-4888-8888-888888888888"
         }
       }
     },
     "source": {
       "host": "postgres.example.test",
       "port": 5432,
       "database": "example",
       "fence_sha256": "0000000000000000000000000000000000000000000000000000000000000000"
     },
     "owner_id": "example-owner",
     "owner_email": "owner@example.test",
     "epoch": "33333333-3333-4333-8333-333333333333",
     "access_issuer": "https://access.example.test",
     "web_audience": "example-web",
     "mcp_audience": "example-bot"
   }
   ```

   Set `target.bot.domain_mode` to `preview_only` for an existing Bot Custom Domain with `enabled: false` and `previews_enabled: true`. This mode requires the approved production route for the entire Bot host. Record its exact pattern and ID from the production Worker environment's route list. Confirm its zone is the Custom Domain's zone, and read the route by ID in that zone to confirm its pattern, script and disabled fail-open behavior. Omit `domain_mode` for a production-enabled Bot Custom Domain with custom previews disabled. The Web Custom Domain must be production-enabled with custom previews disabled, and its Worker route list must be empty. Omit `target.bot.route` when the Bot has no approved route.

   An existing independent Bot Preview can be retained in `preview_only` mode by recording its Preview ID and its sole deployment ID in `target.bot.preview`. Both the deployment list and latest deployment must identify that deployment. Its bindings must be plain text without `DATA`, `ASSETS` or `ITEM_QUEUE`. The Preview and latest deployment URLs must use HTTPS subdomains directly under the Bot host. The CLI reads the complete zone route lists and rejects any extra route overlapping either canonical host or any observed Preview hostname, including a route with no script. Omit `preview` when the Preview inventory is empty. Review the independently deployed Preview and its reachability separately from the production candidate's origin checks.

   In a separate credential ledger set `owner_id` and `credentials`. Use the exact `item_credentials` columns: `issuer`, `subject`, `channel`, `actor_id`, `actor_kind`, `version`, `enabled`, and `can_write`. Use integers for versions and numeric booleans. The enabled Web credential is the approved person's Access subject, issued for the current Web app. Include only approved Bot service credentials and preserve any required disabled credentials. Credentials contain verified identifiers, never JWTs or client secrets.

   Before starting the outage or taking a PostgreSQL snapshot, run preflight against the prepared D1 and both serving entrances. The placeholder fence digest in the example is sufficient for this invocation. Replace it with the real source fence digest before capture. The credential custodian supplies the scoped Cloudflare management token on descriptor 3 via an authorized anonymous pipe. Invoke Node directly to preserve that descriptor.

   ```sh
   node --import ./scripts/testing/register-loader.mjs scripts/cloudflare-cutover.mjs preflight "$PLAN"
   ```

   Preflight shares the import checks for the exact D1 ID and name, old versions serving at 100%, uploaded candidate versions, bindings and ingress. It uses a read-only D1 query to verify that the expected transfer tables and columns, including the fence generation, are queryable and the transfer tables contain no rows. It reads no PostgreSQL data and changes no settings or rows. Resolve failures before starting the outage. Import repeats preflight and checks emptiness atomically when staging begins.

## Stop old writes and capture once

3. Stop clients and preserve unsent changes and exact operation IDs for requests with an unknown outcome. Record old Cloud Run traffic allocations, tags, image digest, Access policies, both Custom Domain associations, both Worker serving versions, and Cloud Tasks queue state. Keep the same legacy image. Prepare and read back the unserved blocked revision, then make it the only target.

   ```sh
	gcloud run services update "$SERVICE" --update-env-vars=WRITE_MODE=blocked --no-traffic --project "$PROJECT" --region "$REGION"
	gcloud run services update-traffic "$SERVICE" --to-revisions="$BLOCKED_REV=100" --project "$PROJECT" --region "$REGION"
   ```

   Remove any saved write-enabled tags with the same traffic command and `--remove-tags="$WRITING_TAGS"`. Restore the saved tags only in the approved rollback using `--set-tags="$OLD_TAG_MAP"`. Confirm old public and direct paths reject an authorized business mutation and the PostgreSQL watermark has stopped. Block legacy Web and MCP ingress at the approved Gateway maintenance path, including direct Gateway access, preserving the authorized internal delivery path for the drain. `WRITE_MODE` leaves subscription writes and request-driven recovery available. After in-flight sends and delivery records settle, pause the named queue. Do not purge it. Check the lifetime of active subscriptions, pending database deliveries, and running tasks. A suspended queue can still accept tasks.

   ```sh
	gcloud tasks queues pause "$QUEUE" --location "$REGION" --project "$PROJECT"
	gcloud tasks list --queue "$QUEUE" --location "$REGION" --project "$PROJECT" --format='value(scheduleTime)'
   ```

   Stop if an old tag, alternate writer, shared queue, or delivery path cannot be checked. Record the actual stop, not just the commands. Preserve the evidence on which the subsequent signoff relies. [Write and delivery paths](../../lib/server/node/server.ts)

4. Copy no source data into the repository or logs. Store the plan, ledger and artifacts in the authorized encrypted private workspace. Input files must have no group or other permissions. The capture command reads the approved PostgreSQL DSN on descriptor 3 and does not fetch a secret. Supply it through an already authorized anonymous pipe. The other commands read the scoped Cloudflare management token on descriptor 3. In the commands below, the credential custodian supplies that descriptor for each invocation.

   ```sh
   node --import ./scripts/testing/register-loader.mjs scripts/cloudflare-cutover.mjs capture "$PLAN" "$SOURCE"
   node --import ./scripts/testing/register-loader.mjs scripts/cloudflare-cutover.mjs import "$PLAN" "$SOURCE" "$CREDENTIAL_LEDGER"
   node --import ./scripts/testing/register-loader.mjs scripts/cloudflare-cutover.mjs assess "$PLAN" "$SOURCE" "$CREDENTIAL_LEDGER" "$ASSESSMENT"
   ```

   Capture requires the approved host, port and database, validated TLS and SCRAM-PLUS on pg 8.23.1. It verifies privileges, table visibility, schema and journal inside one read-only repeatable-read transaction with a 3-second connection and 30-second capture limit. The catalog size ceiling is 64 MiB, and the per-statement timeout is 5 seconds. The same transaction captures v10 business tables and the four operational tables. The export login requires administrative export privileges. A prior successful aggregate probe does not establish these privileges.

   The import uses bound statements and the existing staged importer even for small snapshots. The exact old versions may have text and asset bindings. The exact candidate versions must agree on the shared `DATA` ID, owner and email, origins, issuer and audiences. Only the Web candidate can have an asset binding, and both candidates must be free of Queue and other effect bindings. Review the legacy versions and their Gateway upstream as part of the source stop evidence. The importer begins with the owner and closed fence and verifies the rows before installing credentials. On interruption leave both old versions in place and keep the partial D1 unreachable by the entrances. A repeat import into that DB fails. Assessment reads every table in bounded pages from the closed target, checks the owner and epoch, and compares the live credential ledger and the v5 logical digests. It preserves Item content, placement, references and View definitions. The transfer excludes Collaboration and old Undo bodies and retains independent operation IDs. Resolve active subscriptions, pending work, unknown tables and mismatches before accepting the result. [Transfer behavior](cloudflare-candidate.md#synthetic-migration-and-recovery)

## Deploy the pinned versions and resume writes

5. Keep the shared D1 fence closed and normal callers paused. Recheck the existing Custom Domain assignments before and after deploying the two candidate versions. Deploy each uploaded version to its own Worker at 100%.

   ```sh
   pnpm exec wrangler versions deploy "${WEB_NEW_VERSION}@100%" --config "$WEB_CONFIG"
   pnpm exec wrangler versions deploy "${BOT_NEW_VERSION}@100%" --config "$BOT_CONFIG"
   ```

   Read back both deployments. If either update fails or has an unknown outcome, keep both writers stopped. The release check rejects an old, mixed, or unexpected serving version and leaves D1 fenced. Read back both versions before continuing or restoring under steps 8–9. Authorized smoke-test reads of the candidate remain available with the write fence closed.
6. Verify the real person through the intended Web app. Verify exact issuer, subject, email and Web audience, then verify an ordinary read, multiple View pages and the blocked write. Verify the authorized Bot through the distinct service policy and audience with `pnpm bot:worker:sync "https://$BOT_HOST/mcp" "$NEW_CHECKPOINT"`. Preserve the old checkpoint. Verify fresh snapshot, denied credentials, and enabled capability. Keep business writers stopped and retain the protected operator connection until the release acknowledgement. Require the old route and delivery stop evidence to remain current.
7. Make a signoff with the assessment's exact `assessment_sha256`, `source_sha256`, `target_sha256`, `evaluated_at`, and `legacy_fence_sha256`. Set `old_write_paths_fenced` to true after rechecking both legacy writers and the delivery stop. Put its explicitly approvable dispositions in `decisions` using `user`, `key`, `code`, and `reason`. Reconcile the same snapshot and live target, then run the release once. A capture older than 30 minutes, a changed credential, wrong target or stale generation blocks release.

   ```sh
   node --import ./scripts/testing/register-loader.mjs scripts/cloudflare-cutover.mjs release "$PLAN" "$SOURCE" "$CREDENTIAL_LEDGER" "$ASSESSMENT" "$SIGNOFF"
   ```

   The command rechecks both entrances, the approved Bot route and the Preview inventory. It requires both pinned candidate versions at 100% with the same D1 and identity configuration. It compares fresh readback with the approval, then changes the closed fence with an atomic generation, revision and credential check. It reads back the committed D1 transition. Worker deployment and D1 are separate control planes, so keep deployment ownership exclusive through release completion. After acknowledgement, perform the approved Web write and replay check and verify Bot feed catch-up. A successful verification write counts as the first D1 business write. Resume normal callers only with the old writers still stopped.

## Stop the target and decide whether the old route can reopen

8. Run `node --import ./scripts/testing/register-loader.mjs scripts/cloudflare-cutover.mjs refence "$PLAN" "$OBSERVATION"`. Supply the initial imported revision as `initial_revision`. Set `first_write` to `unknown` if a request was sent or could have been sent. If known, supply its exact `operation_id`. Use `not_attempted` only when the recorded maintenance gate proves no first write was attempted. The command closes the fence even when an operation may have committed and returns the observed revision and receipt presence. It advances the generation so an earlier release approval cannot reopen the target. A write that read the previous generation cannot commit after the target reopens at the same revision. A release with a lost response attempts to re-fence. Re-fencing uses the D1 ID, owner and epoch even when one Worker update failed or was already reverted. On `cutover_release_and_refence_unknown`, keep application ingress on maintenance, leave both writers stopped, and use a fresh refence invocation and authoritative readback. A failed or ambiguous transition never authorizes reopening the legacy writer.
9. Before the first D1 business write, use `review_required` only as a cue to verify the old watermark and delivery records independently. Deploy each recorded old Worker version to its original Worker at 100% and read back both versions and unchanged Custom Domain assignments. Restore any separately approved changes to the Bot Access policy and the saved Gateway configuration. Restore the saved Cloud Run allocations with `gcloud run services update-traffic "$SERVICE" --to-revisions="$OLD_TRAFFIC" --project "$PROJECT" --region "$REGION"`. Resume the old queue only if it was running and its delivery ledger is reconciled.

   ```sh
   pnpm exec wrangler versions deploy "${WEB_OLD_VERSION}@100%" --config "$WEB_CONFIG"
   pnpm exec wrangler versions deploy "${BOT_OLD_VERSION}@100%" --config "$BOT_CONFIG"
	gcloud tasks queues resume "$QUEUE" --location "$REGION" --project "$PROJECT"
   ```

   For `hold`, preserve D1, the active epoch, the receipts and the delivery records. Reconcile a possibly committed operation and use a forward repair or a separately verified D1 recovery. A route change alone cannot move new D1 writes back into PostgreSQL. The old resources stay available for verification and controlled rollback. Retire them under separate approval.

   Migration 0009 may remain after rolling back to the previous Worker version: the column does not block that version. During the rollback period old-Worker perspective edits do not update `view` and their receipts omit it, so Undo of such an edit after returning to the new Worker can return `undo_conflict`; the conflict is safe.

The operator needs authorized source export and target D1 credentials, read access to both Worker configurations, deployment and Preview inventories, and their zone routes. Version upload, deployment and restoration need separate authority. Confirm the approved Bot service credential and whether its existing Access app needs a separately approved policy change. Confirm the stopped-write and delivery procedure, outage, and restore owner. The Cloudflare management adapter has local coverage with synthetic API responses. Actual version upload, deployment, recovery, and Access acceptance need hosted verification.
