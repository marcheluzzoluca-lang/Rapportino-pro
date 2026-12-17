// Server URL configuration + /api rewriting.
// Web (same origin): no base URL, behaviour unchanged.
// Mobile (Capacitor): if a server URL is configured in Settings, /api/*
// calls go there; if not, /api/* returns a clear 503 JSON so the app's
// existing offline fallbacks save everything locally (IndexedDB)
// instead of crashing or hanging.
import { Capacitor } from '@capacitor/core';

const KEY = 'rapportini_server_url';
export const isNativeApp = () => Capacitor.isNativePlatform();
export function getServerUrl(): string {
  try { return (localStorage.getItem(KEY) || '').replace(/\/+$/, ''); } catch { return ''; }
}
export function setServerUrl(url: string) {
  try {
    const clean = (url || '').trim().replace(/\/+$/, '');
    if (clean) localStorage.setItem(KEY, clean); else localStorage.removeItem(KEY);
  } catch {}
}

let installed = false;
export function installApiFetchInterceptor() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url.startsWith('/api/')) {
      const base = getServerUrl();
      if (base) return original(base + url, init);
      if (isNativeApp()) {
        return new Response(JSON.stringify({
          error: 'Server non configurato: dati salvati in locale sul telefono. Imposta l\'URL del server in Impostazioni per sincronizzare, oppure collega Dropbox per il backup.',
          offline: true,
        }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return original(input, init);
  };
}
