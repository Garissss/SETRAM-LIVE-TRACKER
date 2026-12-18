// Géométrie côté client : interpolation des véhicules le long des tracés.

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dp = rad(lat2 - lat1);
  const dl = rad(lon2 - lon1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const p1 = rad(lat1);
  const p2 = rad(lat2);
  const dl = rad(lon2 - lon1);
  const x = Math.sin(dl) * Math.cos(p2);
  const y = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}

export class Shape {
  readonly cum: Float64Array;
  constructor(readonly coords: [number, number][]) {
    this.cum = new Float64Array(coords.length);
    for (let i = 1; i < coords.length; i++) {
      const [lo0, la0] = coords[i - 1];
      const [lo1, la1] = coords[i];
      this.cum[i] = this.cum[i - 1] + haversine(la0, lo0, la1, lo1);
    }
  }

  get length() {
    return this.cum[this.cum.length - 1] ?? 0;
  }

  /** Point [lon, lat] et cap à la distance curviligne `d` (mètres). */
  pointAt(d: number): { lon: number; lat: number; bearing: number } {
    const n = this.coords.length;
    if (n === 1) return { lon: this.coords[0][0], lat: this.coords[0][1], bearing: 0 };
    const dist = Math.max(0, Math.min(d, this.length));
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.cum[mid] <= dist) lo = mid;
      else hi = mid;
    }
    const seg = this.cum[hi] - this.cum[lo];
    const t = seg > 0 ? (dist - this.cum[lo]) / seg : 0;
    const [lo0, la0] = this.coords[lo];
    const [lo1, la1] = this.coords[hi];
    return { lon: lo0 + t * (lo1 - lo0), lat: la0 + t * (la1 - la0), bearing: bearing(la0, lo0, la1, lo1) };
  }

  /** Comme `pointAt`, avec un cap lissé sur ±`span` mètres (évite les à-coups aux sommets du tracé). */
  poseAt(d: number, span = 6): { lon: number; lat: number; bearing: number } {
    const p = this.pointAt(d);
    if (this.length < span * 2) return p;
    const a = this.pointAt(Math.max(0, d - span));
    const b = this.pointAt(Math.min(this.length, d + span));
    if (a.lon === b.lon && a.lat === b.lat) return p;
    return { lon: p.lon, lat: p.lat, bearing: bearing(a.lat, a.lon, b.lat, b.lon) };
  }
}

export const easeOutCubic = (t: number) => 1 - (1 - Math.max(0, Math.min(1, t))) ** 3;

/** Temps de marche estimé (détour piéton ×1,3 ; 1,25 m/s). */
export const walkSeconds = (meters: number) => (meters * 1.3) / 1.25;
