import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { PRO_SESSION_COOKIE, verifyProSession } from '@/lib/pro-auth';
import { SESSION_COOKIE, verifySessionToken } from '@/lib/auth';
import { saveTrainingSample } from '@/lib/vision/training';
import { assessQuality } from '@/lib/vision/quality';
import { services } from '@/lib/config/services';
import { getVisionAnalysis } from '@/lib/data';
import { SOIL_DIMENSIONS, type PropertyAnalysis } from '@/lib/vision/types';
import { LABEL_PROTOCOL, applyBlindLabel, type CompleteLevels, type LabelingRecord } from '@/lib/vision/labeling';

export const runtime = 'nodejs';
export const maxDuration = 30;

const analysisSchema = z.object({
  rooms: z.array(z.any()).max(40),
  totalMinutes: z.number().min(0).max(10000),
  recommendedPros: z.number().min(0).max(20),
  suppliesNeeded: z.array(z.string()).max(40),
  condition: z.string(),
  confidence: z.number().min(0).max(1),
  source: z.string(),
  warnings: z.array(z.string()).max(20),
});

const level = z.number().int().min(1).max(5);
const levelsSchema = z.object(
  Object.fromEntries(SOIL_DIMENSIONS.map((d) => [d, level])) as Record<(typeof SOIL_DIMENSIONS)[number], typeof level>,
);

const schema = z.object({
  serviceSlug: z.string().refine((s) => services.some((x) => x.slug === s), 'Unknown service'),
  city: z.string().max(120).optional(),
  propertyType: z.string().max(40).optional(),
  consentName: z.string().min(2).max(120),
  consentTraining: z.boolean().default(false),
  frameCount: z.number().min(1).max(50),
  predicted: analysisSchema,
  corrected: analysisSchema,
  afterAnalysis: analysisSchema.optional(),
  actualMinutes: z.coerce.number().int().min(1).max(1440),
  // Operator context — optional, but the most differentiated signal we collect.
  jobSequence: z.coerce.number().int().min(1).max(20).optional(),
  hoursWorkedToday: z.coerce.number().min(0).max(24).optional(),
  crewSize: z.coerce.number().int().min(1).max(10).optional(),
  startHour: z.coerce.number().int().min(0).max(23).optional(),
  notes: z.string().max(1000).optional(),
  /**
   * Door to door. Was sent by the form and silently dropped here, because
   * the schema did not list it — and it is the one number the time
   * constants are waiting for.
   */
  onSiteMinutes: z.coerce.number().int().min(1).max(1440).optional(),
  /** The stored analyses to read `predicted` and the after-scan from, on the server. */
  analysisId: z.string().max(64).optional(),
  afterAnalysisId: z.string().max(64).optional(),
  /** The blind rating, when the screen used it. See lib/vision/labeling.ts. */
  labeling: z
    .object({
      protocol: z.literal(LABEL_PROTOCOL),
      levels: z.array(levelsSchema).max(40),
      startedAt: z.string().datetime(),
      revealedAt: z.string().datetime(),
      byVoice: z.number().int().min(0).max(10_000),
    })
    .optional(),
});

/**
 * Saves a field-captured training sample.
 *
 * Requires a signed-in pro or admin — samples must be traceable to whoever
 * captured them, both to weight the label's reliability and because an
 * anonymous submission endpoint would let anyone poison the training set.
 */
export async function POST(req: Request) {
  const jar = await cookies();
  const [proSession, adminSession] = await Promise.all([
    verifyProSession(jar.get(PRO_SESSION_COOKIE)?.value),
    verifySessionToken(jar.get(SESSION_COOKIE)?.value),
  ]);

  const capturedBy = proSession?.proId ?? adminSession?.email;
  if (!capturedBy) {
    return NextResponse.json({ error: 'Please sign in to capture samples.' }, { status: 401 });
  }

  const parsed = schema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid sample' },
      { status: 422 },
    );
  }

  const data = parsed.data;

  // The prediction a label is judged against is the one the engine stored —
  // with the model, prompt and raw scores behind it — not whatever the phone
  // sends back. The phone's copy is the fallback for an analysis this server
  // no longer has (an instance restarted without a database).
  const stored = data.analysisId ? await getVisionAnalysis(data.analysisId) : null;
  const predicted = (stored?.analysis ?? data.predicted) as PropertyAnalysis;
  const storedAfter = data.afterAnalysisId ? await getVisionAnalysis(data.afterAnalysisId) : null;
  const afterAnalysis = (storedAfter?.analysis ?? data.afterAnalysis) as PropertyAnalysis | undefined;
  let corrected = data.corrected as unknown as PropertyAnalysis;

  // The label is the levels; the scores are derived from them here, the same
  // way the screen derived them, and the agreement from the stored prediction.
  let labeling: LabelingRecord | undefined;
  if (data.labeling) {
    const applied = applyBlindLabel(predicted, corrected, {
      levels: data.labeling.levels as CompleteLevels[],
      startedAt: data.labeling.startedAt,
      revealedAt: data.labeling.revealedAt,
      byVoice: data.labeling.byVoice,
    });
    if ('error' in applied) return NextResponse.json({ error: applied.error }, { status: 422 });
    corrected = applied.corrected;
    labeling = applied.labeling;
  }

  // Quality is derived server-side from the corrected before-state and the
  // after-walkthrough, so the score can't be inflated by the client.
  let quality: ReturnType<typeof assessQuality> | null = null;
  if (afterAnalysis) {
    quality = assessQuality(corrected as never, afterAnalysis as never);
  }

  const id = await saveTrainingSample({
    capturedBy,
    serviceSlug: data.serviceSlug,
    city: data.city,
    propertyType: data.propertyType,
    consentName: data.consentName,
    consentTraining: data.consentTraining,
    frameCount: data.frameCount,
    predicted,
    corrected,
    afterAnalysis,
    qualityScore: quality?.score,
    actualMinutes: data.actualMinutes,
    onSiteMinutes: data.onSiteMinutes,
    jobSequence: data.jobSequence,
    hoursWorkedToday: data.hoursWorkedToday,
    crewSize: data.crewSize,
    startHour: data.startHour,
    notes: data.notes,
    analysisId: stored ? stored.id : undefined,
    labeling,
  });

  return NextResponse.json({ ok: true, id, quality, agreement: labeling?.agreement ?? null });
}
