import type { Departure } from '../lib/api';
import { countdown } from '../lib/format';
import { useNow } from '../lib/live';

const BUFFER_S = 30; // marge de sécurité au départ

export interface CountdownResult {
  kind: 'go' | 'wait' | 'late' | 'none';
  leaveIn: number;
  target: Departure | null;
  next: Departure | null;
}

/** Calcule quand partir pour attraper le prochain passage atteignable.
 *  - go   : il faut partir maintenant (≤ 30 s)
 *  - wait : départ dans `leaveIn` secondes
 *  - late : le prochain passage n'est plus atteignable ; `target` = le suivant atteignable */
export function computeCountdown(departures: Departure[], walkS: number, now: number): CountdownResult {
  const usable = departures
    .filter((d) => d.gps !== 'cancelled' && d.gps !== 'skipped' && d.estimated > now)
    .sort((a, b) => a.estimated - b.estimated);
  if (!usable.length) return { kind: 'none', leaveIn: 0, target: null, next: null };
  const leaveAt = (d: Departure) => d.estimated - walkS - BUFFER_S;
  const target = usable.find((d) => leaveAt(d) >= now - 10) ?? null;
  if (target !== usable[0]) {
    return { kind: 'late', leaveIn: target ? leaveAt(target) - now : 0, target, next: usable[0] };
  }
  const leaveIn = leaveAt(target!) - now;
  return { kind: leaveIn <= 30 ? 'go' : 'wait', leaveIn, target, next: null };
}

export default function Countdown({ departures, walkS, compact = false }: { departures: Departure[]; walkS: number; compact?: boolean }) {
  const now = useNow(1000);
  const r = computeCountdown(departures, walkS, now);
  const base = `rounded-2xl ${compact ? 'px-3 py-2' : 'px-4 py-3'} tabular-nums`;
  if (r.kind === 'none') {
    return <div className={`${base} bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300`}>Aucun passage atteignable prochainement</div>;
  }
  const line = r.target ? `${r.target.short_name} → ${r.target.headsign}` : '';
  if (r.kind === 'go') {
    return (
      <div className={`${base} animate-pulse bg-red-600 text-white`} role="status" aria-live="assertive">
        <div className={`${compact ? 'text-xl' : 'text-3xl'} font-extrabold`}>Pars maintenant</div>
        <div className="text-sm opacity-90">{line} · passage dans {countdown(r.target!.estimated - now)}</div>
      </div>
    );
  }
  if (r.kind === 'late') {
    const wait = r.target ? Math.max(0, Math.round((r.target.estimated - now) / 60)) : null;
    return (
      <div className={`${base} bg-amber-500 text-slate-950`} role="status">
        <div className={`${compact ? 'text-lg' : 'text-2xl'} font-extrabold`}>
          {wait != null ? `Trop tard, vise le suivant dans ${wait} min` : 'Trop tard pour le prochain passage'}
        </div>
        {r.target && (
          <div className="text-sm font-medium">
            {r.target.short_name} → {r.target.headsign} · {r.leaveIn <= 30 ? 'pars maintenant' : `départ dans ${countdown(r.leaveIn)}`}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className={`${base} ${r.leaveIn < 180 ? 'bg-amber-400 text-slate-950' : 'bg-emerald-600 text-white'}`} role="status">
      <div className="text-xs font-semibold uppercase tracking-wide opacity-80">Départ dans</div>
      <div className={`${compact ? 'text-2xl' : 'text-4xl'} font-extrabold leading-tight`}>{countdown(r.leaveIn)}</div>
      <div className="truncate text-sm opacity-90">{line}</div>
    </div>
  );
}
