import { AlertTriangle, CheckCircle2, Clock, Home, Info, ListChecks, Quote, Users, Wrench } from 'lucide-react';
import { CrewPlanView } from '@/components/vision/CrewPlanView';
import { hoursText, type JobReport, type ReportRoom } from '@/lib/reports/job';

/**
 * The job report as the person about to say yes to the job reads it — on a
 * phone, probably on WhatsApp, before they have seen the home.
 *
 * In the order the decision is made: how long, where the work is, what is
 * easy, room by room, what the customer asked for, the household, and only
 * then the plan. No money anywhere, and no minutes per room (see
 * lib/reports/job.ts for why).
 */

/** Klaudy cleans in Brooklyn; a per-company setting once a tenant needs it. */
const REPORT_TIME_ZONE = 'America/New_York';

function dateText(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleDateString('es-US', { timeZone: REPORT_TIME_ZONE, day: 'numeric', month: 'long', year: 'numeric' });
  } catch {
    return iso.slice(0, 10);
  }
}

const STATE_TONE: Record<ReportRoom['level'], string> = {
  1: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200',
  2: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200',
  3: 'bg-slate-100 text-slate-700 dark:bg-white/10 dark:text-slate-200',
  4: 'bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200',
  5: 'bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200',
};

function Section({ title, icon, children }: { title: string; icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="flex items-center gap-1.5 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}

function RoomCard({ room }: { room: ReportRoom }) {
  const quiet =
    !room.dirt.length &&
    !room.effort &&
    !room.clearing &&
    !room.asked.length &&
    !room.notAsked.length &&
    !room.care.length &&
    !room.damage;
  return (
    <li className="rounded-2xl border p-4 dark:border-white/10" data-testid="report-room">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-base font-semibold">{room.label}</p>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STATE_TONE[room.level]}`}>
          {room.state} · APPA {room.level}
        </span>
      </div>
      {room.heaviest && (
        <p className="mt-1 text-xs font-medium text-brand-700 dark:text-brand-300">Aquí está la mayor parte del trabajo</p>
      )}

      {quiet && <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">Nada especial: limpieza normal.</p>}

      {(room.dirt.length > 0 || room.effort || room.clearing) && (
        <ul className="mt-2 space-y-1">
          {[...room.dirt, ...(room.effort ? [room.effort] : []), ...(room.clearing ? [room.clearing] : [])].map((line) => (
            <li key={line} className="text-sm leading-snug text-slate-800 dark:text-slate-200">
              {line}
            </li>
          ))}
        </ul>
      )}

      {room.asked.length > 0 && (
        <div className="mt-3">
          <p className="text-xs font-semibold text-brand-700 dark:text-brand-300">Lo pidió el cliente</p>
          <ul className="mt-1 space-y-1">
            {room.asked.map((line) => (
              <li key={line} className="text-sm leading-snug">
                {line}
              </li>
            ))}
          </ul>
        </div>
      )}

      {room.notAsked.length > 0 && (
        <div className="mt-3">
          <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">No está en las horas</p>
          <ul className="mt-1 space-y-1">
            {room.notAsked.map((line) => (
              <li key={line} className="text-sm leading-snug text-slate-600 dark:text-slate-400">
                {line}
              </li>
            ))}
          </ul>
        </div>
      )}

      {[...room.care, ...(room.damage ? [room.damage] : [])].map((line) => (
        <p
          key={line}
          className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{line}</span>
        </p>
      ))}
    </li>
  );
}

export function JobReportView({ report }: { report: JobReport }) {
  const { hours } = report;
  const date = dateText(report.createdAt);

  return (
    <article className="space-y-6" lang="es" data-testid="job-report">
      <header className="space-y-1">
        <p className="text-xs font-semibold uppercase tracking-wide text-brand-700 dark:text-brand-300">Informe del trabajo</p>
        <h1 className="text-2xl font-semibold tracking-tight">{report.service}</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          {[report.customer ? `Cliente: ${report.customer}` : null, report.city, date].filter(Boolean).join(' · ')}
        </p>
      </header>

      {report.demo && (
        <p
          className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-sm font-medium text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
          data-testid="report-demo"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          Demostración: la IA que mira las fotos no estaba conectada. Este informe no sale de lo que se grabó.
        </p>
      )}

      <section className="rounded-2xl border p-4 dark:border-white/10" data-testid="report-hours">
        <p className="flex items-center gap-1.5 text-sm text-slate-500 dark:text-slate-400">
          <Clock className="h-4 w-4" /> Tiempo estimado
        </p>
        <p className="mt-1 text-3xl font-semibold tracking-tight">Unas {hoursText(hours.about)}</p>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Entre {hoursText(hours.low)} y {hoursText(hours.high)} · confianza {report.confidence}
        </p>
        {hours.people > 1 && (
          <p className="mt-2 flex items-center gap-1.5 text-sm">
            <Users className="h-4 w-4 text-brand-600" />
            Para {hours.people} personas: unas {hoursText(hours.eachMinutes)} cada una
          </p>
        )}
        <p className="mt-3 text-base font-medium leading-snug" data-testid="report-summary">
          {report.summary}
        </p>
        <p className="mt-3 flex items-start gap-1.5 text-xs text-slate-500 dark:text-slate-400">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Es una estimación hecha con lo que vio la cámara. Los tiempos del motor todavía se están midiendo con trabajos
          reales.
        </p>
      </section>

      {report.easy.length > 0 && (
        <Section title="Lo que está fácil" icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />}>
          <ul className="space-y-1.5" data-testid="report-easy">
            {report.easy.map((line) => (
              <li key={line} className="flex items-start gap-2 text-sm">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Cuarto por cuarto" icon={<Home className="h-4 w-4" />}>
        <p className="text-xs text-slate-500 dark:text-slate-400">Del que más trabajo da al que menos.</p>
        <ol className="space-y-3">
          {report.rooms.map((room) => (
            <RoomCard key={room.label} room={room} />
          ))}
        </ol>
      </Section>

      {report.askedUnpriced.length > 0 && (
        <section
          className="space-y-1.5 rounded-2xl bg-amber-50 p-4 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
          data-testid="report-unpriced"
        >
          <p className="flex items-center gap-1.5 text-sm font-semibold">
            <AlertTriangle className="h-4 w-4" /> Lo pidió, pero no está en las horas
          </p>
          <p className="text-xs">
            Dijo que sí durante el recorrido, pero el análisis final no lo vio, así que no se cobró. Confírmalo con el
            cliente antes de ir.
          </p>
          <ul className="space-y-1 text-sm">
            {report.askedUnpriced.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      )}

      {report.request && (
        <Section title="Lo que escribió el cliente" icon={<Quote className="h-4 w-4" />}>
          <blockquote
            className="whitespace-pre-line rounded-2xl border-l-4 border-brand-300 bg-slate-50 p-3 text-sm dark:bg-white/5"
            data-testid="report-request"
          >
            {report.request}
          </blockquote>
        </Section>
      )}

      {report.household.length > 0 && (
        <Section title="La casa" icon={<Users className="h-4 w-4" />}>
          <dl className="divide-y rounded-2xl border dark:divide-white/10 dark:border-white/10" data-testid="report-household">
            {report.household.map((line) => (
              <div key={line.label} className="flex items-baseline justify-between gap-3 px-4 py-2.5 text-sm">
                <dt className="text-slate-500 dark:text-slate-400">{line.label}</dt>
                <dd className="text-right font-medium">{line.value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Lo contó el cliente al final del recorrido. Nada de esto cambia el precio.
          </p>
        </Section>
      )}

      {report.repairs.length > 0 && (
        <Section title="Para la empresa: arreglos" icon={<Wrench className="h-4 w-4" />}>
          <ul className="space-y-1 text-sm" data-testid="report-repairs">
            {report.repairs.map((r) => {
              const items = r.items.join(', ');
              return (
                <li key={`${r.place}-${items}`}>
                  {items.charAt(0).toUpperCase() + items.slice(1)}{' '}
                  <span className="text-slate-500 dark:text-slate-400">({r.place})</span>
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Quiere que le contacten para arreglarlo. No es parte de la limpieza ni del precio.
          </p>
        </Section>
      )}

      {report.plan && (
        <details className="group rounded-2xl border p-4 dark:border-white/10">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm font-semibold">
            <ListChecks className="h-4 w-4 text-brand-600" />
            Ver el plan del trabajo: orden, productos y precauciones
          </summary>
          <div className="mt-3">
            {/* Without minutes: the person reading this is about to be timed. */}
            <CrewPlanView plan={report.plan} showTimes={false} />
          </div>
        </details>
      )}
    </article>
  );
}
