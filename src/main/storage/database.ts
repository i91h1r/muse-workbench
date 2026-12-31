import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openAppDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);

  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      group_name TEXT NOT NULL DEFAULT '默认分组',
      notes TEXT NOT NULL DEFAULT '',
      color_tag TEXT NOT NULL DEFAULT '#3b82f6',
      proxy_mode TEXT NOT NULL DEFAULT 'node',
      bound_node_name TEXT,
      manual_proxy_id TEXT,
      download_dir TEXT,
      muse_email TEXT,
      last_exit_ip TEXT,
      last_exit_country TEXT,
      last_latency_ms INTEGER,
      last_checked_at TEXT,
      health_status TEXT NOT NULL DEFAULT 'idle',
      health_message TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_active_at TEXT
    );

    CREATE TABLE IF NOT EXISTS node_sources (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      encrypted_subscription_url TEXT,
      encrypted_raw_yaml TEXT NOT NULL,
      node_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS manual_proxies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT,
      encrypted_password TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      account_name_snapshot TEXT NOT NULL,
      group_name_snapshot TEXT NOT NULL DEFAULT '默认分组',
      filename TEXT NOT NULL,
      file_path TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      media_type TEXT NOT NULL DEFAULT 'other',
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      source_url TEXT NOT NULL DEFAULT '',
      thumbnail_path TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      note TEXT NOT NULL DEFAULT '',
      missing_on_disk INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_assets_created_at ON assets(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_assets_account_id ON assets(account_id);
    CREATE INDEX IF NOT EXISTS idx_assets_media_type ON assets(media_type);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Additive schema migrations for existing Stage 1 databases
  const cols = db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>;
  const colSet = new Set(cols.map((c) => c.name));
  if (!colSet.has('last_exit_timezone')) {
    db.exec('ALTER TABLE accounts ADD COLUMN last_exit_timezone TEXT;');
  }
  if (!colSet.has('fingerprint_json')) {
    db.exec('ALTER TABLE accounts ADD COLUMN fingerprint_json TEXT;');
  }
  if (!colSet.has('download_dir')) {
    db.exec('ALTER TABLE accounts ADD COLUMN download_dir TEXT;');
  }
  if (!colSet.has('muse_email')) {
    db.exec('ALTER TABLE accounts ADD COLUMN muse_email TEXT;');
  }

  return db;
}
