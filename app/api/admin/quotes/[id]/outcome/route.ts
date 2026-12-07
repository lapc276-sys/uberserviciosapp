import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { SESSION_COOKIE, can, verifySessionToken } from '@/lib/auth';
import { addQuoteEvent, OWNER_KINDS } from '@/lib/outcomes/events';
import { visionAnalysisExists } from '@/lib/data';

export const runtime = 'nodejs';

/**
 * The owner's word on a quote: the customer took it or not, was happy or
 * not — what happened in WhatsApp, where the app cannot see. A new row every
 * time (lib/outcomes/events.ts): changing your mind leaves the history.
 */

const schema = z.object({
  kind: z.enum(OWNER_KINDS as [string, ...string[]]),
  note: z.string().max(2000).optional(),
});

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const jar = await cookies();
  const session = await verifySessionToken(jar.get(SESSION_COOKIE)?.value);
  if (!session || !can(session.role, 'bookings:manage')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid_request' }, { status: 422 });
  if (!(await visionAnalysisExists(id))) return NextResponse.json({ error: 'unknown_quote' }, { status: 404 });

  const saved = await addQuoteEvent({
    analysisId: id,
    kind: parsed.data.kind as (typeof OWNER_KINDS)[number],
    by: 'owner',
    note: parsed.data.note,
  });
  return NextResponse.json({ ok: true, event: saved });
}
