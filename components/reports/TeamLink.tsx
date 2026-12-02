'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, Link2, MessageCircle } from 'lucide-react';

/**
 * The link to send to whoever is doing the job: it opens this report, and
 * only this one, for `days` days without an admin login.
 *
 * Built from the page's own origin in the browser, so the same code gives the
 * right address on Replit, on a custom domain and on a laptop.
 */
export function TeamLink({ path, days }: { path: string; days: number }) {
  const [url, setUrl] = useState(path);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setUrl(`${window.location.origin}${path}`);
  }, [path]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard (an http page, an old browser): the field is selectable.
    }
  }

  return (
    <div className="space-y-2 rounded-2xl border border-brand-200 bg-brand-50/60 p-4 dark:border-brand-900 dark:bg-brand-950/20" data-testid="team-link">
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <Link2 className="h-4 w-4 text-brand-600" /> Enlace para el equipo
      </p>
      <p className="text-xs text-slate-600 dark:text-slate-400">
        Abre este informe sin iniciar sesión durante {days} días. Sin precios. Mándalo solo a quien va a hacer el trabajo:
        lleva el nombre del cliente y quién vive en la casa.
      </p>
      <input
        readOnly
        value={url}
        onFocus={(e) => e.currentTarget.select()}
        className="w-full rounded-xl border bg-white px-3 py-2 text-xs dark:border-white/10 dark:bg-white/5"
        aria-label="Enlace para el equipo"
        data-testid="team-link-url"
      />
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={copy}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-brand-600 px-4 text-sm font-medium text-white"
        >
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {copied ? 'Copiado' : 'Copiar enlace'}
        </button>
        <a
          href={`https://wa.me/?text=${encodeURIComponent(`Informe del trabajo: ${url}`)}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-emerald-600 px-4 text-sm font-medium text-white"
        >
          <MessageCircle className="h-4 w-4" /> Enviar por WhatsApp
        </a>
      </div>
    </div>
  );
}
