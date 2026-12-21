'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, Camera, Check, ChevronLeft, ChevronRight, RotateCcw, SkipForward, Mic, AlertTriangle, Loader2, X } from 'lucide-react';
import { encodeToBudget, FRAME_BUDGET_CHARS, TOTAL_BUDGET_CHARS } from '@/lib/vision/frames';
import { LiveConversation, type LiveStatus } from '@/lib/live/controller';
import { liveAvailable, liveConnector } from '@/lib/live/client';
import type { LiveAction, LiveSnapshot, LiveStage } from '@/lib/live/protocol';
import {
  SPACE_TEMPLATES,
  captionFor,
  joinList,
  wordsFor,
  planFrameCount,
  MAX_GUIDED_FRAMES,
  OPEN_WALK_FRAMES,
  SEEN_STEPS,
  openSpace,
  seenObjectsFor,
  stepsFromSeen,
  templateFromSpeech,
  templateKeyOf,
  type CaptureStep,
} from '@/lib/capture/guide';
import type { SeenTag } from '@/lib/vision/tags';
import { SettleWatcher, STILL, difference, signatureOf, spreadPick, type Signature } from '@/lib/capture/scene';
import { SAY, grayOf, isTooDark, panTooFast, sharpnessOf, usablePanFrames } from '@/lib/capture/quality';
import {
  COMMANDS,
  FREQUENCY_LABELS,
  KIDS_LABELS,
  PET_LABELS,
  PRODUCT_LABELS,
  SAY_CHAT,
  SAY_CHOOSE,
  SAY_WAIT,
  TIME_LABELS,
  TOOLS_LABELS,
  WHEN_LABELS,
  parseDepth,
  parseFrequency,
  parseKids,
  parseName,
  parsePets,
  parseProducts,
  parseTools,
  parseWhen,
  parseYesNo,
  spokenQuestion,
  visitNote,
  wantsToContinue,
  wantsToFinishWalk,
  type CleaningFrequency,
  type PetsAnswer,
  type ProductPreference,
  type TimeOfDay,
  type ToolsPreference,
  type VisitDetails,
  type WhenPreference,
} from '@/lib/capture/conversation';
import {
  estimateSpeechMs,
  getRecognition,
  isSpeaking,
  speak,
  stopSpeaking,
  synthesisSupported,
  type SpeechRecognitionLike,
} from '@/lib/speech';
import { COPY } from '@/lib/capture/copy';
import { POINTED_TITLE, POINTED_TITLE_EN, SAY_ROOM_CHECK, aRoom, theSpace } from '@/lib/capture/roomcheck';
import type { RoomType } from '@/lib/vision/types';
import {
  LANGS,
  LANG_NAMES,
  SPEECH_TAG,
  browserLanguages,
  initialLang,
  isLang,
  languageName,
  phoneLanguage,
  type Lang,
} from '@/lib/capture/lang';
import { normalize } from '@/lib/vision/voice-commands';
import { readJson } from '@/lib/http';
import type { RoomQuestion, Answers, RepairRequest } from '@/lib/vision/upsell';
import { REPAIR, depthChoicesFrom, noteFrom, repairNote, repairsFrom } from '@/lib/vision/upsell';

/**
 * A walkthrough the app leads, instead of a video the person guesses at.
 *
 * It is filmed as a video (owner's decision, 29 nov 2026): the camera fills
 * the screen from the moment it opens, a REC counter runs, and nothing on the
 * screen talks about taking photos. Underneath, the moments worth pricing are
 * still picked from the stream as the person points — the model reads stills,
 * and a whole video would be hundreds of megabytes up a phone connection.
 * Nothing of the video is kept or uploaded beyond those moments.
 *
 * It opens like a conversation (owner's decision, 29 nov 2026): hello, your
 * name, which part of the home first. Nobody lists the home beforehand: after
 * each space it asks where to go now, until the person says that is all —
 * each space is given its share of the frames as it is added (openSpace in
 * lib/capture/guide.ts). Each space is looked at first (the pan, read once by
 * the scout) and then guided by what was seen, in the order it sits along the
 * sweep — see stepsFromSeen. When the look fails, the fixed script carries on.
 *
 * The camera opens once and runs continuously. The phone says what to point
 * at, watches the stream, and takes the shot itself the moment the view has
 * changed and then held still — someone swinging a fridge door open and
 * steadying their hand. Then it says "ya puedes cerrarla" and moves on.
 *
 * It waits for the person (owner's decision, 30 nov 2026, after a real
 * kitchen where it ran ahead of him): a sweep starts when they say they are at
 * the doorway, and a close-up is never taken blind because time passed. It
 * reminds once and keeps waiting. Leaving the app pauses everything: no voice
 * from a phone in a pocket, and the instruction said again on the way back.
 *
 * Deciding when to shoot is done on the phone, by comparing 32x32 thumbnails
 * (see lib/capture/scene.ts). The alternative — asking a vision model "is the
 * fridge open yet?" once a second — is a network round trip per check, in
 * someone else's kitchen, on one bar of signal: slower, far more expensive,
 * and a hundred new ways for the walkthrough to die halfway. The model gets
 * the whole set once, at the end, where it is actually good.
 *
 * Every automatic path has a manual one beside it, because a phone held
 * perfectly still from the start never produces the change the watcher waits
 * for. The button and "listo" are that path; a step that sees nothing
 * decisive asks once, and waits.
 */

export interface GuidedResult {
  frames: string[];
  captions: string[];
  /** The depth of clean the person asked for, as a service slug. */
  serviceSlug: string;
  /**
   * What the customer wants special attention on, in their own words.
   *
   * Worth asking because it is the one thing the frames genuinely cannot show:
   * two identical bathrooms carry different work when one owner cares about
   * the grout and the other only ever looks at the mirror. It also gives the
   * crew somewhere obvious to earn a tip.
   */
  focus?: string;
  /**
   * Only what the customer typed, without the tidy-up note `focus` carries
   * for the model — for the job report, which shows it in their words.
   */
  request?: string;
  /**
   * What they said when asked "inside the oven?" in each room.
   *
   * Keyed "<roomType>:<object>". A "no" is carried as explicitly as a "yes":
   * on a deep clean it is the only way to decline the inside of a fridge that
   * is otherwise included and billed.
   */
  depthChoices?: Record<string, 'surface' | 'deep'>;
  /** The spaces actually filmed, named in the walkthrough's language. */
  spaces: string[];
  /**
   * What the person said their name was, for the booking. Never sent to the
   * model and never part of the price.
   */
  name?: string;
  /** The language the walkthrough was done in. */
  lang: Lang;
  /** What they answered in the closing chat: when, which products, whose vacuum. */
  visit?: VisitDetails;
  /** Broken things they want to be contacted about. Never priced. */
  repairs?: RepairRequest[];
  /**
   * Everything above, as one Spanish paragraph for the company — the lead,
   * the WhatsApp message. Undefined when there is nothing to say.
   */
  notes?: string;
}

export interface GuidedCaptureProps {
  onComplete: (result: GuidedResult) => void;
  /** Rendered when the browser will not open a camera. */
  fallback?: React.ReactNode;
  /** Skips the closing depth question when the caller already knows the service. */
  serviceSlug?: string;
  disabled?: boolean;
  /**
   * A fixed plan to walk, instead of asking which spaces there are.
   *
   * This is what makes an "after" pass comparable to its "before". Measuring
   * improvement means subtracting two scores of the SAME surface; a free-form
   * second walkthrough produces a photo of whatever the person pointed at,
   * and the difference between "inside the microwave" and "a countertop" is
   * not a quality score, it is noise. Replaying the plan guarantees frame i
   * of the after shows what frame i of the before showed.
   */
  plan?: CaptureStep[];
  /** Reports the plan actually walked, so an "after" pass can replay it. */
  onPlan?: (steps: CaptureStep[]) => void;
  /** Shown above the walkthrough, e.g. "Repite el recorrido del principio". */
  title?: string;
  /**
   * The page's language, when the page has one (the home page's ES/EN switch).
   * Without it the phone's own language decides, and either way the planning
   * screen lets the person change it.
   */
  locale?: string;
  /**
   * Asks the person's name before the first space. Off for the pilot, where
   * whoever films is on the crew and is not a customer to greet.
   */
  greet?: boolean;
  /**
   * Offers the live conversation (lib/live) where the server has one: a voice
   * model that hears and answers at once, instead of the phone's recogniser
   * and synthesiser. Off by default. It costs money per minute, so it is the
   * caller's decision — Klaudy's own quote page, not a tenant's, and never a
   * replayed "after" pass, which must be walked exactly like its "before".
   */
  live?: boolean;
}

/** The stages the live conversation can see; the rest it is told nothing about. */
const LIVE_STAGES: readonly Stage[] = ['hello', 'choose', 'guiding', 'looking', 'questions', 'review', 'chat', 'depth'];

/** The stages where the phone's own recogniser listens, for a live conversation that drops. */
const LISTENING_STAGES: readonly Stage[] = ['hello', 'choose', 'guiding', 'looking', 'questions', 'chat', 'depth'];

/**
 * Camera checks per close-up before the shutter decides alone. The live voice
 * looks when somebody points and holds still ("acércate un poco"); a second
 * look after they adjust, and the third time they hold still is "this one",
 * as it is without the live voice. A hypothesis.
 */
const LIVE_CHECKS_PER_STEP = 2;

/** What the live voice is shown: enough to tell a stove from a doorway, small enough for its data channel. */
const LIVE_CHECK_EDGE = 384;
const LIVE_CHECK_BUDGET_CHARS = 45_000;

type Stage =
  | 'plan'
  | 'starting'
  /** "¿Cómo te llamas?" — once, as the camera opens. */
  | 'hello'
  | 'guiding'
  /** The room's first look is being read by the scout; the camera stays live. */
  | 'looking'
  /** "¿Por dónde empezamos?" — before the first space and between spaces. */
  | 'choose'
  | 'questions'
  | 'review'
  | 'chat'
  | 'depth'
  | 'denied'
  | 'unsupported';

/** The closing questions, in the order they are asked: the home first, then the visit. */
type ChatTopic = 'kids' | 'pets' | 'frequency' | 'products' | 'when' | 'tools';
const CHAT_ORDER: ChatTopic[] = ['kids', 'pets', 'frequency', 'products', 'when', 'tools'];

/** The depths offered at the end, in order. Their words live in COPY. */
const DEPTH_SLUGS = ['house-cleaning', 'deep-cleaning', 'move-out-cleaning'] as const;

/**
 * Spoken words that mean "take the shot" and "I don't have that one".
 *
 * `ya`, `ahora` and `ok` used to be here and are deliberately gone. Two
 * separate problems, and the second survives even with the microphone muted
 * while the phone talks:
 *
 *   The app said them. Six instructions open with "Ahora" and every
 *   confirmation is "Listo, ya puedes cerrarlo", so the speaker triggered the
 *   next step through its own microphone.
 *
 *   People say them. Somebody walking a homeowner through their kitchen says
 *   "ya", "ok" and "ahora" constantly without addressing the app at all. A
 *   command has to be a word you would not say by accident.
 */
// The lists themselves are COMMANDS in lib/capture/conversation.ts, one per
// language, next to everything else the walkthrough says and hears.

/** How often the stream is sampled while looking for the shot. */
const WATCH_INTERVAL_MS = 400;

/**
 * A close-up that has seen nothing decisive for this long says so — once —
 * and keeps waiting.
 *
 * It used to shoot whatever was in front of the lens after nine seconds, so
 * nobody would be stranded holding a phone that never saw the change it
 * waited for. In a real kitchen that read as the phone running ahead: "la
 * estufa", "la nevera", with the person still at the door. The button and
 * "listo" are how someone holding still moves on. A hypothesis, like every
 * timing here: measured on nobody yet.
 */
const REMIND_MS = 15000;

/** Grace period after speaking, so the shot isn't taken mid-instruction. */
const LEAD_IN_MS = 1200;

/** A pan samples across this window, then keeps the most different frames. */
const PAN_WINDOW_MS = 7000;

/**
 * How long the first look of a room may take before the walk carries on with
 * the fixed script. The person is standing in the doorway with the camera
 * live; past this, a slow network is costing them more than the guidance is
 * worth.
 */
const LOOK_TIMEOUT_MS = 12000;

/** Frames of a sweep sent to the scout, in the order filmed. */
const SCOUT_FRAMES = 6;

/** A typed name, cleaned: letters, spaces, apostrophes and hyphens, 40 at most. */
function typedName(text: string): string | null {
  const clean = text.replace(/[^\p{L}\s'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return clean || null;
}

/** Up to `n` items spread evenly from first to last, in their order. */
function evenly<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items;
  return Array.from({ length: n }, (_, i) => items[Math.round((i * (items.length - 1)) / (n - 1))]);
}

/** "1:05" — the REC counter. */
function clock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** What the scout found, as far as guidance needs it. */
interface SeenLite {
  name: string;
  confidence: number;
  frame?: number;
}

/**
 * "Lo que vi": a room's sweep with what its first look recognised, shown
 * once, before its first close-up, until the person starts. While it is up
 * the close-up does not watch for a shot — somebody reading labels holds the
 * phone still, and a still phone is what takes a close-up.
 */
interface Overview {
  spaceKey: string;
  /** The close-up it stands in front of; the walk resumes there. */
  stepId: string;
  /** The frames the look read, in the order the phone moved. */
  frames: string[];
  /** What that first close-up is about: its label gets the ring. */
  first: string[];
}

/** A label pinned on the sweep: it has a frame and a place in it. */
type PlacedTag = SeenTag & { frame: number; x: number; y: number };

function isPlaced(tag: SeenTag): tag is PlacedTag {
  return tag.frame !== undefined && tag.x !== undefined && tag.y !== undefined;
}

/** What "Lo que vi" can pin: a label with a place, on a frame the phone kept. */
function pinnable(tags: SeenTag[], frames: number): PlacedTag[] {
  return tags.filter(isPlaced).filter((t) => t.frame <= frames);
}

/**
 * A label as the scout route sends it, checked. A place is the frame and both
 * coordinates, inside the photo, or nothing — half a place pins nothing.
 */
function isTag(t: unknown): t is SeenTag {
  const tag = t as Partial<SeenTag> | null;
  if (!tag || typeof tag.name !== 'string' || typeof tag.label !== 'string') return false;
  if (tag.detail !== undefined && typeof tag.detail !== 'string') return false;
  if (tag.frame === undefined && tag.x === undefined && tag.y === undefined) return true;
  const unit = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 1;
  return Number.isInteger(tag.frame) && (tag.frame ?? 0) >= 1 && unit(tag.x) && unit(tag.y);
}

/** Keeps a label inside its photo: the model's place is approximate, a label off the edge unreadable. */
function within(v: number, edge: number): number {
  return Math.min(1 - edge, Math.max(edge, v));
}

/**
 * The sweep, frame by frame, each with its labels where the look saw them,
 * and a ring on the first thing to film. Opens on that thing's frame; the
 * rest are a swipe away, in the order the phone moved.
 */
function SeenOverview({
  frames,
  tags,
  first,
  here,
  hint,
}: {
  frames: string[];
  tags: PlacedTag[];
  first: string[];
  here: string;
  hint: string;
}) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const target = tags.find((t) => first.includes(t.name)) ?? null;
  const start = target ? Math.min(frames.length - 1, target.frame - 1) : 0;
  const [at, setAt] = useState(start);

  useEffect(() => {
    const strip = stripRef.current;
    if (strip) strip.scrollLeft = start * strip.clientWidth;
  }, [start]);

  return (
    <div className="absolute inset-0 flex flex-col bg-black pb-3 pt-44" data-testid="seen-overview">
      <div
        ref={stripRef}
        onScroll={(e) => setAt(Math.round(e.currentTarget.scrollLeft / Math.max(1, e.currentTarget.clientWidth)))}
        className="flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto"
      >
        {frames.map((src, i) => (
          <div key={i} className="flex h-full w-full shrink-0 snap-center items-center justify-center px-3">
            <div className="relative inline-block">
              {/* eslint-disable-next-line @next/next/no-img-element -- a frame held in memory, never a URL */}
              <img src={src} alt="" className="block max-h-[calc(100dvh-20rem)] max-w-full rounded-2xl" />
              {tags
                .filter((t) => t.frame === i + 1)
                .map((t) => {
                  const left = `${within(t.x, 0.14) * 100}%`;
                  const top = `${within(t.y, 0.08) * 100}%`;
                  const isTarget = target?.label === t.label;
                  // The first thing to film says so on its own label: one piece,
                  // not a second one floating above that lands on a neighbour.
                  return isTarget ? (
                    <span key={t.label}>
                      <span
                        aria-hidden
                        className="absolute z-10 h-20 w-20 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-amber-400 shadow-[0_0_18px_rgba(251,191,36,0.7)]"
                        style={{ left, top }}
                      />
                      <span
                        className="absolute z-10 inline-flex -translate-x-1/2 -translate-y-1/2 flex-col items-start whitespace-nowrap rounded-xl bg-amber-400 px-2.5 py-1 text-xs font-semibold leading-tight text-slate-900 shadow-lg"
                        style={{ left, top }}
                        data-testid="seen-tag"
                      >
                        <span className="text-[10px] font-bold uppercase tracking-wide" data-testid="seen-here">
                          {here}
                        </span>
                        <span>
                          {t.label}
                          {t.detail && ` · ${t.detail}`}
                        </span>
                      </span>
                    </span>
                  ) : (
                    <span
                      key={t.label}
                      className="absolute inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 whitespace-nowrap rounded-full border border-white/20 bg-slate-900/80 px-2.5 py-1 text-xs font-semibold text-white"
                      style={{ left, top }}
                      data-testid="seen-tag"
                    >
                      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                      {t.label}
                      {t.detail && <span className="text-amber-300">· {t.detail}</span>}
                    </span>
                  );
                })}
            </div>
          </div>
        ))}
      </div>
      {frames.length > 1 && (
        <div className="flex justify-center gap-1.5 pt-2" aria-hidden>
          {frames.map((_, i) => (
            <span key={i} className={`h-1.5 w-1.5 rounded-full ${i === at ? 'bg-white' : 'bg-white/35'}`} />
          ))}
        </div>
      )}
      <p className="px-4 pt-2 text-center text-xs text-white/75">{hint}</p>
    </div>
  );
}

/**
 * After asking for light, how long a step waits for it before shooting what
 * it has. Long enough to reach a switch; short enough that a home with a
 * blown bulb is not a walkthrough that stops.
 */
const DARK_GRACE_MS = 7000;

/** A pan that found the room dark starts its sweep again after this. */
const DARK_PAUSE_MS = 2500;

/**
 * Consecutive dark samples (400ms apart) before the bot says anything.
 *
 * Long enough that walking through a dim hallway, or the camera's exposure
 * catching up after a turn, is not "dark"; short enough that a dark kitchen
 * is noticed in under two seconds instead of after the nine-second timeout.
 */
const DARK_SAMPLES = 4;

/**
 * Still moving this long into a step, the safety timeout is about to shoot
 * blind — so the bot asks for a steady hand first. Late on purpose: walking to
 * the fridge and opening it is movement too, and nobody needs to be told to
 * hold still while they are still walking.
 */
const SHAKE_WARN_MS = 6500;

/** Extra sweep time after "más despacio", so the slower pass fits. */
const PAN_SLOWER_EXTRA_MS = 3000;

/** One sample of a pan, with what the quality check needs to choose among them. */
interface PanSample {
  frame: string;
  signature: Signature | null;
  dark: boolean;
  sharpness: number;
}

export function GuidedCapture({
  onComplete,
  fallback,
  serviceSlug,
  disabled,
  plan: fixedPlan,
  onPlan,
  title,
  locale,
  greet = true,
  live = false,
}: GuidedCaptureProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const listeningRef = useRef(false);
  /** When the current step began, for the voice lead-in guard. */
  const stepStartedAt = useRef(0);
  /**
   * The recogniser outlives renders, so it reads the stage through a ref. What
   * a word means depends on it: "dale" takes the shot while guiding and is a
   * yes while a question is open.
   */
  const stageRef = useRef<Stage>('plan');
  /** Applies a spoken answer to whichever question is open. Reassigned each render. */
  const answerRef = useRef<(heard: string) => void>(() => {});
  /** The same, for the closing chat and the depth question. */
  const chatAnswerRef = useRef<(heard: string) => void>(() => {});
  const resumeRef = useRef<() => void>(() => {});
  /** How the last question was answered — by voice, the walk resumes by itself. */
  const lastAnswerVia = useRef<'voice' | 'touch' | null>(null);
  /**
   * Spaces where the bot already asked for light. Once per room: if the
   * kitchen has no working bulb, being told so before every close-up is
   * nagging, and waiting seven seconds each time is a ten-minute walkthrough.
   */
  const darkSpaces = useRef<Set<string>>(new Set());

  const [stage, setStage] = useState<Stage>('plan');
  stageRef.current = stage;

  /**
   * The walkthrough's language.
   *
   * Starts from the page's language, else Spanish; the phone's preference is
   * applied after mount, because reading `navigator` during render would make
   * the server's first frame and the browser's disagree.
   */
  const [lang, setLang] = useState<Lang>(() => initialLang(locale, []));
  const langRef = useRef<Lang>(lang);
  langRef.current = lang;
  /** Once the person taps a language, nothing guesses over them. */
  const langChosen = useRef(false);
  /** The phone's first language when it is one not spoken yet ("ru"), to say so. */
  const [phonePrimary, setPhonePrimary] = useState<string | null>(null);
  const copy = COPY[lang];

  useEffect(() => {
    const phone = phoneLanguage(browserLanguages());
    setPhonePrimary(phone.primary && !isLang(phone.primary) ? phone.primary : null);
    if (langChosen.current) return;
    if (isLang(locale)) setLang(locale);
    else if (phone.lang) setLang(phone.lang);
  }, [locale]);

  /** The live conversation, while there is one. Null means the phone's own voice. */
  const liveRef = useRef<LiveConversation | null>(null);
  const [liveStatus, setLiveStatus] = useState<LiveStatus | null>(null);
  /** The server has a live conversation to offer here. */
  const [liveOffered, setLiveOffered] = useState(false);
  /** The person's choice on the planning screen; on where offered. */
  const [liveWanted, setLiveWanted] = useState(true);
  /**
   * It could not be opened, or dropped mid-walk: said on the screen, and the
   * phone's voice carries on. Which of the two tells the owner where to look.
   */
  const [liveDropped, setLiveDropped] = useState<'unavailable' | 'dropped' | null>(null);
  /** What the live conversation reads and does; reassigned every render, like answerRef. */
  const liveSnapshotRef = useRef<LiveSnapshot>({ stage: 'other', lang });
  const liveActRef = useRef<(action: LiveAction) => string | null>(() => null);

  /**
   * Says a line in the walkthrough's language. Reads the ref, so timers set
   * long ago say it right. Never while the page is out of sight: a phone in a
   * pocket, or switched to another app, kept reading out instructions to
   * nobody.
   */
  const talk = useCallback((text: string) => {
    if (typeof document !== 'undefined' && document.hidden) return;
    // In a live conversation the same line is said by the voice model, in
    // its own words: the walkthrough still decides what is said and when.
    const conversation = liveRef.current;
    if (conversation?.accepting) {
      conversation.relay(text);
      return;
    }
    speak(text, { lang: SPEECH_TAG[langRef.current] });
  }, []);

  /** The person left the app (or the screen went off): nothing runs until they are back. */
  const [paused, setPaused] = useState(false);
  /** The current sweep has been started by the person, and is filming. */
  const [sweeping, setSweeping] = useState(false);
  /** Set by a sweep waiting at the doorway: starts it. */
  const sweepStartRef = useRef<(() => void) | null>(null);
  /** Set by a sweep under way: ends it with what it has. */
  const sweepStopRef = useRef<(() => void) | null>(null);
  /** Says the current instruction again ("repite"). */
  const repeatRef = useRef<() => void>(() => {});
  /** The last thing heard was not a command: the screen says what is. */
  const [missed, setMissed] = useState(false);

  /**
   * What the bot says about each room as it is left, from the scout — see
   * lib/vision/remarks.ts. Said once per room: before that room's questions
   * when it has some, else at the start of the next instruction.
   */
  const remarksRef = useRef<Record<string, string>>({});
  const toldRemarks = useRef<Set<string>>(new Set());
  /** A remark waiting to open the next step's instruction. */
  const prefaceRef = useRef<string | null>(null);
  /** The remark on screen while it is being said. */
  const [remarkShown, setRemarkShown] = useState<string | null>(null);
  /** The room's remark if it has not been said yet — and marks it said. */
  const takeRemark = useCallback((spaceKey: string | undefined): string | undefined => {
    if (!spaceKey || toldRemarks.current.has(spaceKey)) return undefined;
    const remark = remarksRef.current[spaceKey];
    if (remark) toldRemarks.current.add(spaceKey);
    return remark;
  }, []);
  const [steps, setSteps] = useState<CaptureStep[]>([]);
  /** What the person said their name was. Null until they say it, or if they would rather not. */
  const [name, setName] = useState<string | null>(null);
  const nameRef = useRef<string | null>(null);
  nameRef.current = name;
  const [nameDraft, setNameDraft] = useState('');
  /** Voice answers to "¿cómo te llamas?" count only after it has been asked. */
  const helloListenFrom = useRef(0);
  /** Spaces given fewer close-ups so the rest of the home still fits. */
  const [lightened, setLightened] = useState<string[]>([]);
  /** Why the chooser is open: the walk is starting, a space was just filmed, or one was missing at the review. */
  const [chooseFrom, setChooseFrom] = useState<'start' | 'space' | 'review'>('start');
  /** Opened again from the review to add a space: closing goes back there, not to the start. */
  const fromReview = useRef(false);
  const [index, setIndex] = useState(0);
  const [shots, setShots] = useState<{ step: CaptureStep; frame: string }[]>([]);
  const [heard, setHeard] = useState('');
  const [voiceOn, setVoiceOn] = useState(false);
  const [watching, setWatching] = useState<'waiting' | 'moving' | 'settling'>('waiting');
  /** What the bot just asked for about the shot itself — light, mostly. */
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * Which step we are re-shooting, if any.
   *
   * Retaking one step rather than the whole walkthrough matters more than it
   * looks: somebody who has already opened an oven, a fridge and four
   * cupboards will not do all of it again because one frame came out blurry.
   * They will accept the bad frame, and the estimate is then built on it.
   */
  const [retakeOf, setRetakeOf] = useState<number | null>(null);
  /**
   * Questions per space, filled in by the scout while the walk continues.
   *
   * The scout fires the moment a room's pan ends and the answer is not waited
   * for: by the time the last step of that room is done, thirty seconds have
   * passed and it is back. Asking straight after the pan would have been the
   * obvious design and would have parked somebody in their own kitchen
   * watching a spinner.
   */
  const [scouted, setScouted] = useState<Record<string, RoomQuestion[]>>({});
  /**
   * Spaces whose pan was not the room asked for — a car, an office where the
   * kitchen should be. Filled by the scout; see lib/capture/roomcheck.ts.
   * The value is what was seen instead.
   */
  const [mismatch, setMismatch] = useState<Record<string, RoomType | 'none'>>({});
  const mismatchSaid = useRef<Set<string>>(new Set());
  /** "¿Me salté algo?": which space to point in, while choosing. */
  const [choosingMissed, setChoosingMissed] = useState(false);
  /** What each pointed frame turned out to be, by step id. */
  const [pointed, setPointed] = useState<
    Record<string, { status: 'looking' | 'found' | 'unknown' | 'saved'; labels: string[] }>
  >({});
  const [answers, setAnswers] = useState<Answers>({});
  /** Where the walkthrough resumes once the questions are answered. */
  const [gateNext, setGateNext] = useState<number | null>(null);
  const [focus, setFocus] = useState('');
  /** The closing chat's answers. */
  const [visit, setVisit] = useState<VisitDetails>({});
  /** How the last closing answer arrived — by voice, the chat moves on by itself. */
  const chatVia = useRef<'voice' | 'touch' | null>(null);
  const [error, setError] = useState('');
  /** Where the next space starts while the room chooser is open. */
  const [chooseAt, setChooseAt] = useState<number | null>(null);
  const chooseAtRef = useRef<number | null>(null);
  chooseAtRef.current = chooseAt;
  /** Voice answers to the chooser count only after its question has been said. */
  const chooseListenFrom = useRef(0);
  /** When the camera opened, for the REC counter. */
  const [walkStartedAt, setWalkStartedAt] = useState<number | null>(null);
  const [recSeconds, setRecSeconds] = useState(0);
  /**
   * Close-ups each space was given by the plan. The first look may find less
   * to film than that, never more: the frame budget was divided by the plan.
   */
  const allowanceRef = useRef<Map<string, number>>(new Map());
  /** Spaces already looked at, so a retake of their pan does not rebuild them. */
  const adaptedRef = useRef<Set<string>>(new Set());
  /** Bumped to forget a look still in flight when the walk is closed or redone. */
  const lookToken = useRef(0);
  /** "Lo que vi", while it is up. */
  const [overview, setOverview] = useState<Overview | null>(null);
  /** Each space's labels, kept for its card once the overview has closed. */
  const [seenLabels, setSeenLabels] = useState<Record<string, SeenTag[]>>({});
  /** The root of the walkthrough, scrolled back into view when the camera closes. */
  const rootRef = useRef<HTMLDivElement | null>(null);

  const current = steps[index];
  /** An open walk adds spaces as it goes; a replayed "after" pass walks a fixed plan. */
  const openWalk = !fixedPlan?.length;
  /** "Lo que vi" is up in front of the close-up it belongs to. */
  const overviewOpen = overview !== null && stage === 'guiding' && current?.id === overview.stepId;
  const overviewOpenRef = useRef(false);
  overviewOpenRef.current = overviewOpen;

  // The labels belong to the moment before a room's first close-up: gone once
  // the walk is anywhere else — closed, redone, gone back, moved on.
  useEffect(() => {
    if (!overview || stage === 'looking') return;
    if (stage !== 'guiding' || current?.id !== overview.stepId) setOverview(null);
  }, [overview, stage, current?.id]);

  /** The room's card: one line over the camera, never a block that hides it. */
  const cardRef = useRef<HTMLDivElement | null>(null);
  // …so the close-up being filmed is kept in view as the line fills.
  useEffect(() => {
    const card = cardRef.current;
    const now = card?.querySelector<HTMLElement>('[data-state="now"]');
    if (!card || !now) return;
    card.scrollLeft = Math.max(0, now.offsetLeft - card.clientWidth / 2 + now.clientWidth / 2);
  }, [current?.id, stage, overview]);

  /**
   * What asynchronous continuations read: a look that comes back after ten
   * seconds must see the steps and answers as they are then, not as they were
   * when it was sent.
   */
  const latest = useRef({ steps, scouted, answers, mismatch });
  latest.current = { steps, scouted, answers, mismatch };

  // The same ceiling for every frame of every walkthrough, so the whole set
  // always fits. It used to be divided by the plan's frames, but an open walk
  // has no plan when its first frame is taken — and an "after" pass encoded
  // sharper than its "before" would be compared on picture quality, not dirt.
  const budget = Math.min(FRAME_BUDGET_CHARS, Math.floor(TOTAL_BUDGET_CHARS / MAX_GUIDED_FRAMES));

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const stopVoice = useCallback(() => {
    listeningRef.current = false;
    try {
      recognitionRef.current?.abort();
    } catch {
      // Already stopped.
    }
    recognitionRef.current = null;
  }, []);

  // A camera or a microphone still live after this component goes away reads
  // as spyware to whoever owns the kitchen.
  useEffect(
    () => () => {
      stopStream();
      stopVoice();
      stopSpeaking();
      liveRef.current?.stop();
      liveRef.current = null;
    },
    [stopStream, stopVoice],
  );

  // Whether there is a live conversation to offer: the server has a key for
  // it and the browser can carry it. A replayed "after" pass never offers it.
  const replaying = Boolean(fixedPlan?.length);
  useEffect(() => {
    if (!live || replaying) return;
    let gone = false;
    void liveAvailable().then((ok) => {
      if (!gone) setLiveOffered(ok);
    });
    return () => {
      gone = true;
    };
  }, [live, replaying]);

  // Back to the start, or no camera: the conversation is over.
  useEffect(() => {
    if (stage !== 'plan' && stage !== 'denied' && stage !== 'unsupported') return;
    liveRef.current?.stop();
    liveRef.current = null;
  }, [stage]);

  // The live voice hears about every change of the walk, said or not.
  useEffect(() => {
    liveRef.current?.noteState();
  });

  // ── Capture ────────────────────────────────────────────────────────────────

  const grabFrame = useCallback((): string | null => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return null;

    const canvas = canvasRef.current ?? document.createElement('canvas');
    canvasRef.current = canvas;

    return encodeToBudget(
      canvas,
      (ctx, edge) => {
        const scale = Math.min(1, edge / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      },
      budget,
    );
  }, [budget]);

  const checkCanvasRef = useRef<HTMLCanvasElement | null>(null);
  /** A small picture for the live voice to look at when somebody points and holds still. */
  const grabCheckFrame = useCallback((): string | null => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return null;
    const canvas = checkCanvasRef.current ?? document.createElement('canvas');
    checkCanvasRef.current = canvas;
    try {
      return encodeToBudget(
        canvas,
        (ctx, edge) => {
          const scale = Math.min(1, Math.min(edge, LIVE_CHECK_EDGE) / Math.max(video.videoWidth, video.videoHeight));
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        },
        LIVE_CHECK_BUDGET_CHARS,
      );
    } catch {
      return null;
    }
  }, []);

  const grabSignature = useCallback((): Signature | null => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return null;
    return signatureOf(video, video.videoWidth, video.videoHeight);
  }, []);

  const grabGray = useCallback((): Uint8Array | null => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return null;
    return grayOf(video, video.videoWidth, video.videoHeight);
  }, []);

  /**
   * The phone's flashlight, where the browser exposes it.
   *
   * Chrome on Android does, for the rear camera; Safari does not. Where it
   * exists the bot simply turns it on when a space is dark — the person is
   * holding a fridge door open and has no free hand for a light switch.
   * Everything here fails silently, because a flashlight is a convenience and
   * the shot goes ahead either way.
   */
  const torchAvailable = useCallback((): boolean => {
    try {
      const track = streamRef.current?.getVideoTracks?.()[0];
      const caps = (track?.getCapabilities?.() ?? {}) as { torch?: boolean };
      return Boolean(caps.torch);
    } catch {
      return false;
    }
  }, []);

  const setTorch = useCallback(async (on: boolean): Promise<void> => {
    try {
      const track = streamRef.current?.getVideoTracks?.()[0];
      await track?.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] });
    } catch {
      // No flashlight, or it refused. The step carries on.
    }
  }, []);

  /**
   * Ref-driven because both the speech recogniser and the sampling interval
   * outlive the render that created them; reading `index` from a closure would
   * freeze the walkthrough on whichever step was current when they started.
   */
  /**
   * Asks the server what is in the room just panned, and keeps the questions.
   *
   * Never surfaces a failure. A room that could not be looked at simply has
   * no questions and the fixed script carries on, which is the only
   * acceptable behaviour in a basement with no signal.
   */
  const scoutSpace = useCallback(
    async (
      spaceKey: string,
      roomType: string,
      spaceLabel: string,
      frames: string[],
      signal?: AbortSignal,
    ): Promise<{ objects: SeenLite[]; mismatch: boolean; tags: SeenTag[] } | null> => {
      if (frames.length === 0) return null;
      try {
        const res = await fetch('/api/vision/scout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ frames, roomType, serviceSlug, lang: langRef.current }),
          signal,
        });
        const { data } = await readJson<{
          questions?: RoomQuestion[];
          remark?: string | null;
          mismatch?: { saw: RoomType | 'none' };
          objects?: SeenLite[];
          tags?: unknown[];
          scouted?: boolean;
        }>(res);
        // Not the room asked for: no questions and no remark about it — only
        // the fact, said as the room is left (or shown at the review if the
        // answer comes back later than that).
        if (data?.mismatch?.saw) {
          const saw = data.mismatch.saw;
          setMismatch((prev) => ({ ...prev, [spaceKey]: saw }));
          return { objects: [], mismatch: true, tags: [] };
        }
        // A re-filmed space that is now the right room clears the notice.
        setMismatch((prev) => {
          if (!(spaceKey in prev)) return prev;
          const next = { ...prev };
          delete next[spaceKey];
          return next;
        });
        if (data?.remark) remarksRef.current[spaceKey] = data.remark;
        // A broken thing belongs to THIS space, not to every bathroom: the
        // server only knows the room type, so the walkthrough names the place.
        const questions = (data?.questions ?? []).map((q) =>
          q.kind === 'repair' ? { ...q, id: `${spaceKey}:${REPAIR}`, place: spaceLabel } : q,
        );
        if (questions.length) setScouted((prev) => ({ ...prev, [spaceKey]: questions }));
        // Only a look that actually happened guides anything: no key, no
        // signal, or a reply from before positions existed means the fixed
        // script, not an empty room.
        if (!data?.scouted) return null;
        const objects = Array.isArray(data.objects)
          ? data.objects.filter((o) => typeof o?.name === 'string' && typeof o?.confidence === 'number')
          : [];
        const tags = Array.isArray(data.tags) ? data.tags.filter(isTag) : [];
        setSeenLabels((prev) => ({ ...prev, [spaceKey]: tags }));
        return { objects, mismatch: false, tags };
      } catch {
        // Deliberately silent — see above.
        return null;
      }
    },
    [serviceSlug],
  );

  /**
   * What the customer pointed at, named back to them: "Veo la lavadora".
   * Not awaited, never fatal — the frame goes to the analysis either way,
   * captioned as something the walkthrough missed.
   */
  const identifyPointed = useCallback(
    async (step: CaptureStep, frames: string[]) => {
      setPointed((prev) => ({ ...prev, [step.id]: { status: 'looking', labels: [] } }));
      try {
        const res = await fetch('/api/vision/scout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ frames, roomType: step.roomType, serviceSlug, lang: langRef.current, pointed: true }),
        });
        const { data } = await readJson<{ found?: { name: string; label: string }[]; scouted?: boolean }>(res);
        const labels = (data?.found ?? []).map((f) => f.label);
        if (labels.length) {
          setPointed((prev) => ({ ...prev, [step.id]: { status: 'found', labels } }));
          talk(SAY_ROOM_CHECK[langRef.current].found(joinList(labels, langRef.current)));
        } else if (data?.scouted) {
          setPointed((prev) => ({ ...prev, [step.id]: { status: 'unknown', labels: [] } }));
          talk(SAY_ROOM_CHECK[langRef.current].unknown);
        } else {
          // Nobody looked (no model configured): kept for the analysis.
          setPointed((prev) => ({ ...prev, [step.id]: { status: 'saved', labels: [] } }));
        }
      } catch {
        setPointed((prev) => ({ ...prev, [step.id]: { status: 'saved', labels: [] } }));
      }
    },
    [serviceSlug, talk],
  );

  const advanceRef = useRef<(action: 'capture' | 'skip', collected?: string[], scoutFrames?: string[]) => void>(
    () => {},
  );

  /**
   * Where the walk goes after a step: the room's questions as it is left, the
   * room chooser when more than one space is still to film, the review at the
   * end, or simply the next step. `gate: false` after the questions have been
   * shown, so leaving them unanswered does not bring them straight back.
   */
  const proceed = useCallback(
    (next: number, from: CaptureStep, { gate = true }: { gate?: boolean } = {}) => {
      const { steps: list, scouted: asked, answers: answered, mismatch: wrong } = latest.current;
      const leavingSpace = list[next]?.spaceKey !== from.spaceKey;
      const pending = asked[from.spaceKey];

      // Questions are asked as a room is left, not as it is entered: the
      // person is still standing in the room being asked about.
      // Only when something is still open. Depth questions are keyed by room
      // type, so the second bathroom's "¿la ducha a fondo?" was answered in the
      // first — stopping somebody to show them a card with nothing to answer
      // is the conversation stalling. And a room that was not the room asked
      // for stops here too, to say so while the person is still standing
      // where they filmed it.
      if (gate && leavingSpace && (wrong[from.spaceKey] || pending?.some((q) => answered[q.id] === undefined))) {
        setGateNext(next);
        setHeard('');
        setStage('questions');
        return;
      }

      // Leaving a room with nothing to ask: its remark, if any, opens the next
      // instruction ("El baño se ve muy bien. Desde la puerta, haz un paneo…").
      // Never the room chooser's question: the remark names the room just
      // left, and a late echo of "el baño" there would choose the second one.
      const remark = gate && leavingSpace ? takeRemark(from.spaceKey) : undefined;

      // An open walk asks where to go after every space: there is no list of
      // what is left, only the person who knows the home. A replayed "after"
      // pass walks its plan in order instead — frame i has to show what frame
      // i showed in the "before".
      if (leavingSpace && !fixedPlan?.length) {
        prefaceRef.current = remark ?? null;
        setChooseFrom('space');
        setChooseAt(next);
        setStage('choose');
        return;
      }
      if (next >= list.length) {
        stopStream();
        stopVoice();
        talk([remark, SAY_CHAT[langRef.current].done].filter(Boolean).join(' '));
        setStage('review');
        return;
      }
      prefaceRef.current = remark ?? null;
      setIndex(next);
      setStage('guiding');
    },
    [takeRemark, stopStream, stopVoice, talk, fixedPlan],
  );

  /**
   * After a room's pan: read it once, build the room's close-ups from what is
   * there, and carry on. A room that is not the room asked for stops right
   * here, to be filmed again or removed, instead of guiding somebody around a
   * car. Anything that goes wrong carries on with the fixed script.
   */
  const lookThenGuide = useCallback(
    async (pan: CaptureStep, at: number, frames: string[]) => {
      const token = ++lookToken.current;
      setStage('looking');
      talk(SAY_CHOOSE[langRef.current].looking);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), LOOK_TIMEOUT_MS);
      const seen = await scoutSpace(pan.spaceKey, pan.roomType, pan.spaceLabel, frames, controller.signal);
      clearTimeout(timer);
      // Closed, redone or moved on while it was looking: this answer is about nothing now.
      if (token !== lookToken.current || stageRef.current !== 'looking') return;
      adaptedRef.current.add(pan.spaceKey);

      if (seen?.mismatch) {
        setGateNext(at + 1);
        setHeard('');
        setStage('questions');
        return;
      }

      if (seen) {
        const list = latest.current.steps;
        const own = list.filter((s, i) => i > at && s.spaceKey === pan.spaceKey).length;
        const guided = stepsFromSeen(pan, seen.objects, allowanceRef.current.get(pan.spaceKey) ?? own);
        if (guided) {
          const next = [...list.slice(0, at + 1), ...guided, ...list.slice(at + 1).filter((s) => s.spaceKey !== pan.spaceKey)];
          latest.current = { ...latest.current, steps: next };
          setSteps(next);
          // What it recognised, where it saw it, before the first close-up.
          // The walk waits on it until the person starts; what it saw is on
          // the screen, not read out. Nothing to pin (a model that puts
          // everything in the middle — see seenTags): straight on.
          if (guided.length > 0 && pinnable(seen.tags, frames.length).length > 0) {
            setOverview({ spaceKey: pan.spaceKey, stepId: guided[0].id, frames, first: seenObjectsFor(guided[0]) });
            repeatRef.current = () => talk(SAY_CHOOSE[langRef.current].seen);
            talk(SAY_CHOOSE[langRef.current].seen);
          }
        }
      }
      proceed(at + 1, pan);
    },
    [scoutSpace, proceed, talk],
  );

  const advance = useCallback(
    (action: 'capture' | 'skip', collected?: string[], scoutFrames?: string[]) => {
      const step = steps[index];
      if (!step) return;

      if (action === 'capture') {
        const frames = collected?.length ? collected : [grabFrame()].filter((f): f is string => !!f);
        if (frames.length === 0) {
          setError(COPY[langRef.current].cameraNotReady);
          return;
        }
        setShots((prev) => {
          const fresh = frames.map((frame) => ({ step, frame }));
          // Replace this step's previous shots, keeping walkthrough order.
          const without = prev.filter((s) => s.step.id !== step.id);
          const at = prev.findIndex((s) => s.step.id === step.id);
          if (at === -1) return [...without, ...fresh];
          const before = without.slice(0, at);
          return [...before, ...fresh, ...without.slice(at)];
        });
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) navigator.vibrate?.(40);
        const after = wordsFor(step, langRef.current).after;
        if (after) talk(after);

        if (step.pointed) void identifyPointed(step, frames);

        // The pan is the only step that sees the whole room, so it is the one
        // worth asking the model about. On a first pass through a room that
        // can be guided, the walk waits for the answer and is built from it;
        // otherwise (a retake, a replayed "after", a closet) it is fired and
        // not awaited, as before.
        if (step.mode === 'pan') {
          const look = scoutFrames?.length ? scoutFrames : frames;
          const guidable =
            retakeOf === null &&
            !fixedPlan?.length &&
            Boolean(SEEN_STEPS[templateKeyOf(step.spaceKey)]) &&
            !adaptedRef.current.has(step.spaceKey);
          if (guidable) {
            setError('');
            void lookThenGuide(step, index, look);
            return;
          }
          void scoutSpace(step.spaceKey, step.roomType, step.spaceLabel, look);
        }
      }

      // Pointing at nothing after all: the step was never part of the plan.
      if (action === 'skip' && step.pointed) setSteps((prev) => prev.filter((s) => s.id !== step.id));

      setError('');

      // A retake replaces one step's shots and returns; it does not walk on.
      if (retakeOf !== null) {
        setRetakeOf(null);
        stopStream();
        stopVoice();
        setStage('review');
        return;
      }

      proceed(index + 1, step);
    },
    [index, steps, grabFrame, stopStream, stopVoice, retakeOf, scoutSpace, identifyPointed, talk, fixedPlan, lookThenGuide, proceed],
  );

  /** Closes the question card and puts the walkthrough back where it was. */
  const resumeFromQuestions = useCallback(() => {
    const next = gateNext ?? index + 1;
    setGateNext(null);
    lastAnswerVia.current = null;
    const from = steps[index];
    if (!from) return;
    proceed(next, from, { gate: false });
  }, [gateNext, index, steps, proceed]);

  /**
   * A space chosen, tapped or said: its steps go in where the walk is, with
   * their share of what is left of the frames. One that no longer fits is not
   * offered on the screen; said aloud anyway, it is ignored rather than filmed
   * for a price that could not include it.
   */
  const chooseSpace = useCallback((templateKey: string) => {
    const at = chooseAtRef.current;
    if (stageRef.current !== 'choose' || at === null) return;
    const list = latest.current.steps;
    const space = openSpace(templateKey, list, OPEN_WALK_FRAMES - planFrameCount(list));
    if (!space || space.steps.length === 0) return;
    const next = [...list.slice(0, at), ...space.steps, ...list.slice(at)];
    latest.current = { ...latest.current, steps: next };
    setSteps(next);
    const key = space.steps[0].spaceKey;
    // What its first look may spend on close-ups: what it was given, never more.
    allowanceRef.current.set(key, space.steps.filter((s) => s.mode !== 'pan').length);
    if (space.lightened) setLightened((prev) => [...prev, key]);
    setChooseAt(null);
    setIndex(at);
    setStage('guiding');
  }, []);
  const chooseRef = useRef(chooseSpace);
  chooseRef.current = chooseSpace;

  /** "Ya es todo": to the review, with the last room's remark if it is still unsaid. */
  const finishWalk = useCallback(() => {
    if (stageRef.current !== 'choose' || latest.current.steps.length === 0) return;
    stopStream();
    stopVoice();
    const remark = prefaceRef.current;
    prefaceRef.current = null;
    talk([remark, SAY_CHAT[langRef.current].done].filter(Boolean).join(' '));
    fromReview.current = false;
    setChooseAt(null);
    setIndex(Math.max(0, latest.current.steps.length - 1));
    setStage('review');
  }, [stopStream, stopVoice, talk]);
  const finishWalkRef = useRef(finishWalk);
  finishWalkRef.current = finishWalk;

  /**
   * Asks where to go — with the greeting, the first time. Only that is said
   * here. Whatever else is pending (the remark about the room just left)
   * waits for the next instruction, because what is heard here adds a room or
   * ends the walk, and a remark is full of rooms: "El baño se ve muy bien",
   * "the toilet", "los azulejos de la cocina".
   *
   * Nothing is chosen for the person if they do not answer. An open walk has
   * no "first space left" to fall back on, and guessing which room they are
   * standing in would film the wrong one.
   */
  useEffect(() => {
    // Asked again on the way back to the app, not while it is out of sight.
    if (stage !== 'choose' || chooseAt === null || paused) return;
    const say = SAY_CHOOSE[langRef.current];
    const line = chooseFrom === 'start' ? say.greet(nameRef.current) : chooseFrom === 'review' ? say.more : say.next;
    talk(line);
    setRemarkShown(null);
    chooseListenFrom.current = Date.now() + estimateSpeechMs(line) + LEAD_IN_MS;
  }, [stage, chooseAt, chooseFrom, paused, talk]);

  /** The name said or typed, or none, and on to "¿por qué parte empezamos?". */
  const acceptName = useCallback((given: string | null) => {
    if (stageRef.current !== 'hello') return;
    setName(given);
    nameRef.current = given;
    setChooseFrom('start');
    setChooseAt(latest.current.steps.length);
    setStage('choose');
  }, []);
  const acceptNameRef = useRef(acceptName);
  acceptNameRef.current = acceptName;

  // "¿Cómo te llamas?", once, as the camera opens — and again on the way back
  // to the app.
  useEffect(() => {
    if (stage !== 'hello' || paused) return;
    const line = SAY_CHOOSE[langRef.current].askName;
    talk(line);
    helloListenFrom.current = Date.now() + estimateSpeechMs(line) + LEAD_IN_MS;
  }, [stage, paused, talk]);

  /** Closes the full-screen camera: back to the review when retaking, else to the start. */
  const closeWalk = useCallback(() => {
    lookToken.current += 1;
    stopStream();
    stopVoice();
    stopSpeaking();
    setChooseAt(null);
    setGateNext(null);
    setNotice(null);
    // Opened from the review — a retake, or a space that was missing — so
    // closing goes back there with everything already filmed.
    if (retakeOf !== null || fromReview.current) {
      setRetakeOf(null);
      fromReview.current = false;
      setStage('review');
      return;
    }
    setSteps([]);
    setShots([]);
    setIndex(0);
    setWalkStartedAt(null);
    setStage('plan');
  }, [retakeOf, stopStream, stopVoice]);

  const fullScreen =
    stage === 'hello' || stage === 'guiding' || stage === 'looking' || stage === 'questions' || stage === 'choose';

  // The page behind the camera must not scroll under somebody's thumb.
  useEffect(() => {
    if (!fullScreen || typeof document === 'undefined') return;
    const before = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = before;
    };
  }, [fullScreen]);

  // The REC counter, while the camera is up.
  useEffect(() => {
    if (!fullScreen || walkStartedAt === null) return;
    const tick = () => setRecSeconds(Math.max(0, (Date.now() - walkStartedAt) / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [fullScreen, walkStartedAt]);

  // Out of the camera and back on the page: show where things continue.
  useEffect(() => {
    if (stage === 'review') rootRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [stage]);

  // The plan an "after" pass replays is the one actually walked — rooms in
  // the order chosen, close-ups as built from what was seen.
  useEffect(() => {
    if (steps.length && stage !== 'plan' && stage !== 'starting') onPlan?.(steps);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [steps]);

  advanceRef.current = advance;
  resumeRef.current = resumeFromQuestions;

  // ── Questions, said out loud ───────────────────────────────────────────────

  const roomQuestions = stage === 'questions' ? (scouted[steps[index]?.spaceKey] ?? []) : [];
  const openQuestion = roomQuestions.find((q) => answers[q.id] === undefined);

  const answerQuestion = useCallback((id: string, value: boolean, via: 'voice' | 'touch') => {
    lastAnswerVia.current = via;
    setAnswers((prev) => ({ ...prev, [id]: value }));
  }, []);

  answerRef.current = (heard: string) => {
    if (stageRef.current !== 'questions') return;
    // An answer first, "move on" only if it was not one: "sí, listo" is a yes.
    const yes = openQuestion ? parseYesNo(heard) : null;
    // Not clearly a yes or a no: leave the question open rather than guess.
    if (openQuestion && yes !== null) answerQuestion(openQuestion.id, yes, 'voice');
    else if (wantsToContinue(heard)) resumeFromQuestions();
  };

  /**
   * Asks the open question aloud, and the next one once it is answered.
   *
   * When the last one was answered by voice the walk simply carries on — the
   * person never had to look at the screen, and making them tap "Seguir"
   * would undo that. Answered by touch, they are looking at the card already
   * and may want to change an answer, so the button is theirs to press.
   */
  const gateSpace = stage === 'questions' ? steps[index] : undefined;
  const gateMismatch = gateSpace ? mismatch[gateSpace.spaceKey] : undefined;

  useEffect(() => {
    if (stage !== 'questions') return;
    if (gateSpace && gateMismatch && !mismatchSaid.current.has(gateSpace.spaceKey)) {
      mismatchSaid.current.add(gateSpace.spaceKey);
      talk(
        SAY_ROOM_CHECK[langRef.current].mismatch(
          gateMismatch,
          theSpace(gateSpace.roomType, wordsFor(gateSpace, langRef.current).spaceLabel, langRef.current),
        ),
      );
      return;
    }
    if (openQuestion) {
      // The room's remark opens its first question: "La cocina se ve muy
      // bien… ¿Quieres que limpiemos el horno por dentro?"
      const remark = takeRemark(steps[index]?.spaceKey);
      const question = spokenQuestion(openQuestion, langRef.current);
      talk(remark ? `${remark} ${question}` : question);
      return;
    }
    if (lastAnswerVia.current === 'voice') {
      talk(SAY_CHAT[langRef.current].moveOn);
      const t = setTimeout(() => resumeRef.current(), 1200);
      return () => clearTimeout(t);
    }
    // Keyed on the question, not the object: re-running for the same open
    // question would read it out again on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, openQuestion?.id, gateMismatch]);

  // ── The closing chat ───────────────────────────────────────────────────────

  /** The first closing question still open. "Elegir día" without a day is still open. */
  const openChat: ChatTopic | undefined =
    stage === 'chat'
      ? CHAT_ORDER.find((topic) =>
          // "No hay niños" is an answer: unanswered is undefined, not false.
          topic === 'when' ? !visit.when || (visit.when === 'date' && !visit.date) : visit[topic] === undefined,
        )
      : undefined;

  const setVisitPart = useCallback((part: Partial<VisitDetails>, via: 'voice' | 'touch') => {
    chatVia.current = via;
    setVisit((prev) => ({ ...prev, ...part }));
  }, []);

  const finishRef = useRef<(slug: string) => void>(() => {});

  chatAnswerRef.current = (heard: string) => {
    const at = stageRef.current;
    if (at === 'depth') {
      const slug = parseDepth(heard);
      if (slug) finishRef.current(slug);
      return;
    }
    if (at !== 'chat') return;
    // Only the open question is listened for: "por la tarde" while the bot is
    // asking about products is not an answer to anything. And an answer is
    // tried before "move on", so "la semana siguiente" books a week instead
    // of skipping the question.
    let answered = false;
    if (openChat === 'kids') {
      const kids = parseKids(heard);
      if (kids !== null) {
        setVisitPart({ kids }, 'voice');
        answered = true;
      }
    } else if (openChat === 'pets') {
      const pets = parsePets(heard);
      if (pets) {
        setVisitPart({ pets }, 'voice');
        answered = true;
      }
    } else if (openChat === 'frequency') {
      const frequency = parseFrequency(heard);
      if (frequency) {
        setVisitPart({ frequency }, 'voice');
        answered = true;
      }
    } else if (openChat === 'when') {
      const parsed = parseWhen(heard);
      if (parsed.when || parsed.timeOfDay) {
        setVisitPart(parsed, 'voice');
        answered = true;
      }
    } else if (openChat === 'products') {
      const products = parseProducts(heard);
      if (products) {
        setVisitPart({ products }, 'voice');
        answered = true;
      }
    } else if (openChat === 'tools') {
      const tools = parseTools(heard);
      if (tools) {
        setVisitPart({ tools }, 'voice');
        answered = true;
      }
    }
    if (!answered && wantsToContinue(heard)) setStage('depth');
  };

  /** Asks the open closing question aloud; carries on by itself after a spoken last answer. */
  useEffect(() => {
    if (stage !== 'chat') return;
    if (openChat) {
      talk(SAY_CHAT[langRef.current][openChat]);
      return;
    }
    if (chatVia.current === 'voice') {
      talk(SAY_CHAT[langRef.current].closing);
      const t = setTimeout(() => setStage('depth'), 900);
      return () => clearTimeout(t);
    }
  }, [stage, openChat, talk]);

  useEffect(() => {
    if (stage === 'depth') talk(SAY_CHAT[langRef.current].depth);
  }, [stage, talk]);

  /**
   * Runs one step: speak it, watch the stream, shoot when it is right.
   *
   * All of a step's behaviour lives in this one effect, keyed on the step
   * itself, so moving to the next step tears the whole thing down — timers,
   * watcher, pan buffer — and builds it again. Sharing any of that across
   * steps is how a pan's leftover frames end up attached to the next
   * instruction.
   *
   * It also talks back when the shot would be useless — too dark to see, a
   * phone that never stops moving, a pan swung instead of swept — the way the
   * person holding the camera would if they were a cleaner. Each of those is
   * said at most once per step: a phone that nags is a phone people stop
   * listening to.
   *
   * And it waits. A sweep films only once the person says they are at the
   * doorway; a close-up is taken when they point and hold still, or say
   * "listo". Time passing alone moves nothing on (see REMIND_MS).
   */
  useEffect(() => {
    // "Lo que vi" is up: this close-up has not been asked for yet. Somebody
    // reading the labels holds the phone still, and a still phone shoots.
    if (stage !== 'guiding' || !current || paused || overviewOpen) return;

    // A remark about the room just left opens this instruction, and the step
    // waits for it: a sweep must not start while the bot is still talking
    // about the kitchen.
    const preface = prefaceRef.current;
    prefaceRef.current = null;
    const words = wordsFor(current, langRef.current);
    const isPan = current.mode === 'pan';
    // A sweep waits at the doorway, and says so.
    const instruction = isPan ? `${words.spoken} ${SAY_WAIT[langRef.current].atDoor}` : words.spoken;
    talk(preface ? `${preface} ${instruction}` : instruction);
    const prefaceMs = preface ? estimateSpeechMs(preface) : 0;
    stepStartedAt.current = Date.now() + prefaceMs;
    setRemarkShown(preface);
    setWatching('waiting');
    setNotice(null);
    setSweeping(false);
    setMissed(false);

    const watcher = new SettleWatcher();
    const panBuffer: PanSample[] = [];
    const panDeltas: number[] = [];
    let startedAt = Date.now() + prefaceMs;
    let previous: Signature | null = null;
    let done = false;
    /** A sweep films only after the person starts it. */
    let armed = false;
    let warnedDark = false;
    let warnedShake = false;
    let warnedFast = false;
    let reminded = false;
    /** Consecutive dark samples, so a dim second in a hallway is not "dark". */
    let darkRun = 0;
    /** Set while the step waits for the light it asked for. */
    let lightBy = 0;
    let panExtraMs = 0;
    let torchOn = false;
    /** Looks the live voice has had at this close-up. */
    let liveChecks = 0;

    const finishStep = (frames?: string[], scoutFrames?: string[]) => {
      if (done) return;
      done = true;
      sweepStartRef.current = null;
      sweepStopRef.current = null;
      advanceRef.current('capture', frames, scoutFrames);
    };

    /** The sweep as filmed: the most different lit frames for the price, the whole of it for the look. */
    const finishSweep = () => {
      const lit = panBuffer.filter((sample) => !sample.dark);
      const sweep = evenly((lit.length ? lit : panBuffer).map((sample) => sample.frame), SCOUT_FRAMES);
      finishStep(spreadPick(usablePanFrames(panBuffer, current.frames), current.frames), sweep);
    };

    repeatRef.current = () => talk(isPan && !armed ? instruction : words.spoken);

    if (isPan) {
      sweepStopRef.current = null;
      sweepStartRef.current = () => {
        if (done || armed) return;
        armed = true;
        sweepStartRef.current = null;
        talk(SAY_WAIT[langRef.current].go);
        startedAt = Date.now();
        // A "listo" still in the air must not end the sweep it just started.
        stepStartedAt.current = Date.now();
        setSweeping(true);
        setWatching('moving');
        // "Ya está": ends the sweep with what it has — or, a moment in, one
        // shot of what is in front of the lens, as the shutter always did.
        sweepStopRef.current = () => {
          if (done || Date.now() - startedAt < LEAD_IN_MS) return;
          if (panBuffer.length >= 2) finishSweep();
          else finishStep();
        };
      };
    }

    const lightTorch = () => {
      if (torchOn || !torchAvailable()) return false;
      torchOn = true;
      void setTorch(true);
      return true;
    };

    /**
     * True when the bot asked for light and the step should wait for it.
     * Asked once per room; after that the flashlight goes on silently where
     * there is one, and the step simply carries on where there is not.
     */
    const askForLight = (): boolean => {
      warnedDark = true;
      if (darkSpaces.current.has(current.spaceKey)) {
        lightTorch();
        return false;
      }
      darkSpaces.current.add(current.spaceKey);
      if (lightTorch()) {
        talk(SAY[langRef.current].darkTorch);
        setNotice(COPY[langRef.current].darkTorchNotice);
      } else {
        talk(SAY[langRef.current].dark);
        setNotice(COPY[langRef.current].darkNotice);
      }
      return true;
    };

    const timer = setInterval(() => {
      const now = Date.now();
      const elapsed = now - startedAt;
      // Don't shoot over the instruction still being spoken.
      if (elapsed < LEAD_IN_MS) return;

      const signature = grabSignature();
      const delta = difference(previous, signature);
      previous = signature;
      const dark = isTooDark(signature);
      darkRun = dark ? darkRun + 1 : 0;
      const staysDark = darkRun >= DARK_SAMPLES;

      if (current.mode === 'pan') {
        // Waiting at the doorway: nothing is filmed until the person says so.
        if (!armed) return;

        // Light first: a sweep through a dark room is several photographs of
        // nothing, and the room's questions are built from them.
        if (staysDark && !warnedDark && askForLight()) {
          panBuffer.length = 0;
          panDeltas.length = 0;
          previous = null;
          darkRun = 0;
          startedAt = now + DARK_PAUSE_MS;
          return;
        }

        const frame = grabFrame();
        if (frame) panBuffer.push({ frame, signature, dark, sharpness: sharpnessOf(grabGray()) });
        // The first sample has nothing to compare with and reads as 1.
        if (delta < 1) panDeltas.push(delta);
        setWatching('moving');

        if (!warnedFast && panTooFast(panDeltas)) {
          warnedFast = true;
          talk(SAY[langRef.current].slower);
          panExtraMs = PAN_SLOWER_EXTRA_MS;
        }

        // The sweep itself has a length: once started, it ends on its own.
        if (elapsed >= LEAD_IN_MS + PAN_WINDOW_MS + panExtraMs) {
          // Keep the most different frames, so a sweep covers the room rather
          // than returning three photographs of the same cupboard — choosing
          // only among the ones that are lit and in focus, or a fast swing
          // wins by being the most "different" blur.
          // The scout reads the whole sweep, in the order it was filmed, so it
          // can say where along it each thing sits; the analysis keeps only
          // the most different few.
          finishSweep();
        }
        return;
      }

      const settled = watcher.push(signature);
      setWatching(watcher.state);

      // Waiting for the light that was asked for: shoot as soon as there is
      // some and the phone is steady. Past the grace period, back to waiting
      // for the person like any other close-up.
      if (lightBy) {
        if (!dark && delta <= STILL) finishStep();
        else if (now >= lightBy) lightBy = 0;
        return;
      }

      // Dark for a couple of seconds: say so now, before anything is taken.
      if (staysDark && !warnedDark && askForLight()) {
        lightBy = now + DARK_GRACE_MS;
        return;
      }

      // Pointed at it and held still: that is the person saying "this one".
      if (settled) {
        // A cupboard opened fast and held still settles before the dark has
        // lasted long enough to be called dark. Checked again at the shutter,
        // so the quick case gets the same question as the slow one.
        if (dark && !warnedDark && askForLight()) {
          lightBy = now + DARK_GRACE_MS;
          return;
        }
        // With the live voice, it looks first: "acércate un poco", or the
        // shot. A look it cannot answer leaves the shutter to decide, as it
        // always has — pointing and holding still is the person saying "this".
        const conversation = liveRef.current;
        if (conversation?.canCheck && liveChecks < LIVE_CHECKS_PER_STEP) {
          const picture = grabCheckFrame();
          if (picture) {
            liveChecks += 1;
            void conversation.check(picture, words.title).then((verdict) => {
              if (verdict === 'failed') finishStep();
            });
            return;
          }
        }
        finishStep();
        return;
      }

      // Nothing yet, for a while: say once how to go on, and keep waiting.
      if (!reminded && elapsed >= LEAD_IN_MS + REMIND_MS) {
        reminded = true;
        talk(SAY_WAIT[langRef.current].remind);
        setNotice(COPY[langRef.current].remindNotice);
        return;
      }

      // Still moving this late: ask for a steady hand, once.
      if (!warnedShake && watcher.state === 'moving' && elapsed >= LEAD_IN_MS + SHAKE_WARN_MS) {
        warnedShake = true;
        talk(SAY[langRef.current].steady);
      }
    }, WATCH_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      done = true;
      sweepStartRef.current = null;
      sweepStopRef.current = null;
      if (torchOn) void setTorch(false);
    };
  }, [stage, current, paused, overviewOpen, grabFrame, grabSignature, grabGray, grabCheckFrame, torchAvailable, setTorch, talk]);

  /**
   * The big button, and "listo": puts "Lo que vi" away, starts a sweep waiting
   * at the doorway, ends one under way, or takes the close-up.
   */
  const primaryAction = () => {
    // With the room's labels up, the first press only starts the close-ups:
    // whatever the camera faces now is the doorway, not the sink.
    if (overviewOpenRef.current) {
      setOverview(null);
      return;
    }
    if (current?.mode === 'pan') {
      if (sweepStartRef.current) {
        sweepStartRef.current();
        return;
      }
      if (sweepStopRef.current) {
        sweepStopRef.current();
        return;
      }
    }
    advance('capture');
  };
  const primaryRef = useRef(primaryAction);
  primaryRef.current = primaryAction;

  /**
   * Re-binds the stream whenever the stage swaps one `<video>` for another.
   *
   * The planning screen and the walkthrough render the element in different
   * places, so React unmounts one and mounts the other; a `srcObject` set
   * before the swap is attached to a node that no longer exists, and the
   * preview comes up black. Binding from an effect makes the element the
   * source of truth rather than the moment the stream arrived.
   */
  useEffect(() => {
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream || video.srcObject === stream) return;
    video.srcObject = stream;
    video.play().catch(() => {});
  }, [stage]);

  // ── Voice ──────────────────────────────────────────────────────────────────

  const startVoice = useCallback(() => {
    // The live voice listens for itself; two listeners would answer twice.
    if (liveRef.current?.accepting) return;
    const recognition = getRecognition();
    if (!recognition) return;

    recognition.lang = SPEECH_TAG[langRef.current];
    recognition.continuous = false;
    recognition.interimResults = false;

    recognition.onresult = (event) => {
      const results = Array.from(event.results as ArrayLike<ArrayLike<{ transcript: string }>>);
      const transcript = results[results.length - 1]?.[0]?.transcript ?? '';
      if (!transcript) return;

      // The phone's speaker reaches its own microphone. Anything heard while
      // it is talking is the app hearing itself, not the person.
      if (isSpeaking()) return;

      // Answering a question is a different conversation from driving the
      // camera: "dale" is a yes here, and must not photograph whatever the
      // phone happens to face while somebody reads the card.
      if (stageRef.current === 'questions') {
        setHeard(transcript);
        answerRef.current(transcript);
        return;
      }
      if (stageRef.current === 'chat' || stageRef.current === 'depth') {
        setHeard(transcript);
        chatAnswerRef.current(transcript);
        return;
      }
      // "Me llamo Ana", "Ana" — once the question has been asked. Not clearly a
      // name, nothing happens: the card is on the screen to type it.
      if (stageRef.current === 'hello') {
        if (Date.now() < helloListenFrom.current) return;
        setHeard(transcript);
        const said = parseName(transcript);
        if (said) acceptNameRef.current(said);
        else if (/\b(prefiero no|no quiero|rather not|skip)\b/.test(normalize(transcript))) acceptNameRef.current(null);
        return;
      }
      // "La cocina", "vamos al baño", "ya es todo" — once the question has been
      // said. Nothing said in this stage names a room or ends the walk.
      if (stageRef.current === 'choose') {
        if (Date.now() < chooseListenFrom.current) return;
        setHeard(transcript);
        if (wantsToFinishWalk(transcript)) {
          finishWalkRef.current();
          return;
        }
        const key = templateFromSpeech(transcript);
        if (key) chooseRef.current(key);
        return;
      }
      if (stageRef.current !== 'guiding') return;

      // The same grace period the shutter honours. A command arriving before
      // the instruction has finished landing is almost always the tail of the
      // previous step, and it would shoot at whatever the camera is pointed at
      // while somebody is still walking.
      if (Date.now() - stepStartedAt.current < LEAD_IN_MS) return;

      const text = normalize(transcript);
      setHeard(transcript);

      // "Listo" is the button: it starts a sweep waiting at the doorway, ends
      // one under way, or takes the close-up. "Repite" says it all again.
      // Anything else is not guessed at — the screen says what it listens for.
      const commands = COMMANDS[langRef.current];
      const words = text.split(' ');
      setMissed(false);
      if (commands.repeat.some((w) => (w.includes(' ') ? text.includes(w) : words.includes(w)))) repeatRef.current();
      else if (commands.skip.some((w) => text.includes(w))) {
        // With "Lo que vi" up, "saltar" puts it away: the close-up it would
        // skip has not been asked for yet.
        if (overviewOpenRef.current) setOverview(null);
        else advanceRef.current('skip');
      } else if (commands.capture.some((w) => words.includes(w))) primaryRef.current();
      else setMissed(true);
    };

    recognition.onerror = (event) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        listeningRef.current = false;
        setVoiceOn(false);
      }
      // 'no-speech' and 'aborted' are normal during a walkthrough; onend restarts.
    };

    recognition.onend = () => {
      if (!listeningRef.current) return;
      try {
        recognition.start();
      } catch {
        // Already starting; the next onend retries.
      }
    };

    try {
      recognition.start();
      recognitionRef.current = recognition;
      listeningRef.current = true;
      setVoiceOn(true);
    } catch {
      setVoiceOn(false);
    }
  }, []);

  /**
   * The camera again after the phone was put away: the system may have taken
   * it back while the page was out of sight, and a black viewfinder on the way
   * back would read as the app having died.
   */
  const reopenCamera = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks?.()[0];
    if (track && track.readyState === 'live') {
      await videoRef.current?.play().catch(() => {});
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch {
      setError(COPY[langRef.current].reopenFailed);
    }
  }, []);

  /**
   * Leaving the app pauses the walk. Before this, a phone switched to another
   * app kept talking — the clock moved steps on, and each said its
   * instruction to an empty kitchen. Now it goes quiet and stops listening;
   * back on screen, the step starts again from its instruction.
   */
  useEffect(() => {
    if (!fullScreen) return;
    const onVisibility = () => {
      if (document.hidden) {
        stopSpeaking();
        stopVoice();
        setPaused(true);
        return;
      }
      setPaused(false);
      void reopenCamera();
      startVoice();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [fullScreen, stopVoice, startVoice, reopenCamera]);

  // The live voice too, wherever the walk is: silent and deaf while the
  // phone is put away, back on the way back.
  const liveActive = liveStatus === 'connecting' || liveStatus === 'live';
  useEffect(() => {
    if (!liveActive) return;
    const onVisibility = () => {
      if (document.hidden) liveRef.current?.pause();
      else liveRef.current?.resume();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [liveActive]);

  /**
   * Opens the live conversation for this walkthrough. If it cannot be had,
   * or drops on the way, the walk carries on with the phone's own voice,
   * starting with whatever was still unsaid.
   */
  const startLive = useCallback(() => {
    liveRef.current?.stop();
    setLiveDropped(null);
    let connected = false;
    const conversation = new LiveConversation({
      snapshot: () => liveSnapshotRef.current,
      act: (action) => liveActRef.current(action),
      heard: (text) => setHeard(text),
      status: (status) => {
        setLiveStatus(status);
        if (status === 'live') {
          connected = true;
          setVoiceOn(true);
        }
      },
      fallback: (unsaid) => {
        if (liveRef.current === conversation) liveRef.current = null;
        setLiveDropped(connected ? 'dropped' : 'unavailable');
        setVoiceOn(false);
        if (unsaid.length) talk(unsaid.join(' '));
        if (LISTENING_STAGES.includes(stageRef.current)) startVoice();
      },
    });
    liveRef.current = conversation;
    void conversation.start(liveConnector(langRef.current));
  }, [talk, startVoice]);

  // ── Start ──────────────────────────────────────────────────────────────────

  async function begin() {
    setError('');

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setStage('unsupported');
      return;
    }

    // An open walk starts empty and grows a space at a time; an "after" pass
    // replays the plan of its "before".
    const initial: CaptureStep[] = fixedPlan?.length ? fixedPlan : [];

    setStage('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        // `ideal`, not `exact`, so a laptop or a single-camera phone still works.
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }

      setSteps(initial);
      latest.current = { ...latest.current, steps: initial };
      if (initial.length) onPlan?.(initial);
      setShots([]);
      setIndex(0);
      // A new walkthrough may be in a different home, or the same one with the
      // lights now on.
      darkSpaces.current = new Set();
      remarksRef.current = {};
      toldRemarks.current = new Set();
      prefaceRef.current = null;
      // Each space's share of the frames. A fixed plan divided them up front;
      // an open walk gives each space its share as it is added (chooseSpace).
      // Either way a room's first look may use less of it, never more.
      const allowance = new Map<string, number>();
      for (const step of initial) {
        if (step.mode !== 'pan') allowance.set(step.spaceKey, (allowance.get(step.spaceKey) ?? 0) + 1);
      }
      allowanceRef.current = allowance;
      adaptedRef.current = new Set();
      lookToken.current += 1;
      setLightened([]);
      fromReview.current = false;
      setName(null);
      nameRef.current = null;
      setNameDraft('');
      setWalkStartedAt(Date.now());
      if (initial.length) {
        setStage('guiding');
      } else if (greet) {
        setStage('hello');
      } else {
        setChooseFrom('start');
        setChooseAt(0);
        setStage('choose');
      }
      // Before the first line is said, so the greeting is the live voice's.
      if (live && liveOffered && liveWanted && !initial.length) startLive();
      startVoice();
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      setStage(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'unsupported');
      setError(
        name === 'NotAllowedError' ? copy.denied : copy.unsupported,
      );
    }
  }

  function finish(slug: string) {
    stopVoice();
    // A moment to finish its last sentence, with the microphone already off.
    liveRef.current?.stop(2500);
    liveRef.current = null;
    const asked = Object.values(scouted).flat();
    const tidying = noteFrom(asked, answers);
    // The tidy-up request rides along with whatever the customer typed, since
    // clutter is already a scored dimension and must not be billed twice as
    // minutes. The crew still has to be told in words.
    const focusNotes = [focus.trim(), tidying].filter(Boolean).join(' ');
    const repairs = repairsFrom(asked, answers);
    // For the company, not the model: when, with what, and what to fix. None
    // of it is about where to look in the photos, so none of it goes in focus.
    const companyNotes = [visitNote(visit), repairNote(repairs)].filter(Boolean).join(' ');

    onComplete({
      frames: shots.map((s) => s.frame),
      captions: shots.map((s) => captionFor(s.step)),
      serviceSlug: slug,
      focus: focusNotes || undefined,
      request: focus.trim() || undefined,
      depthChoices: depthChoicesFrom(asked, answers),
      spaces: [...new Set(shots.map((s) => wordsFor(s.step, lang).spaceLabel))],
      name: name ?? undefined,
      lang,
      visit: Object.keys(visit).length ? visit : undefined,
      repairs: repairs.length ? repairs : undefined,
      notes: companyNotes || undefined,
    });
  }
  finishRef.current = finish;

  /** From the review to the closing chat, listening again for the answers. */
  function beginChat() {
    setHeard('');
    setStage('chat');
    startVoice();
  }

  /** Re-opens the camera on one already-shot step. */
  async function retake(stepIndex: number) {
    setRetakeOf(stepIndex);
    setIndex(stepIndex);
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
        audio: false,
      });
      streamRef.current = stream;
      setStage('guiding');
      startVoice();
    } catch {
      setRetakeOf(null);
      setError(copy.reopenFailed);
    }
  }

  /** Steps back one, discarding what that step captured. */
  function goBack() {
    if (index === 0) return;
    const previous = steps[index - 1];
    setShots((prev) => prev.filter((s) => s.step.id !== previous.id));
    setIndex(index - 1);
    setError('');
  }

  /** Forgets everything the scout said about a space. */
  function forgetSpace(key: string) {
    setMismatch((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setScouted((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    delete remarksRef.current[key];
    toldRemarks.current.delete(key);
    mismatchSaid.current.delete(key);
  }

  /**
   * Films a space again from its first step — the answer to "esto parece un
   * coche" when the person simply was not in the kitchen yet.
   */
  function redoSpace(key: string) {
    const first = steps.findIndex((s) => s.spaceKey === key);
    if (first < 0) return;
    setShots((prev) => prev.filter((s) => s.step.spaceKey !== key));
    forgetSpace(key);
    // Filmed again from its pan, so it is looked at again.
    adaptedRef.current.delete(key);
    lookToken.current += 1;
    setGateNext(null);
    setError('');
    setStage('guiding');
    setIndex(first);
  }

  /**
   * Takes a space out of the walkthrough entirely — the answer to "esto parece
   * una oficina" in an office with no kitchen. Its frames are discarded, so
   * the price can never include it, and its steps go too, so the review does
   * not list them as skipped.
   */
  function dropSpace(key: string) {
    const resumeAt = gateNext ?? index + 1;
    const removedBefore = steps.slice(0, resumeAt).filter((s) => s.spaceKey === key).length;
    const remaining = steps.filter((s) => s.spaceKey !== key);
    setShots((prev) => prev.filter((s) => s.step.spaceKey !== key));
    forgetSpace(key);
    // Its key is free again: the next space of that kind is a new space, to
    // be looked at, lit and given frames from scratch.
    adaptedRef.current.delete(key);
    allowanceRef.current.delete(key);
    darkSpaces.current.delete(key);
    setLightened((prev) => prev.filter((k) => k !== key));
    setSteps(remaining);
    if (stage !== 'questions') return;
    const next = resumeAt - removedBefore;
    setGateNext(null);
    if (next >= remaining.length && openWalk) {
      setChooseFrom('space');
      setChooseAt(remaining.length);
      setStage('choose');
      return;
    }
    if (next >= remaining.length) {
      stopStream();
      stopVoice();
      talk(SAY_CHAT[langRef.current].done);
      setIndex(Math.max(0, remaining.length - 1));
      setStage('review');
    } else {
      setStage('guiding');
      setIndex(next);
    }
  }

  /**
   * "¿Me salté algo? Enséñamelo." One extra step, in the space it belongs to,
   * captioned so the analysis knows the customer pointed at it. Runs through
   * the retake path, so it comes back to the review when taken.
   */
  function pointAtMissed(space: { spaceKey: string; roomType: RoomType; spaceLabel: string; spaceLabelEn: string } | null) {
    setChoosingMissed(false);
    const n = steps.filter((s) => s.pointed).length + 1;
    const where = space ?? {
      spaceKey: `extra-${n}`,
      roomType: 'other' as RoomType,
      spaceLabel: COPY.es.otherSpot,
      spaceLabelEn: COPY.en.otherSpot,
    };
    const step: CaptureStep = {
      id: `${where.spaceKey}-pointed-${n}`,
      spaceKey: where.spaceKey,
      roomType: where.roomType,
      spaceLabel: where.spaceLabel,
      title: POINTED_TITLE,
      spoken: SAY_ROOM_CHECK.es.point,
      after: SAY_ROOM_CHECK.es.pointAfter,
      en: {
        title: POINTED_TITLE_EN,
        spoken: SAY_ROOM_CHECK.en.point,
        after: SAY_ROOM_CHECK.en.pointAfter,
        spaceLabel: where.spaceLabelEn,
      },
      mode: 'settle',
      frames: 1,
      optional: true,
      pointed: true,
    };
    // Right after its space's last step, so a space's frames stay together.
    const last = steps.map((s) => s.spaceKey).lastIndexOf(where.spaceKey);
    const at = last >= 0 ? last + 1 : steps.length;
    setSteps([...steps.slice(0, at), step, ...steps.slice(at)]);
    void retake(at);
  }

  /**
   * "Falta un espacio": the camera again, at the chooser, for a space that was
   * left out when "ya es todo" came too early. Everything filmed is kept, and
   * closing comes back here.
   */
  async function addMoreSpaces() {
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
        audio: false,
      });
      streamRef.current = stream;
      fromReview.current = true;
      setChooseFrom('review');
      setChooseAt(steps.length);
      setStage('choose');
      startVoice();
    } catch {
      setError(copy.reopenFailed);
    }
  }

  // ── The live conversation's view of the walk ───────────────────────────────

  /** What the chooser offers: every kind of space, those that still fit. */
  const chooserKinds =
    stage === 'choose'
      ? SPACE_TEMPLATES.filter((t) => openSpace(t.key, steps, OPEN_WALK_FRAMES - planFrameCount(steps))).map((t) => t.key)
      : [];
  const filmedSpaces = [...new Set(shots.map((s) => wordsFor(s.step, lang).spaceLabel))];

  {
    const at = current ? wordsFor(current, lang) : null;
    const inSpace = current ? steps.filter((s) => s.spaceKey === current.spaceKey) : [];
    liveSnapshotRef.current = {
      stage: LIVE_STAGES.includes(stage) ? (stage as LiveStage) : 'other',
      lang,
      chooseFrom,
      filmed: filmedSpaces,
      kinds: chooserKinds,
      space: at?.spaceLabel,
      stepTitle: at?.title,
      instruction: at?.spoken,
      stepNumber: inSpace.findIndex((s) => s.id === current?.id) + 1,
      stepCount: inSpace.length,
      mode: current?.mode,
      sweeping,
      optional: current?.optional,
      questions: roomQuestions.map((q) => ({
        id: q.id,
        prompt: q.prompt,
        extraMinutes: q.extraMinutes,
        answered: answers[q.id] !== undefined,
      })),
      mismatch:
        gateSpace && gateMismatch
          ? { saw: gateMismatch === 'none' ? 'something that is not part of a home' : gateMismatch, space: at?.spaceLabel ?? '' }
          : null,
      chatTopic: openChat ?? null,
    };
  }

  /**
   * What the live voice's tools do: the same functions the buttons call, so
   * a spoken "listo" and a tapped "Siguiente" cannot do different things.
   * What it may ask for, and when, was already checked (checkToolCall).
   */
  liveActRef.current = (action: LiveAction): string | null => {
    switch (action.type) {
      case 'name':
        acceptNameRef.current(action.name);
        return null;
      case 'choose':
        chooseRef.current(action.kind);
        return null;
      case 'finish':
        finishWalkRef.current();
        return null;
      case 'sweep':
        if (!sweepStartRef.current) return 'The sweep cannot start yet. Wait for the next STATE.';
        sweepStartRef.current();
        return null;
      case 'shot':
        // The same grace the shutter and the spoken commands honour: a call
        // arriving as a step begins is about the step before.
        if (Date.now() - stepStartedAt.current < LEAD_IN_MS) return 'The step just changed. Wait for the person.';
        primaryRef.current();
        return null;
      case 'skip':
        if (Date.now() - stepStartedAt.current < LEAD_IN_MS) return 'The step just changed. Wait for the person.';
        // The same as a spoken "saltar": the labels go, the close-up stays.
        if (overviewOpenRef.current) {
          setOverview(null);
          return null;
        }
        advanceRef.current('skip');
        return null;
      case 'answer':
        answerQuestion(action.id, action.yes, 'voice');
        return null;
      case 'continue':
        if (stageRef.current === 'questions') resumeRef.current();
        else setStage('depth');
        return null;
      case 'mismatch': {
        const key = gateSpace?.spaceKey;
        if (!key) return 'There is nothing to decide now.';
        if (action.choice === 'redo') redoSpace(key);
        else if (action.choice === 'remove') dropSpace(key);
        else resumeFromQuestions();
        return null;
      }
      case 'detail':
        setVisitPart(action.detail, 'voice');
        return null;
      case 'service':
        finishRef.current(action.slug);
        return null;
      case 'review':
        if (shots.length === 0) return 'Nothing has been filmed yet.';
        if (serviceSlug || fixedPlan?.length) finish(serviceSlug ?? DEPTH_SLUGS[0]);
        else beginChat();
        return null;
    }
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  if (stage === 'denied' || stage === 'unsupported') {
    return (
      <div className="space-y-3">
        {error && (
          <div className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {stage === 'denied' && (
          <button
            type="button"
            onClick={() => {
              setStage('plan');
              setError('');
            }}
            className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border text-sm font-medium"
          >
            <RotateCcw className="h-4 w-4" /> {copy.retryCamera}
          </button>
        )}
        {fallback}
      </div>
    );
  }

  if ((stage === 'plan' || stage === 'starting') && fixedPlan?.length) {
    // Replaying a known plan: nothing to choose, so nothing is asked.
    const spaces = Array.from(new Set(fixedPlan.map((s) => wordsFor(s, lang).spaceLabel)));
    return (
      <div className="space-y-4">
        <div>
          <h3 className="font-semibold">{title ?? copy.replayTitle}</h3>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{copy.replayIntro(fixedPlan.length)}</p>
        </div>

        <ul className="rounded-2xl border divide-y text-sm">
          {spaces.map((label) => (
            <li key={label} className="flex items-center gap-2 p-3">
              <Check className="h-4 w-4 shrink-0 text-brand-600" />
              {label}
            </li>
          ))}
        </ul>

        {error && <p className="text-sm text-red-600">{error}</p>}

        <button
          type="button"
          onClick={begin}
          disabled={disabled || stage === 'starting'}
          className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-xl bg-brand-600 text-base font-semibold text-white disabled:opacity-60"
        >
          <Camera className="h-5 w-5" />
          {stage === 'starting' ? copy.opening : copy.startShort}
        </button>

        <video ref={videoRef} playsInline muted className="hidden" />
      </div>
    );
  }

  if (stage === 'plan' || stage === 'starting') {
    return (
      <div className="space-y-4">
        <div>
          <p className="text-sm font-medium">{copy.langQuestion}</p>
          <div className="mt-2 grid grid-cols-2 gap-2" role="group" aria-label={copy.langQuestion}>
            {LANGS.map((code) => (
              <button
                key={code}
                type="button"
                aria-pressed={lang === code}
                onClick={() => {
                  langChosen.current = true;
                  setLang(code);
                }}
                className={`min-h-[44px] rounded-xl border-2 text-sm font-medium transition-colors ${
                  lang === code
                    ? 'border-brand-600 bg-brand-50 text-brand-800 dark:bg-brand-950/40 dark:text-brand-200'
                    : 'dark:border-white/15'
                }`}
              >
                {LANG_NAMES[code]}
              </button>
            ))}
          </div>
          {/* Honest about the limit instead of silently answering a Russian
              speaker in English: the phone said Russian, and we heard it. */}
          {phonePrimary && (
            <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
              {copy.phoneLanguageNote(languageName(phonePrimary, lang))}
            </p>
          )}
        </div>

        {/* No list of rooms to fill in: the walk asks where to go as it goes,
            and the person knows their home better than any form does. */}
        <div>
          <h3 className="font-semibold">{copy.planTitle}</h3>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{copy.planIntro}</p>
          <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">{copy.planLength}</p>
        </div>

        {/* The live conversation, where there is one. Said before the camera
            opens, not after: who hears the voice is the person's to decide. */}
        {live && liveOffered && (
          <div className="rounded-2xl border p-3 dark:border-white/10" data-testid="live-option">
            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                checked={liveWanted}
                onChange={(e) => setLiveWanted(e.target.checked)}
                className="mt-1 h-5 w-5 shrink-0 accent-brand-600"
              />
              <span>
                <span className="flex items-center gap-1.5 text-sm font-medium">
                  <AudioLines className="h-4 w-4 text-brand-600" /> {copy.liveToggle}
                </span>
                <span className="mt-0.5 block text-xs text-slate-500 dark:text-slate-400">{copy.liveToggleHint}</span>
              </span>
            </label>
            {liveWanted && (
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400" data-testid="live-privacy">
                {copy.livePrivacy}
              </p>
            )}
          </div>
        )}

        {error && <p className="text-sm text-red-600">{error}</p>}

        <button
          type="button"
          onClick={begin}
          disabled={disabled || stage === 'starting'}
          className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-xl bg-brand-600 text-base font-semibold text-white disabled:opacity-60"
        >
          <Camera className="h-5 w-5" />
          {stage === 'starting' ? copy.opening : copy.start}
        </button>

        <video ref={videoRef} playsInline muted className="hidden" />
      </div>
    );
  }

  if (fullScreen) {
    const words = current ? wordsFor(current, lang) : null;
    const sheet = stage === 'questions' || stage === 'choose' || stage === 'hello';
    // Counted within the space, not the walk: an open walk has no total, and
    // "2 de 4" in the bathroom says where somebody is better than "9 de 23".
    const ofSpace = current ? steps.filter((s) => s.spaceKey === current.spaceKey) : [];
    const atInSpace = current ? ofSpace.findIndex((s) => s.id === current.id) : -1;
    // The room's card, filling in as its close-ups are taken: what each was
    // about once it has been reached, and "—" before. Only for a room whose
    // first look named what it saw, placed or not; any other room looks as it
    // always did.
    const spaceLabels = current ? seenLabels[current.spaceKey] : undefined;
    const overviewTags = overview ? pinnable(seenLabels[overview.spaceKey] ?? [], overview.frames.length) : [];
    const cardRows =
      current && current.mode !== 'pan' && spaceLabels?.length
        ? ofSpace
            .filter((s) => s.mode !== 'pan')
            .map((s) => {
              const done = shots.some((shot) => shot.step.id === s.id);
              const passed = steps.findIndex((x) => x.id === s.id) < index;
              const state: 'done' | 'now' | 'skipped' | 'next' = done
                ? 'done'
                : s.id === current.id
                  ? 'now'
                  : passed
                    ? 'skipped'
                    : 'next';
              const about = seenObjectsFor(s);
              const detail =
                state === 'done' || state === 'now'
                  ? spaceLabels.find((t) => about.includes(t.name) && t.detail)?.detail
                  : undefined;
              return { id: s.id, title: wordsFor(s, lang).title, state, detail };
            })
        : [];
    const fitting = new Set(chooserKinds);
    const filmed = filmedSpaces;
    /* The camera fills the phone from the moment it opens, like the phone's
       own camera app: nobody should have to scroll to find the viewfinder
       while holding a fridge door open. Everything during the walk — the room
       chooser, the questions — appears over it. Mounted on <body>, because a
       fixed layer inside the page sits under the page's sticky header and
       inside whatever box the page puts it in. */
    return createPortal(
      <div
        className="fixed inset-0 z-[70] flex flex-col bg-black text-white"
        role="dialog"
        aria-modal="true"
        aria-label={copy.closeWalk}
        data-testid="walkthrough"
      >
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <video ref={videoRef} playsInline muted className="absolute inset-0 h-full w-full object-cover" />

          {overviewOpen && overview && (
            <SeenOverview
              frames={overview.frames}
              tags={overviewTags}
              first={overview.first}
              here={copy.seenHere}
              hint={copy.seenHint}
            />
          )}

          {/* Held still in front of a close-up: the frame it is looking at, the
              way the phone's own scanner draws one. Only a drawing — what takes
              the shot is still the person holding still, or "listo". */}
          {stage === 'guiding' && current && current.mode !== 'pan' && !overviewOpen && watching === 'settling' && words && (
            <div className="pointer-events-none absolute inset-x-[10%] bottom-[22%] top-[42%]" data-testid="scanning">
              <span aria-hidden className="absolute left-0 top-0 h-7 w-7 rounded-tl-lg border-l-[3px] border-t-[3px] border-emerald-400" />
              <span aria-hidden className="absolute right-0 top-0 h-7 w-7 rounded-tr-lg border-r-[3px] border-t-[3px] border-emerald-400" />
              <span aria-hidden className="absolute bottom-0 left-0 h-7 w-7 rounded-bl-lg border-b-[3px] border-l-[3px] border-emerald-400" />
              <span aria-hidden className="absolute bottom-0 right-0 h-7 w-7 rounded-br-lg border-b-[3px] border-r-[3px] border-emerald-400" />
              <span className="absolute -bottom-10 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-emerald-400 bg-emerald-950/80 px-3 py-1 text-sm font-semibold text-white">
                {words.title} · {copy.scanning}
              </span>
            </div>
          )}

          <div className="absolute inset-x-0 top-0 bg-gradient-to-b from-black/85 via-black/50 to-transparent px-4 pb-10 pt-[max(0.75rem,env(safe-area-inset-top))]">
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={closeWalk}
                aria-label={copy.closeWalk}
                className="grid h-10 w-10 place-items-center rounded-full bg-white/15"
              >
                <X className="h-5 w-5" />
              </button>
              <div className="flex items-center gap-2">
                {/* Talking to a voice model is said on screen while it lasts. */}
                {liveActive && (
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-2.5 py-1 text-xs font-semibold"
                    data-testid="live-status"
                  >
                    {liveStatus === 'live' ? <AudioLines className="h-3.5 w-3.5" /> : <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {liveStatus === 'live' ? copy.liveOn : copy.liveConnecting}
                  </span>
                )}
                {/* It is a video: the counter says so, the way a camera app does. */}
                <span
                  className="inline-flex items-center gap-1.5 rounded-full bg-red-600 px-2.5 py-1 text-xs font-semibold tabular-nums"
                  data-testid="rec"
                >
                  <span className="h-2 w-2 animate-pulse rounded-full bg-white" /> REC {clock(recSeconds)}
                </span>
              </div>
            </div>
            {liveDropped && (
              <p className="mt-2 text-xs text-amber-200" data-testid="live-dropped">
                {liveDropped === 'dropped' ? copy.liveDropped : copy.liveUnavailable}
              </p>
            )}
            {overviewOpen && words && (
              <>
                <p className="mt-3 text-xs font-medium uppercase tracking-wide text-white/70">
                  {copy.seenCounter(words.spaceLabel)}
                </p>
                <p className="mt-1 text-xl font-semibold leading-snug">{copy.seenTitle}</p>
                <p
                  className="mt-2 inline-flex items-center gap-2 rounded-full border border-white/15 bg-slate-900/75 px-3 py-1 text-sm"
                  data-testid="seen-count"
                >
                  <span aria-hidden className="h-2 w-2 rounded-full bg-emerald-400" />
                  {copy.seenCount(words.spaceLabel, overviewTags.length)}
                </p>
              </>
            )}
            {!overviewOpen && stage !== 'choose' && stage !== 'hello' && words && (
              <>
                <p className="mt-3 text-xs font-medium uppercase tracking-wide text-white/70">
                  {copy.stepCounter(words.spaceLabel, atInSpace + 1, ofSpace.length)}
                </p>
                {/* Said on screen, never silently: fewer close-ups here is
                    what lets the rooms still to come into the price. */}
                {current && lightened.includes(current.spaceKey) && current.mode === 'pan' && stage === 'guiding' && (
                  <p className="mt-1 text-xs text-amber-200">{copy.spaceLightened(words.spaceLabel)}</p>
                )}
                {/* The remark about the room just left, while it is being said. */}
                {remarkShown && stage === 'guiding' && (
                  <p className="mt-1 text-sm leading-snug text-white/80">“{remarkShown}”</p>
                )}
                <p className="mt-1 text-xl font-semibold leading-snug">
                  {stage === 'looking' ? copy.looking : words.spoken}
                </p>
                {/* A sweep waits at the doorway until the person starts it. */}
                {stage === 'guiding' && current?.mode === 'pan' && !sweeping && (
                  <p className="mt-1 text-sm leading-snug text-white/85" data-testid="sweep-hint">
                    {copy.sweepHint}
                  </p>
                )}
                {notice && stage === 'guiding' && (
                  <p className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-amber-500/90 px-2.5 py-1 text-sm font-medium text-black">
                    <AlertTriangle className="h-4 w-4" /> {notice}
                  </p>
                )}
                {stage === 'guiding' && cardRows.length > 0 && (
                  <div
                    ref={cardRef}
                    className="relative -mx-4 mt-2 flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                    data-testid="room-card"
                    aria-label={copy.cardSeen}
                  >
                    {cardRows.map((row) => (
                      <span
                        key={row.id}
                        data-state={row.state}
                        className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs ${
                          row.state === 'done'
                            ? 'bg-emerald-500/25 text-emerald-50'
                            : row.state === 'now'
                              ? 'bg-amber-400/25 font-semibold text-white ring-1 ring-amber-300'
                              : row.state === 'skipped'
                                ? 'bg-white/5 text-white/40'
                                : 'bg-white/10 text-white/60'
                        }`}
                      >
                        {row.state === 'done' ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${row.state === 'now' ? 'bg-amber-300' : 'bg-white/40'}`} />
                        )}
                        {row.title}
                        {row.detail && <span className="text-amber-200">· {row.detail}</span>}
                      </span>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

          {/* What the app is doing right now. Without this the camera looks
              frozen while it waits, and people start pressing things. */}
          {(stage === 'guiding' || stage === 'looking') && !overviewOpen && (
            <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/80 to-transparent p-3">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium text-white ${
                  stage === 'guiding' && watching === 'settling' ? 'bg-emerald-600' : 'bg-white/15'
                }`}
              >
                {stage === 'looking' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <span className={`h-2 w-2 rounded-full ${watching === 'waiting' ? 'bg-white/70' : 'animate-pulse bg-white'}`} />
                )}
                {stage === 'looking'
                  ? copy.looking
                  : current?.mode === 'pan'
                    ? sweeping
                      ? copy.sweeping
                      : copy.sweepWaiting
                    : watching === 'settling'
                      ? copy.settling
                      : watching === 'moving'
                        ? copy.moving
                        : copy.waiting}
              </span>
              {voiceOn && stage === 'guiding' && (
                <span className="inline-flex min-w-0 items-center gap-1 text-right text-xs text-white/70">
                  <Mic className="h-3.5 w-3.5 shrink-0" />
                  {/* Heard and not understood: said on the screen, never out
                      loud — the phone would hear its own "listo". */}
                  {heard ? (missed ? `“${heard}” — ${copy.notUnderstood}` : `“${heard}”`) : liveActive ? copy.liveHint : copy.sayReady}
                </span>
              )}
            </div>
          )}

          <div
            className="absolute bottom-0 left-0 h-1 bg-brand-500 transition-all"
            style={{ width: `${(Math.max(0, atInSpace) / Math.max(1, ofSpace.length)) * 100}%` }}
          />

          {sheet && (
            <div className="absolute inset-x-0 bottom-0 max-h-[80%] space-y-3 overflow-y-auto rounded-t-3xl bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-slate-900 shadow-2xl dark:bg-slate-900 dark:text-white">
              {error && <p className="text-sm text-red-600">{error}</p>}

              {/* Hello, and a name to say it with. Typed or said; not needed. */}
              {stage === 'hello' && (
                <form
                  className="space-y-3"
                  data-testid="hello"
                  onSubmit={(e) => {
                    e.preventDefault();
                    acceptName(parseName(nameDraft) ?? typedName(nameDraft));
                  }}
                >
                  <p className="text-lg font-semibold">{copy.nameTitle}</p>
                  <input
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    placeholder={copy.namePlaceholder}
                    aria-label={copy.namePlaceholder}
                    autoComplete="given-name"
                    maxLength={40}
                    className="min-h-[48px] w-full rounded-xl border bg-white px-3 text-base dark:bg-white/5"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="submit"
                      disabled={!typedName(nameDraft)}
                      className="min-h-[52px] rounded-xl bg-brand-600 text-base font-semibold text-white disabled:opacity-50"
                    >
                      {copy.continue}
                    </button>
                    <button
                      type="button"
                      onClick={() => acceptName(null)}
                      className="min-h-[52px] rounded-xl border-2 text-sm font-medium dark:border-white/15"
                    >
                      {copy.nameSkip}
                    </button>
                  </div>
                  <p className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                    {voiceOn && <Mic className="h-3.5 w-3.5 shrink-0" />}
                    {voiceOn && heard ? copy.heard(heard) : copy.nameHint}
                  </p>
                </form>
              )}

              {/* Where to go now: any kind of space, as many as the home has,
                  until "ya es todo". The options are on the screen and never
                  said aloud — see SAY_CHOOSE. */}
              {stage === 'choose' && (
                <div className="space-y-3" data-testid="choose-space">
                  <p className="text-lg font-semibold">{chooseFrom === 'start' ? copy.chooseFirst : copy.chooseNext}</p>
                  {filmed.length > 0 && (
                    <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                      <Check className="h-3.5 w-3.5 text-brand-600" /> {copy.chooseFilmed} {joinList(filmed, lang)}
                    </p>
                  )}
                  {fitting.size === 0 ? (
                    <p className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      {copy.chooseFull}
                    </p>
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
                      {SPACE_TEMPLATES.filter((t) => fitting.has(t.key)).map((tpl) => (
                        <button
                          key={tpl.key}
                          type="button"
                          onClick={() => chooseSpace(tpl.key)}
                          className="flex min-h-[52px] items-center gap-2 rounded-xl border-2 px-3 text-left text-sm font-medium dark:border-white/15"
                        >
                          <span aria-hidden>{tpl.emoji}</span>
                          {lang === 'en' ? tpl.labelEn : tpl.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {steps.length > 0 && (
                    <button
                      type="button"
                      onClick={finishWalk}
                      className="inline-flex min-h-[52px] w-full items-center justify-center gap-2 rounded-xl bg-brand-600 text-base font-semibold text-white"
                    >
                      <Check className="h-5 w-5" /> {copy.chooseDone}
                    </button>
                  )}
                  <p className="flex items-start gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                    {voiceOn && <Mic className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                    <span>
                      {voiceOn && heard ? copy.heard(heard) : copy.chooseHint}
                      {steps.length > 0 && ` ${copy.chooseFinishHint}`}
                    </span>
                  </p>
                </div>
              )}

              {stage === 'questions' && gateNext !== null && gateSpace && gateMismatch && (
                <div className="space-y-3 rounded-2xl border-2 border-amber-500 bg-amber-50 p-4 dark:bg-amber-950/30" data-testid="room-mismatch">
                  <p className="flex items-start gap-2 text-base font-semibold text-amber-950 dark:text-amber-100">
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
                    {copy.mismatchTitle(gateMismatch === 'none' ? null : aRoom(gateMismatch, lang))}
                  </p>
                  <p className="text-sm text-amber-900 dark:text-amber-200">
                    {copy.mismatchBody(theSpace(gateSpace.roomType, wordsFor(gateSpace, lang).spaceLabel, lang))}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => redoSpace(gateSpace.spaceKey)}
                      className="min-h-[52px] rounded-xl bg-amber-600 px-2 text-sm font-semibold text-white"
                    >
                      {copy.redoSpace(wordsFor(gateSpace, lang).spaceLabel)}
                    </button>
                    <button
                      type="button"
                      onClick={() => dropSpace(gateSpace.spaceKey)}
                      className="min-h-[52px] rounded-xl border-2 border-amber-600 px-2 text-sm font-semibold text-amber-900 dark:text-amber-100"
                    >
                      {copy.dropSpace(wordsFor(gateSpace, lang).spaceLabel)}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={resumeFromQuestions}
                    className="min-h-[40px] w-full text-sm text-amber-900/70 underline dark:text-amber-200/70"
                  >
                    {copy.keepAnyway}
                  </button>
                </div>
              )}

              {stage === 'questions' && gateNext !== null && !gateMismatch && (
                <div className="space-y-3 rounded-2xl border-2 border-brand-500 bg-brand-50 p-4 dark:bg-brand-950/30">
                  <p className="text-sm font-medium text-brand-900 dark:text-brand-200">
                    {roomQuestions.length === 1 ? copy.oneQuestion : copy.someQuestions}
                  </p>
                  {/* What the bot just said about the room, kept on screen. */}
                  {remarksRef.current[steps[index]?.spaceKey] && (
                    <p className="rounded-xl bg-white/70 p-3 text-sm italic text-brand-950 dark:bg-white/5 dark:text-brand-100">
                      “{remarksRef.current[steps[index]?.spaceKey]}”
                    </p>
                  )}
                  {voiceOn && (
                    <p className="flex items-center gap-1.5 text-xs text-brand-900/70 dark:text-brand-200/70">
                      <Mic className="h-3.5 w-3.5" />
                      {heard ? copy.heard(heard) : copy.answerAloud}
                    </p>
                  )}

                  {roomQuestions.map((q) => {
                    const answered = answers[q.id];
                    return (
                      <div
                        key={q.id}
                        className={`rounded-xl bg-white p-3 dark:bg-white/5 ${
                          q.id === openQuestion?.id ? 'ring-2 ring-brand-500' : ''
                        }`}
                      >
                        <p className="text-base font-medium">{q.prompt}</p>
                        {q.extraMinutes > 0 && (
                          /* Shown so a yes is informed rather than a trap: nobody
                             should discover what they agreed to on the invoice. */
                          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                            {copy.addsMinutes(q.extraMinutes)}
                          </p>
                        )}
                        <div className="mt-2 grid grid-cols-2 gap-2">
                          {[
                            { label: copy.yes, value: true },
                            { label: copy.no, value: false },
                          ].map((opt) => (
                            <button
                              key={opt.label}
                              type="button"
                              onClick={() => answerQuestion(q.id, opt.value, 'touch')}
                              className={`min-h-[48px] rounded-xl border-2 text-base font-medium transition-colors ${
                                answered === opt.value
                                  ? 'border-brand-600 bg-brand-100 text-brand-900 dark:bg-brand-900/40 dark:text-brand-100'
                                  : 'dark:border-white/15'
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}

                  <button
                    type="button"
                    onClick={resumeFromQuestions}
                    className="min-h-[52px] w-full rounded-xl bg-brand-600 text-base font-semibold text-white"
                  >
                    {copy.carryOn}
                  </button>
                  {/* Unanswered is a real answer: it leaves the service default
                      alone rather than forcing a choice nobody wanted to make. */}
                  <p className="text-center text-xs text-brand-900/60 dark:text-brand-200/60">
                    {copy.unansweredStandard}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* The walkthrough moves on by itself. These stay because automatic
            detection has one honest failure mode — a phone held perfectly
            still from the start never changes enough to trigger it — and
            because a browser with no speech engine leaves nothing else. */}
        {/* "Lo que vi": one way on, the same as "listo". No skipping from here —
            the close-up it would skip has not been asked for yet. */}
        {stage === 'guiding' && overviewOpen && (
          <div className="bg-black px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
            <button
              type="button"
              onClick={primaryAction}
              className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-xl bg-brand-600 text-base font-semibold text-white"
            >
              {copy.seenStart} <ChevronRight className="h-5 w-5" />
            </button>
          </div>
        )}
        {stage === 'guiding' && !overviewOpen && (
          <div className="space-y-1 bg-black px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
            {error && <p className="text-sm text-red-400">{error}</p>}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={primaryAction}
                className="inline-flex min-h-[56px] flex-1 items-center justify-center gap-2 rounded-xl bg-brand-600 text-base font-semibold text-white"
              >
                {current?.mode === 'pan' && !sweeping ? (
                  <>
                    <Camera className="h-5 w-5" /> {copy.sweepStart}
                  </>
                ) : retakeOf !== null ? (
                  <>
                    <Check className="h-5 w-5" /> {copy.retakeThis}
                  </>
                ) : (
                  <>
                    {copy.takeNow} <ChevronRight className="h-5 w-5" />
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => advance('skip')}
                className="inline-flex min-h-[56px] flex-1 items-center justify-center gap-2 rounded-xl border border-white/25 text-sm font-medium text-white"
              >
                <SkipForward className="h-4 w-4" /> {current?.optional ? copy.dontHave : copy.skip}
              </button>
            </div>
            {/* Going back one step, discarding what it caught. Without this the
                only remedy for a blurry moment is redoing the whole walkthrough,
                which nobody does — they keep it, and the estimate is built on it. */}
            {retakeOf === null && index > 0 && (
              <button
                type="button"
                onClick={goBack}
                className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl text-sm font-medium text-white/60"
              >
                <ChevronLeft className="h-4 w-4" /> {copy.back(steps[index - 1] ? wordsFor(steps[index - 1], lang).title : '')}
              </button>
            )}
            {!synthesisSupported() && <p className="text-center text-xs text-white/50">{copy.noSpeech}</p>}
          </div>
        )}
      </div>,
      document.body,
    );
  }

  if (stage === 'chat') {
    const chip = (active: boolean) =>
      `min-h-[44px] rounded-xl border-2 px-3 text-sm font-medium transition-colors ${
        active
          ? 'border-brand-600 bg-brand-100 text-brand-900 dark:bg-brand-900/40 dark:text-brand-100'
          : 'dark:border-white/15'
      }`;
    const block = (topic: ChatTopic) =>
      `rounded-2xl border p-4 dark:border-white/10 ${topic === openChat ? 'ring-2 ring-brand-500' : ''}`;
    const today = new Date().toISOString().slice(0, 10);

    return (
      <div className="space-y-4">
        <div>
          <h3 className="font-semibold">{copy.chatTitle}</h3>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {copy.chatIntro} {copy.chatNotPrice}
          </p>
          {voiceOn && (
            <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
              <Mic className="h-3.5 w-3.5" /> {heard ? copy.heard(heard) : copy.listening}
            </p>
          )}
        </div>

        {/* The home first — who lives there and how it is kept — then the
            visit. None of it reaches the price: see VisitDetails. */}
        <div className={block('kids')}>
          <p className="font-medium">{copy.kidsQuestion}</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {([true, false] as const).map((value) => (
              <button
                key={String(value)}
                type="button"
                onClick={() => setVisitPart({ kids: value }, 'touch')}
                className={chip(visit.kids === value)}
              >
                {KIDS_LABELS[lang][value ? 'yes' : 'no']}
              </button>
            ))}
          </div>
        </div>

        <div className={block('pets')}>
          <p className="font-medium">{copy.petsQuestion}</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(Object.keys(PET_LABELS[lang]) as PetsAnswer[]).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setVisitPart({ pets: p }, 'touch')}
                className={chip(visit.pets === p)}
              >
                {PET_LABELS[lang][p]}
              </button>
            ))}
          </div>
        </div>

        <div className={block('frequency')}>
          <p className="font-medium">{copy.frequencyQuestion}</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(Object.keys(FREQUENCY_LABELS[lang]) as CleaningFrequency[]).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setVisitPart({ frequency: f }, 'touch')}
                className={chip(visit.frequency === f)}
              >
                {FREQUENCY_LABELS[lang][f]}
              </button>
            ))}
          </div>
        </div>

        <div className={block('products')}>
          <p className="font-medium">{copy.productsQuestion}</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(Object.keys(PRODUCT_LABELS[lang]) as ProductPreference[]).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setVisitPart({ products: p }, 'touch')}
                className={chip(visit.products === p)}
              >
                {PRODUCT_LABELS[lang][p]}
              </button>
            ))}
          </div>
        </div>

        <div className={block('when')}>
          <p className="font-medium">{copy.whenQuestion}</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(Object.keys(WHEN_LABELS[lang]) as WhenPreference[]).map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => setVisitPart({ when: w }, 'touch')}
                className={chip(visit.when === w)}
              >
                {WHEN_LABELS[lang][w]}
              </button>
            ))}
          </div>
          {visit.when === 'date' && (
            <input
              type="date"
              min={today}
              value={visit.date ?? ''}
              aria-label={copy.dayLabel}
              onChange={(e) => setVisitPart({ date: e.target.value || undefined }, 'touch')}
              className="mt-2 min-h-[44px] w-full rounded-xl border bg-white px-3 text-base dark:bg-white/5"
            />
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {(Object.keys(TIME_LABELS[lang]) as TimeOfDay[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setVisitPart({ timeOfDay: t }, 'touch')}
                className={chip(visit.timeOfDay === t)}
              >
                {TIME_LABELS[lang][t]}
              </button>
            ))}
          </div>
        </div>

        <div className={block('tools')}>
          <p className="font-medium">{copy.toolsQuestion}</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(Object.keys(TOOLS_LABELS[lang]) as ToolsPreference[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setVisitPart({ tools: t }, 'touch')}
                className={chip(visit.tools === t)}
              >
                {TOOLS_LABELS[lang][t]}
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setStage('depth')}
          className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-xl bg-brand-600 text-base font-semibold text-white"
        >
          {copy.carryOn} <ChevronRight className="h-5 w-5" />
        </button>
        {/* Unanswered is fine: the company asks on the phone, as it would have
            without any of this. */}
        <p className="text-center text-xs text-slate-500 dark:text-slate-400">
          {copy.unansweredLater}
        </p>
      </div>
    );
  }

  // review + depth share the thumbnail strip.
  return (
    <div ref={rootRef} className="scroll-mt-20 space-y-4">
      <div>
        <h3 className="font-semibold">{copy.reviewTitle}</h3>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{copy.reviewIntro}</p>
      </div>

      {/* Grouped by space and named, because "18 fotos" tells nobody whether
          the second bathroom was actually filmed. A list of what WAS captured
          is the only way somebody can notice what wasn't. */}
      {(() => {
        const bySpace = new Map<string, typeof shots>();
        for (const shot of shots) {
          const name = wordsFor(shot.step, lang).spaceLabel;
          const list = bySpace.get(name) ?? [];
          list.push(shot);
          bySpace.set(name, list);
        }
        const skipped = steps.filter((st) => !st.pointed && !shots.some((sh) => sh.step.id === st.id));

        return (
          <div className="space-y-4">
            {[...bySpace.entries()].map(([label, list]) => {
              const key = list[0].step.spaceKey;
              const saw = mismatch[key];
              const pan = steps.findIndex((st) => st.spaceKey === key && st.mode === 'pan');
              const pointedHere = list.filter((sh) => sh.step.pointed);
              return (
              <div key={label}>
                <p className="mb-1.5 text-sm font-medium">
                  {label} <span className="text-slate-400">· {list.length}</span>
                </p>
                {/* The scout answered after the room was left: the same notice,
                    here, where it can still be acted on. */}
                {saw && stage === 'review' && (
                  <div className="mb-2 rounded-xl border border-amber-400 bg-amber-50 p-3 text-sm dark:bg-amber-950/30" data-testid="late-mismatch">
                    <p className="font-medium text-amber-950 dark:text-amber-100">
                      {copy.lateMismatch(saw === 'none' ? null : aRoom(saw, lang))}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {pan >= 0 && (
                        <button type="button" onClick={() => retake(pan)} className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white">
                          {copy.redoPan}
                        </button>
                      )}
                      <button type="button" onClick={() => dropSpace(key)} className="rounded-lg border border-amber-600 px-3 py-1.5 text-xs font-semibold">
                        {copy.dropSpace(label)}
                      </button>
                    </div>
                  </div>
                )}
                {pointedHere.map((sh) => {
                  const result = pointed[sh.step.id];
                  if (!result) return null;
                  return (
                    <p key={sh.step.id} className="mb-1.5 text-xs text-slate-600 dark:text-slate-300" data-testid="pointed-result">
                      {result.status === 'looking'
                        ? copy.pointLooking
                        : result.status === 'found'
                          ? copy.pointFound(joinList(result.labels, lang))
                          : result.status === 'unknown'
                            ? copy.pointUnknown
                            : copy.pointSaved}
                    </p>
                  );
                })}
                <div className="grid grid-cols-4 gap-2">
                  {list.map((shot) => (
                    <button
                      key={shot.step.id + shot.frame.slice(-12)}
                      type="button"
                      onClick={() => retake(steps.findIndex((st) => st.id === shot.step.id))}
                      className="space-y-1 text-left"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={shot.frame}
                        alt={wordsFor(shot.step, lang).title}
                        className="aspect-square w-full rounded-lg object-cover"
                      />
                      <span className="block truncate text-[10px] leading-tight text-slate-500">
                        {wordsFor(shot.step, lang).title}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
              );
            })}

            {/* "¿Me salté algo?" — the customer knows the house; the script
                does not. Pointing beats describing: the model then sees it.
                Gone once the walk holds as many frames as the server takes,
                or the 37th would cost the whole quote. */}
            {stage === 'review' && shots.length > 0 && planFrameCount(steps) < MAX_GUIDED_FRAMES && (
              <div className="rounded-xl border border-dashed p-3">
                {!choosingMissed ? (
                  <button
                    type="button"
                    onClick={() => setChoosingMissed(true)}
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 text-sm font-semibold text-brand-700 dark:text-brand-300"
                  >
                    <Camera className="h-4 w-4" /> {copy.missedButton}
                  </button>
                ) : (
                  <>
                    <p className="text-sm font-medium">{copy.missedWhere}</p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {[...new Map(shots.map((sh) => [sh.step.spaceKey, sh.step])).values()].map((st) => (
                        <button
                          key={st.spaceKey}
                          type="button"
                          onClick={() =>
                            pointAtMissed({
                              spaceKey: st.spaceKey,
                              roomType: st.roomType,
                              spaceLabel: st.spaceLabel,
                              spaceLabelEn: st.en?.spaceLabel ?? st.spaceLabel,
                            })
                          }
                          className="min-h-[40px] rounded-full border px-3 text-sm"
                        >
                          {wordsFor(st, lang).spaceLabel}
                        </button>
                      ))}
                      <button type="button" onClick={() => pointAtMissed(null)} className="min-h-[40px] rounded-full border px-3 text-sm">
                        {copy.otherSpot}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {skipped.length > 0 && (
              <div className="rounded-xl border border-dashed p-3">
                <p className="text-sm font-medium">{copy.skipped(skipped.length)}</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {skipped.map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => retake(steps.findIndex((x) => x.id === st.id))}
                      className="rounded-full border px-2.5 py-1 text-xs"
                    >
                      + {wordsFor(st, lang).spaceLabel} · {wordsFor(st, lang).title}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {shots.length === 0 && (
        <p className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {copy.noPhotos}
        </p>
      )}

      {stage === 'review' && (
        <div className="space-y-2">
          <button
            type="button"
            disabled={shots.length === 0}
            onClick={() => (serviceSlug || fixedPlan?.length ? finish(serviceSlug ?? DEPTH_SLUGS[0]) : beginChat())}
            className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-xl bg-brand-600 text-base font-semibold text-white disabled:opacity-60"
          >
            {copy.continue} <ChevronRight className="h-5 w-5" />
          </button>
          {/* "Ya es todo" said too early is fixed here, without filming the
              rest of the home again. */}
          {openWalk && shots.length > 0 && (
            <button
              type="button"
              onClick={addMoreSpaces}
              className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border-2 border-brand-600 text-sm font-semibold text-brand-700 dark:text-brand-300"
            >
              <Camera className="h-4 w-4" /> {copy.addSpace}
            </button>
          )}
          {openWalk && (
            <button
              type="button"
              onClick={() => {
                setShots([]);
                setSteps([]);
                setIndex(0);
                setStage('plan');
              }}
              className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border text-sm font-medium"
            >
              <RotateCcw className="h-4 w-4" /> {copy.startOver}
            </button>
          )}
        </div>
      )}

      {stage === 'depth' && (
        <div className="space-y-2">
          {/* Asked before the depth buttons, because those submit. A field
              underneath a button that ends the flow is a field nobody fills. */}
          <label className="block">
            <span className="font-semibold">{copy.focusQuestion}</span>
            <span className="mt-1 block text-sm text-slate-500 dark:text-slate-400">{copy.focusHint}</span>
            <textarea
              value={focus}
              onChange={(e) => setFocus(e.target.value)}
              rows={2}
              maxLength={400}
              className="mt-2 w-full rounded-xl border bg-white px-3 py-2 text-sm outline-none dark:bg-white/5"
            />
          </label>

          <h4 className="pt-2 font-semibold">{copy.depthQuestion}</h4>
          <p className="text-sm text-slate-500 dark:text-slate-400">{copy.depthIntro}</p>
          {voiceOn && (
            <p className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
              <Mic className="h-3.5 w-3.5" />
              {heard ? copy.heard(heard) : copy.depthVoiceHint}
            </p>
          )}
          {DEPTH_SLUGS.map((slug) => ({ slug, ...copy.depth[slug] })).map((opt) => (
            <button
              key={opt.slug}
              type="button"
              onClick={() => finish(opt.slug)}
              className="flex w-full items-start gap-3 rounded-xl border p-4 text-left hover:border-brand-500"
            >
              <Check className="mt-0.5 h-5 w-5 shrink-0 text-brand-600" />
              <span>
                <span className="block font-medium">{opt.label}</span>
                <span className="block text-sm text-slate-500 dark:text-slate-400">{opt.detail}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
