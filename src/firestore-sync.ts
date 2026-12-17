import fs from 'fs';
import path from 'path';
import { initializeApp, getApps } from 'firebase/app';
import { getFirestore, doc, getDoc, setDoc } from 'firebase/firestore';
import { decideUpload, chunkDocId, newGeneration } from './sync-guard.ts';
import {
  loadSyncBase, saveSyncBase, hashTables, readLocalTables,
  restoreTables, reconcileWithRemote,
} from './sync-reconcile.ts';

// Firestore hard limit: 1 MiB per document (1,048,576 bytes).
// The old code stored the WHOLE database in ONE document
// (backups/database_state). Once the data grew past ~1 MiB every
// backup failed silently and, on an ephemeral filesystem (Cloud Run /
// AI Studio), a restart restored the last old snapshot: new reports
// appeared "not saved" ("sembra pieno").
// Fix: store the JSON snapshot split into chunk documents of
// <= 700k characters each, plus a small manifest document.
// Legacy single-document backups are still readable.
//
// Anti-overwrite guard: an instance may upload only if the remote
// manifest is exactly its known sync base. The base is PERSISTED next
// to the DB file and reconciled at startup (see sync-reconcile.ts):
// keeping it only in memory, and skipping the restore when the DB
// file already exists in the deployed image, left the base null and
// made the guard refuse every upload forever.

const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
const CHUNK_CHARS = 700_000;
let firestoreDb: any = null;
let quotaExhaustedUntil = 0;
let syncTimeout: NodeJS.Timeout | null = null;
let lastSyncedUpdatedAt: string | null = null;
let baseLoadedFor: string | null = null;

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
  recovery: string | null;
}
const status: CloudSyncStatus = {
  configured: fs.existsSync(configPath),
  lastAttemptAt: null, lastSuccessAt: null, lastError: null,
  quotaPausedUntil: null, lastSnapshotBytes: null, lastChunks: null,
  lastSyncedUpdatedAt: null, conflict: null, recovery: null,
};
export function getCloudSyncStatus(): CloudSyncStatus {
  return { ...status, configured: fs.existsSync(configPath), lastSyncedUpdatedAt,
    quotaPausedUntil: quotaExhaustedUntil > Date.now() ? new Date(quotaExhaustedUntil).toISOString() : null };
}

// Load the persisted sync base for this DB file (survives restarts as
// long as the DB file does). Called before every guard decision so a
// fresh process never starts from "mai sincronizzata" when a base
// was recorded on disk.
function ensureBaseLoaded(dbPath: string): void {
  if (baseLoadedFor === dbPath && lastSyncedUpdatedAt) return;
  const base = loadSyncBase(dbPath);
  if (base.lastSyncedUpdatedAt) lastSyncedUpdatedAt = base.lastSyncedUpdatedAt;
  baseLoadedFor = dbPath;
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

interface RemoteSnapshot {
  updatedAt: string | null;
  tables: Record<string, any[]> | null;
}

async function fetchRemoteSnapshot(db: any): Promise<RemoteSnapshot | null> {
  const snap = await getDoc(doc(db, 'backups', 'database_state'));
  if (!snap.exists()) return null;
  const data = snap.data();
  if (!data) return null;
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
  return { updatedAt: data.updatedAt || null, tables };
}

export async function downloadDbFromFirestore(dbPath: string, force = false): Promise<boolean> {
  try {
    const db = getFirestoreInstance();
    if (!db) return false;
    const remote = await fetchRemoteSnapshot(db);
    if (!remote || !remote.tables) { console.log('[FirestoreSync] No remote backup found.'); return false; }
    restoreTables(dbPath, remote.tables);
    lastSyncedUpdatedAt = remote.updatedAt;
    baseLoadedFor = dbPath;
    saveSyncBase(dbPath, { lastSyncedUpdatedAt: remote.updatedAt, baseHash: hashTables(remote.tables) });
    status.conflict = null;
    console.log('[FirestoreSync] Database restored from Firestore backup.');
    return true;
  } catch (e: any) {
    status.lastError = `Ripristino cloud fallito: ${e?.message || e}`;
    console.error('[FirestoreSync] Error downloading DB from Firestore:', e);
    return false;
  }
}

// Startup / conflict reconciliation: make the local DB and the sync
// base consistent with the remote snapshot without ever discarding
// local writes (see sync-reconcile.ts for the three cases). Returns
// true when the instance is in sync with the remote snapshot and may
// upload again.
export async function reconcileCloudBase(dbPath: string): Promise<boolean> {
  try {
    const db = getFirestoreInstance();
    if (!db) return false;
    ensureBaseLoaded(dbPath);
    const remote = await fetchRemoteSnapshot(db);
    if (!remote || !remote.updatedAt || !remote.tables) {
      // No remote snapshot yet: first upload will create it.
      return true;
    }
    if (lastSyncedUpdatedAt === remote.updatedAt) return true;
    const result = reconcileWithRemote(dbPath, remote.updatedAt, remote.tables);
    lastSyncedUpdatedAt = result.base.lastSyncedUpdatedAt;
    baseLoadedFor = dbPath;
    status.conflict = null;
    if (result.action !== 'already-in-sync') {
      const insertedTotal = result.merge
        ? Object.values(result.merge.inserted).reduce((a, b) => a + b, 0)
        : 0;
      status.recovery =
        `Riconciliazione cloud all'avvio: ${result.action}` +
        (result.action === 'merged' ? ` (${insertedTotal} record recuperati dal cloud, scritture locali conservate)` : '') +
        `, base sincronizzata ${remote.updatedAt}`;
      console.log(`[FirestoreSync] ${status.recovery}`);
    }
    return true;
  } catch (e: any) {
    status.lastError = `Riconciliazione cloud fallita: ${e?.message || e}`;
    console.error('[FirestoreSync] Error reconciling cloud base:', e);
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
    ensureBaseLoaded(dbPath);

    // Anti stale-instance guard: never overwrite a cloud snapshot
    // newer than the base this instance last downloaded/uploaded.
    // On conflict, first try the safe recovery (restore if local is
    // untouched since its base, merge if it diverged): a healthy
    // instance must not stay blocked forever, and local writes made
    // while uploads were refused must not be lost.
    let manifestSnap = await getDoc(doc(dbInstance, 'backups', 'database_state'));
    let remoteUpdatedAt = manifestSnap.exists() ? (manifestSnap.data()?.updatedAt || null) : null;
    let decision = decideUpload(remoteUpdatedAt, lastSyncedUpdatedAt);
    if (!decision.allow) {
      console.warn('[FirestoreSync] Upload conflict, attempting reconciliation:', decision.reason);
      const reconciled = await reconcileCloudBase(dbPath);
      if (reconciled) {
        manifestSnap = await getDoc(doc(dbInstance, 'backups', 'database_state'));
        remoteUpdatedAt = manifestSnap.exists() ? (manifestSnap.data()?.updatedAt || null) : null;
        decision = decideUpload(remoteUpdatedAt, lastSyncedUpdatedAt);
      }
    }
    if (!decision.allow) {
      status.conflict = decision.reason;
      status.lastError = `Conflitto sincronizzazione: ${decision.reason}`;
      console.error('[FirestoreSync] Upload refused:', decision.reason);
      return false;
    }
    status.conflict = null;

    const tablesData = readLocalTables(dbPath);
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
    baseLoadedFor = dbPath;
    saveSyncBase(dbPath, { lastSyncedUpdatedAt: updatedAt, baseHash: hashTables(tablesData) });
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
