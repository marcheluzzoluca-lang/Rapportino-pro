import React, { useEffect, useState } from 'react';
import { Cloud, CloudOff, RefreshCw, Archive } from 'lucide-react';
import { Button, Input } from './UI';
import { getServerUrl, setServerUrl, isNativeApp } from '../lib/api-config';
import {
  DropboxStatus, onDropboxStatus, refreshDropboxStatus, getDropboxClientId,
  setDropboxClientId, startDropboxConnect, finishDropboxConnect,
  disconnectDropbox, processDropboxQueue, queueArchiveBackup,
} from '../lib/dropbox-sync';

// Server URL + Dropbox backup settings (mobile / plan B).
export const DropboxSettings = ({ setAlertConfig }: { setAlertConfig: (c: any) => void }) => {
  const [serverUrl, setServerUrlState] = useState(getServerUrl());
  const [clientId, setClientIdState] = useState('');
  const [code, setCode] = useState('');
  const [awaitingCode, setAwaitingCode] = useState(false);
  const [st, setSt] = useState<DropboxStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const off = onDropboxStatus(setSt);
    refreshDropboxStatus();
    getDropboxClientId().then(setClientIdState);
    return () => { off(); };
  }, []);

  const alert = (title: string, message: string) => setAlertConfig({ isOpen: true, title, message });
  const run = async (fn: () => Promise<any>, okMsg?: string) => {
    setBusy(true);
    try { await fn(); if (okMsg) alert('Fatto', okMsg); }
    catch (e: any) { alert('Errore', e?.message || String(e)); }
    finally { setBusy(false); refreshDropboxStatus(); }
  };

  return (
    <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-100 dark:border-slate-800 flex flex-col gap-4">
      <div className="flex items-center gap-3">
        {st?.connected ? <Cloud size={20} className="text-sky-500" /> : <CloudOff size={20} className="text-slate-400" />}
        <div>
          <p className="text-sm font-bold">Backup Dropbox e server</p>
          <p className="text-xs text-slate-500">
            {st?.connected
              ? `Dropbox collegato · in attesa: ${st.pending}${st.lastUploadAt ? ` · ultimo invio ${new Date(st.lastUploadAt).toLocaleString('it-IT')}` : ''}`
              : 'Dropbox non collegato: i dati restano salvati in locale sul dispositivo.'}
          </p>
          {st?.lastError && <p className="text-xs text-rose-500">Ultimo errore: {st.lastError}</p>}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <label className="text-xs font-bold uppercase tracking-wider text-slate-400">URL server Rapportini (opzionale{isNativeApp() ? '' : ', solo app mobile'})</label>
        <div className="flex gap-2">
          <Input value={serverUrl} onChange={(e: any) => setServerUrlState(e.target.value)}
            placeholder="https://tuo-server.example" className="flex-1" />
          <Button disabled={busy} onClick={() => run(async () => setServerUrl(serverUrl), 'URL server salvato. Riavvia l\'app per applicarlo ovunque.')}>Salva</Button>
        </div>
        <p className="text-xs text-slate-500">Vuoto = app completamente locale/offline. Login locale, rapportini, clienti e PDF continuano a funzionare; traduzione, email ed export server richiedono il server.</p>
      </div>

      <div className="h-px bg-slate-100 dark:bg-slate-800" />

      <div className="flex flex-col gap-2">
        <label className="text-xs font-bold uppercase tracking-wider text-slate-400">App key Dropbox (client id)</label>
        <div className="flex gap-2">
          <Input value={clientId} onChange={(e: any) => setClientIdState(e.target.value)}
            placeholder="App key della tua app Dropbox" className="flex-1" />
          <Button disabled={busy} onClick={() => run(async () => setDropboxClientId(clientId), 'App key salvata.')}>Salva</Button>
        </div>
        <p className="text-xs text-slate-500">Crea gratis un'app su dropbox.com/developers/apps: Scoped access → App folder → permessi files.content.write, files.metadata.read, account_info.read. I file finiranno in Dropbox/Apps/&lt;nome app&gt;/.</p>
      </div>

      {!st?.connected && (
        <Button disabled={busy || !clientId} onClick={() => run(async () => { await setDropboxClientId(clientId); await startDropboxConnect(); setAwaitingCode(true); })}>
          1. Collega Dropbox (si apre il browser)
        </Button>
      )}
      {!st?.connected && awaitingCode && (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-slate-500">Autorizza su Dropbox, copia il codice mostrato e incollalo qui:</p>
          <div className="flex gap-2">
            <Input value={code} onChange={(e: any) => setCode(e.target.value)} placeholder="Codice Dropbox" className="flex-1" />
            <Button disabled={busy || !code.trim()} onClick={() => run(async () => { await finishDropboxConnect(code); setCode(''); setAwaitingCode(false); }, 'Dropbox collegato. I rapportini in attesa vengono inviati ora.')}>
              2. Conferma codice
            </Button>
          </div>
        </div>
      )}

      {st?.connected && (
        <div className="flex flex-col gap-2">
          <Button disabled={busy || st.syncing} onClick={() => run(async () => {
            const s = await processDropboxQueue();
            if (s.pending > 0) throw new Error(s.lastError || `${s.pending} file ancora in attesa (rete?)`);
          }, 'Tutti i file in attesa sono stati inviati su Dropbox.')}>
            <RefreshCw size={16} /> Invia ora ({st.pending} in attesa)
          </Button>
          <Button disabled={busy} onClick={() => run(async () => {
            const s = await queueArchiveBackup('manuale');
            if (s.pending > 0 && s.lastError) throw new Error(s.lastError);
          }, 'Backup archivio inviato (o in coda se sei offline).')}>
            <Archive size={16} /> Backup archivio completo su Dropbox
          </Button>
          <button className="text-xs text-rose-500 font-bold self-start" disabled={busy}
            onClick={() => run(async () => disconnectDropbox(), 'Dropbox scollegato su questo dispositivo. Puoi revocare anche da Dropbox → Impostazioni → App collegate.')}>
            Scollega Dropbox
          </button>
        </div>
      )}
    </div>
  );
};
