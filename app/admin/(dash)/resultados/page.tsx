import Link from 'next/link';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, can, verifySessionToken } from '@/lib/auth';
import { getQuoteRows } from '@/lib/data';
import { listSessions } from '@/lib/activity/store';
import { listQuoteEvents } from '@/lib/outcomes/events';
import { buildOutcome, summarize, FEW_SAMPLES, type QuoteOutcome } from '@/lib/outcomes/quote';
import { feedbackPath, feedbackToken, linksEnabled } from '@/lib/reports/link';
import { getService } from '@/lib/config/services';
import { OutcomeActions } from '@/components/admin/OutcomeActions';

/**
 * Cotización → resultado: every price the camera gave, and what happened
 * next. Did the customer take it, did the job take as long as quoted, were
 * they happy. The rules are in lib/outcomes/quote.ts; this only shows them.
 */

export const dynamic = 'force-dynamic';

/** Klaudy cleans in Brooklyn; a per-company setting once a tenant needs it. */
const TIME_ZONE = 'America/New_York';
const SHOWN = 50;

function pct(value: number | null): string {
  return value === null ? '—' : `${Math.round(value * 100)}%`;
}

function signedPct(ratio: number): string {
  const p = Math.round((ratio - 1) * 100);
  return `${p > 0 ? '+' : p < 0 ? '−' : '±'}${Math.abs(p)}%`;
}

function hours(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
}

function Few({ n }: { n: number }) {
  if (n >= FEW_SAMPLES) return null;
  return (
    <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
      {n === 0 ? 'Todavía sin datos.' : `Solo ${n}: todavía no saques conclusiones.`}
    </p>
  );
}

const ACCEPTED: Record<QuoteOutcome['accepted']['status'], string> = {
  yes: 'Aceptó',
  no: 'No aceptó',
  intent: 'Quiso agendar',
  unknown: '¿Aceptó? Sin respuesta',
};

const ACCEPTED_FROM: Record<NonNullable<QuoteOutcome['accepted']['from']>, string> = {
  owner: 'lo marcaste tú',
  job: 'el trabajo se midió',
  booking: 'hay reserva',
  tap: 'tocó el botón para reservar',
};

const SATISFIED_FROM: Record<NonNullable<QuoteOutcome['satisfied']['from']>, string> = {
  customer: 'lo dijo el cliente',
  owner: 'lo marcaste tú',
  review: 'reseña',
};

function tone(kind: 'good' | 'bad' | 'mid' | 'none'): string {
  return {
    good: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200',
    bad: 'bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200',
    mid: 'bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200',
    none: 'bg-slate-100 text-slate-600 dark:bg-white/10 dark:text-slate-300',
  }[kind];
}

export default async function ResultsPage() {
  // Anyone in the admin can read this; marking is for who manages bookings,
  // the same permission the route checks.
  const session = await verifySessionToken((await cookies()).get(SESSION_COOKIE)?.value);
  const canMark = Boolean(session && can(session.role, 'bookings:manage'));
  const rows = await getQuoteRows(200);
  const [sessions, events] = await Promise.all([listSessions(500), listQuoteEvents(rows.map((r) => r.id))]);
  const outcomes = rows.map((r) => buildOutcome(r, sessions, events));
  const s = summarize(outcomes);
  const answered = s.accepted.yes + s.accepted.no;
  const happyAnswered = s.satisfied.yes + s.satisfied.no;

  return (
    <section className="space-y-8 px-4 py-6 sm:p-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Cotización → resultado</h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-500 dark:text-slate-400">
          Cada precio que dio la cámara, y lo que pasó después: si el cliente lo aceptó, si el trabajo duró lo
          cotizado y si le gustó cómo quedó. Las cotizaciones de demostración se ven abajo pero no cuentan.
        </p>
        {!canMark && (
          <p className="mt-2 max-w-2xl text-sm text-slate-500">
            Solo lectura: tu usuario puede ver las respuestas, pero no marcarlas.
          </p>
        )}
        {!linksEnabled() && (
          <p className="mt-2 max-w-2xl text-sm text-amber-700 dark:text-amber-400">
            Sin AUTH_SECRET no hay enlaces para preguntarle al cliente. Puedes marcar las respuestas a mano.
          </p>
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-3" data-testid="outcome-summary">
        <div className="rounded-2xl border bg-white p-5 dark:bg-white/[0.03]">
          <p className="text-sm text-slate-500">¿Aceptaron el precio?</p>
          <p className="mt-1 text-3xl font-semibold" data-testid="accepted-rate">{pct(s.accepted.rate)}</p>
          <p className="mt-1 text-sm">
            {s.accepted.yes} sí · {s.accepted.no} no
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {s.accepted.intent} tocaron el botón para reservar, sin confirmar · {s.accepted.unknown} sin respuesta: márcalas abajo
          </p>
          <Few n={answered} />
        </div>
        <div className="rounded-2xl border bg-white p-5 dark:bg-white/[0.03]">
          <p className="text-sm text-slate-500">¿Duró lo cotizado?</p>
          <p className="mt-1 text-3xl font-semibold">
            {s.duration.measured ? `${s.duration.within} de ${s.duration.measured}` : '—'}
          </p>
          <p className="mt-1 text-sm">
            {s.duration.longer} más largos · {s.duration.shorter} más cortos
            {s.duration.medianRatio !== null && ` · mediana ${signedPct(s.duration.medianRatio)}`}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Dentro del margen con que se dio el precio. Se mide de puerta a puerta con /pilot/tiempo.
          </p>
          <Few n={s.duration.measured} />
        </div>
        <div className="rounded-2xl border bg-white p-5 dark:bg-white/[0.03]">
          <p className="text-sm text-slate-500">¿Les gustó el trabajo?</p>
          <p className="mt-1 text-3xl font-semibold" data-testid="satisfied-rate">{pct(s.satisfied.rate)}</p>
          <p className="mt-1 text-sm">
            {s.satisfied.yes} sí · {s.satisfied.no} no
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {s.satisfied.unknown} aceptadas sin respuesta. Lo que dice el cliente cuenta antes que lo que marques tú.
          </p>
          <Few n={happyAnswered} />
        </div>
      </div>

      <div>
        <h2 className="text-sm font-semibold">Últimas cotizaciones</h2>
        {outcomes.length === 0 ? (
          <p className="mt-3 rounded-2xl border bg-white p-8 text-center text-sm text-slate-400 dark:bg-white/[0.03]">
            Todavía no hay cotizaciones con la cámara.
          </p>
        ) : (
          <ul className="mt-3 space-y-3">
            {outcomes.slice(0, SHOWN).map((o) => {
              const q = o.quote;
              const token = feedbackToken(q.id);
              const service = getService(q.serviceSlug);
              const date = new Date(q.createdAt).toLocaleString('es-US', {
                timeZone: TIME_ZONE,
                day: 'numeric',
                month: 'short',
                hour: 'numeric',
                minute: '2-digit',
              });
              const a = o.accepted;
              const d = o.duration;
              const h = o.satisfied;
              const taken = a.status === 'yes';
              return (
                <li key={q.id} className="rounded-2xl border bg-white p-4 dark:bg-white/[0.03]" data-testid={`outcome-${q.id}`}>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-medium">
                      {service?.nameEs ?? q.serviceSlug}
                      <span className="font-normal text-slate-500">
                        {' '}
                        · unas {hours(q.predictedMinutes)} · ${q.quoteLow}–${q.quoteHigh}
                      </span>
                      {o.demo && (
                        <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                          demostración
                        </span>
                      )}
                    </p>
                    <span className="text-xs text-slate-400">
                      {date}
                      {q.city ? ` · ${q.city}` : ''} ·{' '}
                      <Link href={`/informe/${encodeURIComponent(q.id)}`} className="text-brand-600 underline">
                        Informe
                      </Link>{' '}
                      ·{' '}
                      {/* The crew's timer for this job: what fills "¿Duró lo cotizado?". */}
                      <a href={`/pilot/tiempo?analysis=${encodeURIComponent(q.id)}`} className="text-brand-600 underline">
                        Cronometrar
                      </a>
                    </span>
                  </div>

                  <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                    <span
                      className={`rounded-full px-2.5 py-1 ${tone(a.status === 'yes' ? 'good' : a.status === 'no' ? 'bad' : a.status === 'intent' ? 'mid' : 'none')}`}
                      data-testid="accepted"
                    >
                      {ACCEPTED[a.status]}
                      {a.from && ` (${ACCEPTED_FROM[a.from]})`}
                      {a.despite &&
                        (a.despite === 'job'
                          ? ', pero se midió un trabajo con este precio: ¿volvió?'
                          : ', pero hay una reserva con este precio')}
                    </span>
                    {/* "Sin medir" and "sin respuesta" only mean something once the job happened. */}
                    {(taken || d.status !== 'unknown') && (
                      <span
                        className={`rounded-full px-2.5 py-1 ${tone(d.status === 'within' ? 'good' : d.status === 'unknown' ? 'none' : 'mid')}`}
                        data-testid="duration"
                      >
                        {d.status === 'unknown'
                          ? 'Duración: sin medir'
                          : `${d.status === 'within' ? 'Duró lo cotizado' : d.status === 'longer' ? 'Duró más' : 'Duró menos'}: ${hours(d.measuredMinutes ?? 0)} (${signedPct(d.ratio ?? 1)}, margen ±${Math.round(d.band * 100)}%)`}
                      </span>
                    )}
                    {(taken || h.status !== 'unknown') && (
                      <span
                        className={`rounded-full px-2.5 py-1 ${tone(h.status === 'yes' ? 'good' : h.status === 'no' ? 'bad' : 'none')}`}
                        data-testid="satisfied"
                      >
                        {h.status === 'unknown' ? '¿Le gustó? Sin respuesta' : h.status === 'yes' ? 'Le gustó' : 'No le gustó'}
                        {h.from && ` (${SATISFIED_FROM[h.from]}${h.rating ? ` ${h.rating}★` : ''})`}
                      </span>
                    )}
                  </div>
                  {h.note && (
                    <p className="mt-2 rounded-lg bg-slate-50 p-2 text-sm italic text-slate-700 dark:bg-white/5 dark:text-slate-300">
                      “{h.note}”
                    </p>
                  )}

                  <div className="mt-3">
                    <OutcomeActions
                      id={q.id}
                      canMark={canMark}
                      accepted={a.status}
                      feedbackPath={token ? feedbackPath(q.id, token) : null}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
