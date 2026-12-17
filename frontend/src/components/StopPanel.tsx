import { useMemo } from 'react';
import { api, type Departure, type StopDepartures, type StopLight } from '../lib/api';
import { ageLabel, clock, countdown } from '../lib/format';
import { usePolling, useNow } from '../lib/live';
import type { FavoriteStop } from '../lib/storage';
import Countdown from './Countdown';
import { DelayBadge, GpsBadge, RouteChip, Wheelchair, card } from './ui';

interface Props {
  stop: StopLight;
  favorite: FavoriteStop | null;
  walkS: number | null;
  routeFilter?: string[];
  headsign?: string | null;
  onToggleFavorite: () => void;
  onFollow: (vehicleId: string) => void;
  onNotify: (d: Departure) => void;
  watchedVehicleId: string | null;
}

export default function StopPanel({ stop, favorite, walkS, routeFilter, headsign, onToggleFavorite, onFollow, onNotify, watchedVehicleId }: Props) {
  const now = useNow(1000);
  const { data, error } = usePolling(() => api<StopDepartures>(`/api/stops/${encodeURIComponent(stop.stop_id)}/departures`), [stop.stop_id], 15000);

  const groups = useMemo(() => {
    if (!data) return [];
    return data.groups
      .filter((g) => !routeFilter?.length || routeFilter.includes(g.route_id))
      .filter((g) => !headsign || g.headsign === headsign)
      .map((g) => ({ ...g, departures: g.departures.filter((d) => d.estimated >= now - 30).slice(0, 4) }))
      .filter((g) => g.departures.length);
  }, [data, routeFilter, headsign, now]);

  const countdownDeps = useMemo(() => groups.flatMap((g) => g.departures), [groups]);

  return (
    <div>
      <header className="mb-3 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xl font-bold">{stop.name}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-sm text-slate-500 dark:text-slate-400">
            <span>Arrêt</span>
            <Wheelchair value={data?.stop.wheelchair ?? stop.wheelchair} />
            {(routeFilter?.length || headsign) && <span className="rounded bg-slate-200 px-1.5 text-xs dark:bg-slate-700">filtre trajet</span>}
          </div>
        </div>
        <button
          type="button"
          onClick={onToggleFavorite}
          aria-pressed={Boolean(favorite)}
          className={`h-11 shrink-0 rounded-full px-4 text-sm font-semibold active:scale-95 ${favorite ? 'bg-amber-400 text-slate-950' : 'bg-slate-100 dark:bg-slate-800'}`}
        >
          {favorite ? '★ Favori' : '☆ Mettre en favori'}
        </button>
      </header>

      {walkS != null && countdownDeps.length > 0 && (
        <div className="mb-3">
          <Countdown departures={countdownDeps} walkS={walkS} />
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Temps de marche pris en compte : {Math.round(walkS / 60)} min</p>
        </div>
      )}

      {data?.degraded && (
        <div className="mb-3 rounded-xl bg-amber-100 px-3 py-2 text-sm text-amber-900 dark:bg-amber-900/40 dark:text-amber-100">
          Temps réel indisponible : horaires théoriques affichés{data.last_updated ? ` (dernière donnée ${ageLabel(now - data.last_updated)})` : ''}.
        </div>
      )}
      {error && !data && <p className="text-sm text-red-600">Impossible de charger les passages ({error}).</p>}
      {!data && !error && <SkeletonRows />}
      {data && groups.length === 0 && <p className="py-6 text-center text-slate-500">Aucun passage dans les 90 prochaines minutes.</p>}

      <div className="space-y-3">
        {groups.map((g) => (
          <div key={`${g.route_id}-${g.direction_id}-${g.headsign}`} className={card}>
            <div className="mb-2 flex items-center gap-2">
              <RouteChip route={g} />
              <span className="min-w-0 flex-1 truncate font-semibold">→ {g.headsign}</span>
            </div>
            <table className="w-full text-sm tabular-nums">
              <thead className="sr-only">
                <tr>
                  <th>Attente</th>
                  <th>Horaire</th>
                  <th>État</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {g.departures.map((d) => {
                  const wait = d.estimated - now;
                  const changed = d.gps !== 'theoretical' && d.gps !== 'cancelled' && Math.abs(d.estimated - d.scheduled) >= 30;
                  return (
                    <tr key={d.trip_id} className={`border-t border-slate-100 first:border-0 dark:border-slate-700/60 ${d.gps === 'cancelled' ? 'opacity-60' : ''}`}>
                      <td className="w-24 py-2 pr-2 align-middle">
                        <span className={`text-lg font-bold ${d.gps === 'cancelled' ? 'line-through' : ''} ${wait <= 60 ? 'text-rose-600 dark:text-rose-400' : ''}`}>
                          {d.gps === 'cancelled' ? clock(d.scheduled) : wait <= 60 ? "À l'approche" : wait < 3600 ? `${Math.floor(wait / 60)} min` : clock(d.estimated)}
                        </span>
                        {wait > 60 && wait < 600 && d.gps !== 'cancelled' && <div className="text-[11px] text-slate-500">{countdown(wait)}</div>}
                      </td>
                      <td className="py-2 pr-2 align-middle">
                        <div className="flex items-baseline gap-1.5">
                          <span className={changed ? 'text-slate-400 line-through' : ''} title="Horaire théorique">
                            {clock(d.scheduled)}
                          </span>
                          {changed && (
                            <span className="font-semibold" title="Horaire temps réel">
                              {clock(d.estimated)}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1">
                          <GpsBadge status={d.gps} />
                          {d.gps !== 'cancelled' && d.gps !== 'theoretical' && d.gps !== 'ghost' && <DelayBadge cls={d.delay_class} label={d.delay_label} />}
                          <Wheelchair value={d.wheelchair} />
                        </div>
                      </td>
                      <td className="w-24 py-2 text-right align-middle">
                        {d.vehicle_id && (
                          <div className="flex justify-end gap-1">
                            <button
                              type="button"
                              className="h-10 rounded-full bg-slate-900 px-3 text-xs font-semibold text-white active:scale-95 dark:bg-white dark:text-slate-900"
                              onClick={() => onFollow(d.vehicle_id!)}
                              aria-label={`Suivre le véhicule de la ligne ${d.short_name}`}
                            >
                              Suivre
                            </button>
                            <button
                              type="button"
                              className={`h-10 w-10 rounded-full text-base active:scale-95 ${watchedVehicleId === d.vehicle_id ? 'bg-rose-600 text-white' : 'bg-slate-100 dark:bg-slate-700'}`}
                              onClick={() => onNotify(d)}
                              aria-label="Me prévenir à l'approche"
                              title="Me prévenir à l'approche"
                            >
                              🔔
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
      </div>
      {data && <p className="mt-3 text-center text-xs text-slate-400">Mis à jour à {clock(data.generated_at)} · rafraîchi toutes les 15 s</p>}
    </div>
  );
}

function SkeletonRows() {
  return (
    <div className="space-y-3" aria-busy="true" aria-label="Chargement">
      {[0, 1, 2].map((i) => (
        <div key={i} className={`${card} h-24 animate-pulse`} />
      ))}
    </div>
  );
}
