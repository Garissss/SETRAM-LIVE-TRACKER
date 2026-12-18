import { useState } from 'react';
import { api, type RouteInfo, type StopDepartures, type StopLight, type TransferCheck } from '../lib/api';
import { clock, countdown } from '../lib/format';
import { haversine, walkSeconds } from '../lib/geo';
import { usePolling } from '../lib/live';
import { activeCommute, uid, type CommuteProfile, type FavoriteStop, type ThemePref, type TransferWatch } from '../lib/storage';
import Countdown from './Countdown';
import { RouteChip, Section, card } from './ui';

interface Props {
  favorites: FavoriteStop[];
  commutes: CommuteProfile[];
  transfers: TransferWatch[];
  routes: RouteInfo[];
  userPos: { lat: number; lon: number } | null;
  theme: ThemePref;
  onTheme: (t: ThemePref) => void;
  onOpenStop: (s: StopLight, opts?: { routeFilter?: string[]; headsign?: string | null; walkMin?: number }) => void;
  onUpdateFavorite: (f: FavoriteStop) => void;
  onRemoveFavorite: (stopId: string) => void;
  onSaveCommute: (c: CommuteProfile) => void;
  onRemoveCommute: (id: string) => void;
  onRemoveTransfer: (id: string) => void;
  onResetToken: (() => void) | null;
  /** Appli Android : adresse du serveur utilisé (null dans la version web) */
  server: string | null;
  onChangeServer: () => void;
}

export function favoriteWalkS(f: FavoriteStop, userPos: { lat: number; lon: number } | null): number | null {
  if (f.walk_min != null) return f.walk_min * 60;
  if (userPos) return walkSeconds(haversine(userPos.lat, userPos.lon, f.lat, f.lon));
  return null;
}

const DAYS = ['D', 'L', 'M', 'M', 'J', 'V', 'S'];
const DAY_NAMES = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

export default function FavoritesPanel(p: Props) {
  const [editing, setEditing] = useState<CommuteProfile | null>(null);
  const active = activeCommute(p.commutes);
  const stopAsLight = (f: { stop_id: string; name: string; lat: number; lon: number }): StopLight => ({ ...f, wheelchair: null, routes: [] });

  return (
    <div>
      <Section
        title="Trajets domicile-travail"
        right={
          p.favorites.length > 0 && (
            <button
              type="button"
              className="text-sm font-semibold text-sky-700 dark:text-sky-300"
              onClick={() =>
                setEditing({
                  id: uid(),
                  name: 'Aller au travail',
                  stop_id: p.favorites[0].stop_id,
                  stop_name: p.favorites[0].name,
                  route_ids: [],
                  headsign: null,
                  days: [1, 2, 3, 4, 5],
                  start: '07:00',
                  end: '09:30',
                  walk_min: p.favorites[0].walk_min ?? 5,
                })
              }
            >
              + Nouveau
            </button>
          )
        }
      >
        {p.commutes.length === 0 && !editing && (
          <p className="text-sm text-slate-500">
            {p.favorites.length === 0 ? 'Ajoutez d’abord un arrêt en favori (fiche arrêt ★).' : 'Créez un trajet : il s’ouvrira automatiquement aux jours et heures choisis.'}
          </p>
        )}
        <div className="space-y-2">
          {p.commutes.map((c) => {
            const fav = p.favorites.find((f) => f.stop_id === c.stop_id);
            const isActive = active?.id === c.id;
            return (
              <div key={c.id} className={`${card} flex items-center gap-2 ${isActive ? 'ring-2 ring-emerald-500' : ''}`}>
                <button
                  type="button"
                  className="min-w-0 flex-1 text-left"
                  onClick={() => p.onOpenStop(fav ? stopAsLight(fav) : stopAsLight({ stop_id: c.stop_id, name: c.stop_name, lat: 0, lon: 0 }), { routeFilter: c.route_ids, headsign: c.headsign, walkMin: c.walk_min })}
                >
                  <div className="flex items-center gap-2">
                    <span className="font-semibold">{c.name}</span>
                    {isActive && <span className="rounded bg-emerald-600 px-1.5 text-[11px] font-bold text-white">MAINTENANT</span>}
                  </div>
                  <div className="truncate text-sm text-slate-500">
                    {c.stop_name}
                    {c.headsign ? ` → ${c.headsign}` : ''} · {c.start}–{c.end} · {c.days.map((d) => DAYS[d]).join('')}
                  </div>
                </button>
                <button type="button" className="h-10 w-10 rounded-full bg-slate-100 dark:bg-slate-700" aria-label={`Modifier ${c.name}`} onClick={() => setEditing(c)}>
                  ✎
                </button>
              </div>
            );
          })}
        </div>
        {editing && (
          <CommuteEditor
            value={editing}
            favorites={p.favorites}
            routes={p.routes}
            onCancel={() => setEditing(null)}
            onDelete={() => {
              p.onRemoveCommute(editing.id);
              setEditing(null);
            }}
            onSave={(c) => {
              p.onSaveCommute(c);
              setEditing(null);
            }}
          />
        )}
      </Section>

      <Section title="Arrêts favoris">
        {p.favorites.length === 0 && <p className="text-sm text-slate-500">Aucun favori. Touchez un arrêt sur la carte puis « Mettre en favori ».</p>}
        <div className="space-y-3">
          {p.favorites.map((f) => (
            <FavoriteCard
              key={f.stop_id}
              fav={f}
              routes={p.routes}
              walkS={favoriteWalkS(f, p.userPos)}
              onOpen={() => p.onOpenStop(stopAsLight(f), { routeFilter: f.route_ids })}
              onUpdate={p.onUpdateFavorite}
              onRemove={() => p.onRemoveFavorite(f.stop_id)}
            />
          ))}
        </div>
      </Section>

      {p.transfers.length > 0 && (
        <Section title="Correspondances surveillées">
          <div className="space-y-2">
            {p.transfers.map((t) => (
              <TransferCard key={t.id} watch={t} routes={p.routes} onRemove={() => p.onRemoveTransfer(t.id)} />
            ))}
          </div>
        </Section>
      )}

      <Section title="Affichage">
        <div className="flex gap-1 rounded-full bg-slate-100 p-1 dark:bg-slate-800" role="radiogroup" aria-label="Thème">
          {(
            [
              ['system', 'Auto'],
              ['light', 'Clair'],
              ['dark', 'Sombre'],
            ] as [ThemePref, string][]
          ).map(([k, label]) => (
            <button key={k} type="button" role="radio" aria-checked={p.theme === k} onClick={() => p.onTheme(k)} className={`h-9 flex-1 rounded-full text-sm font-medium ${p.theme === k ? 'bg-white shadow dark:bg-slate-600' : ''}`}>
              {label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-slate-500">
          Favoris, trajets et préférences restent sur cet appareil. Aucune position n’est transmise ni enregistrée par le serveur.
        </p>
        {p.server !== null && (
          <p className="mt-2 text-xs text-slate-500">
            Serveur : <span className="break-all">{p.server || 'non configuré'}</span>{' '}
            <button type="button" className="underline" onClick={p.onChangeServer}>
              Changer
            </button>
          </p>
        )}
        {p.onResetToken && (
          <button type="button" className="mt-2 text-xs text-slate-500 underline" onClick={p.onResetToken}>
            Oublier le jeton d’accès
          </button>
        )}
      </Section>
    </div>
  );
}

function FavoriteCard({ fav, routes, walkS, onOpen, onUpdate, onRemove }: { fav: FavoriteStop; routes: RouteInfo[]; walkS: number | null; onOpen: () => void; onUpdate: (f: FavoriteStop) => void; onRemove: () => void }) {
  const { data } = usePolling(() => api<StopDepartures>(`/api/stops/${encodeURIComponent(fav.stop_id)}/departures`, { limit: 20 }), [fav.stop_id], 20000);
  const deps = (data?.departures ?? []).filter((d) => !fav.route_ids.length || fav.route_ids.includes(d.route_id));
  const byId = new Map(routes.map((r) => [r.route_id, r]));
  const now = Date.now() / 1000;
  return (
    <div className={card}>
      <div className="mb-2 flex items-center gap-2">
        <button type="button" onClick={onOpen} className="min-w-0 flex-1 truncate text-left text-base font-semibold hover:underline">
          ★ {fav.name}
        </button>
        <label className="flex items-center gap-1 text-xs text-slate-500">
          🚶
          <input
            type="number"
            min={0}
            max={60}
            inputMode="numeric"
            value={fav.walk_min ?? ''}
            placeholder={walkS != null ? String(Math.round(walkS / 60)) : '?'}
            onChange={(e) => onUpdate({ ...fav, walk_min: e.target.value === '' ? null : Math.max(0, Math.min(60, Number(e.target.value))) })}
            className="h-8 w-12 rounded-lg bg-slate-100 text-center tabular-nums dark:bg-slate-700"
            aria-label="Temps de marche jusqu'à l'arrêt (minutes)"
          />
          min
        </label>
        <button type="button" onClick={onRemove} className="h-8 w-8 rounded-full text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700" aria-label={`Retirer ${fav.name} des favoris`}>
          ✕
        </button>
      </div>
      {walkS != null ? (
        deps.length ? <Countdown departures={deps} walkS={walkS} compact /> : <p className="text-sm text-slate-500">{data ? 'Aucun passage prochainement.' : 'Chargement…'}</p>
      ) : (
        <p className="text-sm text-slate-500">Indiquez votre temps de marche (ou activez la localisation) pour le compte à rebours.</p>
      )}
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sm tabular-nums">
        {deps.slice(0, 3).map((d) => (
          <span key={d.trip_id} className="flex items-center gap-1">
            {byId.get(d.route_id) && <RouteChip route={byId.get(d.route_id)!} size="sm" />}
            <span className={d.gps === 'cancelled' ? 'line-through opacity-60' : 'font-semibold'}>{d.estimated - now < 3600 ? `${Math.max(0, Math.floor((d.estimated - now) / 60))} min` : clock(d.estimated)}</span>
            {d.gps === 'live' && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" title="GPS en direct" />}
          </span>
        ))}
      </div>
    </div>
  );
}

const TRANSFER_STYLE: Record<TransferCheck['status'], string> = {
  assuree: 'bg-emerald-600 text-white',
  tendue: 'bg-amber-400 text-slate-950',
  ratee: 'bg-red-600 text-white',
  inconnue: 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-100',
};

export function TransferCard({ watch, routes, onRemove }: { watch: TransferWatch; routes: RouteInfo[]; onRemove?: () => void }) {
  const { data, error } = usePolling(
    () => api<TransferCheck>('/api/transfers/check', { from_trip_id: watch.from_trip_id, to_stop_id: watch.to_stop_id, to_route_id: watch.to_route_id }),
    [watch.id],
    15000,
  );
  const to = routes.find((r) => r.route_id === watch.to_route_id);
  return (
    <div className={`${card} p-0`}>
      <div className={`flex items-center gap-2 rounded-t-2xl px-3 py-2 ${TRANSFER_STYLE[data?.status ?? 'inconnue']}`} role="status" aria-live="polite">
        <span className="flex-1 font-bold">{data ? data.message || 'Correspondance' : error ? 'Correspondance indisponible' : 'Calcul…'}</span>
        {data?.margin_s != null && <span className="font-semibold tabular-nums">{data.margin_s >= 0 ? `marge ${countdown(data.margin_s)}` : `${countdown(-data.margin_s)} de trop`}</span>}
        {onRemove && (
          <button type="button" onClick={onRemove} aria-label="Arrêter la surveillance" className="h-8 w-8 rounded-full hover:bg-black/10">
            ✕
          </button>
        )}
      </div>
      <div className="space-y-1 px-3 py-2 text-sm tabular-nums">
        <div className="truncate">
          {watch.from_label} — arrivée {data?.from ? clock(data.from.arrival_estimated) : '…'}
          {data?.from?.alight_stop_name ? ` à ${data.from.alight_stop_name}` : ''}
        </div>
        <div className="flex items-center gap-1.5">
          {to && <RouteChip route={to} size="sm" />}
          <span className="truncate">
            {data?.to ? `→ ${data.to.headsign} · départ ${clock(data.to.estimated)}` : watch.to_stop_name}
            {data?.walk_s ? ` · ${Math.round(data.walk_s / 60)} min de marche` : ''}
          </span>
        </div>
        {data?.status === 'ratee' && data.alternative && (
          <div className="rounded-lg bg-slate-100 px-2 py-1 font-medium dark:bg-slate-700">
            Passage suivant : {clock(data.alternative.estimated)} ({Math.max(0, Math.round((data.alternative.estimated - Date.now() / 1000) / 60))} min)
          </div>
        )}
      </div>
    </div>
  );
}

function CommuteEditor({ value, favorites, routes, onSave, onCancel, onDelete }: { value: CommuteProfile; favorites: FavoriteStop[]; routes: RouteInfo[]; onSave: (c: CommuteProfile) => void; onCancel: () => void; onDelete: () => void }) {
  const [c, setC] = useState(value);
  const { data } = usePolling(() => api<StopDepartures>(`/api/stops/${encodeURIComponent(c.stop_id)}/departures`, { horizon_min: 240, limit: 100 }), [c.stop_id], 600000);
  const stopRoutes = routes.filter((r) => data?.departures.some((d) => d.route_id === r.route_id));
  const headsigns = [...new Set((data?.departures ?? []).filter((d) => !c.route_ids.length || c.route_ids.includes(d.route_id)).map((d) => d.headsign))];
  const input = 'h-10 rounded-xl bg-slate-100 px-3 dark:bg-slate-700';
  return (
    <form
      className={`${card} mt-2 space-y-3`}
      onSubmit={(e) => {
        e.preventDefault();
        onSave(c);
      }}
    >
      <label className="block text-sm">
        Nom
        <input className={`${input} mt-1 w-full`} value={c.name} maxLength={40} onChange={(e) => setC({ ...c, name: e.target.value })} required />
      </label>
      <label className="block text-sm">
        Arrêt de départ
        <select
          className={`${input} mt-1 w-full`}
          value={c.stop_id}
          onChange={(e) => {
            const f = favorites.find((x) => x.stop_id === e.target.value)!;
            setC({ ...c, stop_id: f.stop_id, stop_name: f.name, route_ids: [], headsign: null, walk_min: f.walk_min ?? c.walk_min });
          }}
        >
          {favorites.map((f) => (
            <option key={f.stop_id} value={f.stop_id}>
              {f.name}
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend className="text-sm">Lignes (aucune = toutes)</legend>
        <div className="mt-1 flex flex-wrap gap-1.5">
          {stopRoutes.map((r) => (
            <button
              key={r.route_id}
              type="button"
              aria-pressed={c.route_ids.includes(r.route_id)}
              onClick={() => setC({ ...c, route_ids: c.route_ids.includes(r.route_id) ? c.route_ids.filter((x) => x !== r.route_id) : [...c.route_ids, r.route_id] })}
            >
              <RouteChip route={r} dim={!c.route_ids.includes(r.route_id)} />
            </button>
          ))}
        </div>
      </fieldset>
      <label className="block text-sm">
        Direction
        <select className={`${input} mt-1 w-full`} value={c.headsign ?? ''} onChange={(e) => setC({ ...c, headsign: e.target.value || null })}>
          <option value="">Toutes</option>
          {headsigns.map((h) => (
            <option key={h} value={h}>
              → {h}
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend className="text-sm">Jours</legend>
        <div className="mt-1 flex gap-1">
          {[1, 2, 3, 4, 5, 6, 0].map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={c.days.includes(d)}
              aria-label={DAY_NAMES[d]}
              onClick={() => setC({ ...c, days: c.days.includes(d) ? c.days.filter((x) => x !== d) : [...c.days, d] })}
              className={`h-10 w-10 rounded-full text-sm font-semibold ${c.days.includes(d) ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'bg-slate-100 dark:bg-slate-700'}`}
            >
              {DAYS[d]}
            </button>
          ))}
        </div>
      </fieldset>
      <div className="flex gap-2 text-sm">
        <label className="flex-1">
          De
          <input type="time" className={`${input} mt-1 w-full tabular-nums`} value={c.start} onChange={(e) => setC({ ...c, start: e.target.value })} required />
        </label>
        <label className="flex-1">
          À
          <input type="time" className={`${input} mt-1 w-full tabular-nums`} value={c.end} onChange={(e) => setC({ ...c, end: e.target.value })} required />
        </label>
        <label className="w-24">
          Marche (min)
          <input type="number" min={0} max={60} className={`${input} mt-1 w-full tabular-nums`} value={c.walk_min} onChange={(e) => setC({ ...c, walk_min: Number(e.target.value) })} />
        </label>
      </div>
      <div className="flex gap-2">
        <button type="submit" className="h-11 flex-1 rounded-xl bg-slate-900 font-semibold text-white dark:bg-white dark:text-slate-900">
          Enregistrer
        </button>
        <button type="button" onClick={onCancel} className="h-11 rounded-xl bg-slate-100 px-4 dark:bg-slate-700">
          Annuler
        </button>
        <button type="button" onClick={onDelete} className="h-11 rounded-xl px-3 text-red-600" aria-label="Supprimer ce trajet">
          🗑
        </button>
      </div>
    </form>
  );
}
