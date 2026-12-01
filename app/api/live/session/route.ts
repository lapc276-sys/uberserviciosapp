import { NextResponse } from 'next/server';
import { z } from 'zod';
import { LANGS } from '@/lib/capture/lang';
import { rateLimit, clientIp } from '@/lib/rate-limit';
import {
  LIVE_PER_IP,
  LIVE_PER_IP_WINDOW_MS,
  createLiveSession,
  dailyLimit,
  liveEnabled,
} from '@/lib/live/session';

/**
 * /api/live/session — the live conversation's key.
 *
 * GET says whether there is a live conversation to offer at all, so the
 * planning screen shows the switch only when it can work. POST opens one: a
 * short-lived secret the phone uses to talk to OpenAI directly.
 *
 * Like /api/vision/scout, it never returns an error the caller has to handle.
 * Every "no" — switched off, too many today, OpenAI refused — is a
 * walkthrough that runs on the phone's own voice, which is a good
 * walkthrough. The reason is logged here, not shown to the customer.
 */

export const runtime = 'nodejs';
export const maxDuration = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

const NO_STORE = { 'Cache-Control': 'no-store' };

const schema = z.object({ lang: z.enum(LANGS).optional() });

export async function GET() {
  return NextResponse.json({ available: liveEnabled() }, { headers: NO_STORE });
}

export async function POST(req: Request) {
  if (!liveEnabled()) return NextResponse.json({ ok: false }, { headers: NO_STORE });

  if (!rateLimit(`live:${clientIp(req)}`, LIVE_PER_IP, LIVE_PER_IP_WINDOW_MS).allowed) {
    return NextResponse.json({ ok: false }, { headers: NO_STORE });
  }
  const perDay = dailyLimit();
  if (perDay === 0 || !rateLimit('live:day', perDay, DAY_MS).allowed) {
    console.warn('[live] daily limit reached; walkthroughs continue on the phone voice');
    return NextResponse.json({ ok: false }, { headers: NO_STORE });
  }

  const parsed = schema.safeParse(await req.json().catch(() => ({})));
  const lang = parsed.success ? (parsed.data.lang ?? 'es') : 'es';

  const session = await createLiveSession(lang);
  if (!session.ok) return NextResponse.json({ ok: false }, { headers: NO_STORE });
  return NextResponse.json(
    { ok: true, key: session.key, expiresAt: session.expiresAt, transcribed: session.transcribed },
    { headers: NO_STORE },
  );
}
