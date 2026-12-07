'use client';

import { useState } from 'react';
import { Check, Loader2, ThumbsDown, ThumbsUp } from 'lucide-react';

/**
 * "¿Te gustó cómo quedó?" — the customer's answer for the quote → outcome
 * dashboard. One tap, an optional line, and done: a form with a third
 * question gets abandoned on the second.
 */

const COPY = {
  es: {
    yes: 'Sí, me gustó',
    no: 'No del todo',
    note: '¿Algo que debamos saber? (si quieres)',
    send: 'Enviar',
    thanks: '¡Gracias! Se lo pasamos al equipo.',
    failed: 'No se pudo enviar. Prueba otra vez.',
  },
  en: {
    yes: 'Yes, I’m happy',
    no: 'Not really',
    note: 'Anything we should know? (optional)',
    send: 'Send',
    thanks: 'Thank you! We’ll pass it on to the team.',
    failed: 'That didn’t go through. Please try again.',
  },
} as const;

export function FeedbackForm({ id, token, lang }: { id: string; token: string; lang: 'es' | 'en' }) {
  const t = COPY[lang];
  const [answer, setAnswer] = useState<'satisfied' | 'unsatisfied' | null>(null);
  const [note, setNote] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'done' | 'failed'>('idle');

  async function send() {
    if (!answer) return;
    setState('sending');
    try {
      const res = await fetch('/api/quote-events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ analysisId: id, kind: answer, t: token, ...(note.trim() ? { note: note.trim() } : {}) }),
      });
      setState(res.ok ? 'done' : 'failed');
    } catch {
      setState('failed');
    }
  }

  if (state === 'done') {
    return (
      <p
        className="flex items-center gap-2 rounded-2xl bg-emerald-50 p-4 text-base font-medium text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200"
        data-testid="feedback-done"
      >
        <Check className="h-5 w-5" /> {t.thanks}
      </p>
    );
  }

  const choice = (value: 'satisfied' | 'unsatisfied', label: string, icon: React.ReactNode) => (
    <button
      type="button"
      aria-pressed={answer === value}
      onClick={() => setAnswer(value)}
      className={`flex min-h-[64px] w-full items-center justify-center gap-2 rounded-2xl border-2 text-base font-semibold ${
        answer === value ? 'border-brand-600 bg-brand-50 text-brand-800 dark:bg-brand-950/40 dark:text-brand-200' : 'dark:border-white/15'
      }`}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        {choice('satisfied', t.yes, <ThumbsUp className="h-5 w-5" />)}
        {choice('unsatisfied', t.no, <ThumbsDown className="h-5 w-5" />)}
      </div>
      {answer && (
        <>
          <label className="block">
            <span className="text-sm text-slate-600 dark:text-slate-400">{t.note}</span>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={3}
              maxLength={500}
              className="mt-1.5 w-full rounded-xl border bg-white px-3 py-2 text-base outline-none dark:border-white/10 dark:bg-white/5"
            />
          </label>
          <button
            type="button"
            disabled={state === 'sending'}
            onClick={send}
            className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-brand-600 text-base font-semibold text-white disabled:opacity-60"
          >
            {state === 'sending' && <Loader2 className="h-5 w-5 animate-spin" />}
            {t.send}
          </button>
        </>
      )}
      {state === 'failed' && <p className="text-sm text-red-600">{t.failed}</p>}
    </div>
  );
}
