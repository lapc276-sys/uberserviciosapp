'use client';

import type { Lang } from '@/lib/capture/lang';

/**
 * The cancellation policy as the customer signs it: the full text, word for
 * word what the server stores (lib/bookings/policy.ts), in Spanish or English
 * — whichever they read it in is the one recorded — then their typed name and
 * a tick. The name is typed here, not copied from the contact form: typing it
 * is the signature.
 */

const WORDS = {
  es: {
    title: 'Política de cancelación',
    other: 'Read in English',
    name: 'Escribe tu nombre completo para firmar',
    placeholder: 'Nombre y apellido',
    accept: 'Leí y acepto la política de cancelación.',
    copy: 'Te mandamos una copia por correo.',
  },
  en: {
    title: 'Cancellation policy',
    other: 'Leer en español',
    name: 'Type your full name to sign',
    placeholder: 'First and last name',
    accept: 'I have read and accept the cancellation policy.',
    copy: 'We email you a copy.',
  },
} as const;

export function PolicySignature({
  text,
  lang,
  onLang,
  name,
  onName,
  accepted,
  onAccepted,
  placeholder,
}: {
  text: string;
  lang: Lang;
  onLang: (lang: Lang) => void;
  name: string;
  onName: (name: string) => void;
  accepted: boolean;
  onAccepted: (accepted: boolean) => void;
  /** The name from the contact form, as a hint of what to type. */
  placeholder?: string;
}) {
  const w = WORDS[lang];
  return (
    <section className="rounded-2xl border bg-slate-50/60 p-4 dark:bg-white/[0.03]" data-testid="policy-signature" lang={lang}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">{w.title}</h3>
        <button
          type="button"
          onClick={() => onLang(lang === 'es' ? 'en' : 'es')}
          className="text-xs font-medium text-brand-700 underline-offset-2 hover:underline dark:text-brand-300"
        >
          {w.other}
        </button>
      </div>
      <pre
        className="mt-3 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-xl bg-white p-3 font-sans text-xs leading-relaxed text-slate-700 dark:bg-white/5 dark:text-slate-200"
        data-testid="policy-text"
      >
        {text}
      </pre>
      <label className="mt-4 block text-sm font-medium" htmlFor="policy-name">
        {w.name}
      </label>
      <input
        id="policy-name"
        value={name}
        onChange={(e) => onName(e.target.value)}
        placeholder={placeholder || w.placeholder}
        autoComplete="off"
        className="mt-2 w-full rounded-xl border bg-white px-4 py-3 text-sm outline-none focus:border-brand-400 dark:bg-white/5"
      />
      <label className="mt-3 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={accepted}
          onChange={(e) => onAccepted(e.target.checked)}
          className="mt-0.5 h-4 w-4 accent-brand-600"
        />
        <span>{w.accept}</span>
      </label>
      <p className="mt-2 text-xs text-slate-400">{w.copy}</p>
    </section>
  );
}

/** The browser's language, when it is one the policy is written in. */
export function browserLang(): Lang {
  if (typeof navigator === 'undefined') return 'en';
  const first = (navigator.languages?.[0] ?? navigator.language ?? '').toLowerCase();
  return first.startsWith('es') ? 'es' : 'en';
}
