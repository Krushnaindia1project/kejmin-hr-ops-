import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import type { BeforeInstallPromptEvent } from './hooks/usePWAInstall';
import './index.css';

// Capture Chrome beforeinstallprompt early before React mounts so Install App works immediately
window.addEventListener('beforeinstallprompt', (e: Event) => {
  e.preventDefault();
  window.__kejminInstallPrompt = e as BeforeInstallPromptEvent;
});

// Register PWA service worker for Chrome mobile installability and offline asset caching
registerSW({ immediate: true });

createRoot(document.getElementById('root')!).render(<App />);
