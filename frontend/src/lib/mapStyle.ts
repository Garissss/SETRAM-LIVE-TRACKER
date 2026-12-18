/**
 * Fond de carte vectoriel « néon » construit sur les tuiles OpenFreeMap (schéma OpenMapTiles, données © OpenStreetMap).
 * Deux ambiances : nuit (cyan / violet sur bleu nuit) et jour (verre dépoli, blancs nacrés).
 * Les bâtiments sont extrudés en 3D (render_height) et un ciel avec brume donne la profondeur en vue inclinée.
 */
import type { ExpressionSpecification, LayerSpecification, StyleSpecification } from 'maplibre-gl';

const TILES = import.meta.env.VITE_MAP_TILES || 'https://tiles.openfreemap.org/planet';
const GLYPHS = import.meta.env.VITE_MAP_GLYPHS || 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';

/** Identifiant du premier calque au-dessus duquel les tracés du réseau sont insérés (sous les bâtiments). */
export const OVERLAY_BEFORE = 'buildings-3d';
/** Calque au-dessous duquel on insère les véhicules 3D et les étiquettes dynamiques. */
export const LABELS_BEFORE = 'road-label';

interface Palette {
  bg: string;
  land: string;
  park: string;
  water: string;
  waterGlow: string;
  roadMinor: string;
  roadMajor: string;
  roadMotor: string;
  roadGlow: string;
  rail: string;
  bldLow: string;
  bldHigh: string;
  bldOpacity: number;
  label: string;
  labelHalo: string;
  placeLabel: string;
  sky: string;
  horizon: string;
  fog: string;
  light: string;
}

const NIGHT: Palette = {
  bg: '#060a17',
  land: '#0a1022',
  park: '#0b1a24',
  water: '#04122a',
  waterGlow: '#0e3a6b',
  roadMinor: '#141d36',
  roadMajor: '#1d2a4d',
  roadMotor: '#2b2f6b',
  roadGlow: '#3b5bdb',
  rail: '#2a3558',
  bldLow: '#0b1124',
  bldHigh: '#1b2750',
  bldOpacity: 0.82,
  label: '#8ea2d8',
  labelHalo: '#060a17',
  placeLabel: '#c7d2fe',
  sky: '#03050f',
  horizon: '#1c2b63',
  fog: '#0a1230',
  light: '#a5b4fc',
};

const DAY: Palette = {
  bg: '#e9edf5',
  land: '#eef1f7',
  park: '#dcefe4',
  water: '#bcd7f5',
  waterGlow: '#8ab8ec',
  roadMinor: '#ffffff',
  roadMajor: '#ffffff',
  roadMotor: '#e0e7ff',
  roadGlow: '#c7d2fe',
  rail: '#c3cad8',
  bldLow: '#f4f6fb',
  bldHigh: '#dfe5f2',
  bldOpacity: 0.92,
  label: '#5b6478',
  labelHalo: '#ffffff',
  placeLabel: '#1e293b',
  sky: '#bcd4ff',
  horizon: '#f5f8ff',
  fog: '#eef2fb',
  light: '#ffffff',
};

const NAME: ExpressionSpecification = ['coalesce', ['get', 'name:fr'], ['get', 'name']];
const ROAD = (classes: string[]): ExpressionSpecification => ['match', ['get', 'class'], classes, true, false];
const W = (stops: [number, number][]): ExpressionSpecification => ['interpolate', ['exponential', 1.5], ['zoom'], ...stops.flat()];

export function buildMapStyle(dark: boolean): StyleSpecification {
  const p = dark ? NIGHT : DAY;
  const layers: LayerSpecification[] = [
    { id: 'bg', type: 'background', paint: { 'background-color': p.bg } },
    {
      id: 'landuse',
      type: 'fill',
      source: 'omt',
      'source-layer': 'landuse',
      filter: ROAD(['residential', 'suburb', 'neighbourhood', 'commercial', 'industrial', 'retail']),
      paint: { 'fill-color': p.land, 'fill-opacity': 0.8 },
    },
    {
      id: 'park',
      type: 'fill',
      source: 'omt',
      'source-layer': 'park',
      paint: { 'fill-color': p.park, 'fill-opacity': 0.9 },
    },
    {
      id: 'landcover',
      type: 'fill',
      source: 'omt',
      'source-layer': 'landcover',
      filter: ROAD(['wood', 'grass', 'farmland']),
      paint: { 'fill-color': p.park, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 8, 0.25, 14, 0.6] },
    },
    {
      id: 'water-glow',
      type: 'line',
      source: 'omt',
      'source-layer': 'water',
      paint: { 'line-color': p.waterGlow, 'line-width': 3, 'line-blur': 3, 'line-opacity': dark ? 0.7 : 0.5 },
    },
    { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': p.water } },
    {
      id: 'waterway',
      type: 'line',
      source: 'omt',
      'source-layer': 'waterway',
      paint: { 'line-color': p.waterGlow, 'line-width': W([[10, 0.5], [16, 3]]), 'line-opacity': 0.8 },
    },
    {
      id: 'road-minor',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 12.5,
      filter: ROAD(['minor', 'service', 'track']),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': p.roadMinor, 'line-width': W([[13, 0.6], [16, 4], [19, 14]]) },
    },
    {
      id: 'road-path',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 15,
      filter: ROAD(['path', 'pedestrian']),
      paint: { 'line-color': p.roadMinor, 'line-width': W([[15, 0.5], [19, 3]]), 'line-dasharray': [2, 1.5] },
    },
    {
      id: 'road-major-glow',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 10,
      filter: ROAD(['primary', 'secondary', 'tertiary', 'trunk', 'motorway']),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': p.roadGlow,
        'line-width': W([[10, 2], [16, 16], [19, 40]]),
        'line-blur': W([[10, 2], [16, 10]]),
        'line-opacity': dark ? 0.16 : 0.35,
      },
    },
    {
      id: 'road-major',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 9,
      filter: ROAD(['primary', 'secondary', 'tertiary', 'trunk']),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': p.roadMajor, 'line-width': W([[9, 0.6], [16, 7], [19, 24]]) },
    },
    {
      id: 'road-motorway',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 6,
      filter: ROAD(['motorway']),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': p.roadMotor, 'line-width': W([[6, 0.6], [16, 9], [19, 28]]) },
    },
    {
      id: 'rail',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 11,
      filter: ['all', ROAD(['rail', 'transit']), ['!=', ['get', 'brunnel'], 'tunnel']],
      paint: { 'line-color': p.rail, 'line-width': W([[11, 0.6], [17, 2.5]]), 'line-dasharray': [3, 2] },
    },
    {
      id: 'buildings-flat',
      type: 'fill',
      source: 'omt',
      'source-layer': 'building',
      minzoom: 13,
      maxzoom: 14.5,
      paint: { 'fill-color': p.bldLow, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 14, 0.9] },
    },
    {
      id: OVERLAY_BEFORE,
      type: 'fill-extrusion',
      source: 'omt',
      'source-layer': 'building',
      minzoom: 14,
      filter: ['!', ['has', 'hide_3d']],
      paint: {
        'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 6], 0, p.bldLow, 12, p.bldLow, 40, p.bldHigh],
        'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 14, 0, 14.8, ['coalesce', ['get', 'render_height'], 6]],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': p.bldOpacity,
        'fill-extrusion-vertical-gradient': true,
      },
    },
    {
      id: LABELS_BEFORE,
      type: 'symbol',
      source: 'omt',
      'source-layer': 'transportation_name',
      minzoom: 14,
      filter: ROAD(['primary', 'secondary', 'tertiary', 'minor', 'trunk']),
      layout: {
        'symbol-placement': 'line',
        'text-field': NAME,
        'text-font': ['Noto Sans Regular'],
        'text-size': W([[14, 10], [18, 13]]),
        'text-letter-spacing': 0.04,
      },
      paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.4 },
    },
    {
      id: 'place-suburb',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'place',
      minzoom: 11,
      maxzoom: 16,
      filter: ROAD(['suburb', 'neighbourhood', 'quarter']),
      layout: {
        'text-field': ['upcase', NAME],
        'text-font': ['Noto Sans Bold'],
        'text-size': 10.5,
        'text-letter-spacing': 0.18,
        'text-max-width': 8,
      },
      paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.2, 'text-opacity': 0.8 },
    },
    {
      id: 'place-town',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'place',
      maxzoom: 15,
      filter: ROAD(['city', 'town', 'village']),
      layout: {
        'text-field': NAME,
        'text-font': ['Noto Sans Bold'],
        'text-size': ['match', ['get', 'class'], 'city', 16, 'town', 13, 11.5],
        'text-letter-spacing': 0.06,
      },
      paint: { 'text-color': p.placeLabel, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.6 },
    },
  ];

  return {
    version: 8,
    name: dark ? 'SETRAM Néon Nuit' : 'SETRAM Néon Jour',
    glyphs: GLYPHS,
    sources: {
      omt: {
        type: 'vector',
        url: TILES,
        attribution:
          '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
      },
    },
    light: { anchor: 'viewport', color: p.light, intensity: dark ? 0.45 : 0.3, position: [1.4, 200, 35] },
    sky: {
      'sky-color': p.sky,
      'horizon-color': p.horizon,
      'fog-color': p.fog,
      'sky-horizon-blend': 0.6,
      'horizon-fog-blend': 0.7,
      'fog-ground-blend': 0.85,
      'atmosphere-blend': 0,
    },
    layers,
  };
}

/** Style minimal sans aucune ressource réseau (hors ligne ou tuiles indisponibles). */
export function offlineStyle(dark: boolean): StyleSpecification {
  const s = buildMapStyle(dark);
  return { version: 8, sky: s.sky, light: s.light, sources: {}, layers: [s.layers[0]] };
}
