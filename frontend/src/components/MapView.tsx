import { useEffect, useMemo, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import type { ExpressionSpecification, GeoJSONSource, Map as MLMap, StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// Le worker MapLibre est résolu dynamiquement par la bibliothèque : on fournit explicitement son URL bundlée.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { api, type Network, type RouteInfo, type StopLight, type Vehicle } from '../lib/api';
import { DELAY_COLORS } from '../lib/format';
import { Shape, easeOutCubic } from '../lib/geo';

const STYLE_LIGHT = import.meta.env.VITE_MAP_STYLE_LIGHT || 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';
const STYLE_DARK = import.meta.env.VITE_MAP_STYLE_DARK || 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
const LE_MANS: [number, number] = [0.1996, 48.0061];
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
const fallbackStyle: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e5e7eb' } }],
};

// ---------------------------------------------------------------- icônes
const DPR = 2;

function vehicleIcon(label: string, color: string, textColor: string, tram: boolean) {
  const w = tram ? 34 : 26;
  const h = tram ? 24 : 26;
  const c = document.createElement('canvas');
  c.width = w * DPR;
  c.height = h * DPR;
  const ctx = c.getContext('2d')!;
  ctx.scale(DPR, DPR);
  ctx.fillStyle = color;
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  if (tram) ctx.roundRect(1, 1, w - 2, h - 2, 6);
  else ctx.arc(w / 2, h / 2, w / 2 - 1, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = textColor;
  ctx.font = `700 ${label.length > 2 ? 10 : 12}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, w / 2, h / 2 + 0.5);
  return { width: c.width, height: c.height, data: new Uint8Array(ctx.getImageData(0, 0, c.width, c.height).data.buffer) };
}

function pointerIcon() {
  const s = 16 * DPR;
  const c = document.createElement('canvas');
  c.width = s;
  c.height = s;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.moveTo(s / 2, 1);
  ctx.lineTo(s - 2, s - 2);
  ctx.lineTo(s / 2, s * 0.72);
  ctx.lineTo(2, s - 2);
  ctx.closePath();
  ctx.fill();
  return { width: s, height: s, data: new Uint8Array(ctx.getImageData(0, 0, s, s).data.buffer) };
}

const iconId = (v: { route_id: string; mode: string }) => `veh-${v.route_id}-${v.mode}`;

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
      style: fallbackStyle,
      center: LE_MANS,
      zoom: 12.4,
      maxBounds: [
        [-0.2, 47.75],
        [0.6, 48.25],
      ],
      attributionControl: { compact: true, customAttribution: 'Données transport : SETRAM / transport.data.gouv.fr (ODbL)' },
      pitchWithRotate: false,
      dragRotate: false,
      fadeDuration: 150,
    });
    map.touchZoomRotate.disableRotation();
    mapRef.current = map;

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
      const veh = map.queryRenderedFeatures(box, { layers: ['veh-body'] });
      if (veh.length) {
        propsRef.current.onVehicleClick(String(veh[0].properties!.vehicle_id));
        return;
      }
      const st = map.queryRenderedFeatures(box, { layers: ['stops-circle'] });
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
    for (const layer of ['veh-body', 'stops-circle']) {
      map.on('mouseenter', layer, () => (map.getCanvas().style.cursor = 'pointer'));
      map.on('mouseleave', layer, () => (map.getCanvas().style.cursor = ''));
    }

    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      pushVehicles(performance.now() / 1000, false);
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
    let cancelled = false;
    const url = props.dark ? STYLE_DARK : STYLE_LIGHT;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 5000);
    fetch(url, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((style: StyleSpecification) => !cancelled && map.setStyle(style, { diff: false }))
      .catch(() => {
        // Fond indisponible (hors ligne) : fond uni, les tracés et véhicules restent affichés
        if (cancelled) return;
        const bg = props.dark ? '#0b1220' : '#eef2f7';
        map.setStyle({ ...fallbackStyle, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': bg } }] }, { diff: false });
      })
      .finally(() => window.clearTimeout(timer));
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [props.dark]);

  function installLayers(map: MLMap) {
    const hasGlyphs = Boolean(map.getStyle().glyphs);
    map.addSource('lines', { type: 'geojson', data: linesGeoRef.current });
    map.addSource('stops', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('vehicles', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('user', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    if (!map.hasImage('pointer')) map.addImage('pointer', pointerIcon(), { sdf: true, pixelRatio: DPR });

    map.addLayer({
      id: 'lines-casing',
      type: 'line',
      source: 'lines',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': propsRef.current.dark ? '#0b1220' : '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3, 16, 9], 'line-opacity': 0.7 },
    });
    map.addLayer({
      id: 'lines',
      type: 'line',
      source: 'lines',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 11, ['case', ['==', ['get', 'mode'], 'tram'], 3, 1.6], 16, ['case', ['==', ['get', 'mode'], 'tram'], 7, 4.5]],
        'line-opacity': 0.9,
      },
    });
    map.addLayer({
      id: 'stops-circle',
      type: 'circle',
      source: 'stops',
      minzoom: 12,
      filter: ['any', ['get', 'major'], ['>=', ['zoom'], 14]],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, ['case', ['get', 'selected'], 6, 2.5], 17, ['case', ['get', 'selected'], 9, 6]],
        'circle-color': propsRef.current.dark ? '#0b1220' : '#ffffff',
        'circle-stroke-color': ['case', ['get', 'selected'], '#e11d48', propsRef.current.dark ? '#cbd5e1' : '#334155'],
        'circle-stroke-width': ['case', ['get', 'selected'], 3, 1.5],
      },
    });
    if (hasGlyphs) {
      // Masquage des noms secondaires à faible zoom (arrêts tram dès 13, les autres dès 15,5)
      map.addLayer({
        id: 'stops-label',
        type: 'symbol',
        source: 'stops',
        minzoom: 13,
        filter: ['any', ['get', 'selected'], ['all', ['get', 'major'], ['>=', ['zoom'], 13]], ['>=', ['zoom'], 15.5]],
        layout: {
          'text-field': ['get', 'name'],
          'text-size': 11.5,
          'text-offset': [0, 1.1],
          'text-anchor': 'top',
          'text-optional': true,
          'symbol-sort-key': ['case', ['get', 'major'], 0, 1],
        },
        paint: {
          'text-color': propsRef.current.dark ? '#e2e8f0' : '#1e293b',
          'text-halo-color': propsRef.current.dark ? '#0b1220' : '#ffffff',
          'text-halo-width': 1.4,
        },
      });
    }
    map.addLayer({
      id: 'user-accuracy',
      type: 'circle',
      source: 'user',
      paint: {
        'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 10, ['/', ['get', 'acc'], 150], 18, ['/', ['get', 'acc'], 0.6]],
        'circle-color': '#3b82f6',
        'circle-opacity': 0.12,
      },
    });
    map.addLayer({
      id: 'user-dot',
      type: 'circle',
      source: 'user',
      paint: { 'circle-radius': 7, 'circle-color': '#3b82f6', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 },
    });
    map.addLayer({
      id: 'veh-ring',
      type: 'circle',
      source: 'vehicles',
      paint: {
        'circle-radius': ['case', ['get', 'selected'], 21, ['==', ['get', 'mode'], 'tram'], 18, 16],
        'circle-color': ['get', 'ring'],
        'circle-opacity': ['case', ['get', 'stale'], 0.35, 0.95],
        'circle-stroke-color': propsRef.current.dark ? '#ffffff' : '#0f172a',
        'circle-stroke-width': ['case', ['get', 'selected'], 2.5, 0],
      },
    });
    map.addLayer({
      id: 'veh-pointer',
      type: 'symbol',
      source: 'vehicles',
      filter: ['has', 'bearing'],
      layout: {
        'icon-image': 'pointer',
        'icon-rotate': ['get', 'bearing'],
        'icon-rotation-alignment': 'map',
        'icon-offset': [0, -19],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
      paint: { 'icon-color': ['get', 'ring'], 'icon-opacity': ['case', ['get', 'stale'], 0.4, 1] },
    });
    map.addLayer({
      id: 'veh-body',
      type: 'symbol',
      source: 'vehicles',
      layout: {
        'icon-image': ['get', 'icon'],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'symbol-sort-key': ['case', ['get', 'selected'], 1, 0],
        'symbol-z-order': 'source',
      },
      paint: { 'icon-opacity': ['case', ['get', 'stale'], 0.55, 1] },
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
    map.setPaintProperty('lines', 'line-opacity', ['case', inSel, 0.92, 0.13]);
    map.setPaintProperty('lines-casing', 'line-opacity', ['case', inSel, 0.7, 0]);
    map.setLayoutProperty('lines', 'line-sort-key', ['case', inSel, 1, 0]);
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

  function pushVehicles(t: number, force: boolean) {
    const map = mapRef.current;
    if (!map || !ready.current) return;
    const p = propsRef.current;
    let animating = false;
    for (const a of anims.current.values()) {
      if (t < a.t0 + a.dur || (a.speed > 0 && a.shape)) {
        animating = true;
        break;
      }
    }
    // Glissement : chaque image ; extrapolation : ~30 i/s suffisent (0,2 m par image à 20 km/h)
    if (!force && (!animating || t - lastFrame.current < 1 / 30)) {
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
      const props_: Record<string, unknown> = {
        vehicle_id: v.vehicle_id,
        icon: iconId(v),
        mode: v.mode,
        ring: DELAY_COLORS[v.delay_class],
        stale: v.stale,
        selected: v.vehicle_id === p.selectedVehicleId,
      };
      const brg = pos.bearing ?? v.bearing;
      if (brg != null) props_.bearing = brg;
      features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [pos.lon, pos.lat] }, properties: props_ });
    }
    (map.getSource('vehicles') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features });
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
      map.easeTo({ center: [pos.lon, pos.lat], zoom: Math.max(map.getZoom(), 15.5), duration: 600, padding: padding() });
      lastFollow.current = [pos.lon, pos.lat];
      return;
    }
    if (!map.isMoving()) map.jumpTo({ center: [pos.lon, pos.lat], padding: padding() });
    lastFollow.current = [pos.lon, pos.lat];
  }

  const padding = () => ({ top: 60, bottom: propsRef.current.bottomPadding + 16, left: propsRef.current.leftPadding + 16, right: 16 });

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
    </div>
  );
}
