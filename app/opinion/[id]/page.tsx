import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getVisionAnalysis } from '@/lib/data';
import { verifyFeedbackToken } from '@/lib/reports/link';
import { FeedbackForm } from '@/components/reports/FeedbackForm';

/**
 * /opinion/<quote id>?t=… — "¿Te gustó cómo quedó?", for the customer, from the
 * link the owner sends after the job (/admin/resultados).
 *
 * The link is the only way in: anything else is a 404, like a wrong report
 * link. It asks one thing and shows nothing of the job, and nothing of the
 * company's brand, so a licensing tenant can send the same page one day. In
 * the language the customer did the walkthrough in.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: { absolute: '¿Qué tal fue?' },
  description: 'Una pregunta rápida sobre tu limpieza.',
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
  alternates: { canonical: null },
  openGraph: { title: '¿Qué tal fue?', description: 'Una pregunta rápida sobre tu limpieza.' },
  twitter: { card: 'summary', title: '¿Qué tal fue?', description: 'Una pregunta rápida sobre tu limpieza.' },
};

export default async function FeedbackPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ t?: string | string[] }>;
}) {
  const { id } = await params;
  const { t } = await searchParams;
  const token = Array.isArray(t) ? t[0] : t;
  if (!token || !verifyFeedbackToken(id, token)) notFound();

  const stored = await getVisionAnalysis(id);
  if (!stored) notFound();
  const lang = stored.brief?.lang === 'en' ? 'en' : 'es';
  const name = stored.brief?.name;

  return (
    <main className="mx-auto max-w-md space-y-6 px-4 py-10" lang={lang}>
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">
          {lang === 'en'
            ? `${name ? `Hi, ${name}. ` : ''}Were you happy with the cleaning?`
            : `${name ? `Hola, ${name}. ` : ''}¿Te gustó cómo quedó la limpieza?`}
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          {lang === 'en'
            ? 'One tap. It goes straight to the team, and it helps the next quote be fairer.'
            : 'Es un toque. Le llega directo al equipo, y ayuda a que la próxima cotización sea más justa.'}
        </p>
      </div>
      <FeedbackForm id={id} token={token} lang={lang} />
    </main>
  );
}
