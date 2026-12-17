CREATE TABLE comments (
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (user_id, item_id, id),
  FOREIGN KEY (user_id, item_id) REFERENCES items(user_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX comments_timeline ON comments(user_id, item_id, created_at, revision, id);

INSERT INTO comments (user_id, item_id, id, created_at, revision, body)
SELECT user_id, item_id, id,
  COALESCE(CAST(json_extract(body, '$.created_at') AS TEXT), ''),
  revision, json_remove(body, '$.reply_to')
FROM thread_posts
ORDER BY json_extract(body, '$.created_at'), item_id, id;

DROP TABLE thread_posts;

DROP INDEX versions_by_revision;
ALTER TABLE item_versions RENAME TO item_versions_before_comments;

CREATE TABLE item_versions (
  user_id TEXT NOT NULL REFERENCES item_head(user_id),
  entity TEXT NOT NULL CHECK (entity IN ('items', 'comments', 'tags', 'assignments', 'perspectives')),
  entity_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (user_id, entity, entity_key)
);

INSERT INTO item_versions (user_id, entity, entity_key, revision)
SELECT user_id, CASE entity WHEN 'posts' THEN 'comments' ELSE entity END, entity_key, revision
FROM item_versions_before_comments;

DROP TABLE item_versions_before_comments;

CREATE INDEX versions_by_revision ON item_versions(user_id, revision);

UPDATE operation_receipts
SET delta = (
  SELECT json_group_array(
    CASE WHEN json_extract(entry.value, '$.table') = 'posts' THEN json_object(
      'table', 'comments',
      'before', CASE
        WHEN json_type(entry.value, '$.before') IS NULL OR json_type(entry.value, '$.before') = 'null' THEN json('null')
        ELSE json(json_remove(json_extract(entry.value, '$.before'), '$.reply_to'))
      END,
      'after', CASE
        WHEN json_type(entry.value, '$.after') IS NULL OR json_type(entry.value, '$.after') = 'null' THEN json('null')
        ELSE json(json_remove(json_extract(entry.value, '$.after'), '$.reply_to'))
      END
    )
    ELSE json(entry.value) END
  )
  FROM (SELECT value FROM json_each(operation_receipts.delta) ORDER BY key) AS entry
)
WHERE EXISTS (
  SELECT 1 FROM json_each(operation_receipts.delta)
  WHERE json_extract(value, '$.table') = 'posts'
);
