import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { checkTypes, type CheckResult, type CheckType, type ErrorLog, type Measurement } from './types.js';
import type { ConfigUpdate } from './config.js';

mkdirSync(dirname(config.databasePath), { recursive: true });
const database = new Database(config.databasePath);
database.pragma('journal_mode = WAL');
database.pragma('foreign_keys = ON');
database.exec(`
  CREATE TABLE IF NOT EXISTS measurements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    check_type TEXT NOT NULL CHECK (check_type IN ('dns4', 'curl4', 'ping4')),
    success INTEGER NOT NULL CHECK (success IN (0, 1)),
    latency_ms REAL,
    detail TEXT NOT NULL,
    checked_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_measurements_checked_at ON measurements(checked_at);
  CREATE INDEX IF NOT EXISTS idx_measurements_type_checked_at ON measurements(check_type, checked_at);
  CREATE TABLE IF NOT EXISTS error_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    check_type TEXT NOT NULL CHECK (check_type IN ('dns4', 'curl4', 'ping4')),
    message TEXT NOT NULL,
    trace TEXT NOT NULL DEFAULT '{}',
    occurred_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_error_logs_occurred_at ON error_logs(occurred_at DESC);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);
try {
  database.exec("ALTER TABLE error_logs ADD COLUMN trace TEXT NOT NULL DEFAULT '{}'");
} catch {
  // Existing databases already have the trace column.
}

const insertMeasurement = database.prepare(`
  INSERT INTO measurements (check_type, success, latency_ms, detail, checked_at)
  VALUES (@checkType, @success, @latencyMs, @detail, @checkedAt)
`);
const insertError = database.prepare(`
  INSERT INTO error_logs (check_type, message, trace, occurred_at)
  VALUES (?, ?, ?, ?)
`);

export const TREND_SAMPLE_LIMIT = 600;

export function saveResult(result: CheckResult): number | undefined {
  const transaction = database.transaction(() => {
    insertMeasurement.run({ ...result, success: Number(result.success) });
    if (!result.success) {
      const inserted = insertError.run(
      result.checkType,
      result.detail,
      JSON.stringify(result.trace ?? {}),
      result.checkedAt,
      );
      return Number(inserted.lastInsertRowid);
    }
    return undefined;
  });
  return transaction();
}

export interface AvailabilityBucket {
  startAt: string;
  endAt: string;
  total: number;
  successful: number;
}

export function getMeasurements(since: string, until: string, maxSamples = TREND_SAMPLE_LIMIT): Measurement[] {
  const startMs = Date.parse(since);
  const endMs = Date.parse(until);
  const samplesPerType = Math.max(1, Math.floor(maxSamples / checkTypes.length));
  const bucketMs = (endMs - startMs) / samplesPerType;
  if (!Number.isFinite(bucketMs) || bucketMs <= 0) return [];

  // Select one raw measurement per time bucket and check type to keep long-range responses bounded.
  const rows = database.prepare(`
    WITH sampled AS (
      SELECT MAX(id) AS id
      FROM measurements
      WHERE checked_at >= @since AND checked_at < @until
      GROUP BY check_type,
        CAST(((julianday(checked_at) - julianday(@since)) * 86400000.0) / @bucketMs AS INTEGER)
    )
    SELECT m.id, m.check_type AS checkType, m.success, m.latency_ms AS latencyMs, m.detail, m.checked_at AS checkedAt
    FROM measurements m
    INNER JOIN sampled ON sampled.id = m.id
    ORDER BY m.checked_at ASC, m.id ASC
  `).all({ since, until, bucketMs }) as Array<Omit<Measurement, 'success'> & { success: number }>;
  return rows.map((row) => ({ ...row, success: Boolean(row.success) }));
}

export function getAvailabilityBuckets(since: string, until: string, bucketCount: number): Record<CheckType, AvailabilityBucket[]> {
  const startMs = Date.parse(since);
  const endMs = Date.parse(until);
  const bucketMs = (endMs - startMs) / bucketCount;
  const buckets = Object.fromEntries(checkTypes.map((checkType) => [checkType, Array.from({ length: bucketCount }, (_, index) => ({
    startAt: new Date(startMs + index * bucketMs).toISOString(),
    endAt: new Date(startMs + (index + 1) * bucketMs).toISOString(),
    total: 0,
    successful: 0,
  }))])) as Record<CheckType, AvailabilityBucket[]>;
  const rows = database.prepare(`
    SELECT check_type AS checkType, success, checked_at AS checkedAt
    FROM measurements WHERE checked_at >= ? AND checked_at < ?
  `).all(since, until) as Array<{ checkType: CheckType; success: number; checkedAt: string }>;

  rows.forEach((row) => {
    const index = Math.min(Math.floor((Date.parse(row.checkedAt) - startMs) / bucketMs), bucketCount - 1);
    if (index < 0) return;
    const bucket = buckets[row.checkType][index];
    bucket.total += 1;
    bucket.successful += row.success;
  });
  return buckets;
}

export function getLatest(): Measurement[] {
  const rows = database.prepare(`
    SELECT m.id, m.check_type AS checkType, m.success, m.latency_ms AS latencyMs, m.detail, m.checked_at AS checkedAt,
      (SELECT e.id FROM error_logs e WHERE e.check_type = m.check_type AND e.occurred_at = m.checked_at ORDER BY e.id DESC LIMIT 1) AS errorLogId
    FROM measurements m
    INNER JOIN (SELECT check_type, MAX(id) AS id FROM measurements GROUP BY check_type) latest ON latest.id = m.id
    ORDER BY m.check_type
  `).all() as Array<Omit<Measurement, 'success'> & { success: number; errorLogId: number | null }>;
  return rows.map((row) => ({ ...row, success: Boolean(row.success), errorLogId: row.errorLogId ?? undefined }));
}

export function getErrors(limit: number, checkType?: CheckType): ErrorLog[] {
  const query = checkType ? `
    SELECT id, check_type AS checkType, message, trace, occurred_at AS occurredAt
    FROM error_logs WHERE check_type = ? ORDER BY id DESC LIMIT ?
  ` : `
    SELECT id, check_type AS checkType, message, trace, occurred_at AS occurredAt
    FROM error_logs ORDER BY id DESC LIMIT ?
  `;
  const rows = (checkType
    ? database.prepare(query).all(checkType, limit)
    : database.prepare(query).all(limit)) as Array<Omit<ErrorLog, 'trace'> & { trace: string }>;
  return rows.map((row) => ({ ...row, trace: JSON.parse(row.trace) }));
}

export function getErrorById(id: number): ErrorLog | undefined {
  const row = database.prepare(`
    SELECT id, check_type AS checkType, message, trace, occurred_at AS occurredAt
    FROM error_logs WHERE id = ?
  `).get(id) as (Omit<ErrorLog, 'trace'> & { trace: string }) | undefined;
  return row ? { ...row, trace: JSON.parse(row.trace) } : undefined;
}

export function getSuccessRate(since: string, until: string): Record<CheckType, { total: number; successful: number }> {
  const rows = database.prepare(`
    SELECT check_type AS checkType, COUNT(*) AS total, SUM(success) AS successful
    FROM measurements WHERE checked_at >= ? AND checked_at < ? GROUP BY check_type
  `).all(since, until) as Array<{ checkType: CheckType; total: number; successful: number | null }>;
  return rows.reduce((result, row) => {
    result[row.checkType] = { total: row.total, successful: row.successful ?? 0 };
    return result;
  }, {} as Record<CheckType, { total: number; successful: number }>);
}

export function getSavedConfig(): Partial<ConfigUpdate> {
  const rows = database.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
  return rows.reduce((settings, row) => {
    if (row.key === 'dnsServer' || row.key === 'domain' || row.key === 'curlUrl') settings[row.key] = row.value;
    if (row.key === 'intervalSeconds') settings.intervalSeconds = Number(row.value);
    return settings;
  }, {} as Partial<ConfigUpdate>);
}

const upsertSetting = database.prepare(`
  INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`);

export function saveConfig(settings: ConfigUpdate): void {
  const savedAt = new Date().toISOString();
  const transaction = database.transaction(() => {
    Object.entries(settings).forEach(([key, value]) => upsertSetting.run(key, String(value), savedAt));
  });
  transaction();
}
