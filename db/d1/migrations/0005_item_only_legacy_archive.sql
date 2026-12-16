-- Old archive batches held both dedicated Collaboration receipts and their copies in the operation ledger.
CREATE VIEW excluded_collaboration_operations AS
WITH RECURSIVE
  operations AS (
    SELECT user_id, source_key AS operation_id, json_extract(body, '$.undo_of') AS undo_of,
      json_extract(body, '$.canonical_payload') AS payload, json_extract(body, '$.result') AS result
    FROM legacy_records WHERE source_table = 'state.operations'
  ),
  excluded(user_id, operation_id) AS (
    SELECT user_id, source_key FROM legacy_records WHERE source_table = 'state.collaboration_history'
    UNION
    SELECT user_id, operation_id FROM operations
    WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.name') END IN ('propose_collaboration', 'update_collaboration')
       OR CASE WHEN json_valid(result) THEN json_type(result, '$.collaboration_id') END IS NOT NULL
    UNION
    SELECT o.user_id, o.operation_id FROM operations o JOIN excluded e
      ON o.user_id = e.user_id AND o.undo_of = e.operation_id
  )
SELECT user_id, operation_id FROM excluded;

DELETE FROM legacy_undo_candidates
WHERE disposition = 'collaboration_receipt'
   OR (user_id, operation_id) IN (SELECT user_id, operation_id FROM excluded_collaboration_operations);

DELETE FROM legacy_records
WHERE source_table IN ('state.collaborations', 'state.collaboration_history',
  'state.webhook_subscriptions', 'state.webhook_batches', 'state.webhook_deliveries')
   OR (source_table = 'state.mcp_subscriptions' AND json_extract(body, '$.resource') = 'action-state://assigned')
   OR (source_table = 'state.operations'
      AND (user_id, source_key) IN (SELECT user_id, operation_id FROM excluded_collaboration_operations));

DROP VIEW excluded_collaboration_operations;
DROP INDEX legacy_history_by_collaboration;
DROP TABLE legacy_collaboration_links;
