/**
 * Calque MapLibre personnalisé : trams et bus en 3D (three.js), modèles procéduraux.
 *
 * Toutes les pièces d'un même type sont dessinées en une seule fois (InstancedMesh) : ~12 appels de dessin
 * pour tout le réseau, quel que soit le nombre de véhicules. Les couleurs varient par instance :
 * carrosserie à la couleur de la ligne, bandeau lumineux et halo au sol à la couleur du retard.
 *
 * Repère local : x = est, y = nord, z = haut, en mètres, relatif à une origine fixe (centre du Mans).
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MLMap } from 'maplibre-gl';

export interface Pose {
  lon: number;
  lat: number;
  bearing: number; // degrés, sens horaire depuis le nord
}

export interface Vehicle3D {
  id: string;
  mode: 'tram' | 'bus' | string;
  color: string; // couleur de ligne
  glow: string; // couleur du retard
  selected: boolean;
  stale: boolean;
  /** Position à `back` mètres derrière le centre du véhicule, le long de son tracé. */
  pose: (back: number) => Pose;
}

const MAX = 600;
const TRAM_SEGMENTS = 4;
const TRAM_SEG_LEN = 7.6;
const TRAM_PITCH = 8.0;
const BUS_LEN = 12;

// ------------------------------------------------------------------ géométries procédurales
type Part = { geo: THREE.BufferGeometry; color: number };

function painted(geo: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const c = new THREE.Color(color);
  const n = g.getAttribute('position').count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) arr.set([c.r, c.g, c.b], i * 3);
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  g.deleteAttribute('uv');
  return g;
}

function merge(parts: Part[]): THREE.BufferGeometry {
  return mergeGeometries(parts.map((p) => painted(p.geo, p.color)), false)!;
}

const box = (w: number, l: number, h: number, x: number, y: number, z: number, r = 0) => {
  const g = r > 0 ? new RoundedBoxGeometry(w, l, h, 2, r) : new THREE.BoxGeometry(w, l, h);
  g.translate(x, y, z);
  return g;
};

const wheel = (x: number, y: number) => {
  const g = new THREE.CylinderGeometry(0.5, 0.5, 0.32, 14);
  g.rotateZ(Math.PI / 2);
  g.translate(x, y, 0.5);
  return g;
};

const GLASS = 0x0a1020;
const TRIM = 0x2a3040;
const ROOF = 0xdfe6ef;
const PEARL = 0xf1f4f9;

function busGeometries() {
  const half = BUS_LEN / 2;
  return {
    // Carrosserie (teinte de ligne appliquée par instance : couleur de sommet blanche)
    body: merge([{ geo: box(2.5, BUS_LEN, 2.4, 0, 0, 1.6, 0.42), color: 0xffffff }]),
    glass: merge([{ geo: box(2.56, BUS_LEN + 0.06, 1.05, 0, 0, 2.15, 0.3), color: GLASS }]), // vitrage continu + pare-brise
    trim: merge([
      { geo: box(2.2, 9, 0.3, 0, -0.4, 2.95, 0.12), color: ROOF }, // climatisation en toiture
      { geo: box(2.42, BUS_LEN - 0.6, 0.32, 0, 0, 0.42), color: TRIM }, // bas de caisse
      ...[-1.18, 1.18].flatMap((x) => [wheel(x, half - 2.6), wheel(x, -half + 3.1)]).map((geo) => ({ geo, color: 0x0d0f14 })),
      { geo: box(1.6, 0.06, 0.32, 0, half + 0.02, 2.55), color: 0x111827 }, // girouette
    ]),
    lights: merge([
      { geo: box(0.55, 0.08, 0.16, -0.85, half + 0.04, 0.85), color: 0xffffff },
      { geo: box(0.55, 0.08, 0.16, 0.85, half + 0.04, 0.85), color: 0xffffff },
      { geo: box(1.3, 0.05, 0.2, 0, half + 0.05, 2.55), color: 0xffd37a }, // girouette lumineuse
      { geo: box(0.4, 0.08, 0.5, -1.0, -half - 0.04, 1.1), color: 0xff2a3a },
      { geo: box(0.4, 0.08, 0.5, 1.0, -half - 0.04, 1.1), color: 0xff2a3a },
    ]),
    neon: merge([{ geo: box(0.28, 8.4, 0.08, 0, -0.4, 3.14), color: 0xffffff }]),
  };
}

function tramGeometries() {
  const half = TRAM_SEG_LEN / 2;
  return {
    // Module de rame : caisse nacrée, bandeau bas à la couleur de la ligne (géométrie « stripe »)
    body: merge([{ geo: box(2.4, TRAM_SEG_LEN, 2.7, 0, 0, 1.75, 0.38), color: PEARL }]),
    stripe: merge([{ geo: box(2.46, TRAM_SEG_LEN - 0.1, 0.45, 0, 0, 0.85), color: 0xffffff }]),
    glass: merge([{ geo: box(2.46, TRAM_SEG_LEN - 0.4, 1.25, 0, 0, 2.15, 0.25), color: GLASS }]),
    trim: merge([
      { geo: box(1.7, TRAM_SEG_LEN - 1.2, 0.34, 0, 0, 3.25, 0.12), color: ROOF },
      { geo: box(2.05, 0.5, 2.5, 0, -half - 0.2, 1.75), color: 0x161b26 }, // soufflet d'intercirculation
      { geo: box(2.3, TRAM_SEG_LEN - 0.8, 0.3, 0, 0, 0.32), color: TRIM },
    ]),
    neon: merge([{ geo: box(0.26, TRAM_SEG_LEN - 1.6, 0.08, 0, 0, 3.47), color: 0xffffff }]),
    // Cabine de conduite (posée aux deux extrémités de la rame) : nez vitré + phares
    cab: merge([{ geo: box(2.32, 0.6, 1.0, 0, 0.25, 0.75, 0.3), color: PEARL }]),
    cabGlass: merge([{ geo: box(2.3, 0.7, 1.7, 0, 0.3, 1.95, 0.3), color: GLASS }]),
    cabLights: merge([
      { geo: box(0.5, 0.08, 0.16, -0.8, 0.62, 0.95), color: 0xffffff },
      { geo: box(0.5, 0.08, 0.16, 0.8, 0.62, 0.95), color: 0xffffff },
      { geo: box(1.4, 0.06, 0.2, 0, 0.65, 2.7), color: 0xffd37a },
    ]),
    // Pantographe (module central)
    panto: merge([
      { geo: box(1.2, 1.2, 0.12, 0, 0, 3.5), color: 0x1f2430 },
      { geo: (() => { const g = box(0.08, 1.8, 0.08, 0, 0, 0); g.rotateX(0.75); g.translate(0, -0.3, 4.0); return g; })(), color: 0x3a4152 },
      { geo: (() => { const g = box(0.08, 1.6, 0.08, 0, 0, 0); g.rotateX(-0.95); g.translate(0, 0.25, 4.45); return g; })(), color: 0x3a4152 },
      { geo: box(1.5, 0.12, 0.06, 0, 0.75, 4.85), color: 0x9aa3b5 },
    ]),
  };
}

function glowTexture(): THREE.Texture {
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.25, 'rgba(255,255,255,0.55)');
  g.addColorStop(0.6, 'rgba(255,255,255,0.12)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function ringGeometry() {
  const g = new THREE.RingGeometry(0.86, 1, 64);
  return g;
}

// ------------------------------------------------------------------ calque
export class Vehicles3DLayer implements CustomLayerInterface {
  id = 'vehicles-3d';
  type = 'custom' as const;
  renderingMode = '3d' as const;

  private map: MLMap | null = null;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private meshes: Record<string, THREE.InstancedMesh> = {};
  private ring: THREE.Mesh | null = null;
  private hemi = new THREE.HemisphereLight(0xbcd0ff, 0x1a1f2e, 1.6);
  private sun = new THREE.DirectionalLight(0xffffff, 1.6);
  private origin = MercatorCoordinate.fromLngLat([0.1996, 48.0061], 0);
  private metersToMerc = this.origin.meterInMercatorCoordinateUnits();
  private dark = true;
  private readonly tmpM = new THREE.Matrix4();
  private readonly tmpQ = new THREE.Quaternion();
  private readonly tmpP = new THREE.Vector3();
  private readonly tmpS = new THREE.Vector3();
  private readonly tmpC = new THREE.Color();
  private readonly zAxis = new THREE.Vector3(0, 0, 1);
  private readonly colorCache = new Map<string, THREE.Color>();

  constructor(private source: (t: number) => Vehicle3D[]) {}

  setDark(dark: boolean) {
    this.dark = dark;
    this.hemi.intensity = dark ? 1.9 : 2.1;
    this.hemi.color.set(dark ? 0x9fb4ff : 0xffffff);
    this.hemi.groundColor.set(dark ? 0x141826 : 0x8a93a6);
    this.sun.intensity = dark ? 1.6 : 2.4;
    const glow = this.meshes.glow?.material as THREE.MeshBasicMaterial | undefined;
    if (glow) {
      glow.blending = dark ? THREE.AdditiveBlending : THREE.NormalBlending;
      glow.opacity = dark ? 1 : 0.6;
      glow.needsUpdate = true;
    }
    for (const name of ['busGlass', 'tramGlass', 'tramCabGlass']) {
      const m = this.meshes[name]?.material as THREE.MeshStandardMaterial | undefined;
      if (m) m.emissiveIntensity = dark ? 0.42 : 0.06; // habitacle éclairé la nuit
    }
    this.map?.triggerRepaint();
  }

  onAdd(map: MLMap, gl: WebGL2RenderingContext | WebGLRenderingContext) {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl as WebGL2RenderingContext, antialias: true });
    this.renderer.autoClear = false;

    this.sun.position.set(-0.6, -1, 2.2);
    this.scene.add(this.hemi, this.sun);

    const std = (opts: THREE.MeshStandardMaterialParameters = {}) =>
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.38, metalness: 0.25, ...opts });
    const glassy = () =>
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.15, metalness: 0.6, emissive: new THREE.Color(0x67e8f9), emissiveIntensity: 0.5 });
    const lit = () => new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });

    const bus = busGeometries();
    const tram = tramGeometries();
    const add = (name: string, geo: THREE.BufferGeometry, mat: THREE.Material) => {
      const m = new THREE.InstancedMesh(geo, mat, MAX);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3).fill(1), 3);
      m.instanceColor.setUsage(THREE.DynamicDrawUsage);
      m.frustumCulled = false;
      m.count = 0;
      this.meshes[name] = m;
      this.scene.add(m);
    };

    // Halo au sol en premier (transparent, sans écriture de profondeur)
    const glowGeo = new THREE.PlaneGeometry(1, 1);
    add(
      'glow',
      glowGeo,
      new THREE.MeshBasicMaterial({ map: glowTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, opacity: 0.9 }),
    );
    this.meshes.glow.renderOrder = -1;

    add('busBody', bus.body, std({ metalness: 0.35, roughness: 0.3 }));
    add('busGlass', bus.glass, glassy());
    add('busTrim', bus.trim, std({ metalness: 0.3, roughness: 0.6 }));
    add('busLights', bus.lights, lit());
    add('busNeon', bus.neon, lit());
    add('tramBody', tram.body, std({ metalness: 0.2, roughness: 0.28 }));
    add('tramStripe', tram.stripe, std({ metalness: 0.4, roughness: 0.3 }));
    add('tramGlass', tram.glass, glassy());
    add('tramTrim', tram.trim, std({ metalness: 0.3, roughness: 0.6 }));
    add('tramNeon', tram.neon, lit());
    add('tramCab', tram.cab, std({ metalness: 0.2, roughness: 0.28 }));
    add('tramCabGlass', tram.cabGlass, glassy());
    add('tramCabLights', tram.cabLights, lit());
    add('tramPanto', tram.panto, std({ metalness: 0.6, roughness: 0.4 }));

    this.ring = new THREE.Mesh(
      ringGeometry(),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }),
    );
    this.ring.visible = false;
    this.ring.renderOrder = 1;
    this.scene.add(this.ring);
    this.setDark(this.dark);
  }

  onRemove() {
    for (const m of Object.values(this.meshes)) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.meshes = {};
    this.renderer = null;
    this.map = null;
  }

  private color(css: string): THREE.Color {
    let c = this.colorCache.get(css);
    if (!c) {
      c = new THREE.Color(css);
      this.colorCache.set(css, c);
    }
    return c;
  }

  private local(p: Pose) {
    const m = MercatorCoordinate.fromLngLat([p.lon, p.lat], 0);
    return { x: (m.x - this.origin.x) / this.metersToMerc, y: -(m.y - this.origin.y) / this.metersToMerc };
  }

  private put(name: string, x: number, y: number, z: number, bearing: number, s: number, color?: THREE.Color, sx?: number, sy?: number) {
    const mesh = this.meshes[name];
    const i = mesh.count++;
    if (i >= MAX) {
      mesh.count = MAX;
      return;
    }
    this.tmpP.set(x, y, z);
    this.tmpQ.setFromAxisAngle(this.zAxis, (-bearing * Math.PI) / 180);
    if (sx != null) this.tmpS.set(sx, sy ?? sx, 1);
    else this.tmpS.set(s, s, s);
    this.tmpM.compose(this.tmpP, this.tmpQ, this.tmpS);
    mesh.setMatrixAt(i, this.tmpM);
    mesh.setColorAt(i, color ?? this.tmpC.setRGB(1, 1, 1));
  }

  render(_gl: WebGL2RenderingContext | WebGLRenderingContext, args: CustomRenderMethodInput) {
    const map = this.map;
    const renderer = this.renderer;
    if (!map || !renderer) return;
    const t = performance.now() / 1000;
    const zoom = map.getZoom();
    // Agrandissement progressif aux faibles zooms pour garder les véhicules lisibles
    const s = Math.min(10, Math.max(1.25, Math.pow(2, 17.6 - zoom)));

    for (const m of Object.values(this.meshes)) m.count = 0;
    const white = this.tmpC.setRGB(1, 1, 1).clone();
    let selected: { x: number; y: number; len: number } | null = null;

    for (const v of this.source(t)) {
      const glow = this.color(v.stale ? '#64748b' : v.glow);
      const route = this.color(v.color);
      const c = v.pose(0);
      const lc = this.local(c);
      if (v.mode === 'tram') {
        const n = TRAM_SEGMENTS;
        for (let k = 0; k < n; k++) {
          const back = (k - (n - 1) / 2) * TRAM_PITCH * s;
          const p = k === 0 && back === 0 ? c : v.pose(back);
          const l = this.local(p);
          this.put('tramBody', l.x, l.y, 0, p.bearing, s, white);
          this.put('tramStripe', l.x, l.y, 0, p.bearing, s, route);
          this.put('tramTrim', l.x, l.y, 0, p.bearing, s, white);
          this.put('tramGlass', l.x, l.y, 0, p.bearing, s, white);
          this.put('tramNeon', l.x, l.y, 0, p.bearing, s, glow);
          if (k === 1) this.put('tramPanto', l.x, l.y, 0, p.bearing, s, white);
          if (k === 0 || k === n - 1) {
            // Cabine avant au bout de la première caisse, cabine arrière retournée sur la dernière
            const sign = k === 0 ? 1 : -1;
            const brg = k === 0 ? p.bearing : p.bearing + 180;
            const rad = (p.bearing * Math.PI) / 180;
            const off = (TRAM_SEG_LEN / 2) * s * sign;
            const cx = l.x + Math.sin(rad) * off;
            const cy = l.y + Math.cos(rad) * off;
            this.put('tramCab', cx, cy, 0, brg, s, white);
            this.put('tramCabGlass', cx, cy, 0, brg, s, white);
            this.put('tramCabLights', cx, cy, 0, brg, s, white);
          }
        }
        this.put('glow', lc.x, lc.y, 0.05, c.bearing, s, glow, 14 * s, TRAM_PITCH * n * 1.25 * s);
        if (v.selected) selected = { x: lc.x, y: lc.y, len: TRAM_PITCH * n * s };
      } else {
        this.put('busBody', lc.x, lc.y, 0, c.bearing, s, route);
        this.put('busTrim', lc.x, lc.y, 0, c.bearing, s, white);
        this.put('busGlass', lc.x, lc.y, 0, c.bearing, s, white);
        this.put('busLights', lc.x, lc.y, 0, c.bearing, s, white);
        this.put('busNeon', lc.x, lc.y, 0, c.bearing, s, glow);
        this.put('glow', lc.x, lc.y, 0.05, c.bearing, s, glow, 12 * s, BUS_LEN * 1.7 * s);
        if (v.selected) selected = { x: lc.x, y: lc.y, len: BUS_LEN * 1.3 * s };
      }
    }
    for (const m of Object.values(this.meshes)) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }

    if (this.ring) {
      this.ring.visible = Boolean(selected);
      if (selected) {
        const pulse = (t % 1.6) / 1.6;
        const r = selected.len * (0.6 + pulse * 0.5);
        this.ring.position.set(selected.x, selected.y, 0.15);
        this.ring.scale.set(r, r, 1);
        (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.95 * (1 - pulse);
        (this.ring.material as THREE.MeshBasicMaterial).color.set(this.dark ? 0x67e8f9 : 0x0ea5e9);
      }
    }

    // Matrice caméra = projection MapLibre × (translation vers l'origine) × (mètres → unités Mercator, y vers le nord)
    const k = this.metersToMerc;
    const proj = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix as unknown as number[]);
    const world = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, 0).scale(new THREE.Vector3(k, -k, k));
    this.camera.projectionMatrix = proj.multiply(world);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();

    renderer.resetState();
    renderer.render(this.scene, this.camera);
    if (selected) map.triggerRepaint(); // pulsation de l'anneau de sélection
  }
}
