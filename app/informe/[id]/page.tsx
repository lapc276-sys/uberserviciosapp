import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { SESSION_COOKIE, verifySessionToken } from '@/lib/auth';
import { getVisionAnalysis } from '@/lib/data';
import { buildJobReport } from '@/lib/reports/job';
import { REPORT_LINK_DAYS, reportPath, reportToken, verifyReportToken } from '@/lib/reports/link';
import { JobReportView } from '@/components/reports/JobReportView';
import { TeamLink } from '@/components/reports/TeamLink';

/**
 * /informe/<analysis id> — the job report.
 *
 * Two ways in, and nothing else: an admin session, or a team link signed for
 * this one report (?t=…). Anything else is a 404, not a login page: a URL
 * that says "this exists, sign in" already tells a stranger something.
 *
 * Outside /admin on purpose — the person it is sent to has no admin login —
 * and with nothing of the company's brand on it, so the same page can serve a
 * licensing tenant's crew later.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: { absolute: 'Informe del trabajo' },
  description: 'Informe privado de un trabajo.',
  robots: { index: false, follow: false, nocache: true },
  // The token is in the URL: never hand it to another site in a Referer.
  referrer: 'no-referrer',
  alternates: { canonical: null },
  // A link pasted into WhatsApp gets a preview; it must say nothing.
  openGraph: { title: 'Informe del trabajo', description: 'Informe privado de un trabajo.' },
  twitter: { card: 'summary', title: 'Informe del trabajo', description: 'Informe privado de un trabajo.' },
};

export default async function JobReportPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ t?: string | string[] }>;
}) {
  const { id } = await params;
  const { t } = await searchParams;
  const token = Array.isArray(t) ? t[0] : t;

  const jar = await cookies();
  const session = await verifySessionToken(jar.get(SESSION_COOKIE)?.value);
  if (!session && !verifyReportToken(id, token)) notFound();

  const stored = await getVisionAnalysis(id);
  if (!stored) notFound();

  const report = buildJobReport(stored, stored.brief);
  // Only an admin is offered a link to hand out; someone holding a link
  // cannot mint a fresh one, so a link really does end after its days.
  const teamToken = session ? reportToken(id) : null;

  return (
    <main className="mx-auto max-w-2xl space-y-6 px-4 py-6 sm:py-10">
      {session && (
        <Link
          href="/admin/vision"
          className="inline-flex items-center gap-1 text-sm font-medium text-slate-500 underline dark:text-slate-400"
        >
          <ArrowLeft className="h-4 w-4" /> Volver a los análisis
        </Link>
      )}
      {teamToken && <TeamLink path={reportPath(id, teamToken)} days={REPORT_LINK_DAYS} />}
      <JobReportView report={report} />
    </main>
  );
}
