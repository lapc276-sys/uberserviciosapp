import {
  checkMessage,
  checkToolCall,
  needsHeard,
  parseArgs,
  sayMessage,
  stateMessage,
  type LiveAction,
  type LiveSnapshot,
} from './protocol';

/**
 * The live conversation, on the phone: what goes to the voice model and what
 * comes back.
 *
 * The walkthrough stays the one deciding. It tells the model where it is
 * (STATE) and what to say (SAY), from the same lines the phone's own voice
 * would have said; the model talks, listens, and asks for actions through
 * tools, each checked against the screen and — for the answers that change
 * the job — against the transcript of what the person actually said.
 *
 * No React and no WebRTC in here, so it can be tested with a fake line:
 * tests/live.test.ts.
 */

export type LiveStatus = 'connecting' | 'live' | 'ended' | 'failed';

/** What a camera check came to. Only 'failed' lets the shutter decide on its own. */
export type CheckVerdict = 'shot' | 'coached' | 'failed' | 'dropped';

/** A server event, as loosely as it arrives. */
export type ServerEvent = { type?: string; [key: string]: unknown };

export interface LiveTransport {
  send(event: Record<string, unknown>): void;
  close(): void;
  setMicEnabled(on: boolean): void;
  setOutputMuted(muted: boolean): void;
}

export interface LiveHandlers {
  onEvent(event: ServerEvent): void;
  onClose(reason: string): void;
}

export type LiveConnect = (handlers: LiveHandlers) => Promise<LiveTransport>;

/** What the walkthrough gives the conversation. */
export interface LiveHost {
  /** The walkthrough as it is now. */
  snapshot(): LiveSnapshot;
  /** Does what a tool asked for, or says why not. */
  act(action: LiveAction): string | null;
  /** What the person was heard saying, for the screen. */
  heard(text: string): void;
  status(status: LiveStatus): void;
  /**
   * The conversation ended before the walkthrough did: carry on with the
   * phone's own voice, starting with what was still unsaid.
   */
  fallback(unsaid: string[]): void;
}

export interface LiveTimings {
  /** How long a tool call collects what it caused before answering. */
  toolWindowMs: number;
  /** How long an answer that changes the job waits for the transcript of what was said. */
  heardWaitMs: number;
  /** Lines said within this of each other go out as one. */
  coalesceMs: number;
  /** How long a change of state waits for a line to ride on before going alone. */
  stateDelayMs: number;
  /** How long a camera check waits for the model before the shutter decides. */
  checkTimeoutMs: number;
  /** A response asked for that never starts is given up after this. */
  responseStartMs: number;
  /** The whole conversation, at most. */
  maxMs: number;
}

/**
 * Hypotheses, like every timing in the walkthrough. `maxMs` is about money:
 * past it, the walk carries on with the phone's own voice.
 */
export const LIVE_TIMINGS: LiveTimings = {
  toolWindowMs: 450,
  heardWaitMs: 2500,
  coalesceMs: 150,
  stateDelayMs: 400,
  checkTimeoutMs: 6000,
  responseStartMs: 5000,
  maxMs: 25 * 60 * 1000,
};

/** Refused calls in a row after which a refusal no longer earns the model another turn. */
const MAX_REFUSALS_IN_ROW = 2;

/** Failed attempts to start a response before giving up on the line. */
const MAX_START_ERRORS = 3;

/** Transcripts kept, newest; an answer is checked against the last thing said. */
const MAX_TRANSCRIPTS = 40;

function systemItem(text: string) {
  return { type: 'conversation.item.create', item: { type: 'message', role: 'system', content: [{ type: 'input_text', text }] } };
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

interface Output {
  callId: string;
  output: Record<string, unknown>;
  respond: boolean;
}

interface PendingCheck {
  frame: string;
  title: string;
  resolve: (verdict: CheckVerdict) => void;
}

interface ActiveCheck {
  itemId: string;
  resolve: (verdict: CheckVerdict) => void;
  /** The response answering it, once it has started. */
  responseId: string | null;
  timer: ReturnType<typeof setTimeout>;
}

export class LiveConversation {
  private readonly t: LiveTimings;
  private transport: LiveTransport | null = null;
  private state: LiveStatus = 'connecting';
  private paused = false;

  /** A response is under way, or has been asked for. */
  private responding = false;
  private currentResponse: string | null = null;
  /** A response is owed as soon as nothing is in the way. */
  private owed = false;
  private startErrors = 0;

  private sayQueue: string[] = [];
  private outputs: Output[] = [];
  private openWindows = 0;
  /** Lines said while a tool call is collecting what it caused. */
  private windowSay: string[] | null = null;

  private pendingCheck: PendingCheck | null = null;
  private activeCheck: ActiveCheck | null = null;
  /** Check images to take out of the conversation once nothing is answering them. */
  private staleImages: string[] = [];
  private checkSeq = 0;
  private imagesOff = false;

  private transcripts = new Map<string, string>();
  private lastUserItem: string | null = null;
  /** A thing said, and the response that used it to answer something that changes the job. */
  private consumedBy = new Map<string, string>();
  private waiters = new Map<string, Array<(text: string | null) => void>>();

  private handled = new Set<string>();
  private refusalsInRow = 0;
  private lastState = '';
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly host: LiveHost,
    timings: Partial<LiveTimings> = {},
  ) {
    this.t = { ...LIVE_TIMINGS, ...timings };
  }

  get status(): LiveStatus {
    return this.state;
  }

  /** True while lines for the walkthrough's voice go here instead of to the phone's synthesiser. */
  get accepting(): boolean {
    return this.state === 'connecting' || this.state === 'live';
  }

  /** A camera check can be sent: connected, on screen, and the model takes images. */
  get canCheck(): boolean {
    return this.state === 'live' && !this.paused && !this.imagesOff;
  }

  async start(connect: LiveConnect): Promise<void> {
    this.host.status('connecting');
    let transport: LiveTransport;
    try {
      transport = await connect({ onEvent: (e) => this.onEvent(e), onClose: (r) => this.onClose(r) });
    } catch (err) {
      this.fail(`could not connect (${err instanceof Error ? err.message : 'unknown'})`);
      return;
    }
    // Hung up, or given up on, while connecting.
    if (this.state !== 'connecting') {
      transport.close();
      return;
    }
    this.transport = transport;
    this.state = 'live';
    this.host.status('live');
    if (this.paused) {
      transport.setMicEnabled(false);
      transport.setOutputMuted(true);
    }
    this.later(() => this.fail('time limit reached'), this.t.maxMs);
    this.pump();
  }

  /** Hangs up. `graceMs` lets the last thing being said finish, with the microphone already off. */
  stop(graceMs = 0): void {
    if (this.state === 'ended' || this.state === 'failed') return;
    this.state = 'ended';
    const transport = this.transport;
    this.transport = null;
    this.teardown();
    if (transport) {
      transport.setMicEnabled(false);
      if (graceMs > 0) setTimeout(() => transport.close(), graceMs);
      else transport.close();
    }
    this.host.status('ended');
  }

  /** The page went out of sight: silence now, deaf until back. */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    // What was about to be said is said again on the way back, from the start.
    this.sayQueue = [];
    this.windowSay?.splice(0);
    this.pendingCheck?.resolve('dropped');
    this.pendingCheck = null;
    this.endCheck('dropped');
    const transport = this.transport;
    if (!transport) return;
    transport.setMicEnabled(false);
    transport.setOutputMuted(true);
    if (this.responding) transport.send({ type: 'response.cancel' });
    transport.send({ type: 'output_audio_buffer.clear' });
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.transport) {
      this.transport.setMicEnabled(true);
      this.transport.setOutputMuted(false);
    }
    this.pump();
  }

  /** A line the walkthrough wants said. */
  relay(text: string): void {
    if (!this.accepting || this.paused || !text.trim()) return;
    if (this.windowSay) {
      this.windowSay.push(text);
      return;
    }
    this.sayQueue.push(text);
    this.schedulePump(this.t.coalesceMs);
  }

  /** Called on every render: the model hears about a change even when nothing is said with it. */
  noteState(): void {
    if (this.state !== 'live' || this.paused || this.stateTimer) return;
    if (stateMessage(this.host.snapshot()) === this.lastState) return;
    this.stateTimer = this.later(() => {
      this.stateTimer = null;
      this.pump();
    }, this.t.stateDelayMs);
  }

  /**
   * Somebody pointed and held still: does the camera show the target? The
   * model answers by taking the shot or by saying what to change. Resolves
   * 'failed' when it cannot answer — the shutter then decides as it always
   * did, because pointing and holding still is the person saying "this one".
   */
  check(frame: string, title: string): Promise<CheckVerdict> {
    if (!this.canCheck) return Promise.resolve('failed');
    this.pendingCheck?.resolve('dropped');
    return new Promise((resolve) => {
      const pending: PendingCheck = { frame, title, resolve };
      this.pendingCheck = pending;
      // Waiting behind a long answer is waiting too.
      this.later(() => {
        if (this.pendingCheck !== pending) return;
        this.pendingCheck = null;
        resolve('failed');
      }, this.t.checkTimeoutMs * 2);
      this.schedulePump(0);
    });
  }

  // ── Server events ──────────────────────────────────────────────────────────

  private onEvent(event: ServerEvent): void {
    if (this.state !== 'live') return;
    switch (event.type) {
      case 'input_audio_buffer.committed': {
        const id = str(event.item_id);
        if (id) this.lastUserItem = id;
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const id = str(event.item_id);
        const text = (str(event.transcript) ?? '').trim();
        if (!id) break;
        this.remember(id, text);
        if (text) this.host.heard(text);
        break;
      }
      case 'conversation.item.input_audio_transcription.failed': {
        const id = str(event.item_id);
        if (id) this.remember(id, '');
        break;
      }
      case 'response.created': {
        const response = event.response as { id?: unknown } | undefined;
        this.responding = true;
        this.currentResponse = str(response?.id);
        this.startErrors = 0;
        if (this.activeCheck && !this.activeCheck.responseId) this.activeCheck.responseId = this.currentResponse;
        break;
      }
      case 'response.output_item.done': {
        const item = event.item as Record<string, unknown> | undefined;
        if (item?.type === 'function_call') {
          this.onCall(item.call_id, item.name, item.arguments, str(event.response_id) ?? this.currentResponse);
        }
        break;
      }
      case 'response.function_call_arguments.done': {
        if (event.name) this.onCall(event.call_id, event.name, event.arguments, str(event.response_id) ?? this.currentResponse);
        break;
      }
      case 'response.done': {
        const response = (event.response ?? {}) as { id?: unknown; output?: unknown };
        const id = str(response.id) ?? this.currentResponse;
        const output = Array.isArray(response.output) ? (response.output as Record<string, unknown>[]) : [];
        // Calls only listed here are still calls.
        for (const item of output) {
          if (item?.type === 'function_call') this.onCall(item.call_id, item.name, item.arguments, id);
        }
        this.responding = false;
        this.currentResponse = null;
        if (this.activeCheck && this.activeCheck.responseId === id) {
          // Said something about the picture without taking it: they adjust,
          // hold still again, and it is checked again.
          this.endCheck(output.some((item) => item?.type === 'message') ? 'coached' : 'failed');
        }
        this.pump();
        break;
      }
      case 'error':
        this.onError((event.error ?? {}) as { code?: unknown; message?: unknown });
        break;
    }
  }

  private onError(error: { code?: unknown; message?: unknown }): void {
    const code = String(error.code ?? '');
    const message = String(error.message ?? '');
    if (code === 'conversation_already_has_active_response') {
      // The person spoke at the same moment: answer after that.
      this.owed = true;
      return;
    }
    // Cancelling what had already finished, on the way out of the app: nothing to do.
    if (/cancel/i.test(code)) return;
    console.warn(`[live] ${code || 'error'}: ${message.slice(0, 200)}`);
    if (code === 'session_expired') {
      this.fail('session expired');
      return;
    }
    // An image the model would not take: no more pictures, the shutter decides.
    if (this.activeCheck && !this.activeCheck.responseId) {
      this.imagesOff = true;
      this.endCheck('failed');
    }
    // A response asked for and refused.
    if (this.responding && !this.currentResponse) {
      this.responding = false;
      this.startErrors += 1;
      if (this.startErrors > MAX_START_ERRORS) {
        this.fail('responses keep failing');
        return;
      }
    }
    this.pump();
  }

  private onClose(reason: string): void {
    if (this.state === 'live' || this.state === 'connecting') this.fail(`line closed (${reason})`);
  }

  // ── Tool calls ─────────────────────────────────────────────────────────────

  private onCall(callId: unknown, name: unknown, rawArgs: unknown, responseId: string | null): void {
    if (typeof callId !== 'string' || typeof name !== 'string' || this.handled.has(callId)) return;
    this.handled.add(callId);
    this.openWindows += 1;
    if (!this.windowSay) this.windowSay = [];
    void this.runCall(callId, name, rawArgs, responseId).finally(() => {
      this.openWindows -= 1;
      if (this.openWindows === 0) {
        // Anything said after the last window closed is said the normal way.
        const left = this.windowSay ?? [];
        this.windowSay = null;
        this.sayQueue.push(...left);
      }
      this.pump();
    });
  }

  private async runCall(callId: string, name: string, rawArgs: unknown, responseId: string | null): Promise<void> {
    const args = parseArgs(rawArgs);

    // An answer that changes the job is checked against the last thing the
    // person said — and that thing answers once. A "sí" to the oven cannot
    // also be the "sí" to the fridge asked a moment later, unless it was the
    // same answer to both ("sí, a las dos").
    let heard: string | null = null;
    let used: string | null = null;
    if (needsHeard(name, args, this.host.snapshot())) {
      used = this.lastUserItem;
      const by = used ? this.consumedBy.get(used) : undefined;
      if (used && by !== undefined && by !== responseId) used = null;
      heard = used ? await this.waitHeard(used) : null;
      if (this.state !== 'live') return;
    }

    const verdict = checkToolCall(name, args, this.host.snapshot(), heard);
    let output: Record<string, unknown>;
    if (!verdict.ok) {
      output = { ok: false, reason: verdict.reason };
    } else {
      const refusal = this.host.act(verdict.action);
      output = refusal ? { ok: false, reason: refusal } : { ok: true };
      if (!refusal && used && responseId) this.consumedBy.set(used, responseId);
      if (!refusal && verdict.action.type === 'shot') this.endCheck('shot');
    }
    this.refusalsInRow = output.ok ? 0 : this.refusalsInRow + 1;

    // What the walkthrough says because of it rides back with the answer, so
    // the model says the next instruction instead of "¡perfecto!" and then,
    // a turn later, the instruction.
    if (output.ok) await this.sleep(this.t.toolWindowMs);
    if (this.state !== 'live') return;
    const say = this.windowSay?.splice(0) ?? [];
    const state = stateMessage(this.host.snapshot());
    output.state = state;
    this.lastState = state;
    if (say.length) output.say = sayMessage(say);
    // A model that keeps asking for what is refused does not keep getting turns for it.
    this.outputs.push({ callId, output, respond: output.ok === true || this.refusalsInRow <= MAX_REFUSALS_IN_ROW });
  }

  private remember(itemId: string, text: string): void {
    this.transcripts.set(itemId, text);
    if (this.transcripts.size > MAX_TRANSCRIPTS) {
      const oldest = this.transcripts.keys().next().value;
      if (oldest !== undefined) this.transcripts.delete(oldest);
    }
    const waiting = this.waiters.get(itemId);
    this.waiters.delete(itemId);
    waiting?.forEach((resolve) => resolve(text || null));
  }

  private waitHeard(itemId: string): Promise<string | null> {
    if (this.transcripts.has(itemId)) return Promise.resolve(this.transcripts.get(itemId) || null);
    return new Promise((resolve) => {
      let settled = false;
      const done = (text: string | null) => {
        if (settled) return;
        settled = true;
        resolve(text);
      };
      const list = this.waiters.get(itemId) ?? [];
      list.push(done);
      this.waiters.set(itemId, list);
      this.later(() => done(null), this.t.heardWaitMs);
    });
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /**
   * Sends whatever is waiting, once nothing is in the way: never while a
   * response is under way (a second one is an error) and never while a tool
   * call is still collecting what it caused.
   */
  private pump(): void {
    const transport = this.transport;
    if (!transport || this.state !== 'live' || this.paused) return;
    if (this.responding || this.openWindows > 0) return;

    for (const id of this.staleImages.splice(0)) transport.send({ type: 'conversation.item.delete', item_id: id });

    let respond = false;
    for (const out of this.outputs.splice(0)) {
      transport.send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: out.callId, output: JSON.stringify(out.output) },
      });
      if (out.respond) respond = true;
    }

    const snapshot = this.host.snapshot();
    const state = stateMessage(snapshot);
    if (this.sayQueue.length) {
      transport.send(systemItem(`${state}\n${sayMessage(this.sayQueue.splice(0))}`));
      this.lastState = state;
      respond = true;
    } else if (state !== this.lastState && snapshot.stage !== 'other') {
      // Between stages (the camera opening) there is nothing to tell.
      transport.send(systemItem(state));
      this.lastState = state;
    }

    const check = this.pendingCheck;
    if (check && !this.imagesOff) {
      this.pendingCheck = null;
      const itemId = `live_check_${++this.checkSeq}`;
      transport.send({
        type: 'conversation.item.create',
        item: {
          id: itemId,
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_image', image_url: check.frame },
            { type: 'input_text', text: checkMessage(check.title) },
          ],
        },
      });
      this.activeCheck = {
        itemId,
        resolve: check.resolve,
        responseId: null,
        timer: this.later(() => this.endCheck('failed'), this.t.checkTimeoutMs),
      };
      respond = true;
    }

    if (respond || this.owed) {
      this.owed = false;
      this.responding = true;
      this.currentResponse = null;
      transport.send({ type: 'response.create' });
      // Asked for and never started: let the next thing through.
      this.later(() => {
        if (this.responding && !this.currentResponse) {
          this.responding = false;
          this.pump();
        }
      }, this.t.responseStartMs);
    }
  }

  private endCheck(verdict: CheckVerdict): void {
    const check = this.activeCheck;
    if (!check) return;
    this.activeCheck = null;
    clearTimeout(check.timer);
    this.timers.delete(check.timer);
    // The picture has done its job; kept, it would be paid for on every turn.
    this.staleImages.push(check.itemId);
    check.resolve(verdict);
  }

  private schedulePump(ms: number): void {
    if (this.pumpTimer) return;
    this.pumpTimer = this.later(() => {
      this.pumpTimer = null;
      this.pump();
    }, ms);
  }

  private fail(reason: string): void {
    if (this.state === 'ended' || this.state === 'failed') return;
    const unsaid = [...(this.windowSay ?? []), ...this.sayQueue];
    this.state = 'failed';
    const transport = this.transport;
    this.transport = null;
    this.teardown();
    try {
      transport?.close();
    } catch {
      // Already closed.
    }
    console.warn(`[live] ${reason}: the walkthrough carries on with the phone's own voice`);
    this.host.status('failed');
    this.host.fallback(unsaid);
  }

  private teardown(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.stateTimer = null;
    this.pumpTimer = null;
    this.pendingCheck?.resolve('failed');
    this.pendingCheck = null;
    this.endCheck('failed');
    for (const list of this.waiters.values()) list.forEach((resolve) => resolve(null));
    this.waiters.clear();
    this.sayQueue = [];
    this.outputs = [];
    this.windowSay = null;
  }

  private later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.later(resolve, ms));
  }
}
