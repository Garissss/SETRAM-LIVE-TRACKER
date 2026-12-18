import type { CapacitorConfig } from '@capacitor/cli';

// Appli Android : l'interface (dist/) est embarquée dans l'APK ; les données viennent du serveur
// SETRAM Live (adresse saisie au premier lancement, ou fixée à la compilation par VITE_SERVER_URL).
const config: CapacitorConfig = {
  appId: 'fr.setramlive.app',
  appName: 'SETRAM Live',
  webDir: 'dist',
  android: {
    // Le serveur maison peut être en http sur le réseau local : autorisé (https recommandé)
    allowMixedContent: true,
  },
  server: { androidScheme: 'https' },
};

export default config;
