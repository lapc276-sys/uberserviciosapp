'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Copy, MessageCircle } from 'lucide-react';
import type { AcceptedStatus } from '@/lib/outcomes/quote';

/**
 * The owner's buttons on one quote: did they take it, did they like it, and
 * the link that asks the customer themselves. Every tap is a new row
 * (lib/outcomes/events.ts) — changing your mind keeps the history.
 *
 * "¿Le gustó?" and the link only once the quote was taken: asking somebody
 * whether they liked a cleaning that never happened is how a customer finds
 * out the form is automatic.
 */
export function OutcomeActions({
  id,
  canMark,
  accepted,
  feedbackPath,
}: {
  id: string;
  /** Whether this user may mark answers: the route refuses anyone else. */
  canMark: boolean;
  accepted: AcceptedStatus;
  feedbackPath: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [url, setUrl] = useState(feedbackPath ?? '');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (feedbackPath) setUrl(`${window.location.origin}${feedbackPath}`);
  }, [feedbackPath]);

  async function mark(kind: 'accepted' | 'declined' | 'satisfied' | 'unsatisfied') {
    setBusy(kind);
    setError('');
    try {
      const res = await fetch(`/api/admin/quotes/${encodeURIComponent(id)}/outcome`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      });
      if (!res.ok) setError('No se pudo guardar.');
      else router.refresh();
    } catch {
      setError('Sin conexión: no se guardó.');
    } finally {
      setBusy(null);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard here: the WhatsApp button still works.
    }
  }

  const small = (label: string, kind: Parameters<typeof mark>[0], testid: string) => (
    <button
      type="button"
      disabled={busy !== null}
      onClick={() => mark(kind)}
      data-testid={testid}
      className="min-h-[36px] rounded-lg border px-3 text-sm font-medium disabled:opacity-50 dark:border-white/15"
    >
      {label}
    </button>
  );

  const taken = accepted === 'yes';

  return (
    <div className="space-y-2">
      {canMark && (
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">¿Aceptó?</span>
          {small('Sí', 'accepted', `mark-accepted-${id}`)}
          {small('No', 'declined', `mark-declined-${id}`)}
        </div>
        {taken && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-500">¿Le gustó?</span>
            {small('Sí', 'satisfied', `mark-satisfied-${id}`)}
            {small('No', 'unsatisfied', `mark-unsatisfied-${id}`)}
          </div>
        )}
      </div>
      )}
      {canMark && !taken && accepted !== 'no' && (
        <p className="text-xs text-slate-500">Cuando la marques aceptada, aquí sale el enlace para preguntarle al cliente si le gustó.</p>
      )}
      {taken && feedbackPath && (
        <div className="flex flex-wrap items-center gap-2">
          <a
            // In both languages: the page it opens speaks the customer's, but
            // this list does not know which one that is.
            href={`https://wa.me/?text=${encodeURIComponent(
              `¿Qué tal quedó la limpieza? Cuéntanos aquí, es un toque. / How did the cleaning go? It takes one tap: ${url}`,
            )}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-sm font-medium text-white"
          >
            <MessageCircle className="h-4 w-4" /> Preguntarle al cliente
          </a>
          <button
            type="button"
            onClick={copy}
            data-testid={`feedback-link-${id}`}
            data-url={url}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border px-3 text-sm dark:border-white/15"
          >
            {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copied ? 'Copiado' : 'Copiar su enlace'}
          </button>
        </div>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}
