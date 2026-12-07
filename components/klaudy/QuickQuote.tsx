'use client';

import { useEffect, useState } from 'react';
import { MessageCircle, Loader2, Camera, AlertTriangle } from 'lucide-react';
import { GuidedCapture, type GuidedResult } from '@/components/capture/GuidedCapture';
import { readJson } from '@/lib/http';
import { services } from '@/lib/config/services';
import { whatsappLink } from '@/lib/contact';
import { COPY, type Locale } from '@/lib/i18n';
import { noteBookingIntent } from '@/lib/outcomes/intent';

/**
 * Two ways to get a price, in the order people actually want them.
 *
 * The questionnaire is first and open by default. A stranger who just landed
 * wants a number in ten seconds; asking them to walk around filming their own
 * apartment before seeing any price is a large favour to ask of somebody who
 * has not decided to hire you yet.
 *
 * The camera is the better estimate — it sees how dirty a place is, not just
 * how big — but it is the second question, offered to whoever is interested
 * enough to want a firmer number. Leading with it costs jobs from the majority
 * who would have accepted a range and moved on.
 */

/**
 * Two shapes, because the two paths know different amounts.
 *
 * The questionnaire returns one committed price. The camera returns a range,
 * because what it measured is genuinely uncertain. Flattening them into one
 * shape would mean either inventing a range around a fixed price or averaging
 * away a real one.
 */
interface Priced {
  /** Questionnaire: the owner's list price. */
  price?: number;
  /** Camera: a range, tax-inclusive where tax applies. */
  low?: number;
  high?: number;
  totalLow?: number;
  totalHigh?: number;
  taxAmount?: number;
  estimatedMinutes?: number;
  recommendedPros?: number;
  /** False when the size is past anything actually quoted. */
  quoted?: boolean;
  /** Priced by the stand-in that runs without a vision model. */
  demo?: boolean;
  /** Camera: the stored quote, so a tap on "Agendar" can be counted against it. */
  analysisId?: string;
}


const HOME_SERVICES = ['house-cleaning', 'deep-cleaning', 'move-out-cleaning'];

/** Fired by the camera button at the top of the page; the price card opens the walkthrough. */
export const OPEN_CAMERA_EVENT = 'klaudy:open-camera';

export function QuickQuote({ locale }: { locale: Locale }) {
  const t = COPY[locale];

  const [propertyType, setPropertyType] = useState<'house' | 'apartment'>('apartment');
  const [bedrooms, setBedrooms] = useState(1);
  const [bathrooms, setBathrooms] = useState(1);
  const [serviceSlug, setServiceSlug] = useState('house-cleaning');

  const [priced, setPriced] = useState<Priced | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [cameraOpen, setCameraOpen] = useState(false);

  // Opened from the button at the top of the page, or from a link to
  // "#camara" — the page scrolls here by itself, and the walkthrough is
  // already open when it arrives.
  useEffect(() => {
    const open = () => {
      setPriced(null);
      setError('');
      setCameraOpen(true);
    };
    if (window.location.hash === '#camara') open();
    window.addEventListener(OPEN_CAMERA_EVENT, open);
    return () => window.removeEventListener(OPEN_CAMERA_EVENT, open);
  }, []);
  /**
   * What the walkthrough learned that the price does not carry: the spaces it
   * filmed, and what the customer said about the day, products and repairs.
   * Null for a questionnaire price.
   */
  const [walked, setWalked] = useState<{ spaces: string[]; notes?: string; name?: string } | null>(null);

  const options = services.filter((s) => HOME_SERVICES.includes(s.slug));

  async function priceIt() {
    setBusy(true);
    setError('');
    setPriced(null);
    setWalked(null);
    try {
      const res = await fetch('/api/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // No square footage: the price list is keyed on rooms, and the owner
        // quotes a house and a flat of the same size at the same price. Sending
        // an invented area would let it drift off his own numbers.
        body: JSON.stringify({ serviceSlug, bedrooms, bathrooms, city: 'Brooklyn' }),
      });
      const { data, failure } = await readJson<any>(res);
      if (failure || !data || !res.ok) {
        setError(failure ?? t.contactFormError);
        return;
      }
      setPriced(data);
    } catch {
      setError(t.contactFormError);
    } finally {
      setBusy(false);
    }
  }

  async function priceFromCamera(result: GuidedResult) {
    const { frames, captions, serviceSlug: slug, focus, depthChoices, visit } = result;
    setBusy(true);
    setError('');
    setPriced(null);
    setWalked({ spaces: result.spaces, notes: result.notes, name: result.name });
    try {
      const res = await fetch('/api/vision/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          frames,
          captions,
          serviceSlug: slug,
          focus,
          depthChoices,
          // Changes what the crew plan may spray, never the price.
          products: visit?.products,
          city: 'Brooklyn',
          // For the job report only: stored beside the analysis, never shown
          // to the model and never part of the price.
          brief: {
            name: result.name,
            request: result.request,
            visit,
            repairs: result.repairs,
            lang: result.lang,
          },
        }),
      });
      const { data, failure } = await readJson<any>(res);
      if (failure || !data || !res.ok) {
        // Filmed somewhere that is not a home — a car, an office. Said in
        // their language, plainly: there is nothing to price, not an error.
        if (data?.reason === 'no_home') {
          setError(
            locale === 'es'
              ? 'En lo que grabaste no vi el interior de una casa, así que no hay nada que cotizar. Pruébalo dentro de una casa.'
              : "I couldn't see the inside of a home in what you filmed, so there is nothing to price. Try it inside a home.",
          );
          return;
        }
        setError(failure ?? data?.error ?? t.contactFormError);
        return;
      }
      setPriced({
        ...data.quote,
        estimatedMinutes: data.analysis?.totalMinutes,
        // The stand-in that runs without a vision model invents a kitchen
        // from the number of frames. It must never pass for a real look.
        demo: data.analysis?.source === 'heuristic',
        analysisId: typeof data.id === 'string' ? data.id : undefined,
      });
    } catch {
      setError(t.contactFormError);
    } finally {
      setBusy(false);
    }
  }

  /**
   * The message must carry the number the customer actually saw.
   *
   * The screen shows the tax-inclusive range and `low`/`high` are pre-tax, so
   * reading the wrong pair sends a figure fifteen dollars under the quote —
   * the customer arrives expecting one price and is billed another, which is
   * an argument on the doorstep rather than a rounding detail.
   */
  const shownLow = priced?.totalLow ?? priced?.low;
  const shownHigh = priced?.totalHigh ?? priced?.high;

  /** Exactly what the customer is looking at, so the message cannot disagree. */
  const shownPrice =
    priced?.price !== undefined ? `$${priced.price}` : shownLow ? `$${shownLow}–$${shownHigh}` : '';

  /**
   * The property type rides along in the message rather than in the price.
   *
   * The owner quotes a two-bed house and a two-bed flat the same, so making the
   * toggle move the number would be inventing a rule he does not use. It still
   * belongs in the message: a house means stairs and probably more floor, which
   * is what he needs to know before agreeing to a time.
   */
  const place =
    locale === 'es'
      ? `${propertyType === 'house' ? 'casa' : 'apartamento'} de ${bedrooms} hab y ${bathrooms} baño${bathrooms > 1 ? 's' : ''}`
      : `${bedrooms}-bed ${bathrooms}-bath ${propertyType}`;

  /**
   * A camera price describes the home that was filmed, not the questionnaire
   * underneath it — whose untouched defaults said "1 hab y 1 baño" about a
   * walkthrough of a three-bedroom flat. What the customer said in the
   * closing chat (day, products, repairs) rides along, in their language as
   * the walkthrough recorded it, so the owner reads it before replying.
   */
  const bookMessage = !priced
    ? ''
    : walked
      ? [
          locale === 'es'
            ? `Hola${walked.name ? `, soy ${walked.name}` : ''}. Quiero limpieza en Brooklyn. Hice el recorrido con la cámara (${walked.spaces.join(', ')}) y la página me dio ${shownPrice}.`
            : `Hi${walked.name ? `, this is ${walked.name}` : ''}. I need cleaning in Brooklyn. I did the camera walkthrough (${walked.spaces.join(', ')}) and your page quoted me ${shownPrice}.`,
          walked.notes,
          locale === 'es' ? '¿Cuándo tienes disponible?' : 'When are you available?',
        ]
          .filter(Boolean)
          .join(' ')
      : locale === 'es'
        ? `Hola, quiero limpieza en Brooklyn para un ${place}. La página me dio ${shownPrice}. ¿Cuándo tienes disponible?`
        : `Hi, I need cleaning in Brooklyn for a ${place}. Your page quoted me ${shownPrice}. When are you available?`;
  const bookLink = priced ? whatsappLink(bookMessage) : null;

  return (
    <div id="camara" className="scroll-mt-20 rounded-2xl border p-5 dark:border-white/10">
      {busy ? (
        <div className="py-12 text-center">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-brand-600" />
          <p className="mt-3 text-sm font-medium">
            {locale === 'es' ? 'Calculando…' : 'Working it out…'}
          </p>
        </div>
      ) : priced ? (
        <div className="space-y-4">
          {priced.demo && (
            <p
              className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-sm font-medium text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
              data-testid="demo-quote"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              {locale === 'es'
                ? 'Demostración: la IA que mira las fotos no está conectada, así que este precio no sale de lo que grabaste.'
                : 'Demo: the AI that looks at the photos is not connected, so this price does not come from what you filmed.'}
            </p>
          )}
          <div>
            <p className="text-sm text-slate-500 dark:text-slate-400">{t.calcResult}</p>
            <p className="mt-1 text-4xl font-semibold tracking-tight">
              {priced.quoted === false && <span className="text-2xl font-medium">{t.calcFrom} </span>}
              {shownPrice}
            </p>
            {(priced.taxAmount || priced.estimatedMinutes) && (
              <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
                {priced.taxAmount ? `${t.calcTax} · ` : ''}
                {priced.estimatedMinutes
                  ? `≈ ${Math.floor(priced.estimatedMinutes / 60)}h ${priced.estimatedMinutes % 60}m`
                  : ''}
                {(priced.recommendedPros ?? 1) > 1 &&
                  ` · ${priced.recommendedPros} ${locale === 'es' ? 'personas' : 'people'}`}
              </p>
            )}
          </div>

          {bookLink && (
            <a
              href={bookLink}
              onClick={() => noteBookingIntent(priced.analysisId)}
              className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 text-base font-semibold text-white"
            >
              <MessageCircle className="h-5 w-5" /> {t.calcBook}
            </a>
          )}

          <p className="text-xs text-slate-500 dark:text-slate-400">
            {priced.quoted === false ? t.calcAsk : t.calcDisclaimer}
          </p>

          <button
            type="button"
            onClick={() => {
              setPriced(null);
              setWalked(null);
              setCameraOpen(false);
            }}
            className="w-full text-sm font-medium text-slate-500 underline"
          >
            {locale === 'es' ? 'Calcular otro' : 'Start over'}
          </button>
        </div>
      ) : cameraOpen ? (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setCameraOpen(false)}
            className="text-sm font-medium text-slate-500 underline"
          >
            ← {locale === 'es' ? 'Volver al formulario' : 'Back to the form'}
          </button>
          {/* A camera price that failed used to be invisible here — the form
              below is where errors showed, and the form is hidden. "No vi una
              casa" in particular has to be read where the camera was. */}
          {error && (
            <p className="rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300" data-testid="camera-error">
              {error}
            </p>
          )}
          {/* The page's language is the walkthrough's starting language; the
              walkthrough still lets them switch. */}
          <GuidedCapture onComplete={priceFromCamera} locale={locale} live />
        </div>
      ) : (
        <div className="space-y-5">
          {/* The camera first: it is the more exact price, and the owner wants
              it to be the first thing seen here rather than a link under the
              form. The form stays right below for whoever only wants a number. */}
          <div>
            <button
              type="button"
              onClick={() => setCameraOpen(true)}
              className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-xl bg-brand-600 px-4 text-left text-base font-semibold text-white"
            >
              <Camera className="h-5 w-5 shrink-0" /> {t.quoteToggle}
            </button>
            <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">{t.quoteWhy}</p>
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-400" aria-hidden>
            <span className="h-px flex-1 bg-slate-200 dark:bg-white/10" />
            {t.quoteOrSize}
            <span className="h-px flex-1 bg-slate-200 dark:bg-white/10" />
          </div>

          {/* House or apartment */}
          <div className="grid grid-cols-2 gap-2">
            {(['apartment', 'house'] as const).map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setPropertyType(type)}
                className={`min-h-[52px] rounded-xl border-2 text-base font-medium transition-colors ${
                  propertyType === type
                    ? 'border-brand-600 bg-brand-50 text-brand-800 dark:bg-brand-950/40 dark:text-brand-200'
                    : 'dark:border-white/15'
                }`}
              >
                {type === 'house' ? t.calcHouse : t.calcApartment}
              </button>
            ))}
          </div>

          {/* Counters, tap-sized. A stepper beats a dropdown on a phone: no
              sheet opens, and the whole range is visible at once. */}
          {(
            [
              [t.calcBedrooms, bedrooms, setBedrooms, 0, 6],
              [t.calcBathrooms, bathrooms, setBathrooms, 1, 5],
            ] as const
          ).map(([label, value, set, min, max]) => (
            <div key={label}>
              <p className="mb-2 text-sm font-medium">{label}</p>
              <div className="flex flex-wrap gap-2">
                {Array.from({ length: max - min + 1 }, (_, i) => i + min).map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => set(n)}
                    className={`h-12 min-w-[3rem] flex-1 rounded-xl border-2 text-base font-medium transition-colors ${
                      value === n
                        ? 'border-brand-600 bg-brand-50 text-brand-800 dark:bg-brand-950/40 dark:text-brand-200'
                        : 'dark:border-white/15'
                    }`}
                  >
                    {n === max ? `${n}+` : n}
                  </button>
                ))}
              </div>
            </div>
          ))}

          <div>
            <label className="mb-2 block text-sm font-medium" htmlFor="svc">
              {t.calcService}
            </label>
            <select
              id="svc"
              value={serviceSlug}
              onChange={(e) => setServiceSlug(e.target.value)}
              className="min-h-[52px] w-full rounded-xl border bg-white px-4 text-base outline-none dark:border-white/15 dark:bg-white/5"
            >
              {options.map((s) => (
                <option key={s.slug} value={s.slug}>
                  {locale === 'es' ? s.nameEs : s.name}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={priceIt}
            className="inline-flex min-h-[56px] w-full items-center justify-center rounded-xl bg-brand-600 text-base font-semibold text-white"
          >
            {t.heroCtaQuote}
          </button>

          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>
      )}
    </div>
  );
}
