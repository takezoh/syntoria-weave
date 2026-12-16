# Cloudflare staging rehearsal

Approve a synthetic-only isolated environment before testing hosted behavior. Keep the production origin, identities, writers, data, routes and billing settings outside that approval. Use the existing test account and quotas where available. Neither the deployment example nor an offline release artifact substitutes for the environment approval. [Candidate behavior and evidence](cloudflare-candidate.md)

## Minimum approval scope

| Scope | Approval needed |
| --- | --- |
| Read-only discovery | Inventory relevant existing test quotas and read resource ownership, configuration and logs. Redact provider identifiers, request bodies, secrets and user data from the evidence. |
| Isolated staging | Deploy the reviewed artifact to one test Worker with two test origins and separate Web and MCP Access applications or audiences. Use one staging D1 and one separate restore D1, a test Queue and DLQ, and a private R2 bucket or restricted staging prefix. Limit temporary permissions to those named resources and their necessary configuration. |
| Synthetic callers | Use a synthetic browser user, a separate test MCP identity, a denied user and a read-only Bot. Allow only the synthetic webhook receiver and the required Cloudflare and IdP endpoints. Connect the intended MCP clients for discovery, DCR/PKCE, refresh, expiry, revocation, MCP Apps and SSE. |
| Delivery and recovery | Authorize a bounded set of synthetic Queue faults, selected test DLQ redrives, test R2 objects and a Time Travel restore on the isolated target. Decide hosted DLQ attachment, malformed-message and retention policies before the hosted drain. |

No live export or DNS cutover belongs in this first approval. A later production approval must name the exact export scope, independent credential and delivery ledgers, allowed incident recovery, write-fencing mechanisms and decision makers for every classified discrepancy. Any plan, billing, retention, deletion or resource-ownership change requires its own scope.

## Procedure

1. Record the source commit, artifact digest, toolchain and intended test configuration. Run frozen install, the combined suite, both builds and both built verifiers. Render private settings and leave runtime writes blocked.
2. Provision or reuse the approved isolated resources. Apply the D1 migrations and load only synthetic data. Confirm that direct Worker URLs and cross-audience credentials fail, an unadmitted identity cannot read, and disabled writes stay disabled.
3. Connect the intended clients and exercise Web/MCP operations, JWT claims and revocation, concurrent writes from separate isolates, oversized receipt rejection, unknown outcomes, Bot restart and Queue redrive. Capture token-free evidence and measure CPU, rows, query counts, payload sizes and warm/cold timing with the intended Cloudflare plan.
4. Exercise comparison failures and successful release with synthetic v10 and operational evidence. Publish the logical artifact to the private bucket, restore to the second D1, reconcile the observed watermarks and current credentials, and inspect pending deliveries. Exercise Time Travel separately. Measure achieved RPO and RTO before agreeing on operational targets.
5. Record the evidence for any compatibility or migration exception. Leave release, credentials, resource removal and retention decisions with the approved operator.

## Cost estimate

The incremental vendor cost could be zero if an existing test tenant covers every relevant allowance. For a short synthetic run, budget a trial of at most 10,000 Worker requests, 10,000 Queue operations, and two 20 MB logical artifacts. Those are usage assumptions for estimating this run. The artifacts occupy about 40 MB plus small manifests for the duration of the trial. D1 usage depends on rows scanned, rows changed and both databases' file sizes. Measure these before requesting any paid tier.

For a pricing decision, multiply measured usage by the account's rates for Workers requests and CPU, D1 reads/writes/storage, Queue operations, R2 storage and requests, and Access seats where billed. Verify included allowances, minimum charges and tax against the tenant's published plan. No tenant rates or tier changes have been verified. Do not start a billed rehearsal without an explicit currency cap. The approved migration plan estimates 20–34 person-days overall. That estimate includes hosted work and is separate from vendor charges or this local implementation.

## Return to the prior state

Before the first D1 production write, keep D1 fenced. Confirm the old watermark and legacy admission, restore the approved route if it moved, and keep a single old writer. Record the change cursor, Queue position and open operation IDs.

After the first D1 production write, fence D1 and preserve it. Roll back the Worker by artifact only when that artifact is compatible with the live D1 schema. If data recovery is needed, restore to a fresh D1, reconcile committed operations and recipient delivery evidence against current credentials, and rotate the epoch before resuming. A newer observed watermark or any unresolved operation blocks this workflow. Do not resume the old database unless a separately reviewed lossless reverse migration and ownership audit cover the D1 writes.
