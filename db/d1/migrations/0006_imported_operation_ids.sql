CREATE TABLE imported_operation_ids (
  user_id TEXT NOT NULL REFERENCES item_head(user_id),
  operation_id TEXT NOT NULL,
  PRIMARY KEY (user_id, operation_id)
);

INSERT INTO imported_operation_ids (user_id, operation_id)
SELECT user_id, operation_id FROM legacy_undo_candidates
UNION
SELECT user_id, source_key FROM legacy_records WHERE source_table = 'state.operations';

DELETE FROM legacy_records WHERE source_table = 'state.operations';
DROP TABLE legacy_undo_candidates;
DROP INDEX legacy_operation_undo_once;
ALTER TABLE operation_receipts DROP COLUMN legacy_undo_of;
