import { describe, expect, it } from 'vitest';
import { computeCountdown } from '../../components/Countdown';
import type { Departure } from '../api';
import { countdown, waitLabel } from '../format';
import { Shape, haversine } from '../geo';
import { activeCommute, type CommuteProfile } from '../storage';

const dep = (estimated: number, extra: Partial<Departure> = {}): Departure =>
  ({ trip_id: String(estimated), route_id: 'T1', short_name: 'T1', color: '#f00', text_color: '#fff', mode: 'tram', direction_id: 0, headsign: 'Est', stop_id: 'S', scheduled: estimated, realtime: null, estimated, delay_s: 0, delay_class: 'a_l_heure', delay_label: '', wait_s: 0, approaching: false, gps: 'live', source: 'realtime', vehicle_id: 'v', wheelchair: true, ...extra }) as Departure;

describe('compte à rebours de départ', () => {
  const now = 1000;
  it('indique quand partir', () => {
    const r = computeCountdown([dep(now + 600)], 300, now);
    expect(r.kind).toBe('wait');
    expect(r.leaveIn).toBe(270); // 600 - 300 marche - 30 marge
  });
  it('dit de partir maintenant', () => {
    expect(computeCountdown([dep(now + 340)], 300, now).kind).toBe('go');
  });
  it('propose le suivant quand c’est trop tard', () => {
    const r = computeCountdown([dep(now + 120), dep(now + 900)], 300, now);
    expect(r.kind).toBe('late');
    expect(r.target?.estimated).toBe(now + 900);
  });
  it('ignore les courses supprimées', () => {
    const r = computeCountdown([dep(now + 600, { gps: 'cancelled' }), dep(now + 1200)], 300, now);
    expect(r.target?.estimated).toBe(now + 1200);
  });
  it('gère l’absence de passage', () => {
    expect(computeCountdown([], 300, now).kind).toBe('none');
  });
});

describe('formatage', () => {
  it('chiffres fixes', () => {
    expect(countdown(195)).toBe('03:15');
    expect(countdown(3725)).toBe('1:02:05');
    expect(waitLabel(30)).toBe("À l'approche");
    expect(waitLabel(250)).toBe('4 min');
  });
});

describe('géométrie', () => {
  it('interpole le long d’un tracé', () => {
    const s = new Shape([
      [0.17, 48.0],
      [0.18, 48.0],
    ]);
    expect(s.length).toBeCloseTo(haversine(48, 0.17, 48, 0.18), 3);
    const p = s.pointAt(s.length / 2);
    expect(p.lon).toBeCloseTo(0.175, 6);
    expect(p.bearing).toBeCloseTo(90, 0);
    expect(s.pointAt(1e9).lon).toBeCloseTo(0.18, 6);
  });
});

describe('trajets domicile-travail', () => {
  const p: CommuteProfile = { id: 'a', name: 'Travail', stop_id: 'S', stop_name: 'S', route_ids: [], headsign: null, days: [1, 2, 3, 4, 5], start: '07:00', end: '09:30', walk_min: 5 };
  it('active le profil en semaine le matin', () => {
    expect(activeCommute([p], new Date(2026, 11, 14, 8, 0))?.id).toBe('a'); // lundi
    expect(activeCommute([p], new Date(2026, 11, 14, 10, 0))).toBeNull();
    expect(activeCommute([p], new Date(2026, 11, 13, 8, 0))).toBeNull(); // dimanche
  });
});
