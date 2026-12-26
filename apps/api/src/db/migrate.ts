import { readFileSync } from 'node:fs';

import type Database from 'better-sqlite3';

const migrations = [
  {
    name: '001_initial.sql',
    sql: readFileSync(new URL('./migrations/001_initial.sql', import.meta.url), 'utf8')
  },
  {
    name: '002_media_cleanup.sql',
    sql: readFileSync(new URL('./migrations/002_media_cleanup.sql', import.meta.url), 'utf8')
  },
  {
    name: '003_three_open_meetings.sql',
    sql: readFileSync(new URL('./migrations/003_three_open_meetings.sql', import.meta.url), 'utf8')
  },
  {
    name: '004_screen_moq.sql',
    sql: readFileSync(new URL('./migrations/004_screen_moq.sql', import.meta.url), 'utf8')
  },
  {
    name: '005_accounts_and_personal_devices.sql',
    sql: readFileSync(new URL('./migrations/005_accounts_and_personal_devices.sql', import.meta.url), 'utf8')
  },
  {
    name: '006_single_meeting_host.sql',
    sql: readFileSync(new URL('./migrations/006_single_meeting_host.sql', import.meta.url), 'utf8')
  }
] as const;

export function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const applied = db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?');
  const recordMigration = db.prepare(
    'INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)'
  );

  const runPendingMigrations = db.transaction(() => {
    for (const migration of migrations) {
      if (applied.get(migration.name)) continue;
      db.exec(migration.sql);
      recordMigration.run(migration.name, Date.now());
    }
  });

  runPendingMigrations();
}
