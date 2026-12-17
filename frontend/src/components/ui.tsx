import type { ReactNode } from 'react';
import type { DelayClass, GpsStatus, RouteRef } from '../lib/api';
import { DELAY_COLORS } from '../lib/format';

export function RouteChip({ route, size = 'md', dim = false }: { route: Pick<RouteRef, 'short_name' | 'color' | 'text_color' | 'mode'>; size?: 'sm' | 'md' | 'lg'; dim?: boolean }) {
  const cls = { sm: 'h-6 min-w-6 text-xs px-1.5', md: 'h-8 min-w-8 text-sm px-2', lg: 'h-11 min-w-11 text-lg px-2.5' }[size];
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center font-bold tabular-nums leading-none ${cls} ${route.mode === 'tram' ? 'rounded-md' : 'rounded-full'} ${dim ? 'opacity-35 grayscale' : ''}`}
      style={{ backgroundColor: route.color, color: route.text_color }}
      aria-label={`${route.mode === 'tram' ? 'Tram' : 'Ligne'} ${route.short_name}`}
    >
      {route.short_name}
    </span>
  );
}

export function DelayBadge({ cls, label, big = false }: { cls: DelayClass; label: string; big?: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full font-semibold tabular-nums text-white ${big ? 'px-3 py-1 text-base' : 'px-2 py-0.5 text-xs'}`}
      style={{ backgroundColor: DELAY_COLORS[cls] }}
    >
      {label}
    </span>
  );
}

const GPS: Record<GpsStatus, { text: string; cls: string; title: string }> = {
  live: { text: 'GPS', cls: 'text-emerald-700 bg-emerald-100 dark:text-emerald-300 dark:bg-emerald-900/50', title: 'Véhicule suivi par GPS en direct' },
  theoretical: { text: 'Théorique', cls: 'text-slate-600 bg-slate-200 dark:text-slate-300 dark:bg-slate-700', title: 'Horaire théorique (pas de suivi GPS)' },
  ghost: { text: 'Sans GPS', cls: 'text-amber-800 bg-amber-100 dark:text-amber-200 dark:bg-amber-900/60', title: 'Données GPS non reçues pour cette course' },
  cancelled: { text: 'Supprimée', cls: 'text-white bg-red-600', title: 'Course supprimée' },
  skipped: { text: 'Non desservi', cls: 'text-white bg-red-600', title: 'Arrêt non desservi par cette course' },
};

export function GpsBadge({ status }: { status: GpsStatus }) {
  const g = GPS[status];
  return (
    <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold ${g.cls}`} title={g.title}>
      {status === 'live' && <span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-60" /><span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" /></span>}
      {status === 'ghost' && <span aria-hidden>⚠</span>}
      {g.text}
    </span>
  );
}

export function Wheelchair({ value }: { value: boolean | null | undefined }) {
  if (value == null) return null;
  return (
    <span
      className={`inline-flex items-center rounded px-1 text-xs font-semibold ${value ? 'bg-sky-100 text-sky-800 dark:bg-sky-900/60 dark:text-sky-200' : 'bg-slate-200 text-slate-500 line-through dark:bg-slate-700 dark:text-slate-400'}`}
      title={value ? 'Accessible PMR' : 'Non accessible PMR'}
      aria-label={value ? 'Accessible PMR' : 'Non accessible PMR'}
    >
      ♿
    </span>
  );
}

export function IconButton({ label, onClick, children, active = false, className = '' }: { label: string; onClick: () => void; children: ReactNode; active?: boolean; className?: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex h-11 min-w-11 items-center justify-center rounded-full text-lg transition active:scale-95 ${active ? 'bg-rose-600 text-white' : 'bg-white text-slate-800 shadow-md ring-1 ring-black/5 dark:bg-slate-800 dark:text-slate-100 dark:ring-white/10'} ${className}`}
    >
      {children}
    </button>
  );
}

export function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="mb-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

export function Pill({ children, onClick, active = false }: { children: ReactNode; onClick: () => void; active?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`h-9 rounded-full px-3.5 text-sm font-medium transition active:scale-95 ${active ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'}`}
    >
      {children}
    </button>
  );
}

export const card = 'rounded-2xl bg-white p-3 ring-1 ring-black/5 dark:bg-slate-800/80 dark:ring-white/10';
