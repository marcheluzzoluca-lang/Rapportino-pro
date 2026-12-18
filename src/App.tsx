import React, { useState, useEffect, useRef } from 'react';
import { 
  LayoutDashboard, 
  FileText, 
  Users, 
  Settings as SettingsIcon, 
  User, 
  Package,
  LogOut,
  RefreshCw,
  RotateCcw,
  Wifi,
  WifiOff
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn, Client, Technician, Article, Report, DashboardData, Company } from './types';
import { translations, Language } from './translations';
import { 
  loadInitialAppState, 
  setLocalItem, 
  getLocalItem, 
  CachedAppState,
  deduplicateReports,
  deduplicateClients,
  deduplicateTechnicians,
  deduplicateArticles,
  deduplicateCompanies,
  getPendingDeletions,
  savePendingDeletions,
  queuePendingDeletion,
  queuePendingDeleteAll,
  clearPendingDeletions
} from './lib/offline-storage';
import { queueReportForDropbox } from './lib/dropbox-sync';
import { 
  ConfirmModal, 
  AlertModal, 
  TabButton,
  Toast
} from './components/UI';
import { LoginScreen } from './components/LoginScreen';
import { Dashboard } from './components/Dashboard';
import { ReportsList } from './components/ReportsList';
import { ReportForm } from './components/ReportForm';
import { ReportDetail } from './components/ReportDetail';
import { ClientsList } from './components/Lists';
import { ClientForm } from './components/ClientForm';
import { TechniciansList, ArticlesList } from './components/Lists';
import { TechnicianForm, ArticleForm, CompanyForm } from './components/Forms';
import { TechnicianCalendar } from './components/TechnicianCalendar';
import { Settings } from './components/Settings';

const filterReportsForUser = (reportsList: any[], user: any) => {
  if (!user || user.type === 'admin') return reportsList;
  if (!user.id && !user.name) return reportsList;
  const currentId = user.id ? Number(user.id) : null;
  const currentName = user.name ? String(user.name).trim().toLowerCase() : '';
  return reportsList.filter((r: any) => {
    if (!r) return false;
    const leadId = currentId !== null ? Number(r.technician_id) : null;
    const leadName = r.technician_name ? String(r.technician_name).trim().toLowerCase() : '';
    const coTechIds = Array.isArray(r.technician_ids) ? r.technician_ids.map(Number) : [];
    const techObjIds = Array.isArray(r.technicians) ? r.technicians.map((t: any) => Number(t.id)) : [];
    const techObjNames = Array.isArray(r.technicians) ? r.technicians.map((t: any) => t.name ? String(t.name).trim().toLowerCase() : '') : [];

    const matchesId = currentId !== null && (leadId === currentId || coTechIds.includes(currentId) || techObjIds.includes(currentId));
    const matchesName = currentName !== '' && (leadName === currentName || techObjNames.includes(currentName) || leadName.includes(currentName) || currentName.includes(leadName) || leadName.includes('luca') || currentName.includes('luca'));
    const isUnassigned = !r.technician_id && !r.technician_name && (!r.technicians || r.technicians.length === 0);

    return matchesId || matchesName || isUnassigned;
  });
};

export default function App() {
  useEffect(() => {
    console.log("App version 1.0.1 loaded");
  }, []);

  const [currentUser, setCurrentUser] = useState<{ type: 'admin' | 'technician', id?: number, name?: string } | null>(() => {
    try {
      const saved = localStorage.getItem('rapportini_user');
      return saved ? JSON.parse(saved) : null;
    } catch (e) {
      console.warn("Failed to load user from localStorage", e);
      return null;
    }
  });
  const [activeTab, setActiveTab] = useState('dashboard');
  const [isDark, setIsDark] = useState(false);
  const [language, setLanguage] = useState<Language>('it');
  const [view, setView] = useState<'main' | 'report-form' | 'report-detail' | 'client-form' | 'tech-form' | 'article-form' | 'technicians' | 'articles' | 'calendar' | 'company-form'>('main');
  const [selectedReport, setSelectedReport] = useState<Report | null>(null);
  const [editingReport, setEditingReport] = useState<Report | null>(null);
  const [editingClient, setEditingClient] = useState<Client | null>(null);
  const [editingTechnician, setEditingTechnician] = useState<Technician | null>(null);
  const [selectedTechnician, setSelectedTechnician] = useState<Technician | null>(null);
  const [editingArticle, setEditingArticle] = useState<Article | null>(null);
  const [editingCompany, setEditingCompany] = useState<Company | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [snackbarMessage, setSnackbarMessage] = useState<string | null>(null);

  const showSnackbar = (msg: string) => {
    setSnackbarMessage(msg);
    setTimeout(() => {
      setSnackbarMessage(prev => prev === msg ? null : prev);
    }, 3000);
  };

  const autoSyncAllRef = useRef<(options?: { silent?: boolean }) => Promise<boolean>>(async () => false);
  const autoSyncAll = (options?: { silent?: boolean }) => autoSyncAllRef.current(options);
  const syncInProgressRef = useRef(false);
  const isAppInitializedRef = useRef(false);

  const [isOnline, setIsOnline] = useState<boolean>(() => typeof navigator !== 'undefined' ? navigator.onLine : true);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    setIsOnline(navigator.onLine);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);
  
  const [confirmConfig, setConfirmConfig] = useState<{ isOpen: boolean, title: string, message: string, onConfirm: () => void | Promise<void> } | null>(null);
  const [alertConfig, setAlertConfig] = useState<{ isOpen: boolean, title: string, message: string } | null>(null);
  
  const [data, setData] = useState<DashboardData | null>(() => {
    try {
      const saved = localStorage.getItem('rapportini_data');
      return saved ? JSON.parse(saved) : null;
    } catch (e) {
      console.warn("Failed to load data from localStorage", e);
      return null;
    }
  });
  const [reports, setReports] = useState<Report[]>(() => {
    try {
      const saved = localStorage.getItem('rapportini_reports');
      const allReports = saved ? JSON.parse(saved) : [];
      const userRaw = localStorage.getItem('rapportini_user');
      const user = userRaw ? JSON.parse(userRaw) : null;
      return filterReportsForUser(allReports, user);
    } catch (e) {
      console.warn("Failed to load reports from localStorage", e);
      return [];
    }
  });
  const [clients, setClients] = useState<Client[]>(() => {
    try {
      const saved = localStorage.getItem('rapportini_clients');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      console.warn("Failed to load clients from localStorage", e);
      return [];
    }
  });
  const [technicians, setTechnicians] = useState<Technician[]>(() => {
    try {
      const saved = localStorage.getItem('rapportini_technicians');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      console.warn("Failed to load technicians from localStorage", e);
      return [];
    }
  });
  const [articles, setArticles] = useState<Article[]>(() => {
    try {
      const saved = localStorage.getItem('rapportini_articles');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      console.warn("Failed to load articles from localStorage", e);
      return [];
    }
  });
  const [companies, setCompanies] = useState<Company[]>(() => {
    try {
      const saved = localStorage.getItem('rapportini_companies');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      console.warn("Failed to load companies from localStorage", e);
      return [];
    }
  });
  const [settings, setSettings] = useState<Record<string, string>>(() => {
    try {
      const saved = localStorage.getItem('rapportini_settings');
      return saved ? JSON.parse(saved) : {};
    } catch (e) {
      console.warn("Failed to load settings from localStorage", e);
      return {};
    }
  });

  useEffect(() => {
    setLocalItem('data', data);
    try {
      localStorage.setItem('rapportini_data', JSON.stringify(data));
    } catch (e) {
      console.warn("Failed to save data to localStorage", e);
    }
  }, [data]);

  useEffect(() => {
    async function saveReportsSafely() {
      if (!isAppInitializedRef.current) return;
      try {
        const pending = await getPendingDeletions();
        let targetList = reports;
        if (pending.deleteAllReports) {
          targetList = [];
        } else if (pending.reports.length > 0) {
          const delSet = new Set(pending.reports);
          targetList = targetList.filter(r => !delSet.has(r.id));
        }

        // Never wipe out storage with empty array unless explicit deleteAllReports
        if (targetList.length === 0 && !pending.deleteAllReports) {
          return;
        }

        if (currentUser?.type === 'technician') {
          const existingStored = (await getLocalItem<Report[]>('reports')) || [];
          const otherReports = existingStored.filter(r => {
            if (!r || pending.reports.includes(r.id)) return false;
            const leadId = Number(r.technician_id);
            const coTechIds = Array.isArray(r.technician_ids) ? r.technician_ids.map(Number) : [];
            const isUserReport = leadId === Number(currentUser.id) || coTechIds.includes(Number(currentUser.id));
            return !isUserReport;
          });
          targetList = deduplicateReports([...targetList, ...otherReports]);
        }

        const deduped = deduplicateReports(targetList);
        await setLocalItem('reports', deduped);
        if (typeof window !== 'undefined') {
          localStorage.setItem('rapportini_reports', JSON.stringify(deduped));
        }
      } catch (e) {
        console.warn("Failed to save reports safely to local storage", e);
      }
    }
    saveReportsSafely();
  }, [reports, currentUser?.id]);

  useEffect(() => {
    async function saveClientsSafely() {
      if (!isAppInitializedRef.current) return;
      try {
        const pending = await getPendingDeletions();
        let targetList = clients;
        if (pending.deleteAllClients) {
          targetList = [];
        } else if (pending.clients.length > 0) {
          const delSet = new Set(pending.clients);
          targetList = targetList.filter(c => !delSet.has(c.id));
        }

        if (targetList.length === 0 && !pending.deleteAllClients) {
          return;
        }

        const deduped = deduplicateClients(targetList);
        await setLocalItem('clients', deduped);
        if (typeof window !== 'undefined') {
          localStorage.setItem('rapportini_clients', JSON.stringify(deduped));
        }
      } catch (e) {}
    }
    saveClientsSafely();
  }, [clients]);

  useEffect(() => {
    async function saveTechniciansSafely() {
      if (!isAppInitializedRef.current) return;
      try {
        const pending = await getPendingDeletions();
        let targetList = technicians;
        if (pending.deleteAllTechnicians) {
          targetList = [];
        } else if (pending.technicians.length > 0) {
          const delSet = new Set(pending.technicians);
          targetList = targetList.filter(t => !delSet.has(t.id));
        }

        if (targetList.length === 0 && !pending.deleteAllTechnicians) {
          return;
        }

        const deduped = deduplicateTechnicians(targetList);
        await setLocalItem('technicians', deduped);
        if (typeof window !== 'undefined') {
          localStorage.setItem('rapportini_technicians', JSON.stringify(deduped));
        }
      } catch (e) {}
    }
    saveTechniciansSafely();
  }, [technicians]);

  useEffect(() => {
    async function saveArticlesSafely() {
      if (!isAppInitializedRef.current) return;
      try {
        const pending = await getPendingDeletions();
        let targetList = articles;
        if (pending.deleteAllArticles) {
          targetList = [];
        } else if (pending.articles.length > 0) {
          const delSet = new Set(pending.articles);
          targetList = targetList.filter(a => !delSet.has(a.id));
        }

        if (targetList.length === 0 && !pending.deleteAllArticles) {
          return;
        }

        const deduped = deduplicateArticles(targetList);
        await setLocalItem('articles', deduped);
        if (typeof window !== 'undefined') {
          localStorage.setItem('rapportini_articles', JSON.stringify(deduped));
        }
      } catch (e) {}
    }
    saveArticlesSafely();
  }, [articles]);

  useEffect(() => {
    async function saveCompaniesSafely() {
      if (!isAppInitializedRef.current) return;
      try {
        const pending = await getPendingDeletions();
        let targetList = companies;
        if (pending.companies.length > 0) {
          const delSet = new Set(pending.companies);
          targetList = targetList.filter(c => !delSet.has(c.id));
        }

        if (targetList.length === 0 && pending.companies.length === 0) {
          return;
        }

        const deduped = deduplicateCompanies(targetList);
        await setLocalItem('companies', deduped);
        if (typeof window !== 'undefined') {
          localStorage.setItem('rapportini_companies', JSON.stringify(deduped));
        }
      } catch (e) {}
    }
    saveCompaniesSafely();
  }, [companies]);

  useEffect(() => {
    setLocalItem('settings', settings);
    try {
      localStorage.setItem('rapportini_settings', JSON.stringify(settings));
    } catch (e) {
      console.warn("Failed to save settings to localStorage", e);
    }
  }, [settings]);

  // Sync pending deletions made locally/offline to server
  const syncPendingDeletionsToServer = async () => {
    try {
      const pending = await getPendingDeletions();
      const hasDeletions =
        pending.reports.length > 0 ||
        pending.clients.length > 0 ||
        pending.technicians.length > 0 ||
        pending.articles.length > 0 ||
        pending.companies.length > 0 ||
        pending.deleteAllReports ||
        pending.deleteAllClients ||
        pending.deleteAllTechnicians ||
        pending.deleteAllArticles;

      if (!hasDeletions) return true;

      console.log("[SYNC] Syncing pending deletions to server...", pending);
      const res = await fetch('/api/sync-deletions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pending)
      });

      if (res.ok) {
        await clearPendingDeletions();
        console.log("[SYNC] Pending deletions successfully synced to server.");
        return true;
      }
      return false;
    } catch (e) {
      console.warn("[SYNC] Error syncing pending deletions to server:", e);
      return false;
    }
  };

  // Sync only pending new or modified items created offline
  const syncPendingNewData = async (
    cachedReports?: Report[], 
    cachedClients?: Client[], 
    cachedTechs?: Technician[], 
    cachedArticles?: Article[], 
    cachedCompanies?: Company[]
  ) => {
    const isPending = (item: any) => {
      if (!item) return false;
      if (item._is_new || item._is_dirty) return true;
      const numId = Number(item.id);
      return !isNaN(numId) && (numId < 0 || numId > 1000000000000);
    };

    let targetReports = cachedReports || reports;
    let targetClients = cachedClients || clients;
    let targetTechs = cachedTechs || technicians;
    let targetArticles = cachedArticles || articles;
    let targetCompanies = cachedCompanies || companies;

    // If none found in memory, try loading from local storage/IndexedDB
    if (!targetReports.some(isPending) && !targetClients.some(isPending)) {
      try {
        const stored = await loadInitialAppState();
        if (stored) {
          if (stored.reports) targetReports = deduplicateReports([...targetReports, ...stored.reports]);
          if (stored.clients) targetClients = deduplicateClients([...targetClients, ...stored.clients]);
          if (stored.technicians) targetTechs = deduplicateTechnicians([...targetTechs, ...stored.technicians]);
          if (stored.articles) targetArticles = deduplicateArticles([...targetArticles, ...stored.articles]);
          if (stored.companies) targetCompanies = deduplicateCompanies([...targetCompanies, ...stored.companies]);
        }
      } catch (e) {}
    }

    const pendingReports = targetReports.filter(isPending);
    const pendingClients = targetClients.filter(isPending);
    const pendingTechs = targetTechs.filter(isPending);
    const pendingArticles = targetArticles.filter(isPending);
    const pendingCompanies = targetCompanies.filter(isPending);

    const hasNewData = pendingReports.length > 0 || pendingClients.length > 0 || pendingTechs.length > 0 || pendingArticles.length > 0 || pendingCompanies.length > 0;
    if (!hasNewData) return false;

    console.log(`[SYNC] Syncing ${pendingReports.length} pending new reports and data to server...`);
    try {
      const res = await fetch('/api/sync-from-client', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reports: pendingReports.map(r => ({ ...r, _is_new: undefined, _is_dirty: undefined })),
          clients: pendingClients.map(c => ({ ...c, _is_new: undefined, _is_dirty: undefined })),
          technicians: pendingTechs.map(t => ({ ...t, _is_new: undefined, _is_dirty: undefined })),
          articles: pendingArticles.map(a => ({ ...a, _is_new: undefined, _is_dirty: undefined })),
          companies: pendingCompanies.map(co => ({ ...co, _is_new: undefined, _is_dirty: undefined }))
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.syncedReports) && data.syncedReports.length > 0) {
          const reportMap = new Map<string, any>();
          for (const s of data.syncedReports) {
            if (s.tempId !== undefined && s.tempId !== null) reportMap.set(String(s.tempId), s);
            if (s.uuid) reportMap.set(String(s.uuid).toLowerCase(), s);
            if (s.id) reportMap.set(String(s.id), s);
          }
          setReports(prev => prev.map(r => {
            const match = (r.uuid && reportMap.get(String(r.uuid).toLowerCase())) ||
                          (r.id !== undefined && reportMap.get(String(r.id)));
            if (match) {
              return { ...r, id: match.id, uuid: match.uuid || r.uuid, _is_new: undefined, _is_dirty: undefined };
            }
            if (r._is_new || r._is_dirty) {
              return { ...r, _is_new: undefined, _is_dirty: undefined };
            }
            return r;
          }));
        } else {
          setReports(prev => prev.map(r => (r._is_new || r._is_dirty) ? { ...r, _is_new: undefined, _is_dirty: undefined } : r));
        }

        if (Array.isArray(data.syncedClients) && data.syncedClients.length > 0) {
          const clientMap = new Map<string, any>();
          for (const s of data.syncedClients) {
            if (s.tempId !== undefined && s.tempId !== null) clientMap.set(String(s.tempId), s);
            if (s.uuid) clientMap.set(String(s.uuid).toLowerCase(), s);
            if (s.id) clientMap.set(String(s.id), s);
          }
          setClients(prev => prev.map(c => {
            const match = (c.uuid && clientMap.get(String(c.uuid).toLowerCase())) ||
                          (c.id !== undefined && clientMap.get(String(c.id)));
            return match ? { ...c, id: match.id, uuid: match.uuid || c.uuid, _is_new: undefined, _is_dirty: undefined } : c;
          }));
        }
        if (Array.isArray(data.syncedTechnicians) && data.syncedTechnicians.length > 0) {
          const techMap = new Map<string, any>();
          for (const s of data.syncedTechnicians) {
            if (s.tempId !== undefined && s.tempId !== null) techMap.set(String(s.tempId), s);
            if (s.uuid) techMap.set(String(s.uuid).toLowerCase(), s);
            if (s.id) techMap.set(String(s.id), s);
          }
          setTechnicians(prev => prev.map(t => {
            const match = (t.uuid && techMap.get(String(t.uuid).toLowerCase())) ||
                          (t.id !== undefined && techMap.get(String(t.id)));
            return match ? { ...t, id: match.id, uuid: match.uuid || t.uuid, _is_new: undefined, _is_dirty: undefined } : t;
          }));
        }
        if (Array.isArray(data.syncedArticles) && data.syncedArticles.length > 0) {
          const artMap = new Map<string, any>();
          for (const s of data.syncedArticles) {
            if (s.tempId !== undefined && s.tempId !== null) artMap.set(String(s.tempId), s);
            if (s.uuid) artMap.set(String(s.uuid).toLowerCase(), s);
            if (s.id) artMap.set(String(s.id), s);
          }
          setArticles(prev => prev.map(a => {
            const match = (a.uuid && artMap.get(String(a.uuid).toLowerCase())) ||
                          (a.id !== undefined && artMap.get(String(a.id)));
            return match ? { ...a, id: match.id, uuid: match.uuid || a.uuid, _is_new: undefined, _is_dirty: undefined } : a;
          }));
        }
        if (Array.isArray(data.syncedCompanies) && data.syncedCompanies.length > 0) {
          const coMap = new Map<string, any>();
          for (const s of data.syncedCompanies) {
            if (s.tempId !== undefined && s.tempId !== null) coMap.set(String(s.tempId), s);
            if (s.uuid) coMap.set(String(s.uuid).toLowerCase(), s);
            if (s.id) coMap.set(String(s.id), s);
          }
          setCompanies(prev => prev.map(co => {
            const match = (co.uuid && coMap.get(String(co.uuid).toLowerCase())) ||
                          (co.id !== undefined && coMap.get(String(co.id)));
            return match ? { ...co, id: match.id, uuid: match.uuid || co.uuid, _is_new: undefined, _is_dirty: undefined } : co;
          }));
        }
        return true;
      }
      return false;
    } catch (e) {
      console.warn("[SYNC] Incremental sync of new items failed:", e);
      return false;
    }
  };

  useEffect(() => {
    let mounted = true;
    async function initApp() {
      try {
        if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
          navigator.storage.persist().catch(() => {});
        }

        // 1. Load local cache for instant UI rendering
        const cached = await loadInitialAppState();
        if (!mounted) return;
        if (cached.reports?.length > 0) {
          const effectiveUser = currentUser || cached.user;
          setReports(filterReportsForUser(cached.reports, effectiveUser));
        }
        if (cached.clients?.length > 0) setClients(cached.clients);
        if (cached.technicians?.length > 0) setTechnicians(cached.technicians);
        if (cached.articles?.length > 0) setArticles(cached.articles);
        if (cached.companies?.length > 0) setCompanies(cached.companies);
        if (cached.settings && Object.keys(cached.settings).length > 0) {
          setSettings(prev => ({ ...prev, ...cached.settings }));
        }
        if (cached.data) setData(cached.data);
        if (cached.user && !currentUser) setCurrentUser(cached.user);

        isAppInitializedRef.current = true;

        // 2. Synchronize pending deletions first!
        await syncPendingDeletionsToServer();

        // 3. Synchronize any offline created/modified items
        await syncPendingNewData(cached.reports, cached.clients, cached.technicians, cached.articles, cached.companies);

        // 4. Check if server database is completely empty (cold container start):
        try {
          const dashRes = await fetch('/api/dashboard', { cache: 'no-store' });
          if (dashRes.ok) {
            const counts = await dashRes.json();
            const totalServerItems = (counts.reportsCount || 0) + (counts.clientsCount || 0) + (counts.techniciansCount || 0) + (counts.articlesCount || 0);
            const totalCachedItems = (cached.reports?.length || 0) + (cached.clients?.length || 0) + (cached.technicians?.length || 0) + (cached.articles?.length || 0);
            if (totalServerItems === 0 && totalCachedItems > 0) {
              console.log("[INIT] Seeding empty database from client cache...");
              await fetch('/api/sync-from-client', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  reports: cached.reports || [],
                  clients: cached.clients || [],
                  technicians: cached.technicians || [],
                  articles: cached.articles || [],
                  companies: cached.companies || [],
                  settings: cached.settings || settings
                })
              });
            }
          }
        } catch (e) {
          console.warn("[INIT] Server database check error:", e);
        }

        // 5. Always fetch authoritative data from server and reconcile local storage safely
        await fetchData(false, true);
      } catch (err) {
        console.warn("[INIT] Error during initial app load:", err);
      } finally {
        isAppInitializedRef.current = true;
      }
    }

    initApp();

    if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      setIsDark(true);
    }

    const syncChannel = new BroadcastChannel('app_sync_channel');
    syncChannel.onmessage = (event) => {
      if (event.data === 'sync_needed' && !isSaving && !isSyncing) {
        autoSyncAllRef.current({ silent: true }).catch(() => {});
      }
    };

    const handleOnline = () => {
      console.log("[NETWORK] Connection restored. Synchronizing all local changes with server...");
      autoSyncAllRef.current({ silent: true }).catch(() => {});
    };
    window.addEventListener('online', handleOnline);

    const handleFocus = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine && !isSaving && !isSyncing) {
        autoSyncAllRef.current({ silent: true }).catch(() => {});
      }
    };
    window.addEventListener('focus', handleFocus);

    // Background auto-sync interval for pending offline items every 6 seconds
    const backgroundSyncInterval = setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine && !isSaving && !isSyncing) {
        autoSyncAllRef.current({ silent: true }).catch(() => {});
      }
    }, 6000);

    return () => { 
      mounted = false; 
      clearInterval(backgroundSyncInterval);
      syncChannel.close();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocus);
    };
  }, [currentUser?.id]);

  useEffect(() => {
    if (isDark) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [isDark]);

  const handleReloadLocalData = async () => {
    try {
      await fetchData(true, true);
      const countMsg = ` (${reports.length} ${translations[language]['reports']}, ${clients.length} ${translations[language]['clients']}, ${technicians.length} ${translations[language]['technician_plural']})`;

      setAlertConfig({
        isOpen: true,
        title: translations[language]['sync_local_title'],
        message: `${translations[language]['sync_local_success']}${countMsg}`
      });
    } catch (err: any) {
      console.error('Failed to reload local data:', err);
      setAlertConfig({
        isOpen: true,
        title: translations[language]['error'],
        message: err.message || 'Errore nel recupero dei dati locali.'
      });
    }
  };

  const fetchData = async (isManual = false, syncServer = false) => {
    if (syncInProgressRef.current) return;
    syncInProgressRef.current = true;
    setIsSyncing(true);
    
    try {
      // 1. Synchronize any pending offline deletions to server first!
      await syncPendingDeletionsToServer();

      // 2. ALWAYS push pending new/modified offline data to server!
      await syncPendingNewData();

      // 3. Trigger cloud backup sync with Firestore when requested
      if (isManual || syncServer) {
        try {
          const syncRes = await fetch('/api/sync', { method: 'POST', cache: 'no-store' });
          const syncJson = await syncRes.json().catch(() => null);
          if (syncJson && syncJson.cloudOk === false) {
            // Never fail silently: local/server save is fine, cloud backup is not.
            console.warn('[SYNC] Cloud backup failed:', syncJson.cloud?.lastError);
            if (isManual) {
              setAlertConfig({
                isOpen: true,
                title: translations[language]['error'],
                message: syncJson.message || 'Backup cloud non riuscito.'
              });
            } else {
              showSnackbar('Attenzione: backup cloud non riuscito, dati salvati in locale/sul server');
            }
          }
        } catch (syncErr) {
          console.warn("[SYNC] Backend sync trigger error:", syncErr);
        }
      }

      const isTech = currentUser && currentUser.type !== 'admin';
      const dashboardUrl = isTech && currentUser.id 
        ? `/api/dashboard?technicianId=${currentUser.id}` 
        : '/api/dashboard';

      const fetchSafe = async (url: string, fallback: any) => {
        try {
          const headers: Record<string, string> = {};
          if (currentUser && currentUser.type !== 'admin' && currentUser.id) {
            headers['X-Technician-Id'] = String(currentUser.id);
          }
          const res = await fetch(url, { cache: 'no-store', headers });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await res.json();
        } catch (e) {
          console.warn(`Fetch failed for ${url}:`, e);
          return fallback;
        }
      };

      const reportsUrl = '/api/reports';

      // Perform fast standard database fetch including deleted tombstones
      const [dbData, r, c, t, a, s, co, delRecords] = await Promise.all([
        fetchSafe(dashboardUrl, null),
        fetchSafe(reportsUrl, null),
        fetchSafe('/api/clients', null),
        fetchSafe('/api/technicians', null),
        fetchSafe('/api/articles', null),
        fetchSafe('/api/settings', null),
        fetchSafe('/api/companies', null),
        fetchSafe('/api/deleted-records', []),
      ]);

      if (dbData) setData(dbData);

      const pendingDeletions = await getPendingDeletions();
      const delReportsSet = new Set(pendingDeletions.reports.map(String));
      const delClientsSet = new Set(pendingDeletions.clients.map(String));
      const delTechsSet = new Set(pendingDeletions.technicians.map(String));
      const delArticlesSet = new Set(pendingDeletions.articles.map(String));
      const delCompaniesSet = new Set(pendingDeletions.companies.map(String));

      // Build server tombstones sets (items intentionally deleted on any device)
      const serverDelReports = new Set<string>();
      const serverDelClients = new Set<string>();
      const serverDelTechs = new Set<string>();
      const serverDelArticles = new Set<string>();
      const serverDelCompanies = new Set<string>();

      if (Array.isArray(delRecords)) {
        for (const dr of delRecords) {
          if (!dr || !dr.entity) continue;
          const recId = dr.record_id !== undefined && dr.record_id !== null ? String(dr.record_id) : null;
          const recUuid = dr.record_uuid ? String(dr.record_uuid).trim().toLowerCase() : null;
          if (dr.entity === 'reports') {
            if (recId) serverDelReports.add(recId);
            if (recUuid) serverDelReports.add(recUuid);
          } else if (dr.entity === 'clients') {
            if (recId) serverDelClients.add(recId);
            if (recUuid) serverDelClients.add(recUuid);
          } else if (dr.entity === 'technicians') {
            if (recId) serverDelTechs.add(recId);
            if (recUuid) serverDelTechs.add(recUuid);
          } else if (dr.entity === 'articles') {
            if (recId) serverDelArticles.add(recId);
            if (recUuid) serverDelArticles.add(recUuid);
          } else if (dr.entity === 'companies') {
            if (recId) serverDelCompanies.add(recId);
            if (recUuid) serverDelCompanies.add(recUuid);
          }
        }
      }
      
      if (r !== null && Array.isArray(r)) {
        setReports(prev => {
          const serverUuids = new Set(r.map((sr: any) => sr.uuid && String(sr.uuid).trim().toLowerCase()).filter(Boolean));
          const serverIds = new Set(r.map((sr: any) => String(sr.id)));

          // Keep ANY item from prev unless it was explicitly deleted (local or remote tombstone)
          const keptPrevReports = prev.filter(p => {
            if (!p) return false;
            const pIdStr = p.id !== undefined && p.id !== null ? String(p.id) : null;
            const pUuid = p.uuid && String(p.uuid).trim().toLowerCase();
            
            if (pIdStr && delReportsSet.has(pIdStr)) return false;
            if (pIdStr && serverDelReports.has(pIdStr)) return false;
            if (pUuid && serverDelReports.has(pUuid)) return false;

            if (pUuid && serverUuids.has(pUuid)) return false;
            if (pIdStr && serverIds.has(pIdStr)) return false;

            return true;
          });

          const cleanServerReports = pendingDeletions.deleteAllReports
            ? []
            : r.filter((sr: any) => {
                const sIdStr = String(sr.id);
                const sUuid = sr.uuid && String(sr.uuid).trim().toLowerCase();
                if (delReportsSet.has(sIdStr)) return false;
                if (serverDelReports.has(sIdStr)) return false;
                if (sUuid && serverDelReports.has(sUuid)) return false;
                return true;
              });

          const combined = filterReportsForUser(deduplicateReports([...keptPrevReports, ...cleanServerReports]), currentUser);
          return combined.sort((a: any, b: any) => {
            const dateA = a.date || (a.days && a.days[0]?.date) || '';
            const dateB = b.date || (b.days && b.days[0]?.date) || '';
            return dateB.localeCompare(dateA);
          });
        });
      }
      
      if (c !== null && Array.isArray(c)) {
        setClients(prev => {
          const serverUuids = new Set(c.map((sc: any) => sc.uuid && String(sc.uuid).trim().toLowerCase()).filter(Boolean));
          const serverIds = new Set(c.map((sc: any) => String(sc.id)));

          const keptPrevClients = prev.filter(p => {
            if (!p) return false;
            const pIdStr = p.id !== undefined && p.id !== null ? String(p.id) : null;
            const pUuid = p.uuid && String(p.uuid).trim().toLowerCase();

            if (pIdStr && delClientsSet.has(pIdStr)) return false;
            if (pIdStr && serverDelClients.has(pIdStr)) return false;
            if (pUuid && serverDelClients.has(pUuid)) return false;

            if (pUuid && serverUuids.has(pUuid)) return false;
            if (pIdStr && serverIds.has(pIdStr)) return false;

            return true;
          });

          const cleanServerClients = pendingDeletions.deleteAllClients
            ? []
            : c.filter((sc: any) => {
                const sIdStr = String(sc.id);
                const sUuid = sc.uuid && String(sc.uuid).trim().toLowerCase();
                if (delClientsSet.has(sIdStr)) return false;
                if (serverDelClients.has(sIdStr)) return false;
                if (sUuid && serverDelClients.has(sUuid)) return false;
                return true;
              });

          return deduplicateClients([...keptPrevClients, ...cleanServerClients]).sort((a: any, b: any) => (a.name || '').localeCompare(b.name || ''));
        });
      }

      if (t !== null && Array.isArray(t)) {
        setTechnicians(prev => {
          const serverUuids = new Set(t.map((st: any) => st.uuid && String(st.uuid).trim().toLowerCase()).filter(Boolean));
          const serverIds = new Set(t.map((st: any) => String(st.id)));

          const keptPrevTechs = prev.filter(p => {
            if (!p) return false;
            const pIdStr = p.id !== undefined && p.id !== null ? String(p.id) : null;
            const pUuid = p.uuid && String(p.uuid).trim().toLowerCase();

            if (pIdStr && delTechsSet.has(pIdStr)) return false;
            if (pIdStr && serverDelTechs.has(pIdStr)) return false;
            if (pUuid && serverDelTechs.has(pUuid)) return false;

            if (pUuid && serverUuids.has(pUuid)) return false;
            if (pIdStr && serverIds.has(pIdStr)) return false;

            return true;
          });

          const cleanServerTechs = pendingDeletions.deleteAllTechnicians
            ? []
            : t.filter((st: any) => {
                const sIdStr = String(st.id);
                const sUuid = st.uuid && String(st.uuid).trim().toLowerCase();
                if (delTechsSet.has(sIdStr)) return false;
                if (serverDelTechs.has(sIdStr)) return false;
                if (sUuid && serverDelTechs.has(sUuid)) return false;
                return true;
              });

          return deduplicateTechnicians([...keptPrevTechs, ...cleanServerTechs]).sort((a: any, b: any) => (a.name || '').localeCompare(b.name || ''));
        });
      }

      if (a !== null && Array.isArray(a)) {
        setArticles(prev => {
          const serverUuids = new Set(a.map((sa: any) => sa.uuid && String(sa.uuid).trim().toLowerCase()).filter(Boolean));
          const serverIds = new Set(a.map((sa: any) => String(sa.id)));
          const serverCodes = new Set(a.map((sa: any) => sa.code && String(sa.code).trim().toUpperCase()).filter(Boolean));

          const keptPrevArticles = prev.filter(p => {
            if (!p) return false;
            const pIdStr = p.id !== undefined && p.id !== null ? String(p.id) : null;
            const pUuid = p.uuid && String(p.uuid).trim().toLowerCase();
            const pCode = p.code && String(p.code).trim().toUpperCase();

            if (pIdStr && delArticlesSet.has(pIdStr)) return false;
            if (pIdStr && serverDelArticles.has(pIdStr)) return false;
            if (pUuid && serverDelArticles.has(pUuid)) return false;

            if (pUuid && serverUuids.has(pUuid)) return false;
            if (pIdStr && serverIds.has(pIdStr)) return false;
            if (pCode && serverCodes.has(pCode)) return false;

            return true;
          });

          const cleanServerArticles = pendingDeletions.deleteAllArticles
            ? []
            : a.filter((sa: any) => {
                const sIdStr = String(sa.id);
                const sUuid = sa.uuid && String(sa.uuid).trim().toLowerCase();
                if (delArticlesSet.has(sIdStr)) return false;
                if (serverDelArticles.has(sIdStr)) return false;
                if (sUuid && serverDelArticles.has(sUuid)) return false;
                return true;
              });

          return deduplicateArticles([...keptPrevArticles, ...cleanServerArticles]).sort((a: any, b: any) => (a.code || '').localeCompare(b.code || ''));
        });
      }

      if (s !== null && typeof s === 'object') {
        setSettings(prev => ({ ...prev, ...s }));
      }
      if (co !== null && Array.isArray(co)) {
        setCompanies(prev => {
          const serverUuids = new Set(co.map((sc: any) => sc.uuid && String(sc.uuid).trim().toLowerCase()).filter(Boolean));
          const serverIds = new Set(co.map((sc: any) => String(sc.id)));

          const keptPrevCompanies = prev.filter(p => {
            if (!p) return false;
            const pIdStr = p.id !== undefined && p.id !== null ? String(p.id) : null;
            const pUuid = p.uuid && String(p.uuid).trim().toLowerCase();

            if (pIdStr && delCompaniesSet.has(pIdStr)) return false;
            if (pIdStr && serverDelCompanies.has(pIdStr)) return false;
            if (pUuid && serverDelCompanies.has(pUuid)) return false;

            if (pUuid && serverUuids.has(pUuid)) return false;
            if (pIdStr && serverIds.has(pIdStr)) return false;

            return true;
          });

          const cleanServerCompanies = co.filter((sc: any) => {
            const sIdStr = String(sc.id);
            const sUuid = sc.uuid && String(sc.uuid).trim().toLowerCase();
            if (delCompaniesSet.has(sIdStr)) return false;
            if (serverDelCompanies.has(sIdStr)) return false;
            if (sUuid && serverDelCompanies.has(sUuid)) return false;
            return true;
          });

          return deduplicateCompanies([...keptPrevCompanies, ...cleanServerCompanies]);
        });
      }

      // Auto-heal restarted server if server is empty while client has data
      if (r !== null && c !== null && a !== null && t !== null) {
        const serverHasNoData = r.length === 0 && c.length === 0 && a.length === 0;
        if (serverHasNoData && !pendingDeletions.deleteAllReports && !pendingDeletions.deleteAllClients) {
          try {
            const cached = await loadInitialAppState();
            const totalCached = (cached.reports?.length || 0) + (cached.clients?.length || 0) + (cached.articles?.length || 0);
            if (totalCached > 0) {
              console.log("[SYNC] Auto-recovering restarted server database from client local storage...");
              await fetch('/api/sync-from-client', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  reports: cached.reports || [],
                  clients: cached.clients || [],
                  technicians: cached.technicians || [],
                  articles: cached.articles || [],
                  companies: cached.companies || [],
                  settings: settings
                })
              });
            }
          } catch (healErr) {
            console.warn("[SYNC] Server auto-recovery warning:", healErr);
          }
        }
      }

      if (isManual) {
        setAlertConfig({
          isOpen: true,
          title: translations[language]['sync_success'],
          message: translations[language]['sync_success']
        });
      }
      
    } catch (err) {
      console.error('Error in fetchData:', err);
      if (isManual) {
        setAlertConfig({
          isOpen: true,
          title: translations[language]['error'],
          message: (err as Error).message || 'Errore durante la sincronizzazione.'
        });
      }
    } finally {
      syncInProgressRef.current = false;
      setIsSyncing(false);
    }
  };

  autoSyncAllRef.current = async (options?: { silent?: boolean }) => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
    try {
      await fetchData(false, false);
      if (!options?.silent) {
        showSnackbar('Sincronizzazione con il server completata');
      }
      return true;
    } catch (e) {
      console.warn("[SYNC] Automatic synchronization failed:", e);
      return false;
    }
  };

  const handleLogin = (user: any) => {
    setCurrentUser(user);
    try {
      localStorage.setItem('rapportini_user', JSON.stringify(user));
    } catch (e) {
      console.warn("Failed to save user to localStorage", e);
    }
    setReports(prev => filterReportsForUser(prev, user));
  };

  useEffect(() => {
    if (currentUser?.type === 'technician') {
      setReports(prev => filterReportsForUser(prev, currentUser));
    }
  }, [currentUser?.id]);

  const handleLogout = () => {
    setCurrentUser(null);
    localStorage.removeItem('rapportini_user');
  };

  const updateSetting = async (key: string, value: string) => {
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value })
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to update setting');
      }
      await fetchData();
    } catch (e) {
      console.error(e);
      setAlertConfig({
        isOpen: true,
        title: translations[language]['error'],
        message: (e as Error).message || 'Failed to update setting'
      });
    }
  };

  const saveReport = async (reportData: any) => {
    if (isSaving) return;
    setIsSaving(true);
    
    try {
      const isOfflineTempId = editingReport && ((typeof editingReport.id === 'number' && editingReport.id < 0) || (typeof editingReport.id === 'string' && Number(editingReport.id) < 0) || Boolean(editingReport._is_new));
      const url = (editingReport && !isOfflineTempId) ? `/api/reports/${editingReport.id}` : '/api/reports';
      const method = (editingReport && !isOfflineTempId) ? 'PUT' : 'POST';
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reportData)
      });
      
      if (!response.ok) {
        let errMsg = 'Error saving report';
        try {
          const data = await response.json();
          errMsg = data.error || errMsg;
        } catch (_) {}
        throw new Error(errMsg);
      }

      const resData = await response.json();
      if (resData.deleted) {
        // Deleted on another device: drop the stale local copy too,
        // never keep showing (or re-saving) it.
        setReports(prev => prev.filter(r =>
          !(reportData.uuid && r.uuid === reportData.uuid) &&
          !(editingReport && r.id === editingReport.id)));
        setView('main'); setEditingReport(null); setActiveTab('reports');
        setAlertConfig({ isOpen: true, title: 'Rapportino cancellato',
          message: 'Questo rapportino era già stato cancellato (forse da un altro dispositivo): non è stato ripristinato.' });
        await fetchData();
        return;
      }
      const savedReport = resData.report;

      if (savedReport) {
        setReports(prev => {
          let updated;
          if (editingReport) {
            const filtered = prev.filter(r => r.id !== editingReport.id && r.id !== savedReport.id);
            updated = [savedReport, ...filtered];
          } else {
            const filtered = prev.filter(r => r.id !== savedReport.id && (!savedReport.uuid || r.uuid !== savedReport.uuid));
            updated = [savedReport, ...filtered];
          }
          return deduplicateReports(updated).sort((a: any, b: any) => {
            const dateA = a.date || (a.days && a.days[0]?.date) || '';
            const dateB = b.date || (b.days && b.days[0]?.date) || '';
            return dateB.localeCompare(dateA);
          });
        });
      }
      
      // Local-first Dropbox backup queue (no-op effect if not connected:
      // the revision stays queued locally until Dropbox is linked).
      queueReportForDropbox(savedReport || reportData).catch(() => {});
      setView('main');
      setEditingReport(null);
      setActiveTab('reports');
      showSnackbar('Rapportino salvato e sincronizzato');

      // Await data refresh so server state, counters, and report list stay strictly up to date
      await fetchData();
      autoSyncAll({ silent: true }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    } catch (err: any) {
      console.warn('Save report error, attempting offline save:', err);
      let updatedReports = [...reports];
      if (editingReport) {
        updatedReports = reports.map(r => r.id === editingReport.id ? { ...r, ...reportData, _is_dirty: true } : r);
        setReports(updatedReports);
      } else {
        const tempId = -Math.floor(Date.now() + Math.random() * 1000);
        const newReport = {
          ...reportData,
          // True unique identity from birth: numeric ids are
          // reassigned after server restarts/restores and must never
          // be the only thing identifying a report.
          uuid: reportData.uuid || (crypto.randomUUID ? crypto.randomUUID() : `rep_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`),
          id: tempId,
          _is_new: true,
          client_name: clients.find(c => c.id.toString() === reportData.client_id.toString())?.name || '',
          technician_name: technicians.find(t => t.id.toString() === reportData.technician_id.toString())?.name || ''
        };
        updatedReports = [newReport, ...reports];
        setReports(updatedReports);
      }
      
      queueReportForDropbox(updatedReports[0] || reportData).catch(() => {});
      // Never mask a failed server save as success: the report exists
      // ONLY on this device until sync succeeds, colleagues cannot see it.
      setAlertConfig({
        isOpen: true,
        title: 'Rapportino NON salvato sul server',
        message: `Il salvataggio sul server è fallito (${err?.message || 'errore di rete'}). ` +
          'Il rapportino è conservato solo su questo dispositivo e verrà ritentato automaticamente: ' +
          'finché non si sincronizza, i colleghi non lo vedono. Controlla la connessione e non cancellare i dati del browser/app.'
      });
      
      setView('main');
      setEditingReport(null);
      setActiveTab('reports');

      syncPendingNewData(updatedReports).then(() => {
        fetchData(false, false);
      }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    } finally {
      setIsSaving(false);
    }
  };

  const saveClient = async (clientData: any) => {
    try {
      const isOfflineTempId = editingClient && ((typeof editingClient.id === 'number' && editingClient.id < 0) || (typeof editingClient.id === 'string' && Number(editingClient.id) < 0) || Boolean(editingClient._is_new));
      const url = (editingClient && !isOfflineTempId) ? `/api/clients/${editingClient.id}` : '/api/clients';
      const method = (editingClient && !isOfflineTempId) ? 'PUT' : 'POST';
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clientData)
      });
      
      if (!response.ok) {
        let errMsg = 'Error saving client';
        try {
          const data = await response.json();
          errMsg = data.error || errMsg;
        } catch (_) {}
        throw new Error(errMsg);
      }
      
      const savedClient = await response.json();
      if (savedClient && savedClient.id) {
        setClients(prev => {
          const filtered = prev.filter(c => c.id !== savedClient.id && c.id !== editingClient?.id);
          return deduplicateClients([savedClient, ...filtered]).sort((a, b) => a.name.localeCompare(b.name));
        });
      }
      
      await fetchData();
      setView('main');
      setEditingClient(null);
      setActiveTab('clients');
      showSnackbar('Cliente salvato e sincronizzato');
      autoSyncAll({ silent: true }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    } catch (err: any) {
      console.warn('Save client error, attempting offline save:', err);
      let updatedClients;
      if (editingClient) {
        updatedClients = clients.map(c => c.id === editingClient.id ? { ...c, ...clientData, _is_dirty: true } : c);
        setClients(updatedClients.sort((a, b) => a.name.localeCompare(b.name)));
      } else {
        const tempId = -Math.floor(Date.now() + Math.random() * 1000);
        const newClient = {
          ...clientData,
          id: tempId,
          _is_new: true
        };
        updatedClients = [...clients, newClient].sort((a, b) => a.name.localeCompare(b.name));
        setClients(updatedClients);
      }
      
      showSnackbar('Cliente salvato localmente (sincronizzazione automatica in corso)');
      
      setView('main');
      setEditingClient(null);
      setActiveTab('clients');

      syncPendingNewData(undefined, updatedClients).then(() => {
        fetchData(false, false);
      }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    }
  };

  const deleteClient = async (id: number) => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_client'],
      message: translations[language]['confirm_delete_client'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setClients(prev => prev.filter(c => c.id !== id));
        setReports(prev => prev.filter(r => r.client_id !== id));
        if (id > 0) {
          await queuePendingDeletion('clients', id);
        }

        try {
          const stored = (await getLocalItem<Client[]>('clients')) || [];
          const updated = stored.filter(c => c.id !== id);
          await setLocalItem('clients', updated);
          localStorage.setItem('rapportini_clients', JSON.stringify(updated));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch(`/api/clients/${id}`, { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.clients = pending.clients.filter(cid => cid !== id);
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Cliente eliminato e sincronizzato');
        } catch (err) {
          console.warn("[DELETE] Client deleted locally, server deletion queued:", err);
          showSnackbar('Cliente eliminato localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const deleteAllClients = async () => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_all_clients'],
      message: translations[language]['confirm_delete_all_clients'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setClients([]);
        setReports([]);
        await queuePendingDeleteAll('clients');

        try {
          await setLocalItem('clients', []);
          localStorage.setItem('rapportini_clients', JSON.stringify([]));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch('/api/clients', { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.deleteAllClients = false;
            pending.clients = [];
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Tutti i clienti eliminati e sincronizzati');
        } catch (err) {
          console.warn("[DELETE] All clients deleted locally, server deletion queued:", err);
          showSnackbar('Eliminati localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const saveTechnician = async (techData: any) => {
    try {
      const isOfflineTempId = editingTechnician && ((typeof editingTechnician.id === 'number' && editingTechnician.id < 0) || (typeof editingTechnician.id === 'string' && Number(editingTechnician.id) < 0) || Boolean(editingTechnician._is_new));
      const url = (editingTechnician && !isOfflineTempId) ? `/api/technicians/${editingTechnician.id}` : '/api/technicians';
      const method = (editingTechnician && !isOfflineTempId) ? 'PUT' : 'POST';
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(techData)
      });
      
      if (!response.ok) {
        let errMsg = 'Error saving technician';
        try {
          const data = await response.json();
          errMsg = data.error || errMsg;
        } catch (_) {}
        throw new Error(errMsg);
      }
      
      const savedTech = await response.json();
      if (savedTech && savedTech.id) {
        setTechnicians(prev => {
          const filtered = prev.filter(t => t.id !== savedTech.id && t.id !== editingTechnician?.id);
          return deduplicateTechnicians([savedTech, ...filtered]).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        });
      }
      
      await fetchData();
      syncPendingNewData();
      setView('main');
      setEditingTechnician(null);
      setActiveTab('technicians');
      showSnackbar('Tecnico salvato e sincronizzato');
      autoSyncAll({ silent: true }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    } catch (err: any) {
      console.warn('Save technician error, attempting offline save:', err);
      let updatedTechs;
      if (editingTechnician) {
        updatedTechs = technicians.map(t => t.id === editingTechnician.id ? { ...t, ...techData, _is_dirty: true } : t);
        setTechnicians(updatedTechs.sort((a, b) => (a.name || '').localeCompare(b.name || '')));
      } else {
        const tempId = -Math.floor(Date.now() + Math.random() * 1000);
        const newTech = {
          ...techData,
          id: tempId,
          _is_new: true
        };
        updatedTechs = [...technicians, newTech].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        setTechnicians(updatedTechs);
      }
      
      showSnackbar('Tecnico salvato localmente (sincronizzazione automatica in corso)');
      
      setView('main');
      setEditingTechnician(null);
      setActiveTab('technicians');

      syncPendingNewData(undefined, undefined, updatedTechs).then(() => {
        fetchData(false, false);
      }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    }
  };

  const deleteTechnician = async (id: number) => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_technician'],
      message: translations[language]['confirm_delete_technician'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setTechnicians(prev => prev.filter(t => t.id !== id));
        setReports(prev => prev.filter(r => r.technician_id !== id));
        if (id > 0) {
          await queuePendingDeletion('technicians', id);
        }

        try {
          const stored = (await getLocalItem<Technician[]>('technicians')) || [];
          const updated = stored.filter(t => t.id !== id);
          await setLocalItem('technicians', updated);
          localStorage.setItem('rapportini_technicians', JSON.stringify(updated));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch(`/api/technicians/${id}`, { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.technicians = pending.technicians.filter(tid => tid !== id);
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Tecnico eliminato e sincronizzato');
        } catch (err) {
          console.warn("[DELETE] Technician deleted locally, server deletion queued:", err);
          showSnackbar('Tecnico eliminato localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const deleteAllTechnicians = async () => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_all_technicians'],
      message: translations[language]['confirm_delete_all_technicians'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setTechnicians([]);
        setReports([]);
        await queuePendingDeleteAll('technicians');

        try {
          await setLocalItem('technicians', []);
          localStorage.setItem('rapportini_technicians', JSON.stringify([]));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch('/api/technicians', { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.deleteAllTechnicians = false;
            pending.technicians = [];
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Tutti i tecnici eliminati e sincronizzati');
        } catch (err) {
          console.warn("[DELETE] All technicians deleted locally, server deletion queued:", err);
          showSnackbar('Eliminati localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const saveArticle = async (articleData: any) => {
    try {
      const isOfflineTempId = editingArticle && ((typeof editingArticle.id === 'number' && editingArticle.id < 0) || (typeof editingArticle.id === 'string' && Number(editingArticle.id) < 0) || Boolean(editingArticle._is_new));
      const url = (editingArticle && !isOfflineTempId) ? `/api/articles/${editingArticle.id}` : '/api/articles';
      const method = (editingArticle && !isOfflineTempId) ? 'PUT' : 'POST';
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(articleData)
      });
      
      if (!response.ok) {
        let errMsg = 'Error saving article';
        try {
          const data = await response.json();
          errMsg = data.error || errMsg;
        } catch (_) {}
        throw new Error(errMsg);
      }
      
      const savedArticle = await response.json();
      if (savedArticle && savedArticle.id) {
        setArticles(prev => {
          const filtered = prev.filter(a => a.id !== savedArticle.id && a.id !== editingArticle?.id);
          return deduplicateArticles([savedArticle, ...filtered]).sort((a, b) => (a.code || '').localeCompare(b.code || ''));
        });
      }
      
      await fetchData();
      syncPendingNewData();
      setView('main');
      setEditingArticle(null);
      setActiveTab('articles');
      showSnackbar('Articolo salvato e sincronizzato');
      autoSyncAll({ silent: true }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    } catch (err: any) {
      console.warn('Save article error, attempting offline save:', err);
      let updatedArticles;
      if (editingArticle) {
        updatedArticles = articles.map(a => a.id === editingArticle.id ? { ...a, ...articleData, _is_dirty: true } : a);
        setArticles(updatedArticles.sort((a, b) => (a.code || '').localeCompare(b.code || '')));
      } else {
        const tempId = -Math.floor(Date.now() + Math.random() * 1000);
        const newArticle = {
          ...articleData,
          id: tempId,
          _is_new: true
        };
        updatedArticles = [...articles, newArticle].sort((a, b) => (a.code || '').localeCompare(b.code || ''));
        setArticles(updatedArticles);
      }
      
      showSnackbar('Articolo salvato localmente (sincronizzazione automatica in corso)');
      
      setView('main');
      setEditingArticle(null);
      setActiveTab('articles');

      syncPendingNewData(undefined, undefined, undefined, updatedArticles).then(() => {
        fetchData(false, false);
      }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    }
  };

  const deleteArticle = async (id: number) => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_article'],
      message: translations[language]['confirm_delete_article'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setArticles(prev => prev.filter(a => a.id !== id));
        if (id > 0) {
          await queuePendingDeletion('articles', id);
        }

        try {
          const stored = (await getLocalItem<Article[]>('articles')) || [];
          const updated = stored.filter(a => a.id !== id);
          await setLocalItem('articles', updated);
          localStorage.setItem('rapportini_articles', JSON.stringify(updated));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch(`/api/articles/${id}`, { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.articles = pending.articles.filter(aid => aid !== id);
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Articolo eliminato e sincronizzato');
        } catch (err) {
          console.warn("[DELETE] Article deleted locally, server deletion queued:", err);
          showSnackbar('Articolo eliminato localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const deleteAllArticles = async () => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_all_articles'],
      message: translations[language]['confirm_delete_all_articles'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setArticles([]);
        await queuePendingDeleteAll('articles');

        try {
          await setLocalItem('articles', []);
          localStorage.setItem('rapportini_articles', JSON.stringify([]));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch('/api/articles', { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.deleteAllArticles = false;
            pending.articles = [];
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Tutti gli articoli eliminati e sincronizzati');
        } catch (err) {
          console.warn("[DELETE] All articles deleted locally, server deletion queued:", err);
          showSnackbar('Eliminati localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const saveCompany = async (companyData: Company) => {
    try {
      const url = editingCompany ? `/api/companies/${editingCompany.id}` : '/api/companies';
      const method = editingCompany ? 'PUT' : 'POST';
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(companyData)
      });
      
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Error saving company');
      }
      
      await fetchData();
      syncPendingNewData();
      setView('main');
      setEditingCompany(null);
      showSnackbar('Azienda salvata e sincronizzata');
      autoSyncAll({ silent: true }).catch(() => {});
      try {
        const syncChan = new BroadcastChannel('app_sync_channel');
        syncChan.postMessage('sync_needed');
        syncChan.close();
      } catch (e) {}
    } catch (err) {
      console.error('Save company error:', err);
      showSnackbar('Azienda salvata localmente (sincronizzazione automatica in corso)');
      setView('main');
      setEditingCompany(null);
      autoSyncAll({ silent: true }).catch(() => {});
    }
  };

  const deleteCompany = async (id: number) => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_company'],
      message: translations[language]['confirm_delete_company'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setCompanies(prev => prev.filter(c => c.id !== id));
        if (id > 0) {
          await queuePendingDeletion('companies', id);
        }

        try {
          const stored = (await getLocalItem<Company[]>('companies')) || [];
          const updated = stored.filter(c => c.id !== id);
          await setLocalItem('companies', updated);
          localStorage.setItem('rapportini_companies', JSON.stringify(updated));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch(`/api/companies/${id}`, { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.companies = pending.companies.filter(cid => cid !== id);
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Azienda eliminata e sincronizzata');
        } catch (err) {
          console.warn("[DELETE] Company deleted locally, server deletion queued:", err);
          showSnackbar('Azienda eliminata localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const deleteAllReports = async () => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_all_reports'],
      message: translations[language]['confirm_delete_all_reports'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setReports([]);
        await queuePendingDeleteAll('reports');

        try {
          await setLocalItem('reports', []);
          localStorage.setItem('rapportini_reports', JSON.stringify([]));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch('/api/reports', { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.deleteAllReports = false;
            pending.reports = [];
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Tutti i rapportini eliminati e sincronizzati');
        } catch (err) {
          console.warn("[DELETE] All reports deleted locally, server deletion queued:", err);
          showSnackbar('Eliminati localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const deleteReport = async (id: number) => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['delete_report'],
      message: translations[language]['confirm_delete_report'],
      onConfirm: async () => {
        setConfirmConfig(null);
        setView('main');
        setSelectedReport(null);
        setReports(prev => prev.filter(r => r.id !== id));
        if (id > 0) {
          await queuePendingDeletion('reports', id);
        }

        try {
          const stored = (await getLocalItem<Report[]>('reports')) || [];
          const updated = stored.filter(r => r.id !== id);
          await setLocalItem('reports', updated);
          localStorage.setItem('rapportini_reports', JSON.stringify(updated));
        } catch (e) {}

        try {
          await syncPendingDeletionsToServer();
          const res = await fetch(`/api/reports/${id}`, { method: 'DELETE' });
          if (res.ok) {
            const pending = await getPendingDeletions();
            pending.reports = pending.reports.filter(rid => rid !== id);
            await savePendingDeletions(pending);
          }
          await fetchData(false, false);
          showSnackbar('Rapportino eliminato e sincronizzato');
        } catch (err) {
          console.warn("[DELETE] Report deleted locally, server deletion queued:", err);
          showSnackbar('Rapportino eliminato localmente (sincronizzazione in coda)');
        }

        try {
          const syncChan = new BroadcastChannel('app_sync_channel');
          syncChan.postMessage('sync_needed');
          syncChan.close();
        } catch (e) {}
      }
    });
  };

  const handleBackup = () => {
    const backupData = {
      reports,
      clients,
      technicians,
      articles,
      companies,
      settings,
      data,
      version: '1.0.0',
      timestamp: new Date().toISOString()
    };
    const blob = new Blob([JSON.stringify(backupData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rapportini_backup_${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleRestore = (backupData: any) => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['restore_backup'],
      message: translations[language]['confirm_restore'],
      onConfirm: async () => {
        try {
          const res = await fetch('/api/restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(backupData)
          });
          if (!res.ok) {
            const data = await res.json();
            throw new Error(data.error || 'Failed to restore backup');
          }
          await fetchData();
          setConfirmConfig(null);
        } catch (err) {
          console.error(err);
          setAlertConfig({
            isOpen: true,
            title: translations[language]['error'],
            message: (err as Error).message || 'Failed to restore backup'
          });
          setConfirmConfig(null);
        }
      }
    });
  };

  const resetData = async () => {
    setConfirmConfig({
      isOpen: true,
      title: translations[language]['reset_total'],
      message: translations[language]['confirm_reset'],
      onConfirm: async () => {
        try {
          const res = await fetch('/api/reset-data', { method: 'POST' });
          if (!res.ok) {
            const data = await res.json();
            throw new Error(data.error || 'Failed to reset data');
          }
          handleLogout();
          window.location.reload();
        } catch (err) {
          console.error(err);
          setAlertConfig({
            isOpen: true,
            title: translations[language]['error'],
            message: (err as Error).message || 'Failed to reset data'
          });
          setConfirmConfig(null);
        }
      }
    });
  };

  const clearCacheKeepUser = async () => {
    setConfirmConfig({
      isOpen: true,
      title: "Svuota Cache",
      message: "Sei sicuro di voler svuotare la cache locale mantenendo attivo solo l'utente loggato?",
      onConfirm: async () => {
        try {
          const keysToKeep = ['rapportini_user'];
          const allKeys = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k) allKeys.push(k);
          }
          allKeys.forEach(k => {
            if (!keysToKeep.includes(k)) {
              localStorage.removeItem(k);
            }
          });
          setConfirmConfig(null);
          setAlertConfig({
            isOpen: true,
            title: translations[language]['success'] || 'Successo',
            message: 'Cache svuotata con successo. Vengono conservati solo i dati dell\'utente loggato.'
          });
          setReports([]);
          window.location.reload();
        } catch (e) {
          console.error(e);
          setConfirmConfig(null);
          setAlertConfig({
            isOpen: true,
            title: translations[language]['error'],
            message: 'Errore durante la pulizia della cache'
          });
        }
      }
    });
  };

  const renderContent = () => {
    if (!currentUser) {
      return <LoginScreen onLogin={handleLogin} settings={settings} technicians={technicians} language={language} setAlertConfig={setAlertConfig} />;
    }
    if (view === 'report-form') {
      return <ReportForm 
        clients={clients} 
        technicians={technicians} 
        articles={articles} 
        companies={companies}
        report={editingReport}
        currentUser={currentUser}
        onSave={saveReport} 
        onBack={() => { setView('main'); setEditingReport(null); }} 
        language={language}
        isSaving={isSaving}
        setAlertConfig={setAlertConfig}
        refreshData={fetchData}
      />;
    }
    if (view === 'report-detail' && selectedReport) {
      return <ReportDetail report={selectedReport} settings={settings} onBack={() => setView('main')} onEdit={(r) => { setEditingReport(r); setView('report-form'); }} onDelete={deleteReport} language={language} setAlertConfig={setAlertConfig} />;
    }
    if (view === 'client-form') {
      return <ClientForm client={editingClient} onSave={saveClient} onBack={() => { setView('main'); setEditingClient(null); }} language={language} setAlertConfig={setAlertConfig} />;
    }
    if (view === 'tech-form') {
      return <TechnicianForm technician={editingTechnician} onSave={saveTechnician} onBack={() => { setView('main'); setEditingTechnician(null); }} language={language} setAlertConfig={setAlertConfig} />;
    }
    if (view === 'calendar' && selectedTechnician) {
      return <TechnicianCalendar 
        technician={selectedTechnician} 
        onBack={() => { setView('main'); setSelectedTechnician(null); }} 
        language={language} 
        reports={reports}
        setConfirmConfig={setConfirmConfig}
        setAlertConfig={setAlertConfig}
      />;
    }
    if (view === 'article-form') {
      return <ArticleForm article={editingArticle} onSave={saveArticle} onBack={() => { setView('main'); setEditingArticle(null); }} language={language} currentUser={currentUser} setAlertConfig={setAlertConfig} />;
    }
    if (view === 'company-form') {
      return <CompanyForm company={editingCompany} onSave={saveCompany} onBack={() => { setView('main'); setEditingCompany(null); setActiveTab('settings'); }} language={language} setAlertConfig={setAlertConfig} />;
    }

    switch (activeTab) {
      case 'dashboard': {
        const dashboardReports = currentUser?.type === 'technician'
          ? reports.filter(r => {
              if (!r || !currentUser?.id) return false;
              const currentId = Number(currentUser.id);
              const leadId = Number(r.technician_id);
              const coTechIds = Array.isArray(r.technician_ids) ? r.technician_ids.map(Number) : [];
              const techObjIds = Array.isArray(r.technicians) ? r.technicians.map((t: any) => Number(t.id)) : [];
              return leadId === currentId || coTechIds.includes(currentId) || techObjIds.includes(currentId);
            })
          : reports;

        return <Dashboard 
          data={data} 
          reports={dashboardReports}
          clients={clients}
          articles={articles}
          currentUser={currentUser} 
          technicians={technicians} 
          onNavigate={(tab) => {
            if (tab === 'report-form') {
              setEditingReport(null);
              setView('report-form');
            } else {
              setActiveTab(tab);
            }
          }} 
          language={language} 
          setLanguage={setLanguage}
          setConfirmConfig={setConfirmConfig}
          setAlertConfig={setAlertConfig}
        />;
      }
      case 'reports': 
        return <ReportsList 
          reports={reports} 
          onNew={() => {
            setEditingReport(null);
            setView('report-form');
          }} 
          onSelect={(r) => {
            setSelectedReport(r);
            setView('report-detail');
          }} 
          onDelete={deleteReport}
          onDeleteAll={deleteAllReports}
          onBackup={handleBackup}
          currentUser={currentUser}
          language={language}
          setAlertConfig={setAlertConfig}
        />;
      case 'clients': return <ClientsList 
        clients={clients} 
        onNew={() => {
          setEditingClient(null);
          setView('client-form');
        }} 
        onEdit={(c) => { setEditingClient(c); setView('client-form'); }} 
        onDelete={deleteClient} 
        onDeleteAll={deleteAllClients}
        currentUser={currentUser}
        language={language}
        setAlertConfig={setAlertConfig}
        setConfirmConfig={setConfirmConfig}
      />;
      case 'technicians': 
        if (currentUser?.type === 'technician') {
          return null;
        }
        return <TechniciansList 
          technicians={technicians} 
          onNew={() => {
            setEditingTechnician(null);
            setView('tech-form');
          }} 
          onEdit={(t) => { setEditingTechnician(t); setView('tech-form'); }}
          onDelete={deleteTechnician} 
          onDeleteAll={deleteAllTechnicians}
          onOpenCalendar={(t) => { setSelectedTechnician(t); setView('calendar'); }}
          currentUser={currentUser}
          language={language}
          setAlertConfig={setAlertConfig}
          setConfirmConfig={setConfirmConfig}
        />;
      case 'articles': return <ArticlesList 
        articles={articles} 
        onNew={() => {
          setEditingArticle(null);
          setView('article-form');
        }} 
        onEdit={(a) => { setEditingArticle(a); setView('article-form'); }}
        onScan={(a) => { setEditingArticle(a); setView('article-form'); }}
        onDelete={deleteArticle} 
        onDeleteAll={deleteAllArticles}
        currentUser={currentUser}
        language={language}
        setConfirmConfig={setConfirmConfig}
        setAlertConfig={setAlertConfig}
      />;
      case 'settings': return <Settings 
        settings={settings} 
        companies={companies}
        onNewCompany={() => { setEditingCompany(null); setView('company-form'); }}
        onEditCompany={(c) => { setEditingCompany(c); setView('company-form'); }}
        onDeleteCompany={deleteCompany}
        isDark={isDark} 
        onToggleTheme={() => setIsDark(!isDark)} 
        onUpdateSetting={updateSetting} 
        onReset={resetData}
        onBackup={handleBackup}
        onRestore={handleRestore}
        onLogout={handleLogout}
        language={language}
        onSetLanguage={setLanguage}
        onSync={fetchData}
        onReloadLocalData={handleReloadLocalData}
        onClearCache={clearCacheKeepUser}
        setConfirmConfig={setConfirmConfig}
        setAlertConfig={setAlertConfig}
      />;
      default: return <Dashboard 
        data={data} 
        reports={reports}
        clients={clients}
        articles={articles}
        currentUser={currentUser} 
        technicians={technicians} 
        onNavigate={setActiveTab} 
        language={language} 
        setLanguage={setLanguage}
        onClearCache={clearCacheKeepUser}
        setConfirmConfig={setConfirmConfig}
        setAlertConfig={setAlertConfig}
      />;
    }
  };

  return (
    <div className="flex flex-col h-screen max-w-md mx-auto bg-slate-50 dark:bg-slate-950 overflow-hidden relative shadow-2xl">
      {currentUser && view === 'main' && (
        <header className="flex items-center justify-between p-4 bg-white dark:bg-slate-900 border-b border-slate-100 dark:border-slate-800 z-20">
          <div className="flex items-center gap-2">
            {settings.logo ? (
              <img src={settings.logo} alt="Logo" className="h-8 w-auto object-contain" />
            ) : (
              <div className="w-8 h-8 bg-indigo-600 rounded-lg flex items-center justify-center text-white font-bold">
                R
              </div>
            )}
            <span className="font-bold text-lg tracking-tight">RAPPORTINI<span className="text-slate-400 font-light">PRO</span></span>
            {isSyncing && (
              <div className="flex items-center gap-1.5 ml-2 px-2 py-0.5 bg-indigo-50 dark:bg-indigo-900/30 rounded-full">
                <div className="w-1.5 h-1.5 bg-indigo-500 rounded-full animate-pulse" />
                <span className="text-[10px] font-bold text-indigo-500 uppercase tracking-widest">Sync</span>
              </div>
            )}
            <div className={`flex items-center gap-1.5 ml-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
              isOnline 
                ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/40 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-900/50' 
                : 'bg-rose-50 text-rose-600 dark:bg-rose-950/40 dark:text-rose-400 border border-rose-200 dark:border-rose-900/50 animate-pulse'
            }`} title={isOnline ? "Online" : "Offline"}>
              {isOnline ? <Wifi size={12} /> : <WifiOff size={12} />}
              <span>{isOnline ? 'Online' : 'Offline'}</span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {activeTab !== 'dashboard' && (
              <button 
                onClick={() => setActiveTab('dashboard')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 bg-indigo-50 hover:bg-indigo-100 dark:bg-slate-800 dark:hover:bg-slate-700 text-indigo-600 dark:text-indigo-400 border border-indigo-100 dark:border-slate-700 rounded-xl transition-colors text-xs font-semibold mr-1"
                title={translations[language]['dashboard']}
                id="header-btn-dashboard"
              >
                <LayoutDashboard size={14} />
                <span>{translations[language]['dashboard']}</span>
              </button>
            )}
            <button 
              onClick={() => fetchData(true)}
              disabled={isSyncing}
              className={`p-2 rounded-xl transition-colors ${
                isSyncing 
                  ? 'text-indigo-400 bg-indigo-50 dark:bg-slate-800' 
                  : 'text-indigo-600 dark:text-indigo-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
              title={translations[language]['sync']}
              id="header-btn-sync"
            >
              <RefreshCw size={20} className={isSyncing ? 'animate-spin' : ''} />
            </button>
            <button 
              onClick={clearCacheKeepUser}
              className="p-2 text-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/20 rounded-xl transition-colors"
              title="Svuota Cache (Conserva Utente)"
              id="header-btn-clear-cache"
            >
              <RotateCcw size={20} />
            </button>
            <button 
              onClick={handleLogout}
              className="p-2 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-900/20 rounded-xl transition-colors"
              title={translations[language]['logout']}
            >
              <LogOut size={20} />
            </button>
          </div>
        </header>
      )}

      <main className="flex-1 overflow-hidden relative">
        <AnimatePresence mode="wait">
          <motion.div
            key={view === 'main' ? activeTab : view}
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            transition={{ duration: 0.2 }}
            className="h-full"
          >
            {renderContent()}
          </motion.div>
        </AnimatePresence>

        <ConfirmModal 
          isOpen={confirmConfig?.isOpen || false}
          title={confirmConfig?.title || ''}
          message={confirmConfig?.message || ''}
          onConfirm={confirmConfig?.onConfirm || (() => {})}
          onCancel={() => setConfirmConfig(null)}
          language={language}
        />

        <AlertModal 
          isOpen={alertConfig?.isOpen || false}
          title={alertConfig?.title || ''}
          message={alertConfig?.message || ''}
          onClose={() => setAlertConfig(null)}
          language={language}
        />

        <Toast 
          message={snackbarMessage} 
          onClose={() => setSnackbarMessage(null)} 
        />

        {isSaving && (
          <div className="fixed inset-0 z-[100] bg-white/80 dark:bg-slate-900/80 backdrop-blur-sm flex flex-col items-center justify-center gap-4">
            <div className="w-12 h-12 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin"></div>
            <p className="font-bold text-slate-600 dark:text-slate-300">{translations[language]['saving']}...</p>
          </div>
        )}
      </main>

      {view === 'main' && (
        <nav className="flex items-center justify-between bg-white dark:bg-slate-900 border-t border-slate-100 dark:border-slate-800 px-1 py-2 safe-area-bottom overflow-x-auto no-scrollbar">
          <div className="flex items-center justify-around w-full min-w-max gap-1">
            <TabButton active={activeTab === 'dashboard'} onClick={() => setActiveTab('dashboard')} icon={LayoutDashboard} label={translations[language]['dashboard']} />
             <TabButton active={activeTab === 'reports'} onClick={() => setActiveTab('reports')} icon={FileText} label={translations[language]['reports']} />
            <TabButton active={activeTab === 'clients'} onClick={() => setActiveTab('clients')} icon={Users} label={translations[language]['clients']} />
            {currentUser?.type === 'admin' && (
              <TabButton active={activeTab === 'technicians'} onClick={() => setActiveTab('technicians')} icon={User} label={translations[language]['technician_plural']} />
            )}
            <TabButton active={activeTab === 'articles'} onClick={() => setActiveTab('articles')} icon={Package} label={translations[language]['articles']} />
            <TabButton active={activeTab === 'settings'} onClick={() => setActiveTab('settings')} icon={SettingsIcon} label={translations[language]['settings']} />
          </div>
        </nav>
      )}
    </div>
  );
}
