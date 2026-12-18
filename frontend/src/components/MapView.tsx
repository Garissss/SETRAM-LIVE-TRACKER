import { useEffect, useMemo, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import type { ExpressionSpecification, GeoJSONSource, Map as MLMap, StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// Le worker MapLibre est résolu dynamiquement par la bibliothèque : on fournit explicitement son URL bundlée.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { api, type Network, type RouteInfo, type StopLight, type Vehicle } from '../lib/api';
import { DELAY_NEON } from '../lib/format';
import { Shape, easeOutCubic } from '../lib/geo';
import { LABELS_BEFORE, OVERLAY_BEFORE, buildMapStyle, offlineStyle } from '../lib/mapStyle';
import type { Pose, Vehicle3D, Vehicles3DLayer } from '../lib/vehicles3d';

// Fond de carte : style néon intégré (tuiles OpenFreeMap), ou style externe si configuré.
const STYLE_LIGHT = import.meta.env.VITE_MAP_STYLE_LIGHT || '';
const STYLE_DARK = import.meta.env.VITE_MAP_STYLE_DARK || '';
const LE_MANS: [number, number] = [0.1996, 48.0061];
const PITCH_3D = 58;
const reducedMotion = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
maplibregl.setWorkerUrl(workerUrl);

export interface MapFocus {
  key: number;
  lon: number;
  lat: number;
  zoom?: number;
}

interface Props {
  dark: boolean;
  network: Network | null;
  routes: RouteInfo[];
  selectedRoutes: Set<string>;
  vehicles: Vehicle[];
  selectedVehicleId: string | null;
  followVehicle: boolean;
  selectedStopId: string | null;
  userPos: { lat: number; lon: number; accuracy: number } | null;
  focus: MapFocus | null;
  bottomPadding: number;
  leftPadding: number;
  onVehicleClick: (id: string) => void;
  onStopClick: (stop: StopLight) => void;
  onUserPan: () => void;
}

interface Anim {
  shape: Shape | null;
  trip: string | null;
  from: number;
  to: number;
  fromLL: [number, number];
  toLL: [number, number];
  t0: number;
  dur: number;
  speed: number; // m/s pour l'extrapolation
  cap: number;
  bearing: number | null;
}

const GLIDE_S = 1.2;
// ---------------------------------------------------------------- étiquette « hologramme »
const DPR = 2;

function vehicleIcon(label: string, color: string, textColor: string, tram: boolean) {
  const font = `800 ${label.length > 2 ? 10.5 : 12}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  const probe = document.createElement('canvas').getContext('2d')!;
  probe.font = font;
  const tw = Math.ceil(probe.measureText(label).width);
  const bw = Math.max(tram ? 30 : 24, tw + 14);
  const bh = 20;
  const stem = 16;
  const w = bw + 6;
  const h = bh + stem + 4;
  const c = document.createElement('canvas');
  c.width = w * DPR;
  c.height = h * DPR;
  const ctx = c.getContext('2d')!;
  ctx.scale(DPR, DPR);
  // tige lumineuse vers le véhicule
  const g = ctx.createLinearGradient(0, bh, 0, h);
  g.addColorStop(0, color);
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(w / 2 - 1, bh, 2, stem + 2);
  // plaque
  ctx.shadowColor = color;
  ctx.shadowBlur = 6;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(3, 2, bw, bh - 2, tram ? 5 : 9);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = 'rgba(255,255,255,0.85)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = textColor;
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, w / 2, 2 + (bh - 2) / 2 + 0.5);
  return { width: c.width, height: c.height, data: new Uint8Array(ctx.getImageData(0, 0, c.width, c.height).data.buffer) };
}

const iconId = (v: { route_id: string; mode: string }) => `tag-${v.route_id}-${v.mode}`;

// ---------------------------------------------------------------- composant
export default function MapView(props: Props) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const ready = useRef(false);
  const anims = useRef(new Map<string, Anim>());
  const vehiclesRef = useRef<Vehicle[]>([]);
  const propsRef = useRef(props);
  propsRef.current = props;
  const extraStops = useRef<StopLight[]>([]);
  const lastFrame = useRef(0);
  const lastFollow = useRef<[number, number] | null>(null);
  const layer3d = useRef<Vehicles3DLayer | null>(null);
  const [is3d, setIs3d] = useState(true);
  const [mapBearing, setMapBearing] = useState(0);

  const shapes = useMemo(() => {
    const m = new Map<string, Shape>();
    for (const f of props.network?.features ?? []) {
      if (f.properties.kind === 'shape' && f.geometry) m.set(String(f.properties.shape_id), new Shape(f.geometry.coordinates));
    }
    return m;
  }, [props.network]);
  const shapesRef = useRef(shapes);
  shapesRef.current = shapes;

  // ----- données statiques GeoJSON
  const linesGeo = useMemo(
    (): GeoJSON.FeatureCollection => ({
      type: 'FeatureCollection',
      features: (props.network?.features ?? []).filter((f) => f.properties.kind === 'shape' && f.geometry) as GeoJSON.Feature[],
    }),
    [props.network],
  );

  const routeStopsGeo = useMemo(() => {
    const byId = new Map<string, GeoJSON.Feature>();
    const modeOf = new Map(props.routes.map((r) => [r.route_id, r]));
    for (const f of props.network?.features ?? []) {
      if (f.properties.kind !== 'direction') continue;
      const route = modeOf.get(f.properties.route_id);
      for (const s of (f.properties.stops as { stop_id: string; name: string; lat: number; lon: number }[]) ?? []) {
        const prev = byId.get(s.stop_id);
        const routesHere = new Set<string>((prev?.properties?.routes as string[]) ?? []);
        routesHere.add(f.properties.route_id);
        byId.set(s.stop_id, {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
          properties: {
            stop_id: s.stop_id,
            name: s.name,
            routes: [...routesHere],
            major: (prev?.properties?.major as boolean) || route?.mode === 'tram',
          },
        });
      }
    }
    return byId;
  }, [props.network, props.routes]);

  // ----- initialisation de la carte
  useEffect(() => {
    if (!container.current) return;
    const map = new maplibregl.Map({
      container: container.current,
      style: offlineStyle(propsRef.current.dark),
      center: LE_MANS,
      zoom: 13.1,
      pitch: PITCH_3D,
      bearing: -18,
      maxPitch: 75,
      maxBounds: [
        [-0.2, 47.75],
        [0.6, 48.25],
      ],
      attributionControl: { compact: true, customAttribution: 'Données transport : SETRAM / transport.data.gouv.fr (ODbL)' },
      fadeDuration: 150,
      canvasContextAttributes: { antialias: true },
    });
    map.on('rotate', () => setMapBearing(map.getBearing()));
    map.on('pitchend', () => setIs3d(map.getPitch() > 10));
    mapRef.current = map;
    // Accès console pour le débogage visuel (?debug dans l'URL)
    if (new URLSearchParams(location.search).has('debug')) (window as unknown as { __map: MLMap }).__map = map;

    map.on('style.load', () => {
      installLayers(map);
      ready.current = true;
      refreshStatic();
      refreshStops();
      pushVehicles(performance.now() / 1000, true);
    });
    map.on('dragstart', () => propsRef.current.onUserPan());
    map.on('moveend', scheduleStopsFetch);
    map.on('zoomend', scheduleStopsFetch);

    const pick = (e: maplibregl.MapMouseEvent) => {
      const box: [maplibregl.PointLike, maplibregl.PointLike] = [
        [e.point.x - 10, e.point.y - 10],
        [e.point.x + 10, e.point.y + 10],
      ];
      const veh = map.queryRenderedFeatures(box, { layers: ['veh-hit', 'veh-body'].filter((l) => map.getLayer(l)) });
      if (veh.length) {
        propsRef.current.onVehicleClick(String(veh[0].properties!.vehicle_id));
        return;
      }
      const st = map.getLayer('stops-circle') ? map.queryRenderedFeatures(box, { layers: ['stops-circle'] }) : [];
      if (st.length) {
        const p = st[0].properties!;
        const [lon, lat] = (st[0].geometry as GeoJSON.Point).coordinates;
        propsRef.current.onStopClick({
          stop_id: String(p.stop_id),
          name: String(p.name),
          lat,
          lon,
          wheelchair: null,
          routes: typeof p.routes === 'string' ? JSON.parse(p.routes) : (p.routes ?? []),
        });
      }
    };
    map.on('click', pick);
    for (const layer of ['veh-hit', 'veh-body', 'stops-circle']) {
      map.on('mouseenter', layer, () => (map.getCanvas().style.cursor = 'pointer'));
      map.on('mouseleave', layer, () => (map.getCanvas().style.cursor = ''));
    }

    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const t = performance.now() / 1000;
      // pushVehicles redessine à ~30 i/s (économie de batterie) ; en suivi, chaque image pour une caméra fluide
      pushVehicles(t, false);
      const p = propsRef.current;
      if (p.followVehicle && p.selectedVehicleId && isAnimating(t)) map.triggerRepaint();
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      map.remove();
      mapRef.current = null;
      ready.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ----- thème clair/sombre : changement de fond de carte
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    layer3d.current?.setDark(props.dark);
    const url = props.dark ? STYLE_DARK : STYLE_LIGHT;
    if (!url) {
      map.setStyle(buildMapStyle(props.dark), { diff: false });
      return;
    }
    let cancelled = false;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 5000);
    fetch(url, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((style: StyleSpecification) => !cancelled && map.setStyle(style, { diff: false }))
      .catch(() => !cancelled && map.setStyle(buildMapStyle(props.dark), { diff: false }))
      .finally(() => window.clearTimeout(timer));
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [props.dark]);

  function installLayers(map: MLMap) {
    const dark = propsRef.current.dark;
    const hasGlyphs = Boolean(map.getStyle().glyphs);
    const below = map.getLayer(OVERLAY_BEFORE) ? OVERLAY_BEFORE : undefined; // tracés au sol, sous les bâtiments 3D
    const labels = map.getLayer('place-suburb') ? 'place-suburb' : undefined; // véhicules au-dessus des noms de rues
    map.addSource('lines', { type: 'geojson', data: linesGeoRef.current });
    map.addSource('stops', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('vehicles', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('user', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });

    const isTram: ExpressionSpecification = ['==', ['get', 'mode'], 'tram'];
    // Halo néon : large trait flouté sous le tracé
    map.addLayer(
      {
        id: 'lines-glow',
        type: 'line',
        source: 'lines',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 11, ['case', isTram, 8, 4], 17, ['case', isTram, 34, 20]],
          'line-blur': ['interpolate', ['linear'], ['zoom'], 11, 4, 17, 14],
          'line-opacity': dark ? 0.45 : 0.25,
        },
      },
      below,
    );
    map.addLayer(
      {
        id: 'lines-casing',
        type: 'line',
        source: 'lines',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': dark ? '#020617' : '#ffffff',
          'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 11, ['case', isTram, 4.5, 2.6], 17, ['case', isTram, 13, 8.5]],
          'line-opacity': 0.75,
        },
      },
      below,
    );
    map.addLayer(
      {
        id: 'lines',
        type: 'line',
        source: 'lines',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 11, ['case', isTram, 3, 1.5], 17, ['case', isTram, 9, 5.5]],
          'line-opacity': 0.95,
        },
      },
      below,
    );
    // Filament central des lignes de tram (effet tube lumineux)
    map.addLayer(
      {
        id: 'lines-core',
        type: 'line',
        source: 'lines',
        filter: isTram,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#ffffff',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 17, 2],
          'line-opacity': dark ? 0.75 : 0.6,
        },
      },
      below,
    );
    map.addLayer(
      {
        id: 'stops-circle',
        type: 'circle',
        source: 'stops',
        minzoom: 12,
        filter: ['any', ['get', 'major'], ['>=', ['zoom'], 14]],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, ['case', ['get', 'selected'], 6, 2.5], 17, ['case', ['get', 'selected'], 9, 5.5]],
          'circle-color': dark ? '#020617' : '#ffffff',
          'circle-stroke-color': ['case', ['get', 'selected'], '#f43f5e', dark ? '#a5f3fc' : '#334155'],
          'circle-stroke-width': ['case', ['get', 'selected'], 3, 1.6],
          'circle-pitch-alignment': 'map',
        },
      },
      below,
    );
    map.addLayer(
      {
        id: 'user-accuracy',
        type: 'circle',
        source: 'user',
        paint: {
          'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 10, ['/', ['get', 'acc'], 150], 18, ['/', ['get', 'acc'], 0.6]],
          'circle-color': '#38bdf8',
          'circle-opacity': 0.14,
          'circle-pitch-alignment': 'map',
        },
      },
      below,
    );
    map.addLayer(
      {
        id: 'user-dot',
        type: 'circle',
        source: 'user',
        paint: { 'circle-radius': 7, 'circle-color': '#0ea5e9', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5, 'circle-pitch-alignment': 'map' },
      },
      below,
    );

    // Véhicules 3D (three.js) — partagent le tampon de profondeur avec les bâtiments extrudés
    // three.js chargé à la demande : la carte 2D s'affiche sans attendre le moteur 3D
    import('../lib/vehicles3d').then(({ Vehicles3DLayer: Layer }) => {
      if (mapRef.current !== map || !map.getLayer('veh-hit') || map.getLayer('vehicles-3d')) return; // style remplacé entre-temps
      const l3d = new Layer(frame3d);
      l3d.setDark(propsRef.current.dark);
      layer3d.current = l3d;
      map.addLayer(l3d, labels && map.getLayer(labels) ? labels : 'veh-hit');
    });

    // Zone cliquable invisible + étiquette flottante du numéro de ligne
    map.addLayer({
      id: 'veh-hit',
      type: 'circle',
      source: 'vehicles',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 10, 16, 22, 18, 34],
        'circle-color': '#000',
        'circle-opacity': 0.01,
        'circle-pitch-alignment': 'map',
      },
    });
    if (hasGlyphs && map.getLayer(LABELS_BEFORE)) {
      map.addLayer({
        id: 'stops-label',
        type: 'symbol',
        source: 'stops',
        minzoom: 13,
        filter: ['any', ['get', 'selected'], ['all', ['get', 'major'], ['>=', ['zoom'], 13]], ['>=', ['zoom'], 15.5]],
        layout: {
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Bold'],
          'text-size': 11.5,
          'text-offset': [0, 1.1],
          'text-anchor': 'top',
          'text-optional': true,
          'symbol-sort-key': ['case', ['get', 'major'], 0, 1],
        },
        paint: {
          'text-color': dark ? '#e0f2fe' : '#1e293b',
          'text-halo-color': dark ? '#020617' : '#ffffff',
          'text-halo-width': 1.6,
        },
      });
    }
    map.addLayer({
      id: 'veh-body',
      type: 'symbol',
      source: 'vehicles',
      minzoom: 12.5,
      layout: {
        'icon-image': ['get', 'icon'],
        'icon-anchor': 'bottom',
        'icon-offset': [0, -4],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 12.5, 0.8, 15, 1],
        'symbol-sort-key': ['case', ['get', 'selected'], 1, 0],
        'symbol-z-order': 'source',
      },
      paint: { 'icon-opacity': ['interpolate', ['linear'], ['zoom'], 12.5, 0, 13, ['case', ['get', 'stale'], 0.5, 1]] },
    });
  }

  const linesGeoRef = useRef(linesGeo);
  linesGeoRef.current = linesGeo;

  function ensureIcons(map: MLMap, vehicles: Vehicle[]) {
    for (const v of vehicles) {
      const id = iconId(v);
      if (!map.hasImage(id)) map.addImage(id, vehicleIcon(v.short_name, v.color, v.text_color, v.mode === 'tram'), { pixelRatio: DPR });
    }
  }

  function refreshStatic() {
    const map = mapRef.current;
    if (!map || !ready.current) return;
    (map.getSource('lines') as GeoJSONSource | undefined)?.setData(linesGeoRef.current);
    const sel = [...propsRef.current.selectedRoutes];
    const inSel: ExpressionSpecification = ['in', ['get', 'route_id'], ['literal', sel]];
    const dark = propsRef.current.dark;
    map.setPaintProperty('lines', 'line-opacity', ['case', inSel, 0.95, 0.14]);
    map.setPaintProperty('lines-casing', 'line-opacity', ['case', inSel, 0.75, 0]);
    map.setPaintProperty('lines-glow', 'line-opacity', ['case', inSel, dark ? 0.45 : 0.25, 0]);
    map.setPaintProperty('lines-core', 'line-opacity', ['case', inSel, dark ? 0.75 : 0.6, 0]);
    for (const id of ['lines', 'lines-glow', 'lines-core']) map.setLayoutProperty(id, 'line-sort-key', ['case', inSel, 1, 0]);
  }

  function refreshStops() {
    const map = mapRef.current;
    if (!map || !ready.current) return;
    const p = propsRef.current;
    const features = new Map<string, GeoJSON.Feature>();
    for (const [id, f] of routeStopsGeoRef.current) {
      const routes = (f.properties!.routes as string[]) ?? [];
      if (routes.some((r) => p.selectedRoutes.has(r)) || id === p.selectedStopId)
        features.set(id, { ...f, properties: { ...f.properties, selected: id === p.selectedStopId } });
    }
    for (const s of extraStops.current) {
      if (features.has(s.stop_id)) continue;
      features.set(s.stop_id, {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
        properties: { stop_id: s.stop_id, name: s.name, routes: s.routes, major: false, selected: s.stop_id === p.selectedStopId },
      });
    }
    (map.getSource('stops') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: [...features.values()] });
  }
  const routeStopsGeoRef = useRef(routeStopsGeo);
  routeStopsGeoRef.current = routeStopsGeo;

  const stopsTimer = useRef<number | undefined>(undefined);
  const stopsAbort = useRef<AbortController | null>(null);
  function scheduleStopsFetch() {
    window.clearTimeout(stopsTimer.current);
    stopsTimer.current = window.setTimeout(async () => {
      const map = mapRef.current;
      if (!map) return;
      if (map.getZoom() < 15) {
        if (extraStops.current.length) {
          extraStops.current = [];
          refreshStops();
        }
        return;
      }
      const b = map.getBounds();
      stopsAbort.current?.abort();
      stopsAbort.current = new AbortController();
      try {
        extraStops.current = await api<StopLight[]>(
          '/api/stops',
          { bbox: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((x) => x.toFixed(5)).join(',') },
          stopsAbort.current.signal,
        );
        refreshStops();
      } catch {
        /* hors ligne ou annulé */
      }
    }, 350);
  }

  // ----- animation des véhicules
  function displayed(a: Anim, t: number): { lon: number; lat: number; bearing: number | null; dist: number | null } {
    const k = easeOutCubic((t - a.t0) / a.dur);
    if (a.shape) {
      let d: number;
      if (t < a.t0 + a.dur) d = a.from + (a.to - a.from) * k;
      else d = Math.min(a.to + a.speed * (t - a.t0 - a.dur), a.cap);
      const p = a.shape.pointAt(d);
      return { lon: p.lon, lat: p.lat, bearing: p.bearing, dist: d };
    }
    return {
      lon: a.fromLL[0] + (a.toLL[0] - a.fromLL[0]) * k,
      lat: a.fromLL[1] + (a.toLL[1] - a.fromLL[1]) * k,
      bearing: a.bearing,
      dist: null,
    };
  }

  useEffect(() => {
    const t = performance.now() / 1000;
    const next = new Map<string, Anim>();
    for (const v of props.vehicles) {
      const prev = anims.current.get(v.vehicle_id);
      const shape = v.shape_id && v.dist_along_m != null && !v.off_route ? shapesRef.current.get(v.shape_id) ?? null : null;
      const moving = v.state === 'EN_MOUVEMENT' && !v.stale;
      const speed = moving && v.speed_kmh ? (v.speed_kmh / 3.6) * 0.9 : 0;
      let to = v.dist_along_m ?? 0;
      if (shape && speed) to = Math.min(to + speed * Math.min(v.age_s, 15), shape.length); // compense l'âge de la position
      let from = to;
      let fromLL: [number, number] = [v.lon, v.lat];
      if (prev) {
        const cur = displayed(prev, t);
        fromLL = [cur.lon, cur.lat];
        if (shape && prev.shape === shape && prev.trip === v.trip_id && cur.dist != null) {
          if (to < cur.dist && cur.dist - to < 80) to = cur.dist; // jamais de recul visible
          from = Math.abs(to - cur.dist) > 2000 ? to : cur.dist;
        }
      }
      next.set(v.vehicle_id, {
        shape,
        trip: v.trip_id,
        from,
        to,
        fromLL,
        toLL: [v.lon, v.lat],
        t0: t,
        dur: prev ? GLIDE_S : 0.001,
        speed,
        cap: shape ? Math.min(to + Math.min(speed * 20, 250), shape.length) : to,
        bearing: v.bearing,
      });
    }
    anims.current = next;
    vehiclesRef.current = props.vehicles;
    const map = mapRef.current;
    if (map && ready.current) ensureIcons(map, props.vehicles);
    pushVehicles(t, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.vehicles]);

  function isAnimating(t: number) {
    for (const a of anims.current.values()) if (t < a.t0 + a.dur || (a.speed > 0 && a.shape)) return true;
    return false;
  }

  /** Poses des véhicules à l'instant `t`, consommées par le calque 3D à chaque image. */
  function frame3d(t: number): Vehicle3D[] {
    const p = propsRef.current;
    const out: Vehicle3D[] = [];
    for (const v of vehiclesRef.current) {
      const a = anims.current.get(v.vehicle_id);
      if (!a) continue;
      const pos = displayed(a, t);
      const brg = pos.bearing ?? v.bearing ?? 0;
      let pose: (back: number) => Pose;
      if (a.shape && pos.dist != null) {
        const shape = a.shape;
        const d = pos.dist;
        pose = (back) => shape.poseAt(d - back);
      } else {
        // Hors tracé : rame alignée sur le cap GPS
        const r = (brg * Math.PI) / 180;
        const kLat = 1 / 111320;
        const kLon = kLat / Math.cos((pos.lat * Math.PI) / 180);
        pose = (back) => ({ lon: pos.lon - Math.sin(r) * back * kLon, lat: pos.lat - Math.cos(r) * back * kLat, bearing: brg });
      }
      out.push({
        id: v.vehicle_id,
        mode: v.mode,
        color: v.color,
        glow: DELAY_NEON[v.delay_class],
        selected: v.vehicle_id === p.selectedVehicleId,
        stale: v.stale,
        pose,
      });
    }
    return out;
  }

  function pushVehicles(t: number, force: boolean) {
    const map = mapRef.current;
    if (!map || !ready.current) return;
    const p = propsRef.current;
    // Étiquettes et zones cliquables : ~30 i/s suffisent (les modèles 3D suivent à la fréquence de l'écran)
    if (!force && (!isAnimating(t) || t - lastFrame.current < 1 / 30)) {
      followCamera(t);
      return;
    }
    lastFrame.current = t;
    ensureIcons(map, vehiclesRef.current);
    const features: GeoJSON.Feature[] = [];
    for (const v of vehiclesRef.current) {
      const a = anims.current.get(v.vehicle_id);
      if (!a) continue;
      const pos = displayed(a, t);
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [pos.lon, pos.lat] },
        properties: {
          vehicle_id: v.vehicle_id,
          icon: iconId(v),
          mode: v.mode,
          stale: v.stale,
          selected: v.vehicle_id === p.selectedVehicleId,
        },
      });
    }
    (map.getSource('vehicles') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features });
    map.triggerRepaint();
    followCamera(t);
  }

  function followCamera(t: number) {
    const map = mapRef.current;
    const p = propsRef.current;
    if (!map || !p.followVehicle || !p.selectedVehicleId) {
      lastFollow.current = null;
      return;
    }
    const a = anims.current.get(p.selectedVehicleId);
    if (!a) return;
    const pos = displayed(a, t);
    const last = lastFollow.current;
    if (last && Math.abs(last[0] - pos.lon) < 1e-7 && Math.abs(last[1] - pos.lat) < 1e-7) return;
    if (!last) {
      map.easeTo({ center: [pos.lon, pos.lat], zoom: Math.max(map.getZoom(), 16), duration: reducedMotion ? 0 : 900, padding: padding() });
      lastFollow.current = [pos.lon, pos.lat];
      return;
    }
    if (!map.isMoving()) {
      // Caméra de poursuite : en 3D, la vue pivote doucement dans le sens de la marche
      let bearing = map.getBearing();
      if (map.getPitch() > 10 && pos.bearing != null && !reducedMotion) {
        const delta = ((pos.bearing - bearing + 540) % 360) - 180;
        bearing += delta * 0.04;
      }
      map.jumpTo({ center: [pos.lon, pos.lat], bearing, padding: padding() });
    }
    lastFollow.current = [pos.lon, pos.lat];
  }

  const padding = () => ({ top: 60, bottom: propsRef.current.bottomPadding + 16, left: propsRef.current.leftPadding + 16, right: 16 });

  function toggle3d() {
    const map = mapRef.current;
    if (!map) return;
    const to3d = map.getPitch() < 10;
    setIs3d(to3d);
    map.easeTo({ pitch: to3d ? PITCH_3D : 0, bearing: to3d ? map.getBearing() || -18 : 0, duration: reducedMotion ? 0 : 900 });
  }

  function resetNorth() {
    mapRef.current?.easeTo({ bearing: 0, duration: reducedMotion ? 0 : 600 });
  }

  // ----- réactions aux props
  useEffect(refreshStatic, [linesGeo, props.selectedRoutes]);
  useEffect(refreshStops, [routeStopsGeo, props.selectedRoutes, props.selectedStopId]);
  useEffect(() => pushVehicles(performance.now() / 1000, true), [props.selectedVehicleId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !props.focus) return;
    map.flyTo({ center: [props.focus.lon, props.focus.lat], zoom: props.focus.zoom ?? Math.max(map.getZoom(), 15.5), padding: padding(), speed: 1.6 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focus?.key]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready.current) return;
    const u = props.userPos;
    (map.getSource('user') as GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features: u ? [{ type: 'Feature', geometry: { type: 'Point', coordinates: [u.lon, u.lat] }, properties: { acc: u.accuracy } }] : [],
    });
  }, [props.userPos]);

  // Conteneur enveloppé : la feuille de style MapLibre force `position: relative` sur l'élément de la carte.
  return (
    <div className="absolute inset-0">
      <div ref={container} className="h-full w-full" role="application" aria-label="Carte du réseau en temps réel" />
      <div className="absolute right-3 top-[max(4.5rem,calc(env(safe-area-inset-top)+4rem))] z-10 flex flex-col gap-2 md:top-4">
        <button
          type="button"
          onClick={toggle3d}
          aria-pressed={is3d}
          aria-label={is3d ? 'Passer en vue 2D' : 'Passer en vue 3D'}
          className="glass grid h-11 w-11 place-items-center rounded-2xl text-[13px] font-black tracking-tight text-slate-800 dark:text-cyan-200"
        >
          {is3d ? '2D' : '3D'}
        </button>
        <button
          type="button"
          onClick={resetNorth}
          aria-label="Réorienter vers le nord"
          className="glass grid h-11 w-11 place-items-center rounded-2xl text-slate-800 dark:text-cyan-200"
        >
          <svg viewBox="0 0 24 24" className="h-6 w-6" style={{ transform: `rotate(${-mapBearing}deg)` }} aria-hidden>
            <path d="M12 2.5 16 12h-8z" fill="#f43f5e" />
            <path d="M12 21.5 8 12h8z" fill="currentColor" opacity="0.55" />
          </svg>
        </button>
      </div>
    </div>
  );
}
