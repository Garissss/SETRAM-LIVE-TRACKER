import { useState } from 'react';
import { api, type RouteInfo, type StopLight, type VehicleDetail } from '../lib/api';
import { ageLabel, clock, STATE_TEXT } from '../lib/format';
import { usePolling, useNow } from '../lib/live';
import { DelayBadge, RouteChip, Wheelchair, card } from './ui';

interface Props {
  vehicleId: string;
  updateKey: number; // change à chaque rafraîchissement temps réel
  follow: boolean;
  routes: RouteInfo[];
  onToggleFollow: () => void;
  onStopClick: (s: StopLight) => void;
  onWatchTransfer: (args: { fromTripId: string; fromLabel: string; stop: StopLight; route: RouteInfo }) => void;
}

const STATE_ICON: Record<string, string> = {
  EN_MOUVEMENT: '➜',
  ARRET_COMMERCIAL: '⏸',
  RALENTI: '🐢',
  IMMOBILISE_TRAFIC: '⛔',
  INCONNU: '?',
};

export default function VehiclePanel({ vehicleId, updateKey, follow, routes, onToggleFollow, onStopClick, onWatchTransfer }: Props) {
  const now = useNow(1000);
  const { data: v, error } = usePolling(() => api<VehicleDetail>(`/api/vehicles/${encodeURIComponent(vehicleId)}`), [vehicleId, updateKey], 15000);
  const [showTech, setShowTech] = useState(false);
  const [transferFor, setTransferFor] = useState<string | null>(null);
  const [stopRoutes, setStopRoutes] = useState<StopLight | null>(null);

  if (error && !v) return <p className="text-sm text-red-600">Ce véhicule n'émet plus de position ({error}).</p>;
  if (!v) return <div className={`${card} h-40 animate-pulse`} aria-busy="true" />;

  const age = now - v.timestamp;

  const openTransfer = async (stopId: string) => {
    if (transferFor === stopId) {
      setTransferFor(null);
      return;
    }
    setTransferFor(stopId);
    setStopRoutes(null);
    try {
      setStopRoutes(await api<StopLight>(`/api/stops/${encodeURIComponent(stopId)}`));
    } catch {
      setTransferFor(null);
    }
  };

  return (
    <div>
      <header className="mb-3 flex items-center gap-3">
        <RouteChip route={v} size="lg" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xl font-bold">→ {v.headsign ?? v.terminus ?? 'Destination inconnue'}</h2>
          <div className="flex flex-wrap items-center gap-1.5 text-sm text-slate-500 dark:text-slate-400">
            <span>{v.vehicle_type === 'tramway' ? 'Tramway' : 'Bus'}</span>
            <Wheelchair value={v.wheelchair} />
            <span className="tabular-nums">· GPS {ageLabel(age)}</span>
          </div>
        </div>
      </header>

      {/* L'essentiel en un coup d'œil : retard + état + vitesse */}
      <div className="mb-3 grid grid-cols-3 gap-2 text-center">
        <div className={`${card} flex flex-col items-center justify-center`}>
          <DelayBadge cls={v.delay_class} label={v.delay_label} big />
          <span className="mt-1 text-[11px] text-slate-500">{v.delay_source === 'realtime' ? 'SETRAM' : v.delay_source === 'computed' ? 'calcul GPS' : 'théorique'}</span>
        </div>
        <div className={card}>
          <div className="text-2xl font-bold tabular-nums">{v.speed_kmh != null ? Math.round(v.speed_kmh) : '–'}</div>
          <div className="text-[11px] text-slate-500">km/h</div>
        </div>
        <div className={card}>
          <div className="text-xl" aria-hidden>
            {STATE_ICON[v.state]}
          </div>
          <div className="text-[11px] font-medium leading-tight">{STATE_TEXT[v.state]}</div>
        </div>
      </div>

      {v.state === 'IMMOBILISE_TRAFIC' && (
        <div className="mb-3 rounded-xl bg-red-100 px-3 py-2 text-sm text-red-900 dark:bg-red-900/40 dark:text-red-100">
          Véhicule immobilisé hors arrêt depuis {Math.round(v.immobile_for_s / 60) || 1} min : bouchon ou incident possible.
        </div>
      )}
      {v.stale && (
        <div className="mb-3 rounded-xl bg-amber-100 px-3 py-2 text-sm text-amber-900 dark:bg-amber-900/40 dark:text-amber-100">
          Flux temps réel interrompu : dernière position connue affichée.
        </div>
      )}
      {v.off_route && (
        <div className="mb-3 rounded-xl bg-sky-100 px-3 py-2 text-sm text-sky-900 dark:bg-sky-900/40 dark:text-sky-100">Véhicule hors de son tracé habituel (déviation probable).</div>
      )}

      <button
        type="button"
        onClick={onToggleFollow}
        aria-pressed={follow}
        className={`mb-3 h-12 w-full rounded-2xl text-base font-semibold active:scale-[0.98] ${follow ? 'bg-rose-600 text-white' : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'}`}
      >
        {follow ? '◉ Caméra verrouillée — arrêter le suivi' : '◎ Suivre ce véhicule'}
      </button>

      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Prochains arrêts</h3>
      <ol className={`${card} divide-y divide-slate-100 p-0 dark:divide-slate-700/60`}>
        {v.next_stops.length === 0 && <li className="p-3 text-sm text-slate-500">Terminus atteint.</li>}
        {v.next_stops.map((s) => {
          const wait = s.estimated - now;
          const changed = s.source !== 'theoretical' && Math.abs(s.estimated - s.scheduled) >= 30;
          return (
            <li key={s.stop_id + s.scheduled} className="px-3 py-2">
              <div className="flex items-center gap-2">
                <button type="button" className="min-w-0 flex-1 truncate text-left font-medium hover:underline" onClick={() => onStopClick({ stop_id: s.stop_id, name: s.stop_name, lat: 0, lon: 0, wheelchair: null, routes: [] })}>
                  {s.stop_name}
                </button>
                <span className="w-20 text-right text-lg font-bold tabular-nums">{wait <= 60 ? 'Imminent' : `${Math.floor(wait / 60)} min`}</span>
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-sm tabular-nums text-slate-500 dark:text-slate-400">
                <span className={changed ? 'line-through' : ''} title="Théorique">
                  {clock(s.scheduled)}
                </span>
                {changed && (
                  <span className="font-semibold text-slate-800 dark:text-slate-100" title="Estimé">
                    {clock(s.estimated)}
                  </span>
                )}
                <DelayBadge cls={s.delay_class} label={s.delay_label} />
                <button type="button" onClick={() => openTransfer(s.stop_id)} className="ml-auto rounded-full px-2 py-1 text-xs font-semibold text-sky-700 hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-900/40">
                  ⇄ Correspondance
                </button>
              </div>
              {transferFor === s.stop_id && (
                <div className="mt-2 rounded-xl bg-slate-50 p-2 dark:bg-slate-900/50">
                  <div className="mb-1 text-xs text-slate-500">Surveiller une correspondance à {s.stop_name} avec :</div>
                  <div className="flex flex-wrap gap-1.5">
                    {!stopRoutes && <span className="text-xs">Chargement…</span>}
                    {stopRoutes &&
                      routes
                        .filter((r) => r.route_id !== v.route_id && stopRoutes.routes.includes(r.route_id))
                        .map((r) => (
                          <button
                            key={r.route_id}
                            type="button"
                            onClick={() => {
                              onWatchTransfer({ fromTripId: v.trip_id!, fromLabel: `${v.short_name} → ${v.headsign ?? ''}`, stop: stopRoutes, route: r });
                              setTransferFor(null);
                            }}
                          >
                            <RouteChip route={r} />
                          </button>
                        ))}
                    {stopRoutes && !routes.some((r) => r.route_id !== v.route_id && stopRoutes.routes.includes(r.route_id)) && (
                      <span className="text-xs">Aucune autre ligne à cet arrêt (les quais voisins sont pris en compte dans « Rechercher »).</span>
                    )}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ol>

      <button type="button" className="mt-3 text-sm text-slate-500 underline-offset-2 hover:underline" onClick={() => setShowTech((x) => !x)} aria-expanded={showTech}>
        {showTech ? 'Masquer' : 'Afficher'} les détails techniques
      </button>
      {showTech && (
        <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs tabular-nums text-slate-600 dark:text-slate-300">
          <dt>ID véhicule</dt>
          <dd className="font-mono">{v.vehicle_id}</dd>
          <dt>Course</dt>
          <dd className="truncate font-mono">{v.trip_id}</dd>
          <dt>Cap</dt>
          <dd>{v.bearing != null ? `${Math.round(v.bearing)}°` : '–'}</dd>
          <dt>Vitesse de croisière</dt>
          <dd>{v.cruise_kmh} km/h</dd>
          <dt>Distance parcourue</dt>
          <dd>{v.dist_along_m != null ? `${(v.dist_along_m / 1000).toFixed(2)} km` : 'hors tracé'}</dd>
          <dt>Source du retard</dt>
          <dd>{v.delay_source}</dd>
          <dt>Occupation</dt>
          <dd>{v.occupancy ?? 'n/d'}</dd>
        </dl>
      )}
    </div>
  );
}
