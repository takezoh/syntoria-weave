CREATE TABLE item_head (
  user_id TEXT PRIMARY KEY NOT NULL CHECK (length(user_id) BETWEEN 1 AND 512),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  epoch TEXT NOT NULL
);

CREATE UNIQUE INDEX singleton_item_head ON item_head((1));

CREATE TRIGGER protect_item_owner_insert BEFORE INSERT ON item_head
WHEN EXISTS (SELECT 1 FROM item_head)
BEGIN SELECT RAISE(ABORT, 'item owner is already bound'); END;

CREATE TRIGGER protect_item_owner_update BEFORE UPDATE OF user_id ON item_head
WHEN NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'item owner cannot change'); END;

CREATE TRIGGER protect_item_owner_delete BEFORE DELETE ON item_head
BEGIN SELECT RAISE(ABORT, 'item owner cannot be removed'); END;

CREATE TABLE item_credentials (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('web', 'mcp')),
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'bot')),
  version INTEGER NOT NULL CHECK (version > 0),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  can_write INTEGER NOT NULL CHECK (can_write IN (0, 1)),
  PRIMARY KEY (issuer, subject, channel),
  CHECK (channel = 'mcp' OR actor_kind = 'user'),
  CHECK ((actor_kind = 'bot') = (substr(subject, 1, 15) = 'access-service:'))
);

CREATE TRIGGER require_bound_item_owner BEFORE INSERT ON item_credentials
WHEN NOT EXISTS (SELECT 1 FROM item_head)
BEGIN SELECT RAISE(ABORT, 'bind the item owner before adding credentials'); END;

CREATE TABLE items (
  user_id TEXT NOT NULL REFERENCES item_head(user_id),
  id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('action', 'project')),
  parent_id TEXT,
  project_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'on-hold', 'completed', 'dropped')),
  title_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, parent_id) REFERENCES items(user_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (user_id, project_id) REFERENCES items(user_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (parent_id IS NULL OR parent_id <> id),
  CHECK (project_id IS NULL OR project_id <> id)
);

CREATE INDEX items_children ON items(user_id, parent_id, id);
CREATE INDEX items_members ON items(user_id, project_id, id);
CREATE UNIQUE INDEX project_root_names ON items(user_id, title_key)
  WHERE type = 'project' AND parent_id IS NULL;
CREATE UNIQUE INDEX project_child_names ON items(user_id, parent_id, title_key)
  WHERE type = 'project' AND parent_id IS NOT NULL;

CREATE TABLE thread_posts (
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  id TEXT NOT NULL,
  reply_to TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (user_id, item_id, id),
  FOREIGN KEY (user_id, item_id) REFERENCES items(user_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (user_id, item_id, reply_to) REFERENCES thread_posts(user_id, item_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (reply_to IS NULL OR reply_to <> id)
);

CREATE TABLE tags (
  user_id TEXT NOT NULL REFERENCES item_head(user_id),
  id TEXT NOT NULL,
  parent_id TEXT,
  title_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, parent_id) REFERENCES tags(user_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE INDEX tag_children ON tags(user_id, parent_id, id);
CREATE UNIQUE INDEX tag_root_names ON tags(user_id, title_key) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX tag_child_names ON tags(user_id, parent_id, title_key) WHERE parent_id IS NOT NULL;

CREATE TABLE tag_assignments (
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  PRIMARY KEY (user_id, item_id, tag_id),
  FOREIGN KEY (user_id, item_id) REFERENCES items(user_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (user_id, tag_id) REFERENCES tags(user_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX assignments_by_tag ON tag_assignments(user_id, tag_id, item_id);

CREATE TABLE perspectives (
  user_id TEXT NOT NULL REFERENCES item_head(user_id),
  id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (user_id, id)
);

CREATE TABLE operation_receipts (
  user_id TEXT NOT NULL REFERENCES item_head(user_id),
  operation_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  canonical_payload TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'bot')),
  committed_at TEXT NOT NULL,
  undo_of TEXT,
  delta TEXT NOT NULL CHECK (json_valid(delta)),
  PRIMARY KEY (user_id, operation_id),
  UNIQUE (user_id, revision),
  FOREIGN KEY (user_id, undo_of) REFERENCES operation_receipts(user_id, operation_id)
);

CREATE UNIQUE INDEX operation_undo_once ON operation_receipts(user_id, undo_of) WHERE undo_of IS NOT NULL;

CREATE TABLE item_outbox (
  user_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  epoch TEXT NOT NULL,
  enqueued_at TEXT,
  PRIMARY KEY (user_id, revision),
  FOREIGN KEY (user_id, revision) REFERENCES operation_receipts(user_id, revision)
);

CREATE INDEX pending_outbox ON item_outbox(user_id, revision) WHERE enqueued_at IS NULL;

CREATE TABLE legacy_records (
  user_id TEXT NOT NULL REFERENCES item_head(user_id),
  source_table TEXT NOT NULL,
  source_key TEXT NOT NULL,
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (user_id, source_table, source_key)
);

CREATE TABLE item_versions (
  user_id TEXT NOT NULL REFERENCES item_head(user_id),
  entity TEXT NOT NULL CHECK (entity IN ('items', 'posts', 'tags', 'assignments', 'perspectives')),
  entity_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (user_id, entity, entity_key)
);
CREATE INDEX versions_by_revision ON item_versions(user_id, revision);
