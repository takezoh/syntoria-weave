ALTER TABLE migration_fences ADD COLUMN generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0);
