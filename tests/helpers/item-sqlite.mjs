export function sqliteBinding(sqlite) {
  return {
    withSession() { return this; },
    prepare(sql) {
      const bind = (...values) => ({
        first: async () => sqlite.prepare(sql).get(...values) ?? null,
        all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
        run: async () => sqlite.prepare(sql).run(...values),
        runInBatch() {
          const statement = sqlite.prepare(sql);
          return { success: true, results: statement.all(...values) };
        },
      });
      return { bind, ...bind() };
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(statement => statement.runInBatch());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
