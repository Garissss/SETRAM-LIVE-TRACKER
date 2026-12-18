import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, getServer, getToken, isNative, needsServer, onAuthRequired, setToken, type Alert, type Departure, type GeocodeResult, type Health, type Network, type RouteInfo, type StopLight, type VehicleDetail } from './lib/api';
import { ServerGate } from './components/ServerGate';
import { ageLabel } from './lib/format';
import { haversine } from './lib/geo';
import { useLive, useNow } from './lib/live';
import { activeCommute, uid, useStored, type ArrivalWatch, type CommuteProfile, type FavoriteStop, type ThemePref, type TransferWatch } from './lib/storage';
import type { MapFocus } from './components/MapView';
// Carte (MapLibre + three.js, ~430 Ko compressés) chargée après l'interface : premier affichage rapide en 4G
const MapView = lazy(() => import('./components/MapView'));
import LinesPanel from './components/LinesPanel';
import SearchPanel from './components/SearchPanel';
import FavoritesPanel, { TransferCard, favoriteWalkS } from './components/FavoritesPanel';
import StopPanel from './components/StopPanel';
import VehiclePanel from './components/VehiclePanel';
import Countdown from './components/Countdown';
import { IconButton, RouteChip } from './components/ui';

type Tab = 'lines' | 'search' | 'favorites';
type View =
  | { kind: 'tab'; tab: Tab }
  | { kind: 'stop'; stop: StopLight; routeFilter?: string[]; headsign?: string | null; walkMin?: number }
  | { kind: 'vehicle'; id: string };
type Snap = 'peek' | 'half' | 'full';

const SNAP_VH: Record<Snap, number> = { peek: 0, half: 46, full: 86 };
const TABBAR_PX = 68;
const PEEK_PX = 92;

function useMedia(q: string) {
  const [m, setM] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [q]);
  return m;
}

export default function App() {
  const desktop = useMedia('(min-width: 768px)');
  const systemDark = useMedia('(prefers-color-scheme: dark)');
  const [theme, setTheme] = useStored<ThemePref>('theme', 'system');
  const dark = theme === 'dark' || (theme === 'system' && systemDark);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.querySelector('meta[name="theme-color"]:not([media])')?.setAttribute('content', dark ? '#060a17' : '#f8fafc');
  }, [dark]);

  // ----- données statiques
  const [routes, setRoutes] = useState<RouteInfo[]>([]);
  const [network, setNetwork] = useState<Network | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [serverSetup, setServerSetup] = useState(needsServer);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [online, setOnline] = useState(navigator.onLine);

  const loadStatic = useCallback(async () => {
    if (needsServer()) return;
    try {
      const [r, n] = await Promise.all([api<RouteInfo[]>('/api/routes'), api<Network>('/api/network')]);
      setRoutes(r);
      setNetwork(n);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
      window.setTimeout(loadStatic, 10000);
    }
  }, []);

  useEffect(() => {
    const off = onAuthRequired(() => setAuthRequired(true));
    loadStatic();
    const on = () => setOnline(navigator.onLine);
    window.addEventListener('online', on);
    window.addEventListener('offline', on);
    return () => {
      off();
      window.removeEventListener('online', on);
      window.removeEventListener('offline', on);
    };
  }, [loadStatic]);

  // ----- préférences
  const [storedSel, setStoredSel] = useStored<string[] | null>('selectedRoutes', null);
  const [directions, setDirections] = useStored<Record<string, number | null>>('directions', {});
  const [favorites, setFavorites] = useStored<FavoriteStop[]>('favorites', []);
  const [commutes, setCommutes] = useStored<CommuteProfile[]>('commutes', []);
  const [transfers, setTransfers] = useStored<TransferWatch[]>('transfers', []);
  const [arrivalWatch, setArrivalWatch] = useStored<ArrivalWatch | null>('arrivalWatch', null);

  const allIds = useMemo(() => routes.map((r) => r.route_id), [routes]);
  const selected = useMemo(() => new Set(storedSel ?? allIds), [storedSel, allIds]);
  const setSelected = (s: Set<string>) => setStoredSel(s.size === allIds.length ? null : [...s]);
  const favoriteRouteIds = useMemo(() => {
    const ids = new Set<string>();
    for (const f of favorites) (f.route_ids.length ? f.route_ids : allStopsRoutes(network, f.stop_id)).forEach((r) => ids.add(r));
    return [...ids].filter((r) => allIds.includes(r));
  }, [favorites, network, allIds]);

  // ----- temps réel
  const wsRoutes = storedSel === null ? null : storedSel;
  const { payload, mode } = useLive(wsRoutes);
  const now = useNow(5000);
  const vehicles = useMemo(
    () =>
      (payload?.vehicles ?? []).filter((v) => {
        if (!selected.has(v.route_id)) return false;
        const d = directions[v.route_id];
        return d == null || v.direction_id === d;
      }),
    [payload, selected, directions],
  );
  const vehicleCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const v of payload?.vehicles ?? []) c[v.route_id] = (c[v.route_id] ?? 0) + 1;
    return c;
  }, [payload]);

  useEffect(() => {
    const run = () => api<Health>('/api/health').then(setHealth).catch(() => setHealth(null));
    run();
    const id = window.setInterval(run, 30000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    let id: number | undefined;
    const run = () =>
      api<Alert[]>('/api/alerts', { routes: storedSel === null ? undefined : storedSel.join(',') || '__none__' })
        .then(setAlerts)
        .catch(() => {});
    run();
    id = window.setInterval(run, 60000);
    return () => window.clearInterval(id);
  }, [storedSel]);

  // ----- navigation
  const [view, setView] = useState<View>({ kind: 'tab', tab: 'lines' });
  const [snap, setSnap] = useState<Snap>('peek');
  const [follow, setFollow] = useState(false);

  // Appli Android : le bouton « retour » du téléphone ferme la fiche ouverte au lieu de quitter l'appli
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    if (!isNative()) return;
    let remove: (() => void) | undefined;
    let cancelled = false;
    import('@capacitor/app').then(({ App: NativeApp }) =>
      NativeApp.addListener('backButton', () => {
        const v = viewRef.current;
        if (v.kind !== 'tab' || v.tab !== 'lines') {
          setView({ kind: 'tab', tab: 'lines' });
          setFollow(false);
        } else NativeApp.minimizeApp();
      }).then((h) => {
        if (cancelled) h.remove();
        else remove = () => void h.remove();
      }),
    );
    return () => {
      cancelled = true;
      remove?.();
    };
  }, []);
  const [focus, setFocus] = useState<MapFocus | null>(null);
  const focusOn = (lat: number, lon: number, zoom?: number) => setFocus({ key: Date.now(), lat, lon, zoom });

  const openTab = (tab: Tab) => {
    if (view.kind === 'tab' && view.tab === tab && snap !== 'peek' && !desktop) setSnap('peek');
    else {
      setView({ kind: 'tab', tab });
      if (snap === 'peek') setSnap(tab === 'search' ? 'full' : 'half');
    }
  };

  const openStop = useCallback(async (s: StopLight, opts: { routeFilter?: string[]; headsign?: string | null; walkMin?: number } = {}) => {
    setFollow(false);
    let stop = s;
    if (!s.lat) {
      try {
        stop = await api<StopLight>(`/api/stops/${encodeURIComponent(s.stop_id)}`);
      } catch {
        /* garde les infos partielles */
      }
    }
    setView({ kind: 'stop', stop, ...opts });
    setSnap((x) => (x === 'peek' ? 'half' : x));
    if (stop.lat) focusOn(stop.lat, stop.lon, 16);
  }, []);

  const openVehicle = (id: string, lock = false) => {
    setView({ kind: 'vehicle', id });
    setSnap((x) => (x === 'peek' ? 'half' : x));
    setFollow(lock);
  };

  // ----- géolocalisation (locale uniquement)
  const [userPos, setUserPos] = useState<{ lat: number; lon: number; accuracy: number } | null>(null);
  const watchId = useRef<number | null>(null);
  const locate = (center = true) => {
    if (!('geolocation' in navigator)) return;
    if (watchId.current == null) {
      watchId.current = navigator.geolocation.watchPosition(
        (p) => setUserPos({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy }),
        () => {},
        { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 },
      );
    }
    if (center) {
      navigator.geolocation.getCurrentPosition((p) => focusOn(p.coords.latitude, p.coords.longitude, 16), () => {}, { enableHighAccuracy: true, timeout: 10000 });
      setFollow(false);
    }
  };
  useEffect(() => () => {
    if (watchId.current != null) navigator.geolocation.clearWatch(watchId.current);
  }, []);

  // ----- mode domicile-travail : ouverture automatique (une fois par profil et par session)
  useEffect(() => {
    if (!routes.length) return;
    const c = activeCommute(commutes, new Date(now * 1000));
    if (!c) return;
    const key = `slt.commuteShown.${c.id}.${new Date().toDateString()}`;
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, '1');
    const fav = favorites.find((f) => f.stop_id === c.stop_id);
    openStop(fav ? { ...fav, wheelchair: null, routes: [] } : { stop_id: c.stop_id, name: c.stop_name, lat: 0, lon: 0, wheelchair: null, routes: [] }, {
      routeFilter: c.route_ids,
      headsign: c.headsign,
      walkMin: c.walk_min,
    });
  }, [routes.length, commutes, Math.floor(now / 60)]); // eslint-disable-line react-hooks/exhaustive-deps

  // ----- alerte d'approche (notification locale)
  const updateKey = payload?.generated_at ?? 0;
  useEffect(() => {
    const w = arrivalWatch;
    if (!w || w.notified) return;
    api<VehicleDetail>(`/api/vehicles/${encodeURIComponent(w.vehicle_id)}`)
      .then((v) => {
        const row = v.next_stops.find((s) => s.stop_id === w.stop_id);
        const fav = favorites.find((f) => f.stop_id === w.stop_id);
        const dist = fav ? haversine(v.lat, v.lon, fav.lat, fav.lon) : Infinity;
        if (!row && !v.next_stops.length) return setArrivalWatch(null);
        const eta = row ? row.estimated - Date.now() / 1000 : Infinity;
        if (eta <= w.threshold_min * 60 || dist <= w.radius_m) {
          const body = `${w.label} arrive à ${w.stop_name}${Number.isFinite(eta) ? ` dans ${Math.max(0, Math.round(eta / 60))} min` : ''}.`;
          notify('Votre bus approche', body);
          setArrivalWatch({ ...w, notified: true });
        }
      })
      .catch(() => {});
  }, [updateKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleArrivalWatch = async (d: Departure, stop: StopLight) => {
    if (arrivalWatch?.vehicle_id === d.vehicle_id) return setArrivalWatch(null);
    if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
    setArrivalWatch({ vehicle_id: d.vehicle_id!, stop_id: stop.stop_id, stop_name: stop.name, label: `${d.short_name} → ${d.headsign}`, threshold_min: 3, radius_m: 500, notified: false });
  };

  // ----- favoris
  const favoriteOf = (id: string) => favorites.find((f) => f.stop_id === id) ?? null;
  const toggleFavorite = (s: StopLight) =>
    setFavorites((fs) => (fs.some((f) => f.stop_id === s.stop_id) ? fs.filter((f) => f.stop_id !== s.stop_id) : [...fs, { stop_id: s.stop_id, name: s.name, lat: s.lat, lon: s.lon, walk_min: null, route_ids: [] }]));

  // ----- éléments dérivés
  const allStops = useMemo(() => {
    const m = new Map<string, StopLight>();
    for (const f of network?.features ?? []) {
      if (f.properties.kind !== 'direction') continue;
      for (const s of (f.properties.stops as StopLight[]) ?? []) {
        const prev = m.get(s.stop_id);
        m.set(s.stop_id, { ...s, wheelchair: null, routes: [...new Set([...(prev?.routes ?? []), f.properties.route_id])] });
      }
    }
    return [...m.values()];
  }, [network]);

  const primaryFav = useMemo(() => {
    const c = activeCommute(commutes, new Date(now * 1000));
    if (c) return { fav: favoriteOf(c.stop_id), routeFilter: c.route_ids, headsign: c.headsign, walkS: c.walk_min * 60, label: c.name };
    const f = favorites[0];
    if (!f) return null;
    return { fav: f, routeFilter: f.route_ids, headsign: null, walkS: favoriteWalkS(f, userPos), label: f.name };
  }, [commutes, favorites, userPos, Math.floor(now / 60)]); // eslint-disable-line react-hooks/exhaustive-deps

  const degraded = payload?.degraded || health?.degraded;
  const lastUpdated = payload?.last_updated ?? health?.last_updated ?? null;
  const selectedVehicleId = view.kind === 'vehicle' ? view.id : null;

  // ----- mise en page
  const sheetHeight = desktop ? 0 : snap === 'peek' ? PEEK_PX : (window.innerHeight * SNAP_VH[snap]) / 100;
  const bottomPadding = desktop ? 0 : sheetHeight + TABBAR_PX;
  const leftPadding = desktop ? 400 : 0;

  if (serverSetup) return <ServerGate onDone={() => location.reload()} onCancel={getServer() ? () => setServerSetup(false) : undefined} />;
  if (authRequired) return <TokenGate onDone={() => location.reload()} />;

  const content = (() => {
    if (view.kind === 'stop')
      return (
        <StopPanel
          stop={view.stop}
          favorite={favoriteOf(view.stop.stop_id)}
          walkS={view.walkMin != null ? view.walkMin * 60 : favoriteOf(view.stop.stop_id) ? favoriteWalkS(favoriteOf(view.stop.stop_id)!, userPos) : userPos ? favoriteWalkS({ ...view.stop, walk_min: null, route_ids: [] }, userPos) : null}
          routeFilter={view.routeFilter}
          headsign={view.headsign}
          onToggleFavorite={() => toggleFavorite(view.stop)}
          onFollow={(id) => openVehicle(id, true)}
          onNotify={(d) => toggleArrivalWatch(d, view.stop)}
          watchedVehicleId={arrivalWatch && !arrivalWatch.notified ? arrivalWatch.vehicle_id : null}
        />
      );
    if (view.kind === 'vehicle')
      return (
        <VehiclePanel
          vehicleId={view.id}
          updateKey={updateKey}
          follow={follow}
          routes={routes}
          onToggleFollow={() => setFollow((f) => !f)}
          onStopClick={(s) => openStop(s)}
          onWatchTransfer={({ fromTripId, fromLabel, stop, route }) => {
            setTransfers((ts) => [
              ...ts.filter((t) => !(t.from_trip_id === fromTripId && t.to_stop_id === stop.stop_id && t.to_route_id === route.route_id)),
              { id: uid(), from_trip_id: fromTripId, from_label: fromLabel, to_stop_id: stop.stop_id, to_stop_name: stop.name, to_route_id: route.route_id, to_label: route.short_name, created_at: Date.now() },
            ]);
          }}
        />
      );
    switch (view.tab) {
      case 'lines':
        return (
          <LinesPanel
            routes={routes}
            selected={selected}
            directions={directions}
            favoriteRouteIds={favoriteRouteIds}
            vehicleCounts={vehicleCounts}
            onChange={setSelected}
            onDirection={(rid, d) => setDirections((x) => ({ ...x, [rid]: d }))}
          />
        );
      case 'search':
        return (
          <SearchPanel
            routes={routes}
            allStops={allStops}
            userPos={userPos}
            onLocate={() => locate(true)}
            onRoute={(r) => {
              setSelected(new Set([r.route_id]));
              setView({ kind: 'tab', tab: 'lines' });
            }}
            onStop={(s) => openStop(s)}
            onAddress={(a: GeocodeResult) => {
              focusOn(a.lat, a.lon, 16);
              setSnap('peek');
            }}
          />
        );
      case 'favorites':
        return (
          <FavoritesPanel
            favorites={favorites}
            commutes={commutes}
            transfers={transfers}
            routes={routes}
            userPos={userPos}
            theme={theme}
            onTheme={setTheme}
            onOpenStop={openStop}
            onUpdateFavorite={(f) => setFavorites((fs) => fs.map((x) => (x.stop_id === f.stop_id ? f : x)))}
            onRemoveFavorite={(id) => setFavorites((fs) => fs.filter((f) => f.stop_id !== id))}
            onSaveCommute={(c) => setCommutes((cs) => [...cs.filter((x) => x.id !== c.id), c])}
            onRemoveCommute={(id) => setCommutes((cs) => cs.filter((x) => x.id !== id))}
            onRemoveTransfer={(id) => setTransfers((ts) => ts.filter((t) => t.id !== id))}
            onResetToken={getToken() ? () => (setToken(''), location.reload()) : null}
            server={isNative() ? getServer() : null}
            onChangeServer={() => setServerSetup(true)}
          />
        );
    }
  })();

  const backButton = view.kind !== 'tab' && (
    <button type="button" onClick={() => (setView({ kind: 'tab', tab: 'lines' }), setFollow(false))} className="mb-2 inline-flex h-9 items-center gap-1 rounded-full bg-slate-100 px-3 text-sm font-medium dark:bg-slate-800" aria-label="Fermer la fiche">
      ← Retour
    </button>
  );

  const peekContent = (() => {
    if (view.kind !== 'tab') return null;
    const watch = transfers[transfers.length - 1];
    if (primaryFav?.fav && primaryFav.walkS != null) return <PeekCountdown {...primaryFav} fav={primaryFav.fav} walkS={primaryFav.walkS} onOpen={() => openStop({ ...primaryFav.fav!, wheelchair: null, routes: [] }, { routeFilter: primaryFav.routeFilter, headsign: primaryFav.headsign, walkMin: Math.round(primaryFav.walkS! / 60) })} />;
    if (watch) return <TransferCard watch={watch} routes={routes} />;
    return (
      <p className="px-1 text-sm text-slate-500 dark:text-slate-400">
        <span className="font-semibold tabular-nums text-slate-800 dark:text-slate-100">{vehicles.length}</span> véhicules affichés · touchez un bus ou un arrêt
      </p>
    );
  })();

  const tabBar = (
    <nav className="flex h-[68px] shrink-0 items-stretch gap-1 border-t border-slate-200/70 bg-white/60 px-2 pb-[env(safe-area-inset-bottom)] backdrop-blur-xl dark:border-cyan-300/10 dark:bg-slate-950/40" aria-label="Navigation principale">
      {(
        [
          ['lines', '☰', 'Lignes'],
          ['search', '⌕', 'Rechercher'],
          ['favorites', '★', 'Favoris'],
        ] as [Tab, string, string][]
      ).map(([t, icon, label]) => {
        const on = view.kind === 'tab' && view.tab === t && (desktop || snap !== 'peek');
        return (
          <button key={t} type="button" onClick={() => openTab(t)} aria-current={on ? 'page' : undefined} className={`flex flex-1 flex-col items-center justify-center gap-0.5 rounded-xl text-xs font-medium ${on ? 'text-rose-600 dark:text-cyan-300 dark:[text-shadow:0_0_12px_rgba(103,232,249,0.6)]' : 'text-slate-600 dark:text-slate-300'}`}>
            <span className="text-xl leading-none" aria-hidden>
              {icon}
            </span>
            {label}
          </button>
        );
      })}
      <button type="button" onClick={() => locate(true)} className="flex flex-1 flex-col items-center justify-center gap-0.5 rounded-xl text-xs font-medium text-slate-600 dark:text-slate-300" aria-label="Centrer sur ma position">
        <span className="text-xl leading-none" aria-hidden>
          ◎
        </span>
        Ma position
      </button>
    </nav>
  );

  return (
    <div className="fixed inset-0 overflow-hidden bg-slate-100 text-slate-900 dark:bg-[#060a17] dark:text-slate-100">
      <Suspense fallback={<div className="absolute inset-0 animate-pulse bg-slate-200 dark:bg-[#0a1022]" aria-hidden />}>
      <MapView
        dark={dark}
        network={network}
        routes={routes}
        selectedRoutes={selected}
        vehicles={vehicles}
        selectedVehicleId={selectedVehicleId}
        followVehicle={follow}
        selectedStopId={view.kind === 'stop' ? view.stop.stop_id : null}
        userPos={userPos}
        focus={focus}
        bottomPadding={bottomPadding}
        leftPadding={leftPadding}
        onVehicleClick={(id) => openVehicle(id)}
        onStopClick={(s) => openStop(s)}
        onUserPan={() => setFollow(false)}
      />
      </Suspense>

      {/* Bandeaux d'information (non critiques) en haut */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-col items-center gap-2 p-2 pt-[max(0.5rem,env(safe-area-inset-top))] md:left-[400px]">
        <StatusPill mode={mode} online={online} degraded={Boolean(degraded)} lastUpdated={lastUpdated} demo={Boolean(health?.demo_mode)} loadError={loadError} />
        <AlertsBanner alerts={alerts} routes={routes} />
      </div>

      {/* Boutons flottants au-dessus du tiroir (zone du pouce) */}
      <div className="absolute right-3 z-20 flex flex-col gap-2 transition-[bottom] duration-200" style={{ bottom: bottomPadding + 12 }}>
        {follow && (
          <IconButton label="Arrêter le suivi du véhicule" active onClick={() => setFollow(false)}>
            ◉
          </IconButton>
        )}
        {!desktop && (
          <IconButton label={`Thème : ${theme === 'system' ? 'automatique' : theme === 'dark' ? 'sombre' : 'clair'}`} onClick={() => setTheme(theme === 'system' ? (dark ? 'light' : 'dark') : theme === 'dark' ? 'light' : 'system')}>
            {theme === 'system' ? '◐' : theme === 'dark' ? '☾' : '☀'}
          </IconButton>
        )}
      </div>

      {desktop ? (
        <aside className="glass-strong absolute inset-y-0 left-0 z-20 flex w-[400px] flex-col border-r border-white/60 shadow-[8px_0_40px_rgba(15,23,42,0.12)] dark:border-cyan-300/10 dark:shadow-[8px_0_50px_rgba(0,0,0,0.5)]">
          <header className="flex items-center gap-2 px-4 py-3">
            <span className="neon-text text-xl font-black tracking-tight">SETRAM Live</span>
            <span className="flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold tracking-[0.14em] text-emerald-700 ring-1 ring-emerald-500/30 dark:text-emerald-300">
              <span className="live-dot h-1.5 w-1.5 rounded-full bg-emerald-400" />
              TEMPS RÉEL
            </span>
            <span className="ml-auto" />
            <button type="button" className="glass h-9 rounded-full px-3 text-sm" onClick={() => setTheme(theme === 'system' ? (dark ? 'light' : 'dark') : theme === 'dark' ? 'light' : 'system')} aria-label="Changer de thème">
              {theme === 'system' ? '◐ Auto' : theme === 'dark' ? '☾ Sombre' : '☀ Clair'}
            </button>
          </header>
          {peekContent && view.kind === 'tab' && <div className="px-4 pb-2">{peekContent}</div>}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
            {backButton}
            {content}
          </div>
          {tabBar}
        </aside>
      ) : (
        <BottomSheet snap={snap} onSnap={setSnap} peek={peekContent} tabBar={tabBar}>
          {backButton}
          {content}
        </BottomSheet>
      )}
    </div>
  );
}

function allStopsRoutes(network: Network | null, stopId: string): string[] {
  const out = new Set<string>();
  for (const f of network?.features ?? []) {
    if (f.properties.kind === 'direction' && (f.properties.stops as { stop_id: string }[]).some((s) => s.stop_id === stopId)) out.add(f.properties.route_id);
  }
  return [...out];
}

function notify(title: string, body: string) {
  try {
    navigator.vibrate?.([200, 100, 200]);
    if ('Notification' in window && Notification.permission === 'granted') {
      navigator.serviceWorker?.ready
        .then((reg) => reg.showNotification(title, { body, icon: '/icon-192.png', tag: 'arrival' }))
        .catch(() => new Notification(title, { body, icon: '/icon-192.png' }));
    }
  } catch {
    /* notifications non supportées */
  }
}

// ------------------------------------------------------------------ tiroir mobile
function BottomSheet({ snap, onSnap, peek, tabBar, children }: { snap: Snap; onSnap: (s: Snap) => void; peek: React.ReactNode; tabBar: React.ReactNode; children: React.ReactNode }) {
  const drag = useRef<{ y0: number; h0: number } | null>(null);
  const [dragH, setDragH] = useState<number | null>(null);
  const vh = window.innerHeight / 100;
  const h = dragH ?? (snap === 'peek' ? PEEK_PX : SNAP_VH[snap] * vh);

  const onDown = (e: React.PointerEvent) => {
    drag.current = { y0: e.clientY, h0: h };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    setDragH(Math.max(PEEK_PX, Math.min(92 * vh, drag.current.h0 + (drag.current.y0 - e.clientY))));
  };
  const onUp = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const moved = Math.abs(e.clientY - drag.current.y0) > 6;
    const cur = dragH ?? h;
    drag.current = null;
    setDragH(null);
    if (!moved) return onSnap(snap === 'peek' ? 'half' : snap === 'half' ? 'full' : 'peek');
    const candidates: [Snap, number][] = [
      ['peek', PEEK_PX],
      ['half', SNAP_VH.half * vh],
      ['full', SNAP_VH.full * vh],
    ];
    onSnap(candidates.reduce((a, b) => (Math.abs(b[1] - cur) < Math.abs(a[1] - cur) ? b : a))[0]);
  };

  return (
    <div className="glass-strong absolute inset-x-0 bottom-0 z-20 flex flex-col rounded-t-3xl border-t border-white/70 shadow-[0_-8px_30px_rgba(0,0,0,0.18)] dark:border-cyan-300/15 dark:shadow-[0_-10px_50px_rgba(0,0,0,0.55)]">
      <div
        className="flex h-7 shrink-0 cursor-grab touch-none items-center justify-center"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        role="button"
        tabIndex={0}
        aria-label={snap === 'peek' ? 'Ouvrir le panneau' : 'Agrandir ou réduire le panneau'}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onSnap(snap === 'peek' ? 'half' : snap === 'half' ? 'full' : 'peek')}
      >
        <span className="h-1.5 w-10 rounded-full bg-slate-300 dark:bg-cyan-200/30" />
      </div>
      <div className={`overflow-y-auto overscroll-contain px-4 ${dragH == null ? 'transition-[height] duration-200 ease-out' : ''}`} style={{ height: h - 28 + (snap === 'peek' && dragH == null ? 0 : 0) }}>
        {snap === 'peek' && dragH == null ? peek : children}
      </div>
      {tabBar}
    </div>
  );
}

// ------------------------------------------------------------------ bandeaux
function PeekCountdown({ fav, walkS, routeFilter, headsign, label, onOpen }: { fav: FavoriteStop; walkS: number; routeFilter: string[]; headsign: string | null; label: string; onOpen: () => void }) {
  const [deps, setDeps] = useState<Departure[]>([]);
  useEffect(() => {
    let t: number | undefined;
    const run = () =>
      api<{ departures: Departure[] }>(`/api/stops/${encodeURIComponent(fav.stop_id)}/departures`, { limit: 20 })
        .then((d) => setDeps(d.departures.filter((x) => (!routeFilter.length || routeFilter.includes(x.route_id)) && (!headsign || x.headsign === headsign))))
        .catch(() => {})
        .finally(() => (t = window.setTimeout(run, 15000)));
    run();
    return () => window.clearTimeout(t);
  }, [fav.stop_id, routeFilter.join(','), headsign]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <button type="button" onClick={onOpen} className="block w-full text-left" aria-label={`Compte à rebours pour ${label}`}>
      {deps.length ? <Countdown departures={deps} walkS={walkS} compact /> : <div className="h-14 animate-pulse rounded-2xl bg-slate-200 dark:bg-slate-800" />}
    </button>
  );
}

function StatusPill({ mode, online, degraded, lastUpdated, demo, loadError }: { mode: string; online: boolean; degraded: boolean; lastUpdated: number | null; demo: boolean; loadError: string | null }) {
  const now = useNow(1000);
  let text: string | null = null;
  let cls = 'glass text-slate-700 dark:text-slate-200';
  if (!online || mode === 'offline') {
    text = 'Hors ligne — tracés en cache, horaires non actualisés';
    cls = 'bg-slate-800 text-white';
  } else if (loadError) {
    text = 'Serveur injoignable, nouvelle tentative…';
    cls = 'bg-red-600 text-white';
  } else if (degraded) {
    text = `Flux temps réel indisponible — horaires théoriques${lastUpdated ? ` · données ${ageLabel(now - lastUpdated)}` : ''}`;
    cls = 'bg-amber-400 text-slate-950';
  }
  return (
    <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2">
      {text ? (
        <div className={`rounded-full px-3 py-1.5 text-xs font-semibold shadow ${cls}`} role="status">
          {text}
        </div>
      ) : (
        <div className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium tabular-nums shadow ${cls}`} role="status">
          <span className="live-dot h-2 w-2 rounded-full bg-emerald-400" />
          {mode === 'ws' ? 'Direct' : 'Actualisation 15 s'}
          {lastUpdated ? ` · ${ageLabel(now - lastUpdated)}` : ''}
        </div>
      )}
      {demo && <div className="rounded-full bg-violet-600 px-2.5 py-1 text-xs font-bold text-white shadow">DÉMO · données simulées</div>}
    </div>
  );
}

function AlertsBanner({ alerts, routes }: { alerts: Alert[]; routes: RouteInfo[] }) {
  const [open, setOpen] = useState(false);
  if (!alerts.length) return null;
  const byId = new Map(routes.map((r) => [r.route_id, r]));
  return (
    <div className="pointer-events-auto w-full max-w-md">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-2 rounded-2xl bg-amber-50 px-3 py-2 text-left text-sm text-amber-950 shadow ring-1 ring-amber-300 dark:bg-amber-950/90 dark:text-amber-50 dark:ring-amber-700">
        <span aria-hidden>⚠</span>
        <span className="min-w-0 flex-1 truncate font-semibold">{alerts.length === 1 ? alerts[0].header : `${alerts.length} perturbations en cours`}</span>
        <span className="flex gap-1">
          {[...new Set(alerts.flatMap((a) => a.routes.map((r) => r.route_id)))].slice(0, 4).map((id) => byId.get(id) && <RouteChip key={id} route={byId.get(id)!} size="sm" />)}
        </span>
        <span aria-hidden>{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <ul className="mt-1 max-h-[40vh] space-y-2 overflow-y-auto rounded-2xl bg-white p-3 text-sm shadow-lg ring-1 ring-black/5 dark:bg-slate-800">
          {alerts.map((a) => (
            <li key={a.id}>
              <div className="flex items-center gap-1.5 font-semibold">
                {a.routes.map((r) => (
                  <RouteChip key={r.route_id} route={r} size="sm" />
                ))}
                {a.header}
              </div>
              {a.description && <p className="mt-0.5 whitespace-pre-line text-slate-600 dark:text-slate-300">{a.description}</p>}
              {a.url && /^https:\/\//.test(a.url) && (
                <a className="text-sky-700 underline dark:text-sky-300" href={a.url} target="_blank" rel="noopener noreferrer">
                  En savoir plus
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TokenGate({ onDone }: { onDone: () => void }) {
  const [t, setT] = useState('');
  return (
    <div className="flex min-h-dvh items-center justify-center bg-slate-100 p-6 dark:bg-[#060a17] dark:text-slate-100">
      <form
        className="w-full max-w-sm space-y-3 rounded-3xl bg-white p-6 shadow dark:bg-slate-900"
        onSubmit={(e) => {
          e.preventDefault();
          setToken(t.trim());
          onDone();
        }}
      >
        <h1 className="text-xl font-bold">Accès privé</h1>
        <p className="text-sm text-slate-500">Cette instance est réservée à ses propriétaires. Saisissez le jeton d’accès configuré sur le serveur.</p>
        <input type="password" autoComplete="current-password" className="h-12 w-full rounded-xl bg-slate-100 px-3 dark:bg-slate-800" value={t} onChange={(e) => setT(e.target.value)} aria-label="Jeton d'accès" required />
        <button type="submit" className="h-12 w-full rounded-xl bg-slate-900 font-semibold text-white dark:bg-white dark:text-slate-900">
          Valider
        </button>
      </form>
    </div>
  );
}
