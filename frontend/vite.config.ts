import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

const backend = process.env.BACKEND_URL ?? 'http://localhost:8000';
// Partage gratuit sans domaine : tunnel Cloudflare (adresse aléatoire en *.trycloudflare.com), voir README
const allowedHosts = ['.trycloudflare.com'];

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg', 'icon-192.png', 'icon-512.png', 'theme.js'],
      manifest: {
        name: 'SETRAM Live Tracker',
        short_name: 'SETRAM Live',
        description: 'Bus et tramways SETRAM en temps réel',
        lang: 'fr',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#0b1220',
        theme_color: '#0b1220',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/ws\//],
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,woff2}'],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        runtimeCaching: [
          {
            // Tracés et lignes : disponibles hors ligne
            urlPattern: ({ url }) => url.pathname === '/api/network' || url.pathname === '/api/routes',
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'slt-network', expiration: { maxEntries: 8, maxAgeSeconds: 14 * 86400 } },
          },
          {
            urlPattern: ({ url }) => /^\/api\/stops\/[^/]+\/departures$/.test(url.pathname),
            handler: 'NetworkFirst',
            options: { cacheName: 'slt-departures', networkTimeoutSeconds: 4, expiration: { maxEntries: 30, maxAgeSeconds: 3600 } },
          },
          {
            // TileJSON : pointe vers la version courante des tuiles, on la revalide à chaque ouverture
            urlPattern: ({ url }) => url.hostname === 'tiles.openfreemap.org' && url.pathname === '/planet',
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'slt-basemap-meta', expiration: { maxEntries: 4 } },
          },
          {
            urlPattern: ({ url }) => url.hostname.endsWith('openfreemap.org'),
            handler: 'CacheFirst',
            options: {
              cacheName: 'slt-basemap',
              expiration: { maxEntries: 2500, maxAgeSeconds: 30 * 86400 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    allowedHosts,
    proxy: {
      '/api': { target: backend, changeOrigin: false },
      '/ws': { target: backend.replace(/^http/, 'ws'), ws: true },
    },
  },
  preview: {
    allowedHosts,
    proxy: {
      '/api': { target: backend, changeOrigin: false },
      '/ws': { target: backend.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    // MapLibre dans un bloc séparé : mis en cache durablement entre deux versions de l'application
    rolldownOptions: { output: { advancedChunks: { groups: [{ name: 'maplibre', test: /node_modules[\\/]maplibre-gl/ }, { name: 'three', test: /node_modules[\\/]three[\\/]/ }, { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }] } } },
  },
});
