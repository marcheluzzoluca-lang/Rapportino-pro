// Dropbox sync (plan B / extra backup): local-first.
// - Every saved report is queued locally (IndexedDB) immediately.
// - When online and Dropbox is connected, the queue uploads ONE JSON
//   file per report revision to the app folder:
//     /rapportini/<uuid-o-id>__<timestamp>.json   (never overwrites)
//   plus a full archive backup:
//     /archivio/archivio__<timestamp>.json
//   Inside an "App folder" Dropbox app these land in
//   Dropbox/Apps/<nome-app>/rapportini/... and .../archivio/...
// - OAuth 2.0 authorization-code + PKCE, token_access_type=offline
//   (refresh token). No app secret needed. The user creates their own
//   Dropbox app and pastes its App key (client id) in Settings, then
//   authorizes and pastes the code Dropbox shows (no redirect URI to
//   register, works identically on Android, iOS and web).
// - Tokens are kept in Capacitor Preferences on native (app-private
//   storage) and localStorage on web. They are NOT encrypted at rest
//   by this module; disconnecting revokes locally and the user can
//   revoke in Dropbox > Settings > Connected apps.
import { Preferences } from '@capacitor/preferences';
import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { getLocalItem, setLocalItem, loadInitialAppState } from './offline-storage';

const PREF = {
  clientId: 'dropbox_client_id',
  refresh: 'dropbox_refresh_token',
  verifier: 'dropbox_pkce_verifier',
  lastArchive: 'dropbox_last_archive_at',
};
const QUEUE_KEY = 'dropbox_sync_queue';
const SCOPES = 'files.content.write files.metadata.read account_info.read';

export interface DropboxQueueItem {
  id: string; kind: 'report' | 'archive'; path: string; payload: any;
  queuedAt: string; attempts: number; lastError?: string;
}
export interface DropboxStatus {
  configured: boolean; connected: boolean; pending: number;
  lastError: string | null; lastUploadAt: string | null; syncing: boolean;
}
let status: DropboxStatus = { configured: false, connected: false, pending: 0, lastError: null, lastUploadAt: null, syncing: false };
const listeners = new Set<(s: DropboxStatus) => void>();
function emit() { listeners.forEach(l => { try { l({ ...status }); } catch {} }); }
export function onDropboxStatus(l: (s: DropboxStatus) => void) { listeners.add(l); l({ ...status }); return () => { listeners.delete(l); }; }
export function getDropboxStatus() { return { ...status }; }

async function prefGet(k: string) { try { return (await Preferences.get({ key: k })).value; } catch { return null; } }
async function prefSet(k: string, v: string | null) {
  try { if (v) await Preferences.set({ key: k, value: v }); else await Preferences.remove({ key: k }); } catch {}
}

export async function refreshDropboxStatus() {
  const [cid, refresh, queue] = await Promise.all([prefGet(PREF.clientId), prefGet(PREF.refresh), getQueue()]);
  status = { ...status, configured: !!cid, connected: !!refresh, pending: queue.length };
  emit(); return { ...status };
}
export async function getDropboxClientId() { return (await prefGet(PREF.clientId)) || ''; }
export async function setDropboxClientId(id: string) { await prefSet(PREF.clientId, id.trim() || null); await refreshDropboxStatus(); }
export async function disconnectDropbox() {
  await prefSet(PREF.refresh, null); await prefSet(PREF.verifier, null);
  status = { ...status, connected: false, lastError: null }; emit();
}

function b64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export async function startDropboxConnect(): Promise<string> {
  const clientId = await getDropboxClientId();
  if (!clientId) throw new Error('Inserisci prima l\'App key (client id) della tua app Dropbox.');
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = b64url(new Uint8Array(digest));
  await prefSet(PREF.verifier, verifier);
  const url = 'https://www.dropbox.com/oauth2/authorize?' + new URLSearchParams({
    client_id: clientId, response_type: 'code', token_access_type: 'offline',
    code_challenge: challenge, code_challenge_method: 'S256', scope: SCOPES,
  }).toString();
  if (Capacitor.isNativePlatform()) await Browser.open({ url });
  else window.open(url, '_blank');
  return url;
}
export async function finishDropboxConnect(code: string) {
  const clientId = await getDropboxClientId();
  const verifier = await prefGet(PREF.verifier);
  if (!clientId || !verifier) throw new Error('Sessione di collegamento scaduta: premi di nuovo "Collega Dropbox".');
  const res = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: code.trim(), grant_type: 'authorization_code',
      client_id: clientId, code_verifier: verifier,
    }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.refresh_token) throw new Error(data.error_description || data.error || 'Codice Dropbox non valido o scaduto.');
  await prefSet(PREF.refresh, data.refresh_token);
  await prefSet(PREF.verifier, null);
  status = { ...status, connected: true, lastError: null }; emit();
  await processDropboxQueue();
}

let accessToken: { value: string; expiresAt: number } | null = null;
async function getAccessToken(): Promise<string> {
  if (accessToken && accessToken.expiresAt > Date.now() + 60_000) return accessToken.value;
  const [clientId, refresh] = await Promise.all([getDropboxClientId(), prefGet(PREF.refresh)]);
  if (!clientId || !refresh) throw new Error('Dropbox non collegato.');
  const res = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(data.error_description || 'Token Dropbox scaduto/revocato: ricollega Dropbox.');
  accessToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 14400) * 1000 };
  return accessToken.value;
}

async function getQueue(): Promise<DropboxQueueItem[]> {
  const q = await getLocalItem<DropboxQueueItem[]>(QUEUE_KEY);
  return Array.isArray(q) ? q : [];
}
async function saveQueue(q: DropboxQueueItem[]) {
  await setLocalItem(QUEUE_KEY, q);
  status = { ...status, pending: q.length }; emit();
}
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export async function queueReportForDropbox(report: any) {
  if (!report) return;
  const stableId = String(report.uuid || report.id || 'senza-id').replace(/[^\w.-]/g, '_');
  const item: DropboxQueueItem = {
    id: `${stableId}__${Date.now()}`, kind: 'report',
    path: `/rapportini/${stableId}__${stamp()}.json`,
    payload: { tipo: 'rapportino', salvatoIl: new Date().toISOString(), rapportino: report },
    queuedAt: new Date().toISOString(), attempts: 0,
  };
  const q = await getQueue(); q.push(item); await saveQueue(q);
  processDropboxQueue().catch(() => {});
}
export async function queueArchiveBackup(reason = 'manuale') {
  const state = await loadInitialAppState();
  const item: DropboxQueueItem = {
    id: `archivio__${Date.now()}`, kind: 'archive',
    path: `/archivio/archivio__${stamp()}.json`,
    payload: { tipo: 'archivio', motivo: reason, salvatoIl: new Date().toISOString(),
      reports: state.reports, clients: state.clients, technicians: state.technicians,
      articles: state.articles, companies: state.companies, settings: state.settings },
    queuedAt: new Date().toISOString(), attempts: 0,
  };
  const q = await getQueue(); q.push(item); await saveQueue(q);
  await prefSet(PREF.lastArchive, new Date().toISOString());
  return processDropboxQueue();
}
export async function maybeAutoArchiveBackup() {
  const last = await prefGet(PREF.lastArchive);
  const connected = !!(await prefGet(PREF.refresh));
  if (!connected) return;
  if (!last || Date.now() - new Date(last).getTime() > 24 * 3600 * 1000) {
    queueArchiveBackup('automatico-giornaliero').catch(() => {});
  }
}

async function uploadJson(path: string, payload: any) {
  const token = await getAccessToken();
  const res = await fetch('https://content.dropboxapi.com/2/files/upload', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      // add + autorename: a revision never overwrites another device's file
      'Dropbox-API-Arg': JSON.stringify({ path, mode: 'add', autorename: true, mute: true }),
    },
    body: JSON.stringify(payload, null, 2),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Upload Dropbox fallito (${res.status}): ${t.slice(0, 200)}`);
  }
}

export async function processDropboxQueue(): Promise<DropboxStatus> {
  if (status.syncing) return { ...status };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ...status };
  const connected = !!(await prefGet(PREF.refresh));
  if (!connected) { await refreshDropboxStatus(); return { ...status }; }
  status = { ...status, syncing: true }; emit();
  try {
    let q = await getQueue();
    const remaining: DropboxQueueItem[] = [];
    for (const item of q) {
      try {
        await uploadJson(item.path, item.payload);
        status = { ...status, lastUploadAt: new Date().toISOString(), lastError: null };
      } catch (e: any) {
        item.attempts += 1; item.lastError = e?.message || String(e);
        remaining.push(item);
        status = { ...status, lastError: item.lastError };
        // keep order, retry the rest next time (backoff by caller/online event)
        remaining.push(...q.slice(q.indexOf(item) + 1));
        break;
      }
    }
    await saveQueue(remaining);
  } finally {
    status = { ...status, syncing: false }; emit();
  }
  return { ...status };
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { processDropboxQueue().catch(() => {}); });
}
