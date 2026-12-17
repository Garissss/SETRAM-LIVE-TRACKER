import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type GeocodeResult, type RouteInfo, type StopLight } from '../lib/api';
import { fold } from '../lib/format';
import { haversine } from '../lib/geo';
import { RouteChip, Section, Wheelchair } from './ui';

interface Props {
  routes: RouteInfo[];
  allStops: StopLight[];
  userPos: { lat: number; lon: number } | null;
  onLocate: () => void;
  onRoute: (r: RouteInfo) => void;
  onStop: (s: StopLight) => void;
  onAddress: (a: GeocodeResult) => void;
}

export default function SearchPanel({ routes, allStops, userPos, onLocate, onRoute, onStop, onAddress }: Props) {
  const [q, setQ] = useState('');
  const [stops, setStops] = useState<StopLight[]>([]);
  const [addresses, setAddresses] = useState<GeocodeResult[]>([]);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const query = q.trim();
    if (!query) {
      setStops([]);
      setAddresses([]);
      return;
    }
    const ctrl = new AbortController();
    const t = window.setTimeout(async () => {
      setBusy(true);
      try {
        const [s, a] = await Promise.all([
          api<StopLight[]>('/api/stops/search', { q: query }, ctrl.signal),
          query.length >= 3 && !/^[a-z]?\d{1,3}$/i.test(query) ? api<GeocodeResult[]>('/api/geocode', { q: query }, ctrl.signal).catch(() => []) : Promise.resolve([]),
        ]);
        setStops(s);
        setAddresses(a);
      } catch {
        /* annulé ou hors ligne */
      } finally {
        setBusy(false);
      }
    }, 200);
    return () => {
      window.clearTimeout(t);
      ctrl.abort();
    };
  }, [q]);

  // Calcul 100 % local : la position de l'utilisateur n'est jamais envoyée au serveur.
  const nearby = useMemo(() => {
    if (!userPos) return null;
    return allStops
      .map((s) => ({ ...s, distance_m: Math.round(haversine(userPos.lat, userPos.lon, s.lat, s.lon)) }))
      .filter((s) => s.distance_m <= 700)
      .sort((a, b) => a.distance_m - b.distance_m)
      .slice(0, 12);
  }, [allStops, userPos]);

  const f = fold(q.trim());
  const lineHits = f ? routes.filter((r) => fold(r.short_name) === f || fold(r.short_name).startsWith(f) || fold(r.long_name).includes(f)).slice(0, 8) : [];
  const routeById = new Map(routes.map((r) => [r.route_id, r]));

  const stopRow = (s: StopLight) => (
    <li key={s.stop_id}>
      <button type="button" onClick={() => onStop(s)} className="flex w-full items-center gap-2 rounded-xl px-2 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800">
        <span aria-hidden className="text-slate-400">●</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{s.name}</span>
          <span className="mt-0.5 flex flex-wrap gap-1">
            {s.routes.slice(0, 8).map((rid) => routeById.get(rid)).filter(Boolean).map((r) => <RouteChip key={r!.route_id} route={r!} size="sm" />)}
          </span>
        </span>
        <Wheelchair value={s.wheelchair} />
        {s.distance_m != null && <span className="text-sm tabular-nums text-slate-500">{s.distance_m} m</span>}
      </button>
    </li>
  );

  return (
    <div>
      <label className="sr-only" htmlFor="search">
        Rechercher un arrêt, une ligne ou une adresse
      </label>
      <div className="sticky top-0 z-10 -mx-1 mb-3 bg-inherit px-1 pb-1">
        <input
          id="search"
          ref={input}
          type="search"
          inputMode="search"
          autoComplete="off"
          enterKeyHint="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Arrêt, ligne ou adresse…"
          className="h-12 w-full rounded-2xl bg-slate-100 px-4 text-base outline-none ring-sky-500 focus:ring-2 dark:bg-slate-800"
        />
      </div>

      {!q && (
        <Section
          title="Arrêts proches"
          right={
            <button type="button" onClick={onLocate} className="text-sm font-semibold text-sky-700 dark:text-sky-300">
              ◎ Me localiser
            </button>
          }
        >
          {!userPos && <p className="text-sm text-slate-500">Activez la localisation pour voir les arrêts autour de vous. Votre position n'est jamais enregistrée.</p>}
          {userPos && nearby && nearby.length === 0 && <p className="text-sm text-slate-500">Aucun arrêt à moins de 700 m.</p>}
          <ul>{nearby?.map(stopRow)}</ul>
        </Section>
      )}

      {lineHits.length > 0 && (
        <Section title="Lignes">
          <div className="flex flex-wrap gap-2">
            {lineHits.map((r) => (
              <button key={r.route_id} type="button" onClick={() => onRoute(r)} className="flex items-center gap-2 rounded-xl bg-slate-100 py-1 pl-1 pr-3 dark:bg-slate-800" title={r.long_name}>
                <RouteChip route={r} />
                <span className="max-w-48 truncate text-sm">{r.long_name}</span>
              </button>
            ))}
          </div>
        </Section>
      )}
      {stops.length > 0 && (
        <Section title="Arrêts">
          <ul>{stops.map(stopRow)}</ul>
        </Section>
      )}
      {addresses.length > 0 && (
        <Section title="Adresses">
          <ul>
            {addresses.map((a) => (
              <li key={a.label}>
                <button type="button" onClick={() => onAddress(a)} className="flex w-full items-center gap-2 rounded-xl px-2 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800">
                  <span aria-hidden>📍</span>
                  <span className="truncate">{a.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {q && !busy && !stops.length && !addresses.length && !lineHits.length && <p className="py-6 text-center text-slate-500">Aucun résultat pour « {q} ».</p>}
    </div>
  );
}
