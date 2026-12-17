import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import './index.css';
import { installApiFetchInterceptor, isNativeApp } from './lib/api-config';
import { maybeAutoArchiveBackup, processDropboxQueue } from './lib/dropbox-sync';

installApiFetchInterceptor();
// Flush Dropbox queue + daily archive backup (only if connected).
setTimeout(() => { processDropboxQueue().catch(() => {}); maybeAutoArchiveBackup().catch(() => {}); }, 3000);
// PWA service worker (web/iPhone home-screen install); not in native app.
if (!isNativeApp() && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

// Global error handler
window.onerror = (message, source, lineno, colno, error) => {
  console.error("GLOBAL ERROR:", message, "at", source, ":", lineno, ":", colno, error);
};

window.onunhandledrejection = (event) => {
  // Suppress all unhandled rejections to avoid console noise from html-to-image
  event.preventDefault();
};

console.log("main.tsx execution started");

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
