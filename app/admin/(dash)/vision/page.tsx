import type { Metadata } from 'next';
import { buildMetadata } from '@/lib/seo';
import { getCalibration, getEngineUsage } from '@/lib/data';
import { getTrainingReport } from '@/lib/vision/training';
import { DEFAULT_MODEL, shutdownDate } from '@/lib/vision/models';
import { scoutModel } from '@/lib/vision/scout';
import { isFloatingModelName } from '@/lib/vision/provenance';
import { formatDuration } from '@/lib/vision/estimate';
import { formatCurrency } from '@/lib/utils';

export const metadata: Metadata = buildMetadata({ title: 'AI Vision | Klaudy Admin', path: '/admin/vision', noindex: true });
export const dynamic = 'force-dynamic';

/**
 * Calibration view. The time model in lib/vision/model.ts is a hypothesis
 * until these numbers say otherwise — this page is how you find out whether
 * the AI is over- or under-estimating, and by how much.
 */
export default async function VisionAdminPage() {
  const [c, training, engines] = await Promise.all([getCalibration(), getTrainingReport(), getEngineUsage()]);
  // Only when a model is configured at all: without a key the demo analyzer
  // runs, and there is nothing to pin.
  const configuredModel = process.env.OPENAI_VISION_MODEL?.trim() || DEFAULT_MODEL;
  // And only when a dated name answered. gpt-6 models have none to pin to.
  const pinTo =
    process.env.OPENAI_API_KEY && isFloatingModelName(configuredModel) && engines[0]?.model && !isFloatingModelName(engines[0].model)
      ? engines[0].model
      : null;
  // A setting that names a model OpenAI has said it will switch off. Nothing
  // breaks that day — the default answers (models.ts) — but the minutes jump.
  const retiring = process.env.OPENAI_API_KEY
    ? ['OPENAI_VISION_MODEL', 'OPENAI_SCOUT_MODEL', 'OPENAI_MODEL'].flatMap((name) => {
        const model = process.env[name]?.trim();
        const off = model && shutdownDate(model);
        return off ? [{ name, model, off }] : [];
      })
    : [];
  // The quick look can run on its own model (scout.ts); shown only when it does.
  const lookModel = scoutModel();
  const ownLookModel = process.env.OPENAI_API_KEY && lookModel !== configuredModel ? lookModel : null;

  const biasLabel =
    c.withActuals === 0
      ? '—'
      : c.meanBiasMinutes > 0
        ? `+${c.meanBiasMinutes} min over`
        : c.meanBiasMinutes < 0
          ? `${Math.abs(c.meanBiasMinutes)} min under`
          : 'on target';

  const tiles = [
    { label: 'Analyses run', value: String(c.analyses), sub: 'walkthroughs processed' },
    { label: 'With actual times', value: String(c.withActuals), sub: 'usable for calibration' },
    { label: 'Model bias', value: biasLabel, sub: 'predicted vs. actual' },
    { label: 'Mean abs. error', value: c.withActuals ? `${c.meanAbsErrorMinutes} min` : '—', sub: 'average miss' },
    { label: 'Within 20%', value: c.withActuals ? `${c.within20Pct}%` : '—', sub: 'of actual time' },
  ];

  return (
    <section className="p-6">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight">AI Vision</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Prediction accuracy and analysis history
        </p>
      </div>

      {c.withActuals === 0 && (
        <div className="mb-6 rounded-2xl bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
          <p className="font-medium">No ground truth yet</p>
          <p className="mt-1">
            The time model can’t be calibrated until pros record how long jobs actually take. Capture{' '}
            <span className="font-mono text-xs">actualMinutes</span> on completed bookings and accuracy metrics appear here.
          </p>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {tiles.map((t) => (
          <div key={t.label} className="rounded-2xl border bg-white p-5 shadow-soft dark:bg-white/[0.03]">
            <p className="text-sm text-slate-500 dark:text-slate-400">{t.label}</p>
            <p className="mt-1 text-2xl font-semibold">{t.value}</p>
            <p className="mt-0.5 text-xs text-slate-400">{t.sub}</p>
          </div>
        ))}
      </div>

      {/* Which engine answered — where the model pin is read from, and where
          a provider repointing an alias shows up as a second row. */}
      <div className="mt-8 rounded-2xl border bg-white shadow-soft dark:bg-white/[0.03]">
        <div className="border-b p-5">
          <h2 className="font-semibold">Qué modelo respondió (30 días)</h2>
          <p className="text-xs text-slate-400">
            Cada análisis guarda el modelo que contestó, la versión del prompt y las tablas de tiempo. Dos filas
            seguidas con modelos distintos quieren decir que los números de antes y de después no se comparan.
          </p>
          {retiring.map((r) => (
            <p key={r.name} className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              <span className="font-mono">{r.name}</span> es <span className="font-mono">{r.model}</span>, que OpenAI
              apaga el {new Date(r.off).toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}.
              Borra esa variable de entorno para usar <span className="font-mono">{DEFAULT_MODEL}</span>. Si no, desde ese
              día contesta él de todas formas{r.name === 'OPENAI_VISION_MODEL' ? ', y los minutos no se comparan con los de antes' : ''}.
            </p>
          ))}
          {pinTo && !shutdownDate(configuredModel) && (
            <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              <span className="font-mono">OPENAI_VISION_MODEL</span> es{' '}
              <span className="font-mono">{configuredModel}</span>, un nombre que OpenAI puede cambiar de modelo sin avisar.
              Fíjalo al nombre con fecha de la primera fila (<span className="font-mono">{pinTo}</span>) en las variables de
              entorno.
            </p>
          )}
          {ownLookModel && (
            <p className="mt-3 rounded-xl bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-white/[0.04] dark:text-slate-300">
              La mirada rápida de cada cuarto (etiquetas, primeros planos y preguntas) usa{' '}
              <span className="font-mono">{ownLookModel}</span> (<span className="font-mono">OPENAI_SCOUT_MODEL</span>).
              Esta tabla es solo del análisis que pone los minutos y el precio.
            </p>
          )}
        </div>
        {engines.length === 0 ? (
          <p className="p-6 text-center text-sm text-slate-400">Ningún análisis en los últimos 30 días.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-slate-400">
                <tr>
                  <th className="px-5 py-2 font-medium">Modelo</th>
                  <th className="px-5 py-2 font-medium">Motor</th>
                  <th className="px-5 py-2 font-medium">Prompt</th>
                  <th className="px-5 py-2 text-right font-medium">Análisis</th>
                  <th className="px-5 py-2 font-medium">Desde</th>
                  <th className="px-5 py-2 font-medium">Hasta</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {engines.map((e) => (
                  <tr key={`${e.model}|${e.engineVersion}|${e.promptVersion}`}>
                    <td className="px-5 py-2 font-mono text-xs">{e.model}</td>
                    <td className="px-5 py-2 font-mono text-xs">{e.engineVersion || <span className="text-slate-400">sin registrar</span>}</td>
                    <td className="px-5 py-2 font-mono text-xs">{e.promptVersion ?? '—'}</td>
                    <td className="px-5 py-2 text-right">{e.analyses}</td>
                    <td className="px-5 py-2 text-xs text-slate-500">{e.first.slice(0, 10)}</td>
                    <td className="px-5 py-2 text-xs text-slate-500">{e.last.slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Field training samples — the only thing that improves the model */}
      <div className="mt-8 rounded-2xl border bg-white shadow-soft dark:bg-white/[0.03]">
        <div className="border-b p-5">
          <h2 className="font-semibold">Field training</h2>
          <p className="text-xs text-slate-400">
            Captured at <a href="/pilot" className="text-brand-600 underline">/pilot</a> on real jobs. Each sample pairs
            the model&apos;s guess with a human correction — that pair is what makes the engine better.
          </p>
        </div>

        {training.samples === 0 ? (
          <div className="p-10 text-center text-sm text-slate-400">
            No labeled samples yet. Capture your next job at{' '}
            <a href="/pilot" className="text-brand-600 underline">/pilot</a> to start the training set.
          </div>
        ) : (
          <div className="p-5">
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
              <MiniTile label="Labeled samples" value={String(training.samples)} />
              <MiniTile
                label="Etiquetas a ciegas"
                value={String(training.blind.samples)}
                sub={
                  training.blind.samples
                    ? `${training.blind.exactPct}% mismo nivel · ${training.blind.withinOnePct}% a ±1`
                    : 'ninguna todavía'
                }
              />
              <MiniTile
                label="Time bias"
                value={training.timeBias > 0 ? `+${training.timeBias} min` : `${training.timeBias} min`}
                sub={`${training.timeBias > 0 ? 'over-estimating' : training.timeBias < 0 ? 'under-estimating' : 'on target'} · ${
                  training.timeBasis === 'door-to-door'
                    ? `puerta a puerta, ${training.timeSamples}`
                    : 'contra tiempo de tarea: sin puerta a puerta aún'
                }`}
              />
              <MiniTile label="Mean abs. error" value={`${training.timeMeanAbsError} min`} />
              <MiniTile
                label="Avg. quality"
                value={training.qualitySamples ? `${training.avgQualityScore}/100` : '—'}
                sub={training.qualitySamples ? `${training.qualitySamples} with after-scan` : 'no after-scans yet'}
              />
            </div>

            {/* Fatigue — the signal only an operator can collect */}
            {training.fatigue.length > 0 && (
              <div className="mt-8">
                <h3 className="text-sm font-semibold">Does fatigue matter?</h3>
                <p className="text-xs text-slate-400">
                  Actual time as a percentage of predicted, by how far into the worker&apos;s day the job was.
                  Rising numbers mean later jobs run long — and that belongs in the time model.
                </p>
                <div className="mt-4 space-y-3">
                  {training.fatigue.map((b) => (
                    <div key={b.label}>
                      <div className="mb-1 flex items-center justify-between text-sm">
                        <span className="text-slate-600 dark:text-slate-300">
                          {b.label}
                          <span className="ml-2 text-xs text-slate-400">({b.samples} {b.samples === 1 ? 'job' : 'jobs'})</span>
                        </span>
                        <span className={b.actualVsPredictedPct > 110 ? 'font-medium text-amber-600' : 'text-slate-500 dark:text-slate-400'}>
                          {b.actualVsPredictedPct}% of predicted
                        </span>
                      </div>
                      <div className="h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-white/5">
                        <div
                          className="h-full rounded-full bg-brand-600 dark:bg-brand-500"
                          style={{ width: `${Math.min(100, b.actualVsPredictedPct / 2)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
                {training.fatigue.length < 2 && (
                  <p className="mt-3 text-xs text-slate-400">
                    Capture jobs at different points in the day to see whether the effect is real.
                  </p>
                )}
              </div>
            )}

            <h3 className="mt-8 text-sm font-semibold">Where the model is weakest</h3>
            <p className="text-xs text-slate-400">
              Sorted by how far off it is. Positive bias means it over-scores that dimension — fix the worst ones first.
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {training.dimensionsFrom === 'blind'
                ? `Solo con las ${training.blind.samples} muestras calificadas a ciegas.`
                : 'Con correcciones hechas viendo los números de la IA: tienden a darle la razón. Las muestras nuevas se califican a ciegas.'}
            </p>
            <div className="mt-4 space-y-3">
              {training.dimensions.filter((d) => d.samples > 0).map((d) => (
                <div key={d.dimension}>
                  <div className="mb-1 flex items-center justify-between text-sm">
                    <span className="capitalize text-slate-600 dark:text-slate-300">{d.dimension}</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      ±{d.meanAbsError}
                      <span className={`ml-2 ${d.bias > 0 ? 'text-amber-600' : d.bias < 0 ? 'text-brand-600' : 'text-slate-400'}`}>
                        ({d.bias > 0 ? '+' : ''}{d.bias} bias)
                      </span>
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-white/5">
                    <div
                      className="h-full rounded-full bg-brand-600 dark:bg-brand-500"
                      style={{ width: `${Math.min(100, d.meanAbsError * 2)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="mt-8 rounded-2xl border bg-white shadow-soft dark:bg-white/[0.03]">
        <div className="border-b p-5">
          <h2 className="font-semibold">Recent analyses</h2>
        </div>
        {c.recent.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-400">
            No analyses yet. They appear here after customers use the{' '}
            <a href="/quote/video" className="text-brand-600 underline">video quote</a>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-slate-400">
                  <th className="p-4">Service</th>
                  <th className="p-4">City</th>
                  <th className="p-4">Rooms</th>
                  <th className="p-4">Condition</th>
                  <th className="p-4">Predicted</th>
                  <th className="p-4">Actual</th>
                  <th className="p-4">Quote</th>
                  <th className="p-4">Engine</th>
                  <th className="p-4">Informe</th>
                  <th className="p-4">Timer</th>
                </tr>
              </thead>
              <tbody>
                {c.recent.map((r) => {
                  const delta = r.actualMinutes ? r.predictedMinutes - r.actualMinutes : null;
                  return (
                    <tr key={r.id} className="border-b last:border-0">
                      <td className="p-4">{r.serviceSlug}</td>
                      <td className="p-4">{r.city ?? '—'}</td>
                      <td className="p-4">{r.roomCount}</td>
                      <td className="p-4 capitalize">{r.condition.replace('_', ' ')}</td>
                      <td className="p-4">{formatDuration(r.predictedMinutes)}</td>
                      <td className="p-4">
                        {r.actualMinutes ? (
                          <span>
                            {formatDuration(r.actualMinutes)}
                            {delta !== null && (
                              <span className={`ml-1.5 text-xs ${Math.abs(delta) <= 15 ? 'text-emerald-600' : 'text-amber-600'}`}>
                                ({delta > 0 ? '+' : ''}{delta})
                              </span>
                            )}
                          </span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="p-4">{formatCurrency(r.quoteLow)}–{formatCurrency(r.quoteHigh)}</td>
                      <td className="p-4">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs ${
                            r.source === 'vision-llm'
                              ? 'bg-brand-50 text-brand-700 dark:bg-brand-950/40 dark:text-brand-300'
                              : 'bg-slate-100 text-slate-600 dark:bg-white/5'
                          }`}
                        >
                          {r.source === 'vision-llm' ? 'Vision AI' : 'Demo'}
                        </span>
                      </td>
                      <td className="p-4">
                        {/* What the job is, for the company and for whoever
                            does it: hours, where the work is, what the customer
                            asked. The team link is made on that page. */}
                        <a
                          href={`/informe/${encodeURIComponent(r.id)}`}
                          className="text-brand-600 underline"
                          data-testid="report-link"
                        >
                          Ver
                        </a>
                      </td>
                      <td className="p-4">
                        {/* The crew's timer for this job: its rooms become the
                            buttons, so every minute is set against this
                            quote's prediction for that room. */}
                        <a href={`/pilot/tiempo?analysis=${encodeURIComponent(r.id)}`} className="text-brand-600 underline">
                          Open
                        </a>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Area vs. condition — deliberately outside the samples gate: its
          zero-state text is the instruction that gets the data collected. */}
      <div className="mt-8 rounded-2xl border bg-white p-5 shadow-soft dark:bg-white/[0.03]">
          <div>
            <h3 className="text-sm font-semibold">Does size or dirt drive the time?</h3>
            <p className="text-xs text-slate-400">
              The commercial cleaning industry bids by square feet per hour. Our model bets on condition
              instead. Whichever correlates better with your real times is the one worth investing in.
            </p>

            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <MiniTile
                label="Jobs measured"
                value={String(training.area.samples)}
                sub={training.area.sufficient ? 'enough to read' : 'need 20'}
              />
              <MiniTile
                label="Area → time"
                value={training.area.sufficient ? training.area.areaVsActualR.toFixed(2) : '—'}
                sub="correlation"
              />
              <MiniTile
                label="Our model → time"
                value={training.area.sufficient ? training.area.predictedVsActualR.toFixed(2) : '—'}
                sub="correlation"
              />
              <MiniTile
                label="Min / sq ft"
                value={training.area.minutesPerSqft ? training.area.minutesPerSqft.toFixed(3) : '—'}
                sub={
                  training.area.samples
                    ? `±${training.area.minutesPerSqftVariationPct}% between jobs`
                    : 'not measured yet'
                }
              />
            </div>

            <p
              className={`mt-3 rounded-xl p-3 text-xs ${
                training.area.sufficient
                  ? 'bg-brand-50 text-brand-800 dark:bg-brand-950/30 dark:text-brand-300'
                  : 'bg-slate-50 text-slate-500 dark:bg-white/5 dark:text-slate-400'
              }`}
            >
              {training.area.verdict}
            </p>
          </div>
      </div>
    </section>
  );
}

function MiniTile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border bg-slate-50/50 p-4 dark:bg-white/[0.02]">
      <p className="text-xs text-slate-500 dark:text-slate-400">{label}</p>
      <p className="mt-1 text-xl font-semibold">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-slate-400">{sub}</p>}
    </div>
  );
}
