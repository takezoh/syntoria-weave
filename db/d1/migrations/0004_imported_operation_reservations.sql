INSERT INTO legacy_undo_candidates (user_id, operation_id, disposition, body)
SELECT user_id, source_key,
  CASE source_table WHEN 'state.operations' THEN 'archive_only' ELSE 'collaboration_receipt' END,
  NULL
FROM legacy_records
WHERE source_table IN ('state.operations', 'state.collaboration_history')
ORDER BY CASE source_table WHEN 'state.operations' THEN 0 ELSE 1 END
ON CONFLICT (user_id, operation_id) DO NOTHING;
