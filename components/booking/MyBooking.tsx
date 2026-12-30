'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { CalendarClock, CreditCard, Loader2, XCircle } from 'lucide-react';
import type { Lang } from '@/lib/capture/lang';
import {
  BOOKING_TIMES,
  cleanSignedName,
  endSentence,
  formatFee,
  type CancelOutcome,
  type MoveOutcome,
} from '@/lib/bookings/policy';
import { PolicySignature } from '@/components/booking/PolicySignature';

/**
 * The customer's booking page (app/reserva/[ref]). Every action says what it
 * costs before it is done, in the words of the policy they signed; the server
 * decides again on its own (lib/bookings/actions.ts), and a cancellation that
 * costs the fee only goes through with the amount this page showed.
 *
 * A page can be open since yesterday, still saying "free until". When the
 * server says no because things changed (409), the page asks for them again
 * and shows them, with the reason: without that, pressing the button again
 * sends the same old terms, and it can never go through.
 */

export interface MyBookingData {
  ref: string;
  token: string;
  serviceName: string;
  date: string;
  time: string;
  city: string;
  address: string;
  quoteLow: number | null;
  quoteHigh: number | null;
  status: 'PENDING' | 'SCHEDULED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELED';
  signed: { name: string; at: string; text: string; lang: Lang; feeCents: number | null } | null;
  toSign: { feeCents: number | null; es: string; en: string } | null;
  cancel: CancelOutcome;
  move: MoveOutcome;
  card: { label: string | null } | null;
  cardAvailable: boolean;
  cardReturn: 'saved' | 'failed' | null;
  fee: { state: 'charged' | 'invoiced' | 'paid' | 'owed' | 'failed' | 'unclear'; cents: number | null; invoiceUrl: string | null } | null;
  freeUntil: { es: string | null; en: string | null };
}

const COPY = {
  es: {
    other: 'English',
    title: 'Tu reserva',
    status: { PENDING: 'Pendiente', SCHEDULED: 'Confirmada', IN_PROGRESS: 'En curso', COMPLETED: 'Hecha', CANCELED: 'Cancelada' },
    estimate: 'Precio estimado',
    when: (date: string, time: string) => `${date} a las ${time}`,
    signedLine: (name: string, at: string) => endSentence(`Firmaste la política de cancelación como «${name}» el ${at}`),
    showText: 'Ver lo que firmé',
    signTitle: 'Firma la política de cancelación',
    signButton: 'Firmar',
    cardSaved: (label: string | null) => `Tarjeta guardada para el cargo${label ? `: ${label}` : ''}.`,
    cardMissing: 'Guarda una tarjeta para la política. No se cobra nada ahora.',
    cardButton: 'Guardar tarjeta',
    cardSavedBanner: 'Tu tarjeta quedó guardada.',
    cardFailedBanner: 'La tarjeta no se guardó. Puedes intentarlo otra vez.',
    cardUnavailable: 'Ahora no se puede guardar la tarjeta. Tu reserva sigue igual.',
    moveTitle: 'Cambiar la fecha',
    moveFree: (until: string | null) => (until ? endSentence(`Sin cargo hasta el ${until}`) : 'Sin cargo.'),
    moveLate:
      'Faltan menos de 24 horas. Puedes cambiar la fecha una vez sin cargo; después de ese cambio, la reserva ya no se puede cancelar sin cargo.',
    moveUsed: 'Ya cambiaste la fecha una vez con menos de 24 horas. Para otro cambio, escríbenos.',
    moveStarted: 'La hora de la limpieza ya pasó: la fecha no se puede cambiar desde aquí.',
    date: 'Fecha',
    time: 'Hora',
    moveButton: 'Cambiar la fecha',
    moved: 'Fecha cambiada. Te mandamos la confirmación por correo.',
    cancelTitle: 'Cancelar',
    cancelFree: (until: string | null) => (until ? endSentence(`Cancelar no tiene cargo hasta el ${until}`) : 'Cancelar no tiene cargo.'),
    cancelFreeUnsigned: 'Cancelar no tiene cargo.',
    cancelFee: (amount: string) => `Faltan menos de 24 horas: cancelar tiene un cargo de ${amount}.`,
    cancelFeeAfterMove: (amount: string) =>
      `Como ya cambiaste la fecha con menos de 24 horas, cancelar tiene un cargo de ${amount}.`,
    cancelFeeNoAmount: 'Cancelar ahora tiene el cargo de la política.',
    cancelStarted: 'La hora de la limpieza ya pasó: la reserva no se puede cancelar desde aquí. Si pasó algo, escríbenos.',
    tryMove: 'Si el problema es el día, arriba puedes cambiar la fecha una vez sin cargo.',
    cancelButton: 'Cancelar la reserva',
    confirmFree: '¿Cancelar la reserva?',
    confirmFee: (amount: string) => `Se cobrará ${amount}. ¿Cancelar igualmente?`,
    confirmYes: 'Sí, cancelar',
    confirmNo: 'No, volver',
    canceled: 'Esta reserva está cancelada.',
    fee: {
      charged: (a: string) => `Se cobró el cargo de ${a} a tu tarjeta.`,
      invoiced: (a: string) => `El cargo es de ${a}.`,
      paid: (a: string) => `Pagaste el cargo de ${a}.`,
      owed: (a: string) => `El cargo es de ${a}. Te contactaremos para cobrarlo.`,
      failed: (a: string) => `El cargo es de ${a}. Te contactaremos para cobrarlo.`,
      unclear: (a: string) =>
        `El cargo es de ${a}. Estamos comprobando si se cobró a tu tarjeta; no tienes que pagar nada por ahora.`,
    },
    payInvoice: 'Pagar la factura',
    errors: {
      generic: 'No se pudo. Intenta otra vez.',
      slot: 'Elige una fecha y una hora que todavía no hayan pasado.',
      same: 'Esa ya es la fecha de tu reserva.',
      closed: 'Esta reserva ya no se puede cambiar desde aquí.',
      'late-move-used': 'Ya usaste tu cambio sin cargo dentro de las 24 horas.',
      started: 'La hora de la limpieza ya pasó.',
      'confirm-fee': 'Lo que cuesta cancelar cambió. Léelo aquí abajo y confirma otra vez.',
      'confirm-late': 'Ya faltan menos de 24 horas, y eso cambia las condiciones. Léelas aquí abajo y confirma otra vez.',
      'fee-changed': 'La cantidad cambió. Lee la política otra vez y firma.',
      'signing-off': 'Ya no hace falta firmar nada.',
      name: 'Escribe tu nombre completo para firmar.',
    } as Record<string, string>,
  },
  en: {
    other: 'Español',
    title: 'Your booking',
    status: { PENDING: 'Pending', SCHEDULED: 'Confirmed', IN_PROGRESS: 'In progress', COMPLETED: 'Done', CANCELED: 'Cancelled' },
    estimate: 'Estimated price',
    when: (date: string, time: string) => `${date} at ${time}`,
    signedLine: (name: string, at: string) => endSentence(`You signed the cancellation policy as “${name}” on ${at}`),
    showText: 'See what I signed',
    signTitle: 'Sign the cancellation policy',
    signButton: 'Sign',
    cardSaved: (label: string | null) => `Card saved for the fee${label ? `: ${label}` : ''}.`,
    cardMissing: 'Save a card for the policy. Nothing is charged now.',
    cardButton: 'Save card',
    cardSavedBanner: 'Your card is saved.',
    cardFailedBanner: 'The card was not saved. You can try again.',
    cardUnavailable: 'The card cannot be saved right now. Your booking stands.',
    moveTitle: 'Change the date',
    moveFree: (until: string | null) => (until ? endSentence(`Free until ${until}`) : 'Free of charge.'),
    moveLate:
      'Less than 24 hours to go. You can change the date once free of charge; after that change, the booking can no longer be cancelled free of charge.',
    moveUsed: 'You already changed the date once with less than 24 hours to go. For another change, write to us.',
    moveStarted: 'The cleaning time has passed: the date cannot be changed here.',
    date: 'Date',
    time: 'Time',
    moveButton: 'Change the date',
    moved: 'Date changed. We emailed you the confirmation.',
    cancelTitle: 'Cancel',
    cancelFree: (until: string | null) => (until ? endSentence(`Cancelling is free until ${until}`) : 'Cancelling is free.'),
    cancelFreeUnsigned: 'Cancelling is free.',
    cancelFee: (amount: string) => `Less than 24 hours to go: cancelling costs ${amount}.`,
    cancelFeeAfterMove: (amount: string) =>
      `Because you changed the date with less than 24 hours to go, cancelling costs ${amount}.`,
    cancelFeeNoAmount: 'Cancelling now costs the fee in the policy.',
    cancelStarted: 'The cleaning time has passed: the booking cannot be cancelled here. If something went wrong, write to us.',
    tryMove: 'If the day is the problem, you can change the date above once, free of charge.',
    cancelButton: 'Cancel the booking',
    confirmFree: 'Cancel the booking?',
    confirmFee: (amount: string) => `${amount} will be charged. Cancel anyway?`,
    confirmYes: 'Yes, cancel',
    confirmNo: 'No, go back',
    canceled: 'This booking is cancelled.',
    fee: {
      charged: (a: string) => `The fee of ${a} was charged to your card.`,
      invoiced: (a: string) => `The fee is ${a}.`,
      paid: (a: string) => `You paid the fee of ${a}.`,
      owed: (a: string) => `The fee is ${a}. We will contact you to settle it.`,
      failed: (a: string) => `The fee is ${a}. We will contact you to settle it.`,
      unclear: (a: string) =>
        `The fee is ${a}. We are checking whether your card was charged; there is nothing to pay for now.`,
    },
    payInvoice: 'Pay the invoice',
    errors: {
      generic: 'That did not work. Try again.',
      slot: 'Choose a date and time that have not passed yet.',
      same: 'That is already your booking’s date.',
      closed: 'This booking can no longer be changed here.',
      'late-move-used': 'You already used your free change inside the 24 hours.',
      started: 'The cleaning time has passed.',
      'confirm-fee': 'What cancelling costs has changed. Read it below and confirm again.',
      'confirm-late': 'There are now less than 24 hours to go, and that changes the terms. Read them below and confirm again.',
      'fee-changed': 'The amount changed. Read the policy again and sign.',
      'signing-off': 'There is nothing to sign any more.',
      name: 'Type your full name to sign.',
    } as Record<string, string>,
  },
} as const;

function signedAt(iso: string, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'es-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
}

export function MyBooking({ data, initialLang }: { data: MyBookingData; initialLang: Lang }) {
  const router = useRouter();
  const [lang, setLang] = useState<Lang>(initialLang);
  const c = COPY[lang];
  const [busy, setBusy] = useState<string>('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showText, setShowText] = useState(false);
  const [signName, setSignName] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [newDate, setNewDate] = useState('');
  const [newTime, setNewTime] = useState<string>(BOOKING_TIMES[1]);
  const [confirming, setConfirming] = useState(false);

  const open = data.status === 'PENDING' || data.status === 'SCHEDULED';
  const fee = data.signed?.feeCents ?? null;
  const amount = fee !== null ? formatFee(fee) : null;
  const until = data.freeUntil[lang];

  async function post(action: string, body: object): Promise<{ ok: boolean; data: Record<string, unknown> }> {
    setBusy(action);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/reserva/${encodeURIComponent(data.ref)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ t: data.token, lang, ...body }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) setError(c.errors[String(json.error)] ?? c.errors.generic);
      // Not what this page says any more: ask again, and show it.
      if (res.status === 409) router.refresh();
      return { ok: res.ok, data: json };
    } catch {
      setError(c.errors.generic);
      return { ok: false, data: {} };
    } finally {
      setBusy('');
    }
  }

  async function sign() {
    const { ok, data: json } = await post('sign', { name: signName, accepted, fee: data.toSign?.feeCents ?? null });
    if (ok) router.refresh();
    // Another amount is another text: the tick was for the old one.
    else if (json.error === 'fee-changed') setAccepted(false);
  }

  async function saveCard() {
    const { ok, data: json } = await post('card', {});
    if (ok && typeof json.url === 'string') window.location.href = json.url;
    else if (!ok && json.error === 'unavailable') setError(c.cardUnavailable);
  }

  async function move() {
    const { ok } = await post('move', { date: newDate, time: newTime, late: data.move.kind === 'free' && data.move.late });
    if (ok) {
      setNewDate('');
      setNotice(c.moved);
      router.refresh();
    }
  }

  async function cancel() {
    const { ok } = await post('cancel', { fee: data.cancel.kind === 'fee' ? fee : null });
    setConfirming(false);
    if (ok) router.refresh();
  }

  const cancelLine =
    data.cancel.kind === 'free'
      ? data.cancel.why === 'unsigned'
        ? c.cancelFreeUnsigned
        : c.cancelFree(until)
      : data.cancel.kind === 'fee'
        ? amount
          ? data.cancel.why === 'after-late-move'
            ? c.cancelFeeAfterMove(amount)
            : c.cancelFee(amount)
          : c.cancelFeeNoAmount
        : null;

  return (
    <div className="space-y-5" lang={lang} data-testid="my-booking">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{c.title}</h1>
          <p className="mt-1 font-mono text-xs text-slate-400">{data.ref}</p>
        </div>
        <button
          type="button"
          onClick={() => setLang(lang === 'es' ? 'en' : 'es')}
          className="rounded-full border px-3 py-1 text-xs font-medium text-slate-600 dark:text-slate-300"
        >
          {c.other}
        </button>
      </div>

      <section className="rounded-2xl border bg-white p-5 shadow-soft dark:bg-white/[0.03]">
        <div className="flex items-center justify-between gap-3">
          <p className="font-semibold">{data.serviceName}</p>
          <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs dark:bg-white/5" data-testid="booking-status">
            {c.status[data.status]}
          </span>
        </div>
        <p className="mt-2 text-sm">{c.when(data.date, data.time)}</p>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          {data.address}, {data.city}
        </p>
        {data.quoteLow !== null && data.quoteHigh !== null && (
          <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
            {c.estimate}: ${data.quoteLow}–${data.quoteHigh}
          </p>
        )}
        {data.status === 'CANCELED' && <p className="mt-3 text-sm font-medium">{c.canceled}</p>}
        {data.fee && data.fee.cents !== null && (
          <p className="mt-2 text-sm" data-testid="fee-state">
            {c.fee[data.fee.state](formatFee(data.fee.cents))}{' '}
            {data.fee.invoiceUrl && (
              <a href={data.fee.invoiceUrl} className="font-medium text-brand-700 underline dark:text-brand-300">
                {c.payInvoice}
              </a>
            )}
          </p>
        )}
      </section>

      {data.cardReturn && (
        <p className="rounded-xl bg-slate-50 px-4 py-3 text-sm dark:bg-white/5">
          {data.cardReturn === 'saved' ? c.cardSavedBanner : c.cardFailedBanner}
        </p>
      )}
      {notice && <p className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700 dark:bg-emerald-950/30">{notice}</p>}
      {error && (
        <p className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-600 dark:bg-red-950/30" role="alert">
          {error}
        </p>
      )}

      {/* What they signed, or the policy to sign (a booking from before it). */}
      {data.signed ? (
        <section className="rounded-2xl border bg-white p-5 text-sm dark:bg-white/[0.03]" data-testid="signed">
          <p>{c.signedLine(data.signed.name, signedAt(data.signed.at, lang))}</p>
          <button type="button" onClick={() => setShowText(!showText)} className="mt-2 text-xs font-medium text-brand-700 dark:text-brand-300">
            {c.showText}
          </button>
          {showText && (
            <pre className="mt-3 whitespace-pre-wrap rounded-xl bg-slate-50 p-3 font-sans text-xs leading-relaxed dark:bg-white/5" lang={data.signed.lang}>
              {data.signed.text}
            </pre>
          )}
        </section>
      ) : (
        open &&
        data.toSign && (
          <section className="space-y-3">
            <h2 className="text-sm font-semibold">{c.signTitle}</h2>
            <PolicySignature
              text={data.toSign[lang]}
              lang={lang}
              onLang={setLang}
              name={signName}
              onName={setSignName}
              accepted={accepted}
              onAccepted={setAccepted}
            />
            <button
              type="button"
              onClick={sign}
              disabled={!accepted || cleanSignedName(signName) === null || busy !== ''}
              className="inline-flex h-11 items-center gap-2 rounded-full bg-brand-600 px-5 text-sm font-medium text-white disabled:opacity-50"
            >
              {busy === 'sign' && <Loader2 className="h-4 w-4 animate-spin" />} {c.signButton}
            </button>
          </section>
        )
      )}

      {/* The card the fee would be charged to. */}
      {open && data.signed && (data.card || data.cardAvailable) && (
        <section className="rounded-2xl border bg-white p-5 text-sm dark:bg-white/[0.03]" data-testid="card">
          {data.card ? (
            <p className="flex items-center gap-2">
              <CreditCard className="h-4 w-4 text-slate-400" /> {c.cardSaved(data.card.label)}
            </p>
          ) : (
            <>
              <p>{c.cardMissing}</p>
              <button
                type="button"
                onClick={saveCard}
                disabled={busy !== ''}
                className="mt-3 inline-flex h-10 items-center gap-2 rounded-full border px-4 text-sm font-medium disabled:opacity-50"
              >
                {busy === 'card' ? <Loader2 className="h-4 w-4 animate-spin" /> : <CreditCard className="h-4 w-4" />} {c.cardButton}
              </button>
            </>
          )}
        </section>
      )}

      {/* Changing the date. */}
      {open && (
        <section className="rounded-2xl border bg-white p-5 dark:bg-white/[0.03]" data-testid="move">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <CalendarClock className="h-4 w-4" /> {c.moveTitle}
          </h2>
          {data.move.kind === 'free' ? (
            <>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300" data-testid="move-terms">
                {data.move.late ? c.moveLate : c.moveFree(until)}
              </p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="text-sm">
                  {c.date}
                  <input
                    type="date"
                    value={newDate}
                    min={new Date().toISOString().split('T')[0]}
                    onChange={(e) => setNewDate(e.target.value)}
                    className="mt-1 w-full rounded-xl border bg-white px-3 py-2 text-sm dark:bg-white/5"
                  />
                </label>
                <label className="text-sm">
                  {c.time}
                  <select
                    value={newTime}
                    onChange={(e) => setNewTime(e.target.value)}
                    className="mt-1 w-full rounded-xl border bg-white px-3 py-2 text-sm dark:bg-white/5"
                  >
                    {BOOKING_TIMES.map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </label>
              </div>
              <button
                type="button"
                onClick={move}
                disabled={!newDate || busy !== ''}
                className="mt-3 inline-flex h-10 items-center gap-2 rounded-full bg-brand-600 px-4 text-sm font-medium text-white disabled:opacity-50"
              >
                {busy === 'move' && <Loader2 className="h-4 w-4 animate-spin" />} {c.moveButton}
              </button>
            </>
          ) : (
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-300" data-testid="move-terms">
              {data.move.why === 'late-move-used' ? c.moveUsed : data.move.why === 'started' ? c.moveStarted : c.errors.closed}
            </p>
          )}
        </section>
      )}

      {/* Too late for this page: somebody is cleaning, or already finished. */}
      {data.cancel.kind === 'no' && data.cancel.why === 'started' && (
        <section className="rounded-2xl border bg-white p-5 dark:bg-white/[0.03]" data-testid="cancel">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <XCircle className="h-4 w-4" /> {c.cancelTitle}
          </h2>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-300" data-testid="cancel-terms">
            {c.cancelStarted}
          </p>
        </section>
      )}

      {/* Cancelling: what it costs, before the button that does it. */}
      {cancelLine && (
        <section className="rounded-2xl border bg-white p-5 dark:bg-white/[0.03]" data-testid="cancel">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <XCircle className="h-4 w-4" /> {c.cancelTitle}
          </h2>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-300" data-testid="cancel-terms">
            {cancelLine}
          </p>
          {data.cancel.kind === 'fee' && data.move.kind === 'free' && data.move.late && (
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{c.tryMove}</p>
          )}
          {confirming ? (
            <div className="mt-3 rounded-xl bg-red-50 p-3 dark:bg-red-950/30">
              <p className="text-sm font-medium">{data.cancel.kind === 'fee' && amount ? c.confirmFee(amount) : c.confirmFree}</p>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={cancel}
                  disabled={busy !== ''}
                  className="inline-flex h-10 items-center gap-2 rounded-full bg-red-600 px-4 text-sm font-medium text-white disabled:opacity-50"
                >
                  {busy === 'cancel' && <Loader2 className="h-4 w-4 animate-spin" />} {c.confirmYes}
                </button>
                <button type="button" onClick={() => setConfirming(false)} className="h-10 rounded-full border px-4 text-sm">
                  {c.confirmNo}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              disabled={busy !== ''}
              className="mt-3 h-10 rounded-full border border-red-200 px-4 text-sm font-medium text-red-600 disabled:opacity-50 dark:border-red-900"
            >
              {c.cancelButton}
            </button>
          )}
        </section>
      )}
    </div>
  );
}
