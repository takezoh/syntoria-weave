export type ItemEvent = Readonly<{ user_id: string; epoch: string; revision: number }>;

export type ItemDestination = Readonly<{ id: string; generation: number; receiver_id: string }>;

export function bindItemEvents(db: D1Database) {
  const primary = () => db.withSession('first-primary');
  return {
    async pending(user: string) {
      const rows = await primary().prepare(`SELECT o.user_id, o.epoch, o.revision FROM item_outbox o
        JOIN user_heads h ON h.user_id=o.user_id AND h.epoch=o.epoch
        WHERE o.user_id=? AND o.enqueued_at IS NULL ORDER BY o.revision LIMIT 8`).bind(user).all<ItemEvent>();
      return rows.results;
    },
    async markEnqueued(event: ItemEvent, now: string) {
      await primary().prepare(`UPDATE item_outbox SET enqueued_at=? WHERE user_id=? AND epoch=? AND revision=?
        AND enqueued_at IS NULL`).bind(now, event.user_id, event.epoch, event.revision).run();
    },
    async destinations(event: ItemEvent) {
      const rows = await primary().prepare(`SELECT s.id, s.generation, s.receiver_id FROM item_subscriptions s
        JOIN user_heads h ON h.user_id=s.user_id AND h.epoch=?
        JOIN item_outbox o ON o.user_id=s.user_id AND o.epoch=h.epoch AND o.revision=?
        WHERE s.user_id=? AND s.enabled=1 AND s.after_revision < o.revision AND NOT EXISTS (
          SELECT 1 FROM item_deliveries d WHERE d.user_id=s.user_id AND d.subscription_id=s.id
            AND d.generation=s.generation AND d.epoch=o.epoch AND d.revision=o.revision
        ) ORDER BY s.id LIMIT 17`).bind(event.epoch, event.revision, event.user_id).all<ItemDestination>();
      return rows.results;
    },
    async active(event: ItemEvent, target: ItemDestination) {
      return await primary().prepare(`SELECT 1 AS allowed FROM item_subscriptions s
        JOIN user_heads h ON h.user_id=s.user_id AND h.epoch=?
        WHERE s.user_id=? AND s.id=? AND s.generation=? AND s.receiver_id=? AND s.enabled=1
        AND s.after_revision < ? AND NOT EXISTS (
          SELECT 1 FROM item_deliveries d WHERE d.user_id=s.user_id AND d.subscription_id=s.id AND
            d.generation=s.generation AND d.epoch=? AND d.revision=?
        )`).bind(event.epoch, event.user_id, target.id, target.generation, target.receiver_id, event.revision,
          event.epoch, event.revision).first() !== null;
    },
    async markDelivered(event: ItemEvent, target: ItemDestination, now: string) {
      await primary().prepare(`INSERT INTO item_deliveries (user_id, subscription_id, generation, epoch, revision, delivered_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(user_id, subscription_id, generation, epoch, revision) DO NOTHING`)
        .bind(event.user_id, target.id, target.generation, event.epoch, event.revision, now).run();
    },
  };
}
