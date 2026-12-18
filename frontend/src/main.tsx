import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App';
import { api, isNative } from './lib/api';
import './index.css';

// Appli Android : les fichiers sont déjà dans l'APK, pas de service worker (version web uniquement)
if (!isNative()) registerSW({ immediate: true });

// Au tout premier chargement, les tracés sont demandés avant que le service worker ne contrôle la page :
// on les redemande dès qu'il prend la main pour qu'ils soient disponibles hors ligne.
if (!isNative() && 'serviceWorker' in navigator) {
  const warm = () => {
    api('/api/network').catch(() => {});
    api('/api/routes').catch(() => {});
  };
  navigator.serviceWorker.addEventListener('controllerchange', warm, { once: true });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
