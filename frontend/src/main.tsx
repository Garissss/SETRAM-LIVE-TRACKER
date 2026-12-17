import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App';
import { api } from './lib/api';
import './index.css';

registerSW({ immediate: true });

// Au tout premier chargement, les tracés sont demandés avant que le service worker ne contrôle la page :
// on les redemande dès qu'il prend la main pour qu'ils soient disponibles hors ligne.
if ('serviceWorker' in navigator) {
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
