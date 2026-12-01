import type { Lang } from '../capture/lang';
import type { LiveConnect, LiveHandlers, LiveTransport } from './controller';

/**
 * The phone's end of the line: a key from our server, then WebRTC straight to
 * OpenAI — microphone up, voice down, events on a data channel.
 *
 * Browser only. Everything that decides anything is in controller.ts.
 */

/**
 * A stand-in for the line, for the end-to-end tests: they install one before
 * the page loads and play the model's side themselves. Never set in
 * production code.
 */
export interface LiveFake {
  connect(handlers: LiveHandlers): Promise<LiveTransport>;
}

declare global {
  interface Window {
    __KLAUDY_LIVE_FAKE__?: LiveFake;
  }
}

function fake(): LiveFake | null {
  return typeof window !== 'undefined' && window.__KLAUDY_LIVE_FAKE__ ? window.__KLAUDY_LIVE_FAKE__ : null;
}

/** OpenAI's WebRTC endpoint. The session (model, voice, tools) is already set in the key. */
const CALLS_URL = 'https://api.openai.com/v1/realtime/calls';

/** The data channel's name, as OpenAI's own examples open it. */
const EVENTS_CHANNEL = 'oai-events';

const CONNECT_TIMEOUT_MS = 15_000;

/** A dropped line gets this long to come back by itself. A hypothesis. */
const RECONNECT_GRACE_MS = 6_000;

/**
 * Whether to offer the live conversation at all: the server has a key and has
 * not switched it off, and the browser can do WebRTC. A browser driven by a
 * test never opens a paid session by accident — only with the stand-in.
 */
export async function liveAvailable(): Promise<boolean> {
  if (fake()) return true;
  if (typeof window === 'undefined' || typeof RTCPeerConnection === 'undefined') return false;
  if (!navigator.mediaDevices?.getUserMedia || navigator.webdriver) return false;
  try {
    const res = await fetch('/api/live/session', { cache: 'no-store' });
    const data = (await res.json()) as { available?: unknown };
    return data?.available === true;
  } catch {
    return false;
  }
}

/** How to open the line for one walkthrough. */
export function liveConnector(lang: Lang): LiveConnect {
  const stub = fake();
  if (stub) return (handlers) => stub.connect(handlers);
  return async (handlers) => {
    const res = await fetch('/api/live/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang }),
    });
    const data = (await res.json().catch(() => null)) as { ok?: unknown; key?: unknown } | null;
    if (data?.ok !== true || typeof data.key !== 'string') throw new Error('no session');
    return connectRealtime(data.key, handlers);
  };
}

/** The microphone, the speaker and the event channel, opened together or not at all. */
export async function connectRealtime(key: string, handlers: LiveHandlers): Promise<LiveTransport> {
  // The phone's speaker reaches its own microphone; the browser's echo
  // cancellation is what keeps the model from hearing itself.
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const track = mic.getAudioTracks()[0];
  const pc = new RTCPeerConnection();
  const channel = pc.createDataChannel(EVENTS_CHANNEL);
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.setAttribute('playsinline', '');
  let closed = false;
  let dropTimer: ReturnType<typeof setTimeout> | null = null;

  const close = () => {
    if (closed) return;
    closed = true;
    if (dropTimer) clearTimeout(dropTimer);
    try {
      channel.close();
    } catch {
      // Already closed.
    }
    pc.close();
    mic.getTracks().forEach((t) => t.stop());
    audio.pause();
    audio.srcObject = null;
  };
  const drop = (reason: string) => {
    if (closed) return;
    close();
    handlers.onClose(reason);
  };

  pc.ontrack = (event) => {
    audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
    void audio.play().catch(() => {});
  };
  pc.addTrack(track, mic);

  channel.onmessage = (message) => {
    try {
      handlers.onEvent(JSON.parse(String(message.data)));
    } catch {
      // Not an event; nothing to do with it.
    }
  };
  // Walking from room to room loses the signal for a moment; WebRTC often
  // finds it again. A line that stays down is given up on, and the walk
  // carries on with the phone's own voice.
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') drop('failed');
    else if (pc.connectionState === 'disconnected' && !dropTimer) {
      dropTimer = setTimeout(() => {
        dropTimer = null;
        if (pc.connectionState !== 'connected') drop('disconnected');
      }, RECONNECT_GRACE_MS);
    }
  };

  try {
    const opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), CONNECT_TIMEOUT_MS);
      channel.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const res = await fetch(CALLS_URL, {
      method: 'POST',
      body: offer.sdp,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/sdp' },
    });
    if (!res.ok) throw new Error(`calls ${res.status}`);
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    await opened;
  } catch (err) {
    close();
    throw err;
  }

  channel.onclose = () => drop('channel closed');

  return {
    send(event) {
      if (channel.readyState === 'open') channel.send(JSON.stringify(event));
    },
    close,
    setMicEnabled(on) {
      track.enabled = on;
    },
    setOutputMuted(muted) {
      audio.muted = muted;
    },
  };
}
