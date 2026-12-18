import type { DelayClass, VehicleState } from './api';

const clockFmt = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });

export const clock = (epoch: number | null | undefined) => (epoch ? clockFmt.format(new Date(epoch * 1000)) : '--:--');

/** « 03:15 » (mm:ss), ou « 1:02:05 » au-delà d'une heure. */
export function countdown(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
}

/** Temps d'attente lisible : « À l'approche », « Dans 4 min », « 14:32 ». */
export function waitLabel(seconds: number, epoch?: number): string {
  if (seconds <= 60) return "À l'approche";
  if (seconds < 60 * 60) return `${Math.floor(seconds / 60)} min`;
  return epoch ? clock(epoch) : `${Math.floor(seconds / 60)} min`;
}

export function ageLabel(seconds: number): string {
  if (seconds < 60) return `il y a ${Math.max(0, Math.round(seconds))} s`;
  if (seconds < 3600) return `il y a ${Math.floor(seconds / 60)} min`;
  return `il y a ${Math.floor(seconds / 3600)} h`;
}

export const DELAY_COLORS: Record<DelayClass, string> = {
  avance: '#2563eb',
  a_l_heure: '#16a34a',
  leger_retard: '#f59e0b',
  retard: '#dc2626',
  inconnu: '#94a3b8',
};

/** Variantes lumineuses des couleurs de retard pour les halos et bandeaux néon de la carte 3D. */
export const DELAY_NEON: Record<DelayClass, string> = {
  avance: '#3ba0ff',
  a_l_heure: '#22e584',
  leger_retard: '#ffb020',
  retard: '#ff3b55',
  inconnu: '#94a3b8',
};

export const DELAY_TEXT: Record<DelayClass, string> = {
  avance: 'En avance',
  a_l_heure: "À l'heure",
  leger_retard: 'Léger retard',
  retard: 'Retard',
  inconnu: 'Théorique',
};

export const STATE_TEXT: Record<VehicleState, string> = {
  EN_MOUVEMENT: 'En mouvement',
  ARRET_COMMERCIAL: "À l'arrêt",
  RALENTI: 'Ralenti',
  IMMOBILISE_TRAFIC: 'Immobilisé (trafic)',
  INCONNU: 'État inconnu',
};

export const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
