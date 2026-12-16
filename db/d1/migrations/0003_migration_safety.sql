CREATE TABLE migration_fences (
  user_id TEXT NOT NULL REFERENCES user_heads(user_id),
  epoch TEXT NOT NULL,
  released_at TEXT,
  evidence_sha256 TEXT,
  PRIMARY KEY (user_id, epoch),
  CHECK ((released_at IS NULL) = (evidence_sha256 IS NULL))
);

CREATE TABLE legacy_collaboration_links (
  user_id TEXT NOT NULL REFERENCES user_heads(user_id),
  collaboration_id TEXT NOT NULL,
  legacy_item_id TEXT,
  blocks_conversion INTEGER NOT NULL CHECK (blocks_conversion IN (0,1)),
  PRIMARY KEY (user_id, collaboration_id)
);
CREATE INDEX legacy_collaboration_by_item ON legacy_collaboration_links(user_id, legacy_item_id, collaboration_id);

CREATE TABLE legacy_undo_candidates (
  user_id TEXT NOT NULL REFERENCES user_heads(user_id),
  operation_id TEXT NOT NULL,
  disposition TEXT NOT NULL,
  body TEXT CHECK (body IS NULL OR json_valid(body)),
  PRIMARY KEY (user_id, operation_id),
  CHECK ((disposition = 'convertible') = (body IS NOT NULL))
);

ALTER TABLE operation_receipts ADD COLUMN legacy_undo_of TEXT;
CREATE UNIQUE INDEX legacy_operation_undo_once ON operation_receipts(user_id, legacy_undo_of) WHERE legacy_undo_of IS NOT NULL;

CREATE TABLE item_dead_letters (
  user_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  revision INTEGER NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 0),
  received_at TEXT NOT NULL,
  requested_at TEXT,
  enqueued_at TEXT,
  PRIMARY KEY (user_id, epoch, revision, attempt),
  FOREIGN KEY (user_id, revision) REFERENCES operation_receipts(user_id, revision),
  CHECK (enqueued_at IS NULL OR requested_at IS NOT NULL)
);

CREATE INDEX legacy_history_by_collaboration ON legacy_records(
  user_id, json_extract(body, '$.collaboration_id'), CAST(json_extract(body, '$.revision') AS INTEGER)
) WHERE source_table='state.collaboration_history';
