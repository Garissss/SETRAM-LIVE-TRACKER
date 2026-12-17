// Préférences locales (localStorage) — aucun compte, aucune donnée envoyée au serveur.
import { useCallback, useEffect, useState } from 'react';

export type ThemePref = 'system' | 'light' | 'dark';

export interface FavoriteStop {
  stop_id: string;
  name: string;
  lat: number;
  lon: number;
  walk_min: number | null; // temps de marche manuel (null = calcul via géolocalisation)
  route_ids: string[]; // lignes à suivre (vide = toutes)
}

export interface CommuteProfile {
  id: string;
  name: string;
  stop_id: string;
  stop_name: string;
  route_ids: string[];
  headsign: string | null;
  days: number[]; // 0 = dimanche … 6 = samedi
  start: string; // "07:00"
  end: string; // "09:30"
  walk_min: number;
}

export interface TransferWatch {
  id: string;
  from_trip_id: string;
  from_label: string;
  to_stop_id: string;
  to_stop_name: string;
  to_route_id: string;
  to_label: string;
  created_at: number;
}

export interface ArrivalWatch {
  vehicle_id: string;
  stop_id: string;
  stop_name: string;
  label: string;
  threshold_min: number;
  radius_m: number;
  notified: boolean;
}

const PREFIX = 'slt.';

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

const listeners = new Map<string, Set<() => void>>();

/** État React persistant et synchronisé entre composants (et onglets). */
export function useStored<T>(key: string, fallback: T): [T, (v: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => read(key, fallback));

  useEffect(() => {
    const sync = () => setValue(read(key, fallback));
    const set = listeners.get(key) ?? new Set();
    set.add(sync);
    listeners.set(key, set);
    const onStorage = (e: StorageEvent) => e.key === PREFIX + key && sync();
    window.addEventListener('storage', onStorage);
    return () => {
      set.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const update = useCallback(
    (v: T | ((prev: T) => T)) => {
      const next = typeof v === 'function' ? (v as (p: T) => T)(read(key, fallback)) : v;
      localStorage.setItem(PREFIX + key, JSON.stringify(next));
      listeners.get(key)?.forEach((fn) => fn());
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  return [value, update];
}

export const uid = () => Math.random().toString(36).slice(2, 10);

/** Profil domicile-travail actif à l'instant `d`. */
export function activeCommute(profiles: CommuteProfile[], d = new Date()): CommuteProfile | null {
  const minutes = d.getHours() * 60 + d.getMinutes();
  const toMin = (s: string) => {
    const [h, m] = s.split(':').map(Number);
    return h * 60 + (m || 0);
  };
  return (
    profiles.find((p) => p.days.includes(d.getDay()) && toMin(p.start) <= minutes && minutes <= toMin(p.end)) ?? null
  );
}
