'use client';

import { useRef, useState } from 'react';
import {
  Upload, Loader2, Check, ArrowRight, ArrowLeft, ShieldCheck,
  Clock, AlertTriangle, Plus, Trash2, Mic, Eye,
} from 'lucide-react';
import { extractFrames, readImages, thumbnailsFor, DEFAULT_FRAME_COUNT } from '@/lib/vision/frames';
import { formatDuration } from '@/lib/vision/estimate';
import {
  SOIL_DIMENSIONS, ROOM_TYPES, ROOM_LABELS, EMPTY_SOIL,
  type PropertyAnalysis, type RoomAnalysis, type RoomType, type SoilDimension,
} from '@/lib/vision/types';
import { VoiceControl } from '@/components/pilot/VoiceControl';
import { LiveCapture } from '@/components/capture/LiveCapture';
import { GuidedCapture } from '@/components/capture/GuidedCapture';
import type { CaptureStep } from '@/lib/capture/guide';
import { readJson } from '@/lib/http';
import { THUMBNAIL_EDGE_PX } from '@/lib/vision/archive';
import { RoomSize } from '@/components/pilot/RoomSize';
import { APPA_LEVELS, WEAR_RULE_ES } from '@/lib/vision/appa';
import {
  LABEL_PROTOCOL, LEVELS, agreement as agreementOf, isComplete, levelFromSpoken, levelOf, pairRooms,
  ratedCount, soilFromLevels, type Agreement, type CompleteLevels, type Level, type RoomLevels,
} from '@/lib/vision/labeling';
import type { VoiceCommand } from '@/lib/vision/voice-commands';
import { services } from '@/lib/config/services';
import { cities } from '@/lib/config/cities';
import { CrewPlanView } from '@/components/vision/CrewPlanView';

/**
 * Field capture tool for real jobs.
 *
 * The point is not to collect footage — it's to collect *corrections*. The
 * model makes a guess, the person standing in the room fixes it, and that pair
 * is what makes the engine better. Built phone-first because it's used
 * one-handed, standing in someone's kitchen.
 */

type Step = 'setup' | 'consent' | 'capture' | 'correct' | 'after' | 'wrap' | 'done';

/** What the crew reads on the rating buttons. */
const DIM_ES: Record<SoilDimension, string> = {
  dust: 'Polvo',
  grease: 'Grasa',
  stains: 'Manchas',
  clutter: 'Desorden',
  hair: 'Pelo',
  trash: 'Basura',
  mold: 'Moho',
};

const STEPS: { id: Step; label: string }[] = [
  { id: 'setup', label: 'Job' },
  { id: 'consent', label: 'Consent' },
  { id: 'capture', label: 'Scan' },
  { id: 'correct', label: 'Correct' },
  { id: 'after', label: 'After' },
  { id: 'wrap', label: 'Wrap' },
];

export function PilotCapture({ capturedBy }: { capturedBy: string }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const afterInputRef = useRef<HTMLInputElement>(null);

  const [step, setStep] = useState<Step>('setup');
  const [serviceSlug, setServiceSlug] = useState('deep-cleaning');
  const [city, setCity] = useState(cities[0].name);
  const [propertyType, setPropertyType] = useState('residential');

  const [consentName, setConsentName] = useState('');
  const [consentGiven, setConsentGiven] = useState(false);
  const [consentTraining, setConsentTraining] = useState(false);

  const [busy, setBusy] = useState<'frames' | 'analyzing' | 'saving' | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: DEFAULT_FRAME_COUNT });
  const [error, setError] = useState('');

  const [frameCount, setFrameCount] = useState(0);
  const [predicted, setPredicted] = useState<PropertyAnalysis | null>(null);
  /** The stored analyses, so the server reads the prediction itself instead of trusting this copy. */
  const [analysisId, setAnalysisId] = useState('');
  const [afterAnalysisId, setAfterAnalysisId] = useState('');
  const [rooms, setRooms] = useState<RoomAnalysis[]>([]);
  /**
   * The blind rating — see lib/vision/labeling.ts. One entry per room in
   * `rooms`, chosen with the model's numbers off screen. Once `revealed`, it
   * is the label and nothing on this screen changes it.
   */
  const [levels, setLevels] = useState<RoomLevels[]>([]);
  const [revealed, setRevealed] = useState(false);
  const [ratingStartedAt, setRatingStartedAt] = useState('');
  const [revealedAt, setRevealedAt] = useState('');
  const [byVoice, setByVoice] = useState(0);
  const [savedAgreement, setSavedAgreement] = useState<Agreement | null>(null);
  const [activeRoom, setActiveRoom] = useState(0);
  /** Which slider was last moved, so only its rubric wording is shown. */
  const [touched, setTouched] = useState<{ room: number; dim: string } | null>(null);
  const [afterAnalysis, setAfterAnalysis] = useState<PropertyAnalysis | null>(null);
  /**
   * The plan the "before" pass walked, replayed for the "after".
   *
   * A quality score is the difference between two readings of the same
   * surface. Letting someone film the finished job freehand produces a photo
   * of whatever caught their eye, and subtracting that from "inside the
   * microwave" measures nothing.
   */
  const [capturePlan, setCapturePlan] = useState<CaptureStep[] | null>(null);
  const [quality, setQuality] = useState<{ score: number; verdict: string; summary: string } | null>(null);
  const [actualMinutes, setActualMinutes] = useState('');
  const [onSiteMinutes, setOnSiteMinutes] = useState('');
  const [jobSequence, setJobSequence] = useState('1');
  const [hoursWorkedToday, setHoursWorkedToday] = useState('0');
  const [crewSize, setCrewSize] = useState('1');
  const [notes, setNotes] = useState('');
  const [savedId, setSavedId] = useState('');

  async function handleFiles(files: FileList | null, phase: 'before' | 'after' = 'before') {
    if (!files?.length) return;
    setError('');
    try {
      const list = Array.from(files);
      setBusy('frames');
      const frames = list[0].type.startsWith('video/')
        ? await extractFrames(list[0], { onProgress: (done, total) => setProgress({ done, total }) })
        : await readImages(list);
      await analyzeFrames(frames, phase);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
      setBusy(null);
    }
  }

  /** Shared by the guided walkthrough, the live camera and the file picker. */
  async function analyzeFrames(
    frames: string[],
    phase: 'before' | 'after' = 'before',
    captions?: string[],
  ) {
    setError('');
    try {
      if (phase === 'before') setFrameCount(frames.length);
      setBusy('analyzing');

      // Only built when the customer actually agreed. Generating them anyway
      // and letting the server decide would put images the customer refused
      // onto the wire, which is the wrong side of the decision to be on.
      const archive = consentTraining ? await thumbnailsFor(frames, THUMBNAIL_EDGE_PX) : undefined;

      const res = await fetch('/api/vision/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          frames,
          captions,
          archiveFrames: archive,
          consentTraining,
          serviceSlug,
          city,
          // Not a price a customer was offered: kept off the quote → outcome dashboard.
          purpose: 'pilot',
        }),
      });
      const { data, failure } = await readJson<any>(res);
      if (failure || !data) {
        setError(failure ?? 'Analysis failed.');
        return;
      }
      if (!res.ok) {
        setError(data.error ?? 'Analysis failed.');
        return;
      }
      if (phase === 'after') {
        setAfterAnalysis(data.analysis);
        setAfterAnalysisId(data.id ?? '');
        setStep('wrap');
      } else {
        setPredicted(data.analysis);
        setAnalysisId(data.id ?? '');
        // Deep copy so corrections never mutate the prediction we compare
        // against, and each room remembers which of the model's it is.
        const copy: RoomAnalysis[] = JSON.parse(JSON.stringify(data.analysis.rooms));
        setRooms(copy.map((r, i) => ({ ...r, aiIndex: i })));
        setLevels(copy.map(() => ({})));
        setRevealed(false);
        setRatingStartedAt(new Date().toISOString());
        setRevealedAt('');
        setByVoice(0);
        setTouched(null);
        setActiveRoom(0);
        setStep('correct');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setBusy(null);
    }
  }

  function setLevel(roomIndex: number, dim: SoilDimension, level: Level, voice = false) {
    if (revealed) return;
    setTouched({ room: roomIndex, dim });
    setLevels((prev) => prev.map((l, i) => (i === roomIndex ? { ...l, [dim]: level } : l)));
    if (voice) setByVoice((n) => n + 1);
  }

  const allRated = rooms.length > 0 && levels.length === rooms.length && levels.every((l) => isComplete(l));
  const missing = rooms.length * SOIL_DIMENSIONS.length - levels.reduce((sum, l) => sum + ratedCount(l), 0);

  function reveal() {
    if (!allRated || revealed) return;
    setRevealed(true);
    setRevealedAt(new Date().toISOString());
    setTouched(null);
  }

  /** The comparison, once the label is fixed. The server recomputes it from the stored prediction. */
  const comparison =
    revealed && predicted
      ? agreementOf(
          pairRooms(predicted.rooms, rooms).flatMap(({ model, index }) =>
            isComplete(levels[index]) ? [{ model: model.soil, person: levels[index] as CompleteLevels }] : [],
          ),
        )
      : null;

  /** Undefined clears the measurement, which is different from a zero area. */
  function updateArea(roomIndex: number, sqft: number | undefined) {
    setRooms((prev) => prev.map((r, i) => (i === roomIndex ? { ...r, areaSqft: sqft } : r)));
  }

  function updateRoomType(roomIndex: number, type: RoomType) {
    if (revealed) return;
    setRooms((prev) =>
      prev.map((r, i) => (i === roomIndex ? { ...r, type, label: ROOM_LABELS[type] } : r)),
    );
  }

  function addRoom() {
    if (revealed) return;
    setRooms((prev) => [
      ...prev,
      {
        type: 'bedroom',
        label: 'Bedroom (added)',
        confidence: 1,
        objects: [],
        soil: { ...EMPTY_SOIL },
        condition: 'good',
        estimatedMinutes: 0,
        aiIndex: null,
      },
    ]);
    setLevels((prev) => [...prev, {}]);
  }

  function removeRoom(index: number) {
    if (revealed) return;
    setRooms((prev) => prev.filter((_, i) => i !== index));
    setLevels((prev) => prev.filter((_, i) => i !== index));
    setActiveRoom((a) => Math.max(0, a >= index ? a - 1 : a));
  }

  /**
   * Applies a spoken command. Commands with no room named act on the room
   * currently in focus, so you can walk through a house saying levels without
   * naming the room every time. "grasa tres" is level 3; the old "grasa
   * ochenta" still lands on the level 80 falls in. Nothing spoken changes the
   * label once the model has been shown.
   */
  function handleVoice(command: VoiceCommand) {
    const targetIndex =
      'roomType' in command && command.roomType ? rooms.findIndex((r) => r.type === command.roomType) : activeRoom;
    const index = targetIndex >= 0 ? targetIndex : activeRoom;

    switch (command.kind) {
      case 'set':
        if (revealed || !rooms[index]) return;
        setActiveRoom(index);
        setLevel(index, command.dimension, levelFromSpoken(command.value), true);
        return;
      case 'clearRoom':
        if (revealed || !rooms[index]) return;
        setActiveRoom(index);
        setLevels((prev) =>
          prev.map((l, i) => (i === index ? (Object.fromEntries(SOIL_DIMENSIONS.map((d) => [d, 1])) as CompleteLevels) : l)),
        );
        setByVoice((n) => n + SOIL_DIMENSIONS.length);
        return;
      case 'measure':
        if (!rooms[index]) return;
        setActiveRoom(index);
        updateArea(index, command.sqft);
        return;
      case 'remove':
        removeRoom(index);
        return;
      case 'next':
        setActiveRoom((a) => Math.min(a + 1, rooms.length - 1));
        return;
      case 'prev':
        setActiveRoom((a) => Math.max(a - 1, 0));
        return;
      case 'done':
        if (!revealed) reveal();
        else if (rooms.length > 0) setStep('after');
        return;
    }
  }

  async function submit() {
    const minutes = Number(actualMinutes);
    if (!minutes || minutes < 1) {
      setError('Enter how many minutes the job actually took.');
      return;
    }
    if (!allRated || !revealed) {
      setError('Califica todos los cuartos antes de guardar.');
      return;
    }
    // The scores follow from the levels, exactly as the server derives them.
    const correctedRooms = rooms.map((r, i) => {
      const model = typeof r.aiIndex === 'number' ? predicted?.rooms[r.aiIndex] : undefined;
      return { ...r, soil: soilFromLevels(levels[i] as CompleteLevels, model?.soil) };
    });
    setBusy('saving');
    setError('');
    try {
      const res = await fetch('/api/pilot/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceSlug,
          city,
          propertyType,
          consentName,
          consentTraining,
          frameCount,
          analysisId: analysisId || undefined,
          afterAnalysisId: afterAnalysisId || undefined,
          predicted,
          corrected: { ...predicted, rooms: correctedRooms },
          afterAnalysis: afterAnalysis ?? undefined,
          labeling: {
            protocol: LABEL_PROTOCOL,
            levels,
            startedAt: ratingStartedAt,
            revealedAt,
            byVoice,
          },
          actualMinutes: minutes,
          onSiteMinutes: Number(onSiteMinutes) || undefined,
          jobSequence: Number(jobSequence) || undefined,
          hoursWorkedToday: Number(hoursWorkedToday) || undefined,
          crewSize: Number(crewSize) || 1,
          startHour: new Date().getHours(),
          notes: notes || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Could not save the sample.');
        return;
      }
      setSavedId(data.id);
      if (data.quality) setQuality(data.quality);
      setSavedAgreement(data.agreement ?? null);
      setStep('done');
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setBusy(null);
    }
  }

  function resetForNextJob() {
    setStep('setup');
    setConsentName('');
    setConsentGiven(false);
    setConsentTraining(false);
    setPredicted(null);
    setAnalysisId('');
    setAfterAnalysisId('');
    setRooms([]);
    setLevels([]);
    setRevealed(false);
    setRatingStartedAt('');
    setRevealedAt('');
    setByVoice(0);
    setSavedAgreement(null);
    setActiveRoom(0);
    setAfterAnalysis(null);
    setQuality(null);
    setActualMinutes('');
    setOnSiteMinutes('');
    setNotes('');
    setSavedId('');
    setFrameCount(0);
  }

  // ── Done ──────────────────────────────────────────────────────────────────
  if (step === 'done') {
    const shown = savedAgreement ?? comparison;
    // Against door to door when it was recorded: that is what the estimate
    // predicts. Task minutes run 20-40% under it.
    const onSite = Number(onSiteMinutes) || 0;
    const reference = onSite || Number(actualMinutes);

    return (
      <div className="rounded-3xl border bg-white p-7 text-center shadow-lift dark:bg-ink-soft">
        <span className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-emerald-50 text-emerald-600 dark:bg-emerald-950/40">
          <Check className="h-7 w-7" />
        </span>
        <h2 className="mt-5 text-2xl font-semibold">Sample saved</h2>
        <p className="mt-2 text-slate-600 dark:text-slate-300">
          The engine just learned from this job.
        </p>
        <div className="mt-6 space-y-2 rounded-2xl bg-slate-50 p-4 text-left text-sm dark:bg-white/5">
          <Row label="Predicted time" value={formatDuration(predicted?.totalMinutes ?? 0)} />
          <Row label="Actual time" value={formatDuration(Number(actualMinutes))} />
          {onSite > 0 && <Row label="Puerta a puerta" value={formatDuration(onSite)} />}
          <Row
            label={onSite > 0 ? 'Diferencia (puerta a puerta)' : 'Time miss'}
            value={`${Math.abs((predicted?.totalMinutes ?? 0) - reference)} min`}
          />
          {shown && shown.rated > 0 && (
            <Row
              label="Mismo nivel que la IA"
              value={`${Math.round((shown.exact / shown.rated) * 100)}% · ±1: ${Math.round((shown.withinOne / shown.rated) * 100)}%`}
            />
          )}
          {quality && <Row label="Quality score" value={`${quality.score}/100`} />}
          <Row label="Sample" value={savedId} />
        </div>
        {quality && (
          <p className="mt-4 rounded-xl bg-brand-50 px-4 py-3 text-left text-sm text-brand-900 dark:bg-brand-950/30 dark:text-brand-200">
            {quality.summary}
          </p>
        )}
        <button
          onClick={resetForNextJob}
          className="mt-6 inline-flex h-12 w-full items-center justify-center gap-2 rounded-full bg-brand-600 text-sm font-medium text-white hover:bg-brand-700"
        >
          Capture next job
        </button>
      </div>
    );
  }

  const stepIndex = STEPS.findIndex((s) => s.id === step);

  return (
    <div>
      {/* Progress */}
      <div className="mb-6 flex items-center gap-1.5">
        {STEPS.map((s, i) => (
          <div key={s.id} className="flex flex-1 items-center gap-1.5">
            <span
              className={`grid h-7 w-7 shrink-0 place-items-center rounded-full text-xs font-semibold ${
                i <= stepIndex ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-400 dark:bg-white/5'
              }`}
            >
              {i < stepIndex ? <Check className="h-3.5 w-3.5" /> : i + 1}
            </span>
            {i < STEPS.length - 1 && (
              <span className={`h-px flex-1 ${i < stepIndex ? 'bg-brand-600' : 'bg-slate-200 dark:bg-white/10'}`} />
            )}
          </div>
        ))}
      </div>

      <div className="rounded-3xl border bg-white p-6 shadow-soft dark:bg-white/[0.03]">
        {/* ── Setup ─────────────────────────────────────────────────────── */}
        {step === 'setup' && (
          <div className="space-y-5">
            <h2 className="text-xl font-semibold">What job is this?</h2>
            <div>
              <label className="text-sm font-medium">Service</label>
              <select
                value={serviceSlug}
                onChange={(e) => setServiceSlug(e.target.value)}
                className="mt-2 w-full rounded-xl border bg-white px-4 py-3 text-base outline-none focus:border-brand-400 dark:bg-white/5"
              >
                {services.map((s) => (
                  <option key={s.slug} value={s.slug}>{s.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-sm font-medium">City</label>
              <select
                value={city}
                onChange={(e) => setCity(e.target.value)}
                className="mt-2 w-full rounded-xl border bg-white px-4 py-3 text-base outline-none focus:border-brand-400 dark:bg-white/5"
              >
                {cities.map((c) => <option key={c.slug}>{c.name}</option>)}
              </select>
            </div>
            <div>
              <label className="text-sm font-medium">Property</label>
              <div className="mt-2 flex gap-2">
                {['residential', 'commercial'].map((t) => (
                  <button
                    key={t}
                    onClick={() => setPropertyType(t)}
                    className={`flex-1 rounded-xl border py-3 text-sm capitalize transition-all ${
                      propertyType === t ? 'border-brand-500 bg-brand-50/50 dark:bg-brand-950/20' : ''
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>
            <NextButton onClick={() => setStep('consent')} />
          </div>
        )}

        {/* ── Consent ───────────────────────────────────────────────────── */}
        {step === 'consent' && (
          <div className="space-y-5">
            <div className="flex items-start gap-3 rounded-2xl bg-amber-50 p-4 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0" />
              <p>
                Ask the customer before recording. Footage of someone’s home without permission can’t be used —
                not for the model, not for anything.
              </p>
            </div>
            <h2 className="text-xl font-semibold">Customer permission</h2>
            <div>
              <label className="text-sm font-medium">Who gave permission?</label>
              <input
                value={consentName}
                onChange={(e) => setConsentName(e.target.value)}
                placeholder="Customer name"
                className="mt-2 w-full rounded-xl border bg-white px-4 py-3 text-base outline-none focus:border-brand-400 dark:bg-white/5"
              />
            </div>
            <label className="flex items-start gap-3 rounded-xl border p-4 text-sm">
              <input
                type="checkbox"
                checked={consentGiven}
                onChange={(e) => setConsentGiven(e.target.checked)}
                className="mt-0.5 h-5 w-5 shrink-0 accent-brand-600"
              />
              <span>The customer agreed to a video walkthrough for this quote.</span>
            </label>
            <label className="flex items-start gap-3 rounded-xl border p-4 text-sm">
              <input
                type="checkbox"
                checked={consentTraining}
                onChange={(e) => setConsentTraining(e.target.checked)}
                className="mt-0.5 h-5 w-5 shrink-0 accent-brand-600"
              />
              <span>
                They also agreed it may be used to improve our estimating system.
                <span className="mt-0.5 block text-xs text-slate-400">
                  Optional. Without this the sample is used for this job only.
                </span>
              </span>
            </label>
            <div className="flex gap-3">
              <BackButton onClick={() => setStep('setup')} />
              <NextButton onClick={() => setStep('capture')} disabled={!consentGiven || consentName.trim().length < 2} />
            </div>
          </div>
        )}

        {/* ── Capture ───────────────────────────────────────────────────── */}
        {step === 'capture' && (
          <div className="space-y-5">
            <h2 className="text-xl font-semibold">Scan the space</h2>
            <input
              ref={inputRef}
              type="file"
              accept="video/*,image/*"
              multiple
              capture="environment"
              className="hidden"
              onChange={(e) => handleFiles(e.target.files)}
            />
            {busy ? (
              <div className="py-10 text-center">
                <Loader2 className="mx-auto h-8 w-8 animate-spin text-brand-600" />
                <p className="mt-4 font-medium">
                  {busy === 'frames' ? `Reading frame ${progress.done} of ${progress.total}` : 'Analyzing…'}
                </p>
              </div>
            ) : (
              <>
                <GuidedCapture
                  serviceSlug={serviceSlug}
                  greet={false}
                  onPlan={setCapturePlan}
                  onComplete={({ frames, captions }) => analyzeFrames(frames, 'before', captions)}
                  fallback={
                    <button
                      onClick={() => inputRef.current?.click()}
                      className="w-full rounded-2xl border-2 border-dashed p-6 text-center text-sm"
                    >
                      <Upload className="mx-auto h-6 w-6 text-brand-600" />
                      <span className="mt-2 block font-medium">Elegir un vídeo guardado</span>
                    </button>
                  }
                />
                {/* The free-form pass stays available: a pro who already knows
                    the property does not need to be walked through it. */}
                <details className="rounded-xl border p-3">
                  <summary className="cursor-pointer text-sm font-medium">
                    Grabar libre, sin guía
                  </summary>
                  <div className="mt-3">
                    <LiveCapture
                      label="Grabar recorrido libre"
                      onFrames={(frames) => analyzeFrames(frames, 'before')}
                    />
                  </div>
                </details>
                <BackButton onClick={() => setStep('consent')} />
              </>
            )}
          </div>
        )}

        {/* ── Correct ───────────────────────────────────────────────────── */}
        {/* Rated blind: the model's numbers are not on this screen until every
            level is chosen. See lib/vision/labeling.ts for why. */}
        {step === 'correct' && predicted && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-semibold">{revealed ? 'Tú y la IA' : 'Califica cada cuarto'}</h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                {revealed
                  ? 'Lo que marcaste antes de ver a la IA es la etiqueta y ya no se cambia. Si al ver esto cambiarías algo, escríbelo en las notas del final.'
                  : 'Elige el nivel de cada cosa como la ves tú. Lo que dijo la IA se enseña después, para comparar. Sé honesto, no amable.'}
              </p>
              {/* In the open, not under "Qué es cada nivel": the model is told
                  this on every look, so the person has to have read it too. */}
              {!revealed && <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">{WEAR_RULE_ES}</p>}
            </div>

            {predicted.warnings.length > 0 && (
              <div className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{predicted.warnings.join(' · ')}</span>
              </div>
            )}

            {!revealed && <VoiceControl onCommand={handleVoice} currentRoomLabel={rooms[activeRoom]?.label} />}

            {comparison && comparison.rated > 0 && (
              <div className="rounded-2xl bg-slate-50 p-4 text-sm dark:bg-white/5" data-testid="blind-agreement">
                <p className="font-medium">
                  Mismo nivel en {comparison.exact} de {comparison.rated} (
                  {Math.round((comparison.exact / comparison.rated) * 100)}%) · a un nivel o menos:{' '}
                  {Math.round((comparison.withinOne / comparison.rated) * 100)}%
                </p>
                {comparison.worst.length > 0 && (
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Donde más difieren tú y la IA:{' '}
                    {comparison.worst
                      .map((d) => `${DIM_ES[d].toLowerCase()} (la IA lo ve ${comparison.bias[d] > 0 ? 'más sucio' : 'más limpio'})`)
                      .join(', ')}
                    .
                  </p>
                )}
              </div>
            )}

            {rooms.map((room, i) => {
              const model = typeof room.aiIndex === 'number' ? predicted.rooms[room.aiIndex] : undefined;
              const mine = levels[i] ?? {};
              const isActive = i === activeRoom;
              return (
                <div
                  key={i}
                  onClick={() => setActiveRoom(i)}
                  className={`rounded-2xl border p-4 transition-colors ${
                    isActive && !revealed ? 'border-brand-400 bg-brand-50/30 dark:bg-brand-950/10' : ''
                  }`}
                >
                  {isActive && !revealed && (
                    <p className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-brand-100 px-2.5 py-0.5 text-xs font-medium text-brand-700 dark:bg-brand-950/50 dark:text-brand-300">
                      <Mic className="h-3 w-3" /> La voz califica este cuarto
                    </p>
                  )}
                  <div className="flex items-center gap-2">
                    <select
                      value={room.type}
                      disabled={revealed}
                      onChange={(e) => updateRoomType(i, e.target.value as RoomType)}
                      className="flex-1 rounded-lg border bg-white px-3 py-2 text-sm font-medium outline-none focus:border-brand-400 disabled:opacity-80 dark:bg-white/5"
                    >
                      {ROOM_TYPES.map((t) => (
                        <option key={t} value={t}>{ROOM_LABELS[t]}</option>
                      ))}
                    </select>
                    {!revealed && (
                      <button
                        onClick={() => removeRoom(i)}
                        title="Quitar: la IA vio un cuarto que no existe"
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border text-slate-400 hover:text-red-500"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </div>

                  <RoomSize value={room.areaSqft} onChange={(sqft) => updateArea(i, sqft)} />

                  {!revealed && (
                    <p className="mt-3 text-xs text-slate-400">
                      {ratedCount(mine)} de {SOIL_DIMENSIONS.length} calificadas
                    </p>
                  )}

                  <div className="mt-3 space-y-3">
                    {SOIL_DIMENSIONS.map((dim) => {
                      const chosen = mine[dim];
                      const theirs = model ? levelOf(model.soil[dim] ?? 0) : undefined;
                      const gap = revealed && chosen !== undefined && theirs !== undefined ? Math.abs(theirs - chosen) : 0;
                      return (
                        <div key={dim} data-testid={`rate-${i}-${dim}`}>
                          <div className="flex items-center justify-between text-xs">
                            <span className="text-slate-600 dark:text-slate-300">{DIM_ES[dim]}</span>
                            {revealed && (
                              <span
                                data-testid={`ai-${i}-${dim}`}
                                className={
                                  gap >= 2 ? 'font-semibold text-red-600' : gap === 1 ? 'font-medium text-amber-600' : 'text-slate-400'
                                }
                              >
                                {model ? `IA: nivel ${theirs} (${model.soil[dim] ?? 0})` : 'la IA no vio este cuarto'}
                              </span>
                            )}
                          </div>
                          <div className="mt-1 grid grid-cols-5 gap-1.5" role="radiogroup" aria-label={DIM_ES[dim]}>
                            {LEVELS.map((lv) => (
                              <button
                                key={lv}
                                type="button"
                                role="radio"
                                aria-checked={chosen === lv}
                                disabled={revealed}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setActiveRoom(i);
                                  setLevel(i, dim, lv);
                                }}
                                className={`h-10 rounded-lg border text-sm font-medium transition-colors disabled:cursor-default ${
                                  chosen === lv
                                    ? 'border-brand-600 bg-brand-600 text-white'
                                    : 'bg-white text-slate-600 dark:bg-white/5 dark:text-slate-300'
                                } ${revealed && theirs === lv && chosen !== lv ? 'ring-2 ring-amber-400' : ''}`}
                              >
                                {lv}
                              </button>
                            ))}
                          </div>
                          {/* The rubric for the one just chosen, not all 28: the
                              words are what keep two raters on the same level. */}
                          {!revealed && touched?.room === i && touched.dim === dim && chosen !== undefined && (
                            <p className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                              <span className="font-medium">Nivel {chosen}</span> — {APPA_LEVELS[chosen - 1].observableEs}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {!revealed && (
              <>
                <button
                  onClick={addRoom}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-dashed py-3 text-sm text-slate-500 hover:border-brand-400 hover:text-brand-600"
                >
                  <Plus className="h-4 w-4" /> Añadir un cuarto que la IA no vio
                </button>
                <details className="rounded-xl border p-3 text-xs">
                  <summary className="cursor-pointer font-medium">Qué es cada nivel</summary>
                  <ol className="mt-2 space-y-1.5 text-slate-600 dark:text-slate-300">
                    {APPA_LEVELS.map((l) => (
                      <li key={l.level}>
                        <span className="font-medium">Nivel {l.level}</span> — {l.observableEs}
                      </li>
                    ))}
                  </ol>
                </details>
              </>
            )}

            {/* The plan for the job about to start, once the rating is done: it
                names the products the model chose, which would give its answer
                away. No minutes on it — the job is about to be timed. */}
            {revealed && predicted.crewPlan && (
              <div className="rounded-2xl border p-4 dark:border-white/10">
                <CrewPlanView plan={predicted.crewPlan} showTimes={false} />
              </div>
            )}

            <div className="flex gap-3">
              <BackButton onClick={() => setStep('capture')} />
              {revealed ? (
                <NextButton onClick={() => setStep('after')} disabled={rooms.length === 0} />
              ) : (
                <button
                  onClick={reveal}
                  disabled={!allRated}
                  data-testid="reveal"
                  className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-full bg-brand-600 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-40"
                >
                  <Eye className="h-4 w-4" /> {allRated ? 'Ver lo que dijo la IA' : `Faltan ${missing}`}
                </button>
              )}
            </div>
          </div>
        )}

        {/* ── After ─────────────────────────────────────────────────────── */}
        {step === 'after' && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-semibold">Scan the finished job</h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                Same rooms, same order if you can. This measures how much actually improved — proof for the
                customer, and a quality score you can’t fake.
              </p>
            </div>

            <input
              ref={afterInputRef}
              type="file"
              accept="video/*,image/*"
              multiple
              capture="environment"
              className="hidden"
              onChange={(e) => handleFiles(e.target.files, 'after')}
            />

            {busy ? (
              <div className="py-10 text-center">
                <Loader2 className="mx-auto h-8 w-8 animate-spin text-brand-600" />
                <p className="mt-4 font-medium">
                  {busy === 'frames' ? `Reading frame ${progress.done} of ${progress.total}` : 'Analyzing…'}
                </p>
              </div>
            ) : capturePlan?.length ? (
              <GuidedCapture
                plan={capturePlan}
                serviceSlug={serviceSlug}
                title="Repite el mismo recorrido"
                onComplete={({ frames, captions }) => analyzeFrames(frames, 'after', captions)}
                fallback={
                  <button
                    onClick={() => afterInputRef.current?.click()}
                    className="w-full rounded-2xl border-2 border-dashed p-6 text-center text-sm font-medium"
                  >
                    <Upload className="mx-auto h-6 w-6 text-brand-600" />
                    <span className="mt-2 block">Subir un vídeo del después</span>
                  </button>
                }
              />
            ) : (
              <>
                <button
                  onClick={() => afterInputRef.current?.click()}
                  className="w-full rounded-2xl border-2 border-dashed p-10 text-center transition-colors hover:border-brand-400"
                >
                  <Upload className="mx-auto h-8 w-8 text-brand-600" />
                  <span className="mt-3 block font-medium">Record the after</span>
                  <span className="mt-1 block text-sm text-slate-500 dark:text-slate-400">
                    Walk the same route once you’re done
                  </span>
                </button>
                <div className="flex gap-3">
                  <BackButton onClick={() => setStep('correct')} />
                  <button
                    onClick={() => setStep('wrap')}
                    className="inline-flex h-12 flex-1 items-center justify-center rounded-full border text-sm font-medium text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-white/5"
                  >
                    Skip for now
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* ── Wrap up ───────────────────────────────────────────────────── */}
        {step === 'wrap' && (
          <div className="space-y-5">
            <h2 className="text-xl font-semibold">How long did it take?</h2>

            {afterAnalysis && (
              <p className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300">
                After-walkthrough captured — quality score will be calculated on save.
              </p>
            )}
            {/*
              No prediction on this screen. It used to sit right above the
              boxes below, and a time typed under "the AI predicted 3 h" drifts
              towards 3 h. The comparison is on the next screen, after saving.
            */}
            {/*
              Two numbers, not one.

              This was a single "actual minutes" box, and nobody could say
              which quantity it held. A stopwatch run per task measures the
              tasks; an invoice covers arriving to leaving. Those differ by
              20-40% in cleaning — travel between rooms, unpacking supplies,
              moving furniture, setup and teardown — and the model predicts the
              second one. Comparing it against the first made every job look
              wildly overestimated, which is exactly the conclusion that nearly
              got the time constants cut in half.
            */}
            <div>
              <label className="text-sm font-medium" htmlFor="task-min">
                Time on the tasks
              </label>
              <div className="mt-2 flex items-center gap-2">
                <Clock className="h-5 w-5 text-slate-400" />
                <input
                  id="task-min"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={1440}
                  value={actualMinutes}
                  onChange={(e) => setActualMinutes(e.target.value)}
                  placeholder="e.g. 145"
                  className="flex-1 rounded-xl border bg-white px-4 py-3 text-base outline-none focus:border-brand-400 dark:bg-white/5"
                />
              </div>
              <p className="mt-1.5 text-xs text-slate-400">
                Person-minutes of actual cleaning. Two cleaners for an hour is 120.
              </p>
            </div>

            <div>
              <label className="text-sm font-medium" htmlFor="site-min">
                Time on site, door to door
              </label>
              <div className="mt-2 flex items-center gap-2">
                <Clock className="h-5 w-5 text-slate-400" />
                <input
                  id="site-min"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={1440}
                  value={onSiteMinutes}
                  onChange={(e) => setOnSiteMinutes(e.target.value)}
                  placeholder="e.g. 190"
                  className="flex-1 rounded-xl border bg-white px-4 py-3 text-base outline-none focus:border-brand-400 dark:bg-white/5"
                />
              </div>
              <p className="mt-1.5 text-xs text-slate-400">
                Arriving to leaving, including setup, moving things and packing up. This is the number
                the estimate is trying to predict.
              </p>
              {Number(onSiteMinutes) > 0 && Number(actualMinutes) > 0 && (
                <p className="mt-1.5 text-xs font-medium text-brand-600 dark:text-brand-400">
                  Overhead:{' '}
                  {Math.round(
                    ((Number(onSiteMinutes) - Number(actualMinutes)) / Number(onSiteMinutes)) * 100,
                  )}
                  % of the visit
                </p>
              )}
            </div>

            {/*
              Operator context. Cheap to answer, and it captures variance that
              no amount of looking at the room can explain — the same bathroom
              is a different job on your fourth stop of the day.
            */}
            <div className="rounded-2xl border p-4">
              <p className="text-sm font-medium">About this shift</p>
              <p className="mt-0.5 text-xs text-slate-400">
                Takes five seconds and explains a lot of the timing difference.
              </p>
              <div className="mt-4 grid grid-cols-3 gap-3">
                <SmallField label="Job # today" value={jobSequence} onChange={setJobSequence} min={1} max={20} />
                <SmallField label="Hrs worked" value={hoursWorkedToday} onChange={setHoursWorkedToday} min={0} max={16} step="0.5" />
                <SmallField label="Cleaners" value={crewSize} onChange={setCrewSize} min={1} max={10} />
              </div>
            </div>

            <div>
              <label className="text-sm font-medium">Notes (optional)</label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                placeholder="Anything unusual — pets, hoarding, construction dust…"
                className="mt-2 w-full rounded-xl border bg-white px-4 py-3 text-sm outline-none focus:border-brand-400 dark:bg-white/5"
              />
            </div>
            {error && <p className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-600 dark:bg-red-950/30">{error}</p>}
            <div className="flex gap-3">
              <BackButton onClick={() => setStep('after')} />
              <button
                onClick={submit}
                disabled={busy === 'saving'}
                className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-full bg-brand-600 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-50"
              >
                {busy === 'saving' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                Save sample
              </button>
            </div>
          </div>
        )}

        {error && step !== 'wrap' && (
          <p className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-600 dark:bg-red-950/30">{error}</p>
        )}
      </div>

      <p className="mt-4 text-center text-xs text-slate-400">Capturing as {capturedBy}</p>
    </div>
  );
}

function NextButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-full bg-brand-600 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-40"
    >
      Continue <ArrowRight className="h-4 w-4" />
    </button>
  );
}

function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="inline-flex h-12 items-center justify-center gap-2 rounded-full border px-5 text-sm font-medium text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-white/5"
    >
      <ArrowLeft className="h-4 w-4" /> Back
    </button>
  );
}

function SmallField({
  label, value, onChange, min, max, step,
}: {
  label: string; value: string; onChange: (v: string) => void; min: number; max: number; step?: string;
}) {
  return (
    <div>
      <label className="text-xs text-slate-500 dark:text-slate-400">{label}</label>
      <input
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 w-full rounded-lg border bg-white px-3 py-2.5 text-base outline-none focus:border-brand-400 dark:bg-white/5"
      />
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-slate-500 dark:text-slate-400">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  );
}
