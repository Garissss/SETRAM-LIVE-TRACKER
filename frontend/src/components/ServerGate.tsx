import { useState } from 'react';
import { getServer, normalizeServer, probeServer, setServer } from '../lib/api';

/** Écran de l'appli Android : adresse du PC qui fait tourner le backend (ex. https://mon-pc.tail1234.ts.net). */
export function ServerGate({ onDone, onCancel }: { onDone: () => void; onCancel?: () => void }) {
  const [value, setValue] = useState(getServer());
  const [state, setState] = useState<'idle' | 'testing' | 'error'>('idle');
  return (
    <div className="flex min-h-dvh items-center justify-center bg-slate-100 p-6 dark:bg-[#060a17] dark:text-slate-100">
      <form
        className="w-full max-w-sm space-y-3 rounded-3xl bg-white p-6 shadow dark:bg-slate-900"
        onSubmit={async (e) => {
          e.preventDefault();
          const v = normalizeServer(value);
          setState('testing');
          if (await probeServer(v)) {
            setServer(v);
            onDone();
          } else setState('error');
        }}
      >
        <h1 className="text-xl font-bold">Adresse du serveur</h1>
        <p className="text-sm text-slate-500">
          L’appli récupère les bus en direct auprès de votre serveur SETRAM Live (le PC qui fait tourner le backend). Saisissez son adresse.
        </p>
        <input
          type="url"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="https://mon-pc.tail1234.ts.net"
          className="h-12 w-full rounded-xl bg-slate-100 px-3 dark:bg-slate-800"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setState('idle');
          }}
          aria-label="Adresse du serveur"
          required
        />
        {state === 'error' && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            Pas de réponse du serveur à cette adresse. Vérifiez que le PC est allumé et que l’adresse est exacte.
          </p>
        )}
        <button type="submit" disabled={state === 'testing'} className="h-12 w-full rounded-xl bg-slate-900 font-semibold text-white disabled:opacity-60 dark:bg-white dark:text-slate-900">
          {state === 'testing' ? 'Connexion…' : 'Se connecter'}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} className="h-10 w-full text-sm text-slate-500">
            Annuler
          </button>
        )}
      </form>
    </div>
  );
}
