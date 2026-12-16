CREATE TABLE item_subscriptions (
  user_id TEXT NOT NULL REFERENCES user_heads(user_id),
  id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  after_revision INTEGER NOT NULL CHECK (after_revision >= 0),
  receiver_id TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE item_deliveries (
  user_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  epoch TEXT NOT NULL,
  revision INTEGER NOT NULL,
  delivered_at TEXT NOT NULL,
  PRIMARY KEY (user_id, subscription_id, generation, epoch, revision),
  FOREIGN KEY (user_id, subscription_id) REFERENCES item_subscriptions(user_id, id),
  FOREIGN KEY (user_id, revision) REFERENCES operation_receipts(user_id, revision)
);
