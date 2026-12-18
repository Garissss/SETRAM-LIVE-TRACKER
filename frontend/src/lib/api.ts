// Client de l'API backend. Le navigateur n'appelle jamais directement les serveurs Open Data.
// Version web : le backend est servi à la même adresse. Appli Android : l'adresse du serveur (le PC
// qui fait tourner le backend) est fixée à la compilation (VITE_SERVER_URL) ou saisie dans l'appli.

export type DelayClass = 'avance' | 'a_l_heure' | 'leger_retard' | 'retard' | 'inconnu';
export type VehicleState = 'EN_MOUVEMENT' | 'ARRET_COMMERCIAL' | 'RALENTI' | 'IMMOBILISE_TRAFIC' | 'INCONNU';
export type GpsStatus = 'live' | 'theoretical' | 'ghost' | 'cancelled' | 'skipped';

export interface RouteRef {
  route_id: string;
  short_name: string;
  color: string;
  text_color: string;
  mode: 'tram' | 'bus';
}

export interface RouteInfo extends RouteRef {
  long_name: string;
  type: number;
  directions: Record<string, string>;
}

export interface Vehicle extends RouteRef {
  vehicle_id: string;
  label: string | null;
  trip_id: string | null;
  headsign: string | null;
  direction_id: number | null;
  shape_id: string | null;
  lat: number;
  lon: number;
  bearing: number | null;
  speed_kmh: number | null;
  state: VehicleState;
  delay_s: number | null;
  delay_class: DelayClass;
  delay_label: string;
  delay_source: string;
  dist_along_m: number | null;
  off_route: boolean;
  next_stop: { stop_id: string; name: string } | null;
  timestamp: number;
  age_s: number;
  stale: boolean;
  vehicle_type: 'tramway' | 'bus';
  wheelchair: boolean | null;
  occupancy: string | null;
}

export interface EtaRow {
  stop_id: string;
  stop_name: string;
  scheduled: number;
  realtime: number | null;
  computed: number | null;
  estimated: number;
  delay_s: number | null;
  delay_class: DelayClass;
  delay_label: string;
  wait_min: number;
  source: 'realtime' | 'computed' | 'theoretical';
}

export interface VehicleDetail extends Vehicle {
  next_stops: EtaRow[];
  terminus?: string | null;
  immobile_for_s: number;
  cruise_kmh: number;
}

export interface LivePayload {
  type: 'vehicles';
  generated_at: number;
  last_updated: number | null;
  degraded: boolean;
  poll_interval_s: number;
  vehicles: Vehicle[];
}

export interface StopLight {
  stop_id: string;
  name: string;
  lat: number;
  lon: number;
  wheelchair: boolean | null;
  routes: string[];
  distance_m?: number;
}

export interface Departure extends Omit<RouteRef, 'route_id'> {
  route_id: string;
  trip_id: string;
  direction_id: number;
  headsign: string;
  stop_id: string;
  scheduled: number;
  realtime: number | null;
  estimated: number;
  delay_s: number | null;
  delay_class: DelayClass;
  delay_label: string;
  wait_s: number;
  approaching: boolean;
  gps: GpsStatus;
  source: string;
  vehicle_id: string | null;
  wheelchair: boolean | null;
}

export interface DepartureGroup extends RouteRef {
  direction_id: number;
  headsign: string;
  departures: Departure[];
}

export interface StopDepartures {
  stop: StopLight & { parent_station: string | null };
  generated_at: number;
  degraded: boolean;
  last_updated: number | null;
  departures: Departure[];
  groups: DepartureGroup[];
}

export interface TransferCheck {
  status: 'assuree' | 'tendue' | 'ratee' | 'inconnue';
  message: string;
  margin_s?: number;
  walk_s?: number;
  from?: RouteRef & {
    trip_id: string;
    headsign: string;
    alight_stop_name: string | null;
    arrival_estimated: number;
    arrival_scheduled: number;
    delay_s: number | null;
    live: boolean;
  };
  to?: Departure;
  alternative?: Departure | null;
}

export interface Alert {
  id: string;
  header: string;
  description: string;
  url: string | null;
  cause: string;
  effect: string;
  severity: string;
  routes: RouteRef[];
  stop_ids: string[];
}

export interface Health {
  status: 'ok' | 'degraded' | 'error' | 'starting';
  degraded: boolean;
  demo_mode: boolean;
  last_updated: number | null;
  server_time: number;
}

export interface GeocodeResult {
  label: string;
  lat: number;
  lon: number;
  kind: string | null;
}

export interface NetworkFeature {
  type: 'Feature';
  id?: string;
  properties: Record<string, unknown> & { kind: 'shape' | 'direction'; route_id: string };
  geometry: { type: 'LineString'; coordinates: [number, number][] } | null;
}

export interface Network {
  type: 'FeatureCollection';
  features: NetworkFeature[];
  static_hash: string;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const TOKEN_KEY = 'slt.token';
export const getToken = () => localStorage.getItem(TOKEN_KEY) || '';
export const setToken = (t: string) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));

type Listener = () => void;
const authListeners = new Set<Listener>();
export const onAuthRequired = (fn: Listener) => {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
};

const SERVER_KEY = 'slt.server';
type CapacitorGlobal = { isNativePlatform?: () => boolean };
/** Vrai dans l'appli Android (Capacitor), faux dans un navigateur. */
export const isNative = () => Boolean((window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor?.isNativePlatform?.());
export const normalizeServer = (s: string) => {
  let v = s.trim().replace(/\/+$/, '');
  if (v && !/^https?:\/\//i.test(v)) v = `https://${v}`;
  return v;
};
export const getServer = (): string => localStorage.getItem(SERVER_KEY) || normalizeServer(import.meta.env.VITE_SERVER_URL ?? '');
export const setServer = (s: string) => (s ? localStorage.setItem(SERVER_KEY, normalizeServer(s)) : localStorage.removeItem(SERVER_KEY));
/** L'appli Android ne sait pas encore où trouver le serveur. */
export const needsServer = () => isNative() && !getServer();
export const apiBase = () => getServer() || window.location.origin;
export const wsBase = () => apiBase().replace(/^http/i, 'ws');

/** Teste qu'une adresse répond bien comme un serveur SETRAM Live (pour l'écran de configuration). */
export async function probeServer(server: string, timeoutMs = 8000): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(new URL('/api/health', normalizeServer(server)), { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    const body = await res.json();
    return typeof body?.status === 'string';
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function api<T>(path: string, params?: Record<string, string | number | undefined>, signal?: AbortSignal): Promise<T> {
  const url = new URL(path, apiBase());
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers, signal });
  if (res.status === 401) authListeners.forEach((fn) => fn());
  if (!res.ok) {
    let detail = res.statusText;
    try {
      detail = (await res.json()).detail ?? detail;
    } catch {
      /* corps non JSON */
    }
    throw new ApiError(res.status, String(detail));
  }
  return res.json() as Promise<T>;
}

export const routesParam = (ids: Iterable<string> | null) => (ids ? [...ids].join(',') : undefined);
