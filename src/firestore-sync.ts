import fs from 'fs';
import path from 'path';
import { initializeApp, getApps } from 'firebase/app';
import { getFirestore, doc, getDoc, setDoc } from 'firebase/firestore';
import Database from 'better-sqlite3';
import { decideUpload, chunkDocId, newGeneration } from './sync-guard.ts';

// Firestore hard limit: 1 MiB per document (1,048,576 bytes).
// The old code stored the WHOLE database in ONE document
// (backups/database_state). Once the data grew past ~1 MiB every
// backup failed silently and, on an ephemeral filesystem (Cloud Run /
// AI Studio), a restart restored the last old snapshot: new reports
// appeared "not saved" ("sembra pieno").
// Fix: store the JSON snapshot split into chunk documents of
// <= 700k characters each, plus a small manifest document.
// Legacy single-document backups are still readable.

const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
const CHUNK_CHARS = 700_000;
let firestoreDb: any = null;
let quotaExhaustedUntil = 0;
let syncTimeout: NodeJS.Timeout | null = null;
let lastSyncedUpdatedAt: string | null = null;

export interface CloudSyncStatus {
  configured: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  quotaPausedUntil: string | null;
  lastSnapshotBytes: number | null;
  lastChunks: number | null;
  lastSyncedUpdatedAt: string | null;
  conflict: string | null;
}
const status: CloudSyncStatus = {
  configured: fs.existsSync(configPath),
  lastAttemptAt: null, lastSuccessAt: null, lastError: null,
  quotaPausedUntil: null, lastSnapshotBytes: null, lastChunks: null,
  lastSyncedUpdatedAt: null, conflict: null,
};
export function getCloudSyncStatus(): CloudSyncStatus {
  return { ...status, configured: fs.existsSync(configPath), lastSyncedUpdatedAt,
    quotaPausedUntil: quotaExhaustedUntil > Date.now() ? new Date(quotaExhaustedUntil).toISOString() : null };
}

function getFirestoreInstance() {
  if (firestoreDb) return firestoreDb;
  try {
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const apps = getApps();
      const app = apps.length > 0 ? apps[0] : initializeApp({
        apiKey: config.apiKey, authDomain: config.authDomain,
        projectId: config.projectId, storageBucket: config.storageBucket,
        messagingSenderId: config.messagingSenderId, appId: config.appId,
      });
      firestoreDb = getFirestore(app, config.firestoreDatabaseId || undefined);
      return firestoreDb;
    }
    status.lastError = 'firebase-applet-config.json mancante: backup cloud non attivo';
  } catch (e: any) {
    status.lastError = `Init Firebase fallita: ${e?.message || e}`;
    console.error('[FirestoreSync] Failed to initialize Firebase:', e);
  }
  return null;
}

function restoreTables(dbPath: string, tables: Record<string, any[]>): void {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const sqlite = new Database(dbPath);
  try {
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = OFF');
    sqlite.transaction(() => {
      for (const [tableName, rows] of Object.entries(tables)) {
        try {
          sqlite.prepare(`DELETE FROM "${tableName}"`).run();
          if (Array.isArray(rows) && rows.length > 0) {
            const keys = Object.keys(rows[0]);
            const cols = keys.map(k => `"${k}"`).join(', ');
            const placeholders = keys.map(() => '?').join(', ');
            const stmt = sqlite.prepare(`INSERT OR REPLACE INTO "${tableName}" (${cols}) VALUES (${placeholders})`);
            for (const row of rows) stmt.run(...keys.map(k => row[k] !== undefined ? row[k] : null));
          }
        } catch (tableErr) {
          console.warn(`[FirestoreSync] Warning restoring table ${tableName}:`, tableErr);
        }
      }
    })();
    sqlite.pragma('foreign_keys = ON');
  } finally { sqlite.close(); }
}

export async function downloadDbFromFirestore(dbPath: string, force = false): Promise<boolean> {
  try {
    const db = getFirestoreInstance();
    if (!db) return false;
    const snap = await getDoc(doc(db, 'backups', 'database_state'));
    if (!snap.exists()) { console.log('[FirestoreSync] No remote backup found.'); return false; }
    const data = snap.data();
    if (!data) return false;
    let tables: Record<string, any[]> | null = null;
    if (data.version === 2 && typeof data.chunks === 'number') {
      let json = '';
      for (let i = 0; i < data.chunks; i++) {
        const chunkId = data.generation ? chunkDocId(data.generation, i) : `database_state_chunk_${i}`;
        const c = await getDoc(doc(db, 'backups', chunkId));
        if (!c.exists()) throw new Error(`Chunk backup mancante: ${i}/${data.chunks}`);
        json += c.data().data || '';
      }
      tables = JSON.parse(json);
    } else if (data.tables) {
      tables = data.tables; // legacy single-document backup
    }
    if (!tables) return false;
    restoreTables(dbPath, tables);
    lastSyncedUpdatedAt = data.updatedAt || null;
    status.conflict = null;
    console.log('[FirestoreSync] Database restored from Firestore backup.');
    return true;
  } catch (e: any) {
    status.lastError = `Ripristino cloud fallito: ${e?.message || e}`;
    console.error('[FirestoreSync] Error downloading DB from Firestore:', e);
    return false;
  }
}

export async function uploadDbToFirestore(dbPath: string, onBeforeUpload?: () => void): Promise<boolean> {
  status.lastAttemptAt = new Date().toISOString();
  try {
    if (onBeforeUpload) onBeforeUpload();
    const dbInstance = getFirestoreInstance();
    if (!dbInstance) return false;
    if (!fs.existsSync(dbPath)) { status.lastError = 'Database locale non trovato'; return false; }

    // Anti stale-instance guard: never overwrite a cloud snapshot
    // newer than the base this instance last downloaded/uploaded.
    const manifestSnap = await getDoc(doc(dbInstance, 'backups', 'database_state'));
    const remoteUpdatedAt = manifestSnap.exists() ? (manifestSnap.data()?.updatedAt || null) : null;
    const decision = decideUpload(remoteUpdatedAt, lastSyncedUpdatedAt);
    if (!decision.allow) {
      status.conflict = decision.reason;
      status.lastError = `Conflitto sincronizzazione: ${decision.reason}`;
      console.error('[FirestoreSync] Upload refused:', decision.reason);
      return false;
    }
    status.conflict = null;

    const sqlite = new Database(dbPath, { readonly: true });
    const tablesList = ['clients','client_machines','technicians','articles','companies',
      'reports','report_technicians','report_days','report_items',
      'appointments','technician_events','settings','deleted_records'];
    const tablesData: Record<string, any[]> = {};
    for (const t of tablesList) {
      try { tablesData[t] = sqlite.prepare(`SELECT * FROM "${t}"`).all(); }
      catch { tablesData[t] = []; }
    }
    sqlite.close();

    const json = JSON.stringify(tablesData);
    const chunks: string[] = [];
    for (let i = 0; i < json.length; i += CHUNK_CHARS) chunks.push(json.slice(i, i + CHUNK_CHARS));
    status.lastSnapshotBytes = Buffer.byteLength(json, 'utf8');
    status.lastChunks = chunks.length;

    // Write chunks first, manifest last: a reader never sees a
    // manifest pointing at half-written chunks of a newer snapshot.
    const generation = newGeneration();
    const updatedAt = new Date().toISOString();
    for (let i = 0; i < chunks.length; i++) {
      await setDoc(doc(dbInstance, 'backups', chunkDocId(generation, i)), { data: chunks[i], index: i, generation });
    }
    await setDoc(doc(dbInstance, 'backups', 'database_state'), {
      version: 2, chunks: chunks.length, bytes: status.lastSnapshotBytes,
      generation, updatedAt,
    });
    lastSyncedUpdatedAt = updatedAt;
    status.lastSuccessAt = new Date().toISOString();
    status.lastError = null;
    console.log(`[FirestoreSync] Backup uploaded: ${status.lastSnapshotBytes} bytes in ${chunks.length} chunk(s).`);
    return true;
  } catch (e: any) {
    const errMsg = e?.message || String(e);
    if (errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota limit exceeded') ||
        errMsg.includes('resource-exhausted') || e?.code === 8 || e?.code === 'resource-exhausted') {
      quotaExhaustedUntil = Date.now() + 3600 * 1000;
      status.lastError = 'Quota gratuita Firestore esaurita: backup cloud in pausa 1 ora';
      console.warn('[FirestoreSync] Firestore daily free quota exceeded. Cloud backup paused for 1 hour.');
    } else {
      status.lastError = `Backup cloud fallito: ${errMsg}`;
      console.error('[FirestoreSync] Error uploading DB to Firestore:', e);
    }
    return false;
  }
}

export function scheduleDbSync(dbPath: string, onBeforeUpload?: () => void) {
  if (Date.now() < quotaExhaustedUntil) return;
  if (syncTimeout) clearTimeout(syncTimeout);
  syncTimeout = setTimeout(() => {
    uploadDbToFirestore(dbPath, onBeforeUpload).catch(e => console.error('[FirestoreSync] Scheduled sync error:', e));
  }, 2000);
}

export async function forceSyncDbToFirestore(dbPath: string, onBeforeUpload?: () => void): Promise<boolean> {
  if (Date.now() < quotaExhaustedUntil) {
    status.lastError = 'Quota gratuita Firestore esaurita: backup cloud in pausa';
    console.warn('[FirestoreSync] Cloud sync skipped: quota exhausted.');
    return false;
  }
  return uploadDbToFirestore(dbPath, onBeforeUpload);
}
