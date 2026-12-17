import type { RouteInfo } from '../lib/api';
import { Pill, RouteChip, Section } from './ui';

interface Props {
  routes: RouteInfo[];
  selected: Set<string>;
  directions: Record<string, number | null>;
  favoriteRouteIds: string[];
  vehicleCounts: Record<string, number>;
  onChange: (next: Set<string>) => void;
  onDirection: (routeId: string, dir: number | null) => void;
}

export default function LinesPanel({ routes, selected, directions, favoriteRouteIds, vehicleCounts, onChange, onDirection }: Props) {
  const all = routes.map((r) => r.route_id);
  const trams = routes.filter((r) => r.mode === 'tram').map((r) => r.route_id);
  const same = (ids: string[]) => ids.length === selected.size && ids.every((i) => selected.has(i));
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  const selectedRoutes = routes.filter((r) => selected.has(r.route_id));

  return (
    <div>
      <Section title="Raccourcis">
        <div className="flex flex-wrap gap-2">
          <Pill active={same(all)} onClick={() => onChange(new Set(all))}>
            Tout afficher
          </Pill>
          <Pill active={selected.size === 0} onClick={() => onChange(new Set())}>
            Tout masquer
          </Pill>
          <Pill active={trams.length > 0 && same(trams)} onClick={() => onChange(new Set(trams))}>
            Trams uniquement
          </Pill>
          <Pill active={favoriteRouteIds.length > 0 && same(favoriteRouteIds)} onClick={() => onChange(new Set(favoriteRouteIds))}>
            ★ Mes favoris
          </Pill>
        </div>
        {favoriteRouteIds.length === 0 && <p className="mt-1 text-xs text-slate-500">« Mes favoris » regroupe les lignes de vos arrêts favoris.</p>}
      </Section>

      <Section title={`Lignes (${selected.size}/${routes.length})`}>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(3.25rem,1fr))] gap-2">
          {routes.map((r) => {
            const on = selected.has(r.route_id);
            return (
              <button
                key={r.route_id}
                type="button"
                onClick={() => toggle(r.route_id)}
                aria-pressed={on}
                aria-label={`${r.mode === 'tram' ? 'Tram' : 'Ligne'} ${r.short_name} : ${on ? 'affichée' : 'masquée'}`}
                title={r.long_name}
                className={`relative flex h-12 items-center justify-center rounded-xl ring-1 transition active:scale-95 ${on ? 'bg-slate-50 ring-slate-300 dark:bg-slate-800 dark:ring-slate-600' : 'ring-transparent'}`}
              >
                <RouteChip route={r} dim={!on} />
                {on && (vehicleCounts[r.route_id] ?? 0) > 0 && (
                  <span className="absolute -right-1 -top-1 rounded-full bg-slate-900 px-1.5 text-[10px] font-bold tabular-nums text-white dark:bg-white dark:text-slate-900">
                    {vehicleCounts[r.route_id]}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </Section>

      {selectedRoutes.length > 0 && selectedRoutes.length <= 6 && (
        <Section title="Sens de circulation">
          <ul className="space-y-2">
            {selectedRoutes.map((r) => {
              const dirs = Object.entries(r.directions);
              const cur = directions[r.route_id] ?? null;
              return (
                <li key={r.route_id} className="flex items-center gap-2">
                  <RouteChip route={r} size="sm" />
                  <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto" role="radiogroup" aria-label={`Sens de la ligne ${r.short_name}`}>
                    <button type="button" role="radio" aria-checked={cur === null} onClick={() => onDirection(r.route_id, null)} className={dirBtn(cur === null)}>
                      Les deux
                    </button>
                    {dirs.map(([d, headsign]) => (
                      <button key={d} type="button" role="radio" aria-checked={cur === Number(d)} onClick={() => onDirection(r.route_id, Number(d))} className={dirBtn(cur === Number(d))}>
                        → {headsign}
                      </button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      <Section title="Légende">
        <ul className="grid grid-cols-2 gap-1 text-xs text-slate-600 dark:text-slate-300">
          <li><span className="mr-1 inline-block h-3 w-3 rounded-full bg-[#16a34a] align-middle" />À l'heure (−30 s / +1 min 30)</li>
          <li><span className="mr-1 inline-block h-3 w-3 rounded-full bg-[#f59e0b] align-middle" />Léger retard (≤ 4 min)</li>
          <li><span className="mr-1 inline-block h-3 w-3 rounded-full bg-[#dc2626] align-middle" />Retard / immobilisé</li>
          <li><span className="mr-1 inline-block h-3 w-3 rounded-full bg-[#2563eb] align-middle" />En avance</li>
        </ul>
      </Section>
    </div>
  );
}

const dirBtn = (on: boolean) =>
  `h-9 shrink-0 truncate rounded-full px-3 text-xs font-medium ${on ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-800'}`;
