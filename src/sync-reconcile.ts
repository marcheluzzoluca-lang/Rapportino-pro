// Reconciliation between the local SQLite database and the cloud
// snapshot, plus persistence of the sync base.
//
// Bug this fixes: the sync base (updatedAt of the snapshot this
// instance last downloaded/uploaded) was kept ONLY in memory, and the
// startup restore only ran when the DB file was missing. On Cloud Run
// the deployed image already contains storage/rapportini.db (it comes
// from the AI Studio project files), so the restore was skipped, the
// base stayed null ("mai sincronizzata") and the anti-overwrite guard
// refused every upload forever: new saves lived only on the ephemeral
// disk and were lost at restart. Same after any restart where the
// local DB file survives but the in-memory base does not.
//
// Fix:
// 1. The base is persisted next to the DB file (<db>.sync-base.json),
//    together with a hash of the table contents at that base, so it
//    survives process restarts as long as the DB file does.
// 2. At startup (and when an upload hits a conflict) the instance
//    reconciles with the remote snapshot:
//    - local contents identical to remote  -> adopt remote as base;
//    - local unchanged since its known base -> remote moved on alone:
//      restore remote wholesale, adopt it as base;
//    - local diverged (unknown base, e.g. DB baked into the image, or
//      local writes while remote also moved on) -> merge remote into
//      local (union by UUID, local version wins on the same record,
//      deletions honoured), adopt remote as base. The next upload
//      then publishes the merged state instead of being refused
//      forever or overwriting newer cloud data.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import Database from 'better-sqlite3';

export const SYNC_TABLES = ['clients', 'client_machines', 'technicians', 'articles', 'companies',
  'reports', 'report_technicians', 'report_days', 'report_items',
  'appointments', 'technician_events', 'settings', 'deleted_records'];

const UUID_TABLES = ['clients', 'technicians', 'articles', 'companies', 'reports']; // merge order handled in mergeRemoteIntoLocal

export interface SyncBase {
  lastSyncedUpdatedAt: string | null;
  baseHash: string | null;
}

export function baseFilePath(dbPath: string): string {
  return `${dbPath}.sync-base.json`;
}

export function loadSyncBase(dbPath: string): SyncBase {
  try {
    const raw = fs.readFileSync(baseFilePath(dbPath), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      lastSyncedUpdatedAt: parsed.lastSyncedUpdatedAt || null,
      baseHash: parsed.baseHash || null,
    };
  } catch {
    return { lastSyncedUpdatedAt: null, baseHash: null };
  }
}

export function saveSyncBase(dbPath: string, base: SyncBase): void {
  try {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${baseFilePath(dbPath)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(base), 'utf8');
    fs.renameSync(tmp, baseFilePath(dbPath));
  } catch (e) {
    console.warn('[SyncReconcile] Could not persist sync base:', e);
  }
}

function stableStringify(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

// Canonical hash of the synced tables: row order and key order do not
// matter, so a local DB and the JSON snapshot of the same data hash
// identically.
export function hashTables(tables: Record<string, any[]>): string {
  const canonical: Record<string, string[]> = {};
  for (const t of SYNC_TABLES) {
    const rows = Array.isArray(tables[t]) ? tables[t] : [];
    canonical[t] = rows.map(r => stableStringify(r)).sort();
  }
  return crypto.createHash('sha256').update(stableStringify(canonical)).digest('hex');
}

export function readLocalTables(dbPath: string): Record<string, any[]> {
  const tables: Record<string, any[]> = {};
  for (const t of SYNC_TABLES) tables[t] = [];
  if (!fs.existsSync(dbPath)) return tables;
  const sqlite = new Database(dbPath);
  try {
    sqlite.pragma('busy_timeout = 5000');
    for (const t of SYNC_TABLES) {
      try { tables[t] = sqlite.prepare(`SELECT * FROM "${t}"`).all(); }
      catch { tables[t] = []; }
    }
  } finally { sqlite.close(); }
  return tables;
}

function ensureTable(sqlite: any, tableName: string, rows: any[]): void {
  // On a truly fresh disk the schema may not exist yet when restoring:
  // the old restore silently skipped every table ("no such table")
  // and left an empty DB that could then be uploaded over the cloud
  // snapshot. Create the table from the snapshot columns instead.
  // No column type = no affinity, values stored as-is; "id" must be
  // INTEGER PRIMARY KEY so later inserts without id get one assigned.
  if (!Array.isArray(rows) || rows.length === 0) return;
  const keys = Object.keys(rows[0]);
  const cols = keys.map(k => {
    if (k === 'id') return '"id" INTEGER PRIMARY KEY';
    if (tableName === 'settings' && k === 'key') return '"key" TEXT PRIMARY KEY';
    return `"${k}"`;
  }).join(', ');
  sqlite.prepare(`CREATE TABLE IF NOT EXISTS "${tableName}" (${cols})`).run();
}

function insertRow(sqlite: any, tableName: string, row: Record<string, any>): number | null {
  const keys = Object.keys(row);
  const cols = keys.map(k => `"${k}"`).join(', ');
  const placeholders = keys.map(() => '?').join(', ');
  const info = sqlite.prepare(`INSERT OR REPLACE INTO "${tableName}" (${cols}) VALUES (${placeholders})`)
    .run(...keys.map(k => row[k] !== undefined ? row[k] : null));
  return typeof info.lastInsertRowid === 'number' ? info.lastInsertRowid : Number(info.lastInsertRowid);
}

export function restoreTables(dbPath: string, tables: Record<string, any[]>): void {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const sqlite = new Database(dbPath);
  try {
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('busy_timeout = 5000');
    sqlite.pragma('foreign_keys = OFF');
    sqlite.transaction(() => {
      for (const [tableName, rows] of Object.entries(tables)) {
        try {
          ensureTable(sqlite, tableName, rows);
          sqlite.prepare(`DELETE FROM "${tableName}"`).run();
          if (Array.isArray(rows)) {
            for (const row of rows) insertRow(sqlite, tableName, row);
          }
        } catch (tableErr) {
          console.warn(`[SyncReconcile] Warning restoring table ${tableName}:`, tableErr);
        }
      }
    })();
    sqlite.pragma('foreign_keys = ON');
  } finally { sqlite.close(); }
}

export interface MergeResult {
  inserted: Record<string, number>;
  deletedApplied: number;
}

// Union-merge the remote snapshot into the local DB. Records are
// matched by UUID where available; on the same record the LOCAL
// version wins (local writes made while uploads were blocked must
// not be lost). Remote-only records are inserted with foreign keys
// remapped to local ids. Deletions recorded on either side are
// honoured so merged records do not resurrect deleted ones.
export function mergeRemoteIntoLocal(dbPath: string, remote: Record<string, any[]>): MergeResult {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const sqlite = new Database(dbPath);
  const inserted: Record<string, number> = {};
  let deletedApplied = 0;
  try {
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('busy_timeout = 5000');
    sqlite.pragma('foreign_keys = OFF');
    sqlite.transaction(() => {
      for (const t of SYNC_TABLES) ensureTable(sqlite, t, remote[t] || []);

      const localRows = (t: string): any[] => {
        try { return sqlite.prepare(`SELECT * FROM "${t}"`).all(); } catch { return []; }
      };

      // Deletions union (entity = table name). 'ALL' wipe markers are
      // kept in the union but not applied per-record.
      const deletedUuids = new Map<string, Set<string>>();
      const seenDeletion = new Set<string>();
      for (const row of [...localRows('deleted_records'), ...(remote.deleted_records || [])]) {
        const key = `${row.entity}|${row.record_uuid || ''}|${row.record_id ?? ''}`;
        if (!seenDeletion.has(key)) {
          seenDeletion.add(key);
          const exists = localRows('deleted_records').some((r: any) =>
            r.entity === row.entity && (r.record_uuid || '') === (row.record_uuid || '') &&
            (r.record_id ?? null) === (row.record_id ?? null));
          if (!exists) {
            const { id, ...rest } = row;
            insertRow(sqlite, 'deleted_records', rest);
            inserted.deleted_records = (inserted.deleted_records || 0) + 1;
          }
        }
        if (row.record_uuid && row.record_uuid !== 'ALL') {
          if (!deletedUuids.has(row.entity)) deletedUuids.set(row.entity, new Set());
          deletedUuids.get(row.entity)!.add(String(row.record_uuid).toLowerCase());
        }
      }
      const deletedIds = new Map<string, Set<number>>();
      for (const row of [...localRows('deleted_records'), ...(remote.deleted_records || [])]) {
        if (!row.record_uuid && row.record_id !== null && row.record_id !== undefined && Number(row.record_id) > 0) {
          if (!deletedIds.has(row.entity)) deletedIds.set(row.entity, new Set());
          deletedIds.get(row.entity)!.add(Number(row.record_id));
        }
      }
      const isDeleted = (table: string, uuid: any, id?: any): boolean =>
        (!!uuid && (deletedUuids.get(table)?.has(String(uuid).toLowerCase()) ?? false)) ||
        (!uuid && id !== undefined && id !== null && (deletedIds.get(table)?.has(Number(id)) ?? false));

      // id maps remote id -> local id, per table
      const idMap = new Map<string, Map<number, number>>();
      const mapId = (table: string, remoteId: any): any => {
        if (remoteId === null || remoteId === undefined) return remoteId;
        return idMap.get(table)?.get(Number(remoteId)) ?? remoteId;
      };

      const naturalKey = (table: string, row: any): string | null => {
        if (table === 'articles' && row.code) return `code:${String(row.code).trim().toUpperCase()}`;
        if (table === 'technicians' && row.code) return `code:${String(row.code).trim().toLowerCase()}`;
        if ((table === 'clients' || table === 'companies' || table === 'technicians') && row.name) {
          return `name:${String(row.name).trim().toLowerCase()}`;
        }
        return null;
      };

      const mergeUuidTable = (table: string) => {
      const local = localRows(table);
      const byUuid = new Map<string, any>();
      const byNatural = new Map<string, any>();
      const byId = new Map<number, any>();
      for (const r of local) {
        if (r.uuid) byUuid.set(String(r.uuid).toLowerCase(), r);
        const nk = naturalKey(table, r);
        if (nk && !byNatural.has(nk)) byNatural.set(nk, r);
        if (r.id !== undefined && r.id !== null) byId.set(Number(r.id), r);
      }
      const tableMap = new Map<number, number>();
      idMap.set(table, tableMap);

      // Apply deletions to local copies first.
      for (const r of local) {
        if (isDeleted(table, r.uuid, r.id)) {
          sqlite.prepare(`DELETE FROM "${table}" WHERE id = ?`).run(r.id);
          deletedApplied++;
          if (r.uuid) byUuid.delete(String(r.uuid).toLowerCase());
          byId.delete(Number(r.id));
        }
      }

      for (const row of remote[table] || []) {
        if (isDeleted(table, row.uuid, row.id)) continue;
        const existing = (row.uuid && byUuid.get(String(row.uuid).toLowerCase())) ||
          (naturalKey(table, row) ? byNatural.get(naturalKey(table, row)!) : undefined) ||
          (!row.uuid && row.id !== undefined ? byId.get(Number(row.id)) : undefined);
        if (existing) {
          if (row.id !== undefined && row.id !== null) tableMap.set(Number(row.id), Number(existing.id));
          continue; // local version wins
        }
        const { id: remoteId, ...rest } = row;
        if (table === 'reports') {
          rest.client_id = mapId('clients', rest.client_id);
          rest.technician_id = mapId('technicians', rest.technician_id);
          rest.company_id = mapId('companies', rest.company_id);
          rest.machine_id = mapId('client_machines', rest.machine_id);
        }
        const newId = insertRow(sqlite, table, rest);
        if (remoteId !== undefined && remoteId !== null && newId !== null) {
          tableMap.set(Number(remoteId), newId);
        }
        inserted[table] = (inserted[table] || 0) + 1;
      }
      };

      // Parents first, then machines (reports reference them), then reports.
      for (const table of ['clients', 'technicians', 'articles', 'companies']) mergeUuidTable(table);
      // client_machines: no UUID, match by remapped client + identity fields
      {
        const local = localRows('client_machines');
        const keyOf = (r: any) => `${r.client_id ?? ''}|${(r.brand || '').trim().toLowerCase()}|${(r.type || '').trim().toLowerCase()}|${(r.serial_number || '').trim().toLowerCase()}`;
        const byKey = new Map<string, any>();
        for (const r of local) if (!byKey.has(keyOf(r))) byKey.set(keyOf(r), r);
        const tableMap = new Map<number, number>();
        idMap.set('client_machines', tableMap);
        for (const row of remote.client_machines || []) {
          const remapped = { ...row, client_id: mapId('clients', row.client_id) };
          const existing = byKey.get(keyOf(remapped));
          if (existing) {
            if (row.id !== undefined && row.id !== null) tableMap.set(Number(row.id), Number(existing.id));
            continue;
          }
          const { id: remoteId, ...rest } = remapped;
          const newId = insertRow(sqlite, 'client_machines', rest);
          if (remoteId !== undefined && remoteId !== null && newId !== null) tableMap.set(Number(remoteId), newId);
          inserted.client_machines = (inserted.client_machines || 0) + 1;
        }
      }

      mergeUuidTable('reports');

      // Child tables: insert remote rows, remapping parent ids,
      // skipping exact duplicates already present locally.
      const childSpecs: Array<{ table: string; remap: Record<string, string> }> = [
        { table: 'report_days', remap: { report_id: 'reports' } },
        { table: 'report_items', remap: { report_id: 'reports', article_id: 'articles' } },
        { table: 'report_technicians', remap: { report_id: 'reports', technician_id: 'technicians' } },
        { table: 'technician_events', remap: { report_id: 'reports', technician_id: 'technicians' } },
        { table: 'appointments', remap: {} },
      ];
      for (const { table, remap } of childSpecs) {
        const local = localRows(table);
        const seen = new Set(local.map((r: any) => {
          const { id, ...rest } = r;
          return stableStringify(rest);
        }));
        for (const row of remote[table] || []) {
          if ('report_id' in row) {
            const parent = (remote.reports || []).find((r: any) => Number(r.id) === Number(row.report_id));
            if (parent && isDeleted('reports', parent.uuid, parent.id)) continue;
            if (!parent && isDeleted('reports', null, row.report_id)) continue;
          }
          const { id: _remoteId, ...rest } = row;
          for (const [col, parent] of Object.entries(remap)) {
            if (col in rest) rest[col] = mapId(parent, rest[col]);
          }
          const key = stableStringify(rest);
          if (seen.has(key)) continue;
          seen.add(key);
          insertRow(sqlite, table, rest);
          inserted[table] = (inserted[table] || 0) + 1;
        }
      }

      // Settings: local wins, fill in missing keys only.
      {
        const localKeys = new Set(localRows('settings').map((r: any) => r.key));
        for (const row of remote.settings || []) {
          if (!localKeys.has(row.key)) {
            insertRow(sqlite, 'settings', row);
            inserted.settings = (inserted.settings || 0) + 1;
          }
        }
      }
    })();
    sqlite.pragma('foreign_keys = ON');
  } finally { sqlite.close(); }
  return { inserted, deletedApplied };
}

export interface ReconcileResult {
  action: 'already-in-sync' | 'adopted-identical' | 'restored-remote' | 'merged';
  base: SyncBase;
  merge?: MergeResult;
}

// Reconcile the local DB with a downloaded remote snapshot and adopt
// the remote updatedAt as the sync base. Caller guarantees the remote
// snapshot is not the one already recorded as base (or handles that).
export function reconcileWithRemote(
  dbPath: string,
  remoteUpdatedAt: string,
  remoteTables: Record<string, any[]>,
): ReconcileResult {
  const currentBase = loadSyncBase(dbPath);
  if (currentBase.lastSyncedUpdatedAt === remoteUpdatedAt) {
    return { action: 'already-in-sync', base: currentBase };
  }
  const localTables = readLocalTables(dbPath);
  const localHash = hashTables(localTables);
  const remoteHash = hashTables(remoteTables);

  if (localHash === remoteHash) {
    const base = { lastSyncedUpdatedAt: remoteUpdatedAt, baseHash: remoteHash };
    saveSyncBase(dbPath, base);
    return { action: 'adopted-identical', base };
  }

  if (currentBase.baseHash && localHash === currentBase.baseHash) {
    // Local DB untouched since its base: the remote simply moved on
    // (e.g. another instance uploaded during a deploy overlap).
    restoreTables(dbPath, remoteTables);
    const base = { lastSyncedUpdatedAt: remoteUpdatedAt, baseHash: remoteHash };
    saveSyncBase(dbPath, base);
    return { action: 'restored-remote', base };
  }

  // Diverged or unknown base (DB baked into the image, writes made
  // while uploads were refused, ...): merge, never discard.
  const merge = mergeRemoteIntoLocal(dbPath, remoteTables);
  const mergedHash = hashTables(readLocalTables(dbPath));
  const base = { lastSyncedUpdatedAt: remoteUpdatedAt, baseHash: mergedHash };
  saveSyncBase(dbPath, base);
  return { action: 'merged', base, merge };
}
