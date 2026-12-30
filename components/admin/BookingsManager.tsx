'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { UserPlus, Loader2, Send, Link2, DoorClosed, FileText, Search } from 'lucide-react';
import { formatCurrency } from '@/lib/utils';
import type { FeeCheck, FeeFound, ProNotice } from '@/lib/bookings/actions';
import type { AfterServiceInvoice } from '@/lib/bookings/invoice';

interface Booking {
  ref: string;
  serviceName: string;
  customerName: string;
  city: string;
  date: string;
  time: string;
  quoteLow: number | null;
  status: string;
  proName: string | null;
  /** The invoice for the job itself, made when it is marked done (lib/bookings/invoice.ts). */
  invoice?: { status: 'DRAFT' | 'SENT' | 'PAID' | 'VOID'; cents: number } | null;
  /** The cancellation policy for this booking (lib/bookings). */
  policy?: {
    signedAt: string | null;
    feeCents: number | null;
    card: string | null;
    fee: { state: 'charged' | 'invoiced' | 'paid' | 'owed' | 'failed' | 'unclear'; cents: number | null } | null;
    lastChange: { kind: string; by: string } | null;
    refundDue?: boolean;
    customerLink: string | null;
    noShowOpen: boolean;
  };
}

function money(cents: number | null): string {
  return cents === null ? '' : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

const FEE_WORDS: Record<string, string> = {
  charged: 'cargo cobrado',
  invoiced: 'cargo facturado',
  paid: 'cargo pagado',
  owed: 'cargo pendiente',
  failed: 'cargo sin cobrar',
};

function feeLine(fee: { state: string; cents: number | null }): string {
  // Collecting again on a guess is how a customer pays twice.
  if (fee.state === 'unclear') return `cargo de ${money(fee.cents)} en duda: no lo cobres otra vez sin mirar si ya se cobró`;
  return `${FEE_WORDS[fee.state]} ${money(fee.cents)}`;
}

function changeLine(change: { kind: string; by: string }, status: string): string | null {
  if (change.kind === 'move') return 'fecha cambiada';
  // Reopened since: the row above says where it stands now.
  if (status !== 'CANCELED') return null;
  if (change.kind === 'no_show') return 'no pudimos entrar';
  return change.by === 'customer' ? 'cancelada por el cliente' : 'cancelada desde el panel';
}

/**
 * Where the invoice for the job stands, and what is left to do about it. Null
 * when there is nothing to say. `action`: it needs somebody, and this is the
 * button for it.
 */
function invoiceLine(b: Booking): { text: string; action?: 'send-invoice' | 'void-invoice' } | null {
  const inv = b.invoice;
  if (b.status === 'CANCELED') {
    // It should have been voided with the booking, and was not: Stripe is
    // still asking the customer for a cleaning that will not happen.
    return inv && (inv.status === 'SENT' || inv.status === 'DRAFT')
      ? { text: `Factura de ${money(inv.cents)} sin anular`, action: 'void-invoice' }
      : null;
  }
  if (inv?.status === 'PAID') return { text: `Factura pagada · ${money(inv.cents)}` };
  if (inv?.status === 'SENT') return { text: `Factura enviada · ${money(inv.cents)}` };
  if (b.status !== 'COMPLETED') return null;
  return {
    text: inv?.status === 'DRAFT' ? `Factura sin mandar · ${money(inv.cents)}` : 'Sin factura',
    action: 'send-invoice',
  };
}

/** The request may have arrived and only its answer been lost: a second press could be a second charge. */
const NO_ANSWER = 'Sin conexión. Mira cómo quedó antes de probar otra vez.';

/** What Stripe said about a fee in doubt («Mirar en Stripe»). */
const FEE_FOUND: Record<FeeFound, string> = {
  charged: 'Stripe dice que sí se cobró. Queda anotado.',
  invoiced: 'Hay una factura por el cargo, todavía sin pagar. Queda anotado.',
  paid: 'El cliente ya pagó la factura del cargo. Queda anotado.',
  owed: 'Stripe no está configurado, así que nadie lo cobró. Queda pendiente: cóbralo a mano.',
  'not-charged': 'Stripe dice que no se cobró. Queda como cargo sin cobrar.',
  unknown: 'Todavía no se sabe. Prueba otra vez en unos minutos, o búscalo en Stripe.',
  settled: 'Este cargo ya no estaba en duda.',
};

function feeNote({ fee, told }: FeeCheck): string {
  return `${FEE_FOUND[fee]}${told === false ? ' Al cliente no le llegó ningún correo: díselo tú.' : ''}`;
}

/**
 * What came of making the invoice, in words. `link`: the customer does not have
 * it by email. `retry`: it did not work, and the button to try again goes with it.
 */
function invoiceNote(inv: AfterServiceInvoice): { text: string; link?: string; retry?: boolean } {
  switch (inv.status) {
    case 'sent': {
      const amount = money(inv.amount * 100);
      const link = inv.hostedUrl ?? undefined;
      if (inv.email === 'sent') return { text: `Factura de ${amount} enviada por correo.` };
      if (inv.email === 'test') return { text: `Factura de prueba de ${amount} hecha. En modo de prueba, Stripe no manda correos.`, link };
      return { text: `La factura de ${amount} está hecha, pero el correo no salió. Mándale ${link ? 'este enlace' : 'el enlace que sale en Stripe'}.`, link };
    }
    case 'draft':
      return { text: `Factura de ${money(inv.amount * 100)} anotada. Stripe no está configurado: cóbrala a mano.` };
    case 'exists':
      return { text: 'El cliente ya tenía la factura: no se mandó otra.' };
    case 'paid':
      return { text: 'La factura ya está pagada.' };
    case 'nothing':
      return { text: 'No hay nada que facturar: el precio es $0.' };
    case 'failed':
      return { text: 'No se pudo hacer la factura. Prueba otra vez con «Mandar la factura».', retry: true };
  }
}

/** Who had the job comes from the server: somebody may have claimed it after this page was opened. */
function proNote({ name, told }: ProNotice): string {
  const who = name ?? 'quien tenía el trabajo';
  return told ? `Le mandamos un SMS a ${who}.` : `A ${who} no se le mandó ningún SMS: avísale tú.`;
}

/** Why the server said no, when it is not "try again". */
const REFUSED: Record<string, string> = {
  stripe: 'Stripe no la anuló. Prueba otra vez.',
  'not-open': 'Esta reserva ya no busca a nadie: alguien la tomó, o está cancelada o terminada.',
};

const STATUSES = ['PENDING', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELED'];

const STATUS_STYLES: Record<string, string> = {
  COMPLETED: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
  SCHEDULED: 'bg-brand-50 text-brand-700 dark:bg-brand-950/40 dark:text-brand-300',
  IN_PROGRESS: 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
  PENDING: 'bg-slate-100 text-slate-600 dark:bg-white/5',
  CANCELED: 'bg-red-50 text-red-600 dark:bg-red-950/30',
};

export function BookingsManager({ bookings }: { bookings: Booking[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState<string>('');

  /** What the last click on a booking came to, beside the button that did it. */
  const [note, setNote] = useState<{ ref: string; at: 'policy' | 'status'; text: string; link?: string; retry?: boolean } | null>(null);

  async function patch({ ref }: Booking, body: object) {
    setBusy(ref);
    setNote(null);
    try {
      const res = await fetch(`/api/admin/bookings/${ref}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        invoice?: AfterServiceInvoice;
        pro?: ProNotice | null;
        error?: string;
      } & Partial<FeeCheck>;
      if (!res.ok) setNote({ ref, at: 'status', text: REFUSED[data.error ?? ''] ?? 'No se pudo guardar. Prueba otra vez.' });
      else if (data.invoice) setNote({ ref, at: 'status', ...invoiceNote(data.invoice) });
      else if (data.fee) setNote({ ref, at: 'policy', text: feeNote({ fee: data.fee, told: data.told }) });
      // Said after it happened, not promised before: no phone on file or SMS
      // not set up look the same from here until somebody turns up at the door.
      else if (data.pro) setNote({ ref, at: 'status', text: proNote(data.pro) });
    } catch {
      setNote({ ref, at: 'status', text: NO_ANSWER });
    }
    setBusy('');
    startTransition(() => router.refresh());
  }

  function setStatus(b: Booking, status: string) {
    // Cancelling tells whoever was going and voids the invoice: too much for a
    // slip on a menu.
    if (
      status === 'CANCELED' &&
      !window.confirm(
        `¿Cancelar la reserva ${b.ref}? No se cobra ningún cargo. Al cliente no le llega ningún aviso: avísale tú.${
          b.proName ? ` Si ${b.proName} todavía tenía que ir, le mandamos un SMS y te decimos si salió.` : ''
        }`,
      )
    ) {
      return;
    }
    void patch(b, { status });
  }

  /** "No pudimos entrar": closes the booking and takes the fee the customer signed for. */
  async function noShow(b: Booking) {
    const amount = money(b.policy?.feeCents ?? null);
    if (!window.confirm(`¿Quien iba a limpiar no pudo entrar en ${b.ref}? Se cierra la reserva y se cobra el cargo de ${amount}.`)) return;
    setBusy(b.ref);
    try {
      const res = await fetch(`/api/admin/bookings/${b.ref}/no-show`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      setNote({ ref: b.ref, at: 'policy', text: res.ok ? 'Reserva cerrada.' : `No se pudo: ${data.error ?? res.status}` });
    } catch {
      setNote({ ref: b.ref, at: 'policy', text: NO_ANSWER });
    }
    setBusy('');
    startTransition(() => router.refresh());
  }

  async function copyLink(b: Booking) {
    if (!b.policy?.customerLink) return;
    const url = `${window.location.origin}${b.policy.customerLink}`;
    await navigator.clipboard?.writeText(url).catch(() => {});
    setNote({ ref: b.ref, at: 'policy', text: 'Enlace del cliente copiado.' });
  }

  if (bookings.length === 0) {
    return (
      <div className="rounded-2xl border bg-white p-10 text-center text-sm text-slate-400 dark:bg-white/[0.03]">
        No bookings yet. They appear here as soon as customers book.
      </div>
    );
  }

  return (
    <div className="overflow-x-auto rounded-2xl border bg-white shadow-soft dark:bg-white/[0.03]">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs uppercase tracking-wide text-slate-400">
            <th className="p-4">Ref</th>
            <th className="p-4">Customer</th>
            <th className="p-4">Service</th>
            <th className="p-4">Date</th>
            <th className="p-4">Est.</th>
            <th className="p-4">Pro</th>
            <th className="p-4">Política</th>
            <th className="p-4">Status</th>
            <th className="p-4"></th>
          </tr>
        </thead>
        <tbody>
          {bookings.map((b) => {
            const invoice = invoiceLine(b);
            const said = note?.ref === b.ref ? note : null;
            const invoiceAction = invoice?.action ?? (said?.retry ? ('send-invoice' as const) : undefined);
            const change = b.policy?.lastChange ? changeLine(b.policy.lastChange, b.status) : null;
            return (
            <tr key={b.ref} className="border-b last:border-0">
              <td className="p-4 font-mono text-xs">{b.ref}</td>
              <td className="p-4">{b.customerName}<span className="block text-xs text-slate-400">{b.city}</span></td>
              <td className="p-4">{b.serviceName}</td>
              <td className="p-4">{b.date}<span className="block text-xs text-slate-400">{b.time}</span></td>
              <td className="p-4 font-medium">{b.quoteLow ? `${formatCurrency(b.quoteLow)}+` : '—'}</td>
              <td className="p-4">
                {b.proName || (b.status !== 'PENDING' && b.status !== 'SCHEDULED') ? (
                  <span>{b.proName ?? '—'}</span>
                ) : (
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-amber-600 dark:text-amber-400">Unclaimed</span>
                    <div className="flex gap-1">
                      <button
                        onClick={() => patch(b, { action: 're-offer' })}
                        disabled={busy === b.ref}
                        title="Send a new offer round to available pros"
                        className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs text-slate-600 hover:border-brand-300 hover:text-brand-700 disabled:opacity-50 dark:text-slate-300"
                      >
                        {busy === b.ref ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />} Re-offer
                      </button>
                      <button
                        onClick={() => patch(b, { action: 'force-assign' })}
                        disabled={busy === b.ref}
                        title="Override the marketplace and assign the best available pro"
                        className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs text-slate-600 hover:border-brand-300 hover:text-brand-700 disabled:opacity-50 dark:text-slate-300"
                      >
                        <UserPlus className="h-3 w-3" /> Assign
                      </button>
                    </div>
                  </div>
                )}
              </td>
              <td className="p-4 text-xs" data-testid={`policy-${b.ref}`}>
                {b.policy?.signedAt ? (
                  <span className="block text-emerald-700 dark:text-emerald-300">
                    Firmada · cargo {money(b.policy.feeCents)}
                  </span>
                ) : (
                  <span className="block text-slate-400">Sin firmar · no hay cargo</span>
                )}
                {b.policy?.card && <span className="block text-slate-500">Tarjeta {b.policy.card}</span>}
                {change && <span className="block text-slate-500">{change}</span>}
                {b.policy?.fee && (
                  <span className="block font-medium text-amber-700 dark:text-amber-300">{feeLine(b.policy.fee)}</span>
                )}
                {b.policy?.refundDue && (
                  <span className="block font-medium text-amber-700 dark:text-amber-300">
                    Factura de la reserva ya pagada: decidir la devolución en Stripe
                  </span>
                )}
                <div className="mt-1 flex gap-1">
                  {b.policy?.customerLink && (
                    <button
                      onClick={() => copyLink(b)}
                      title="Copiar el enlace con el que el cliente cambia la fecha o cancela"
                      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300"
                    >
                      <Link2 className="h-3 w-3" /> Enlace
                    </button>
                  )}
                  {b.policy?.fee?.state === 'unclear' && (
                    <button
                      onClick={() => patch(b, { action: 'check-fee' })}
                      disabled={busy === b.ref}
                      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] text-slate-600 disabled:opacity-50 dark:text-slate-300"
                    >
                      <Search className="h-3 w-3" /> Mirar en Stripe
                    </button>
                  )}
                  {b.policy?.noShowOpen && (
                    <button
                      onClick={() => noShow(b)}
                      disabled={busy === b.ref}
                      className="inline-flex items-center gap-1 rounded-full border border-red-200 px-2 py-0.5 text-[11px] text-red-600 disabled:opacity-50 dark:border-red-900"
                    >
                      <DoorClosed className="h-3 w-3" /> No pudimos entrar
                    </button>
                  )}
                </div>
                {said?.at === 'policy' && <span className="mt-1 block text-slate-500">{said.text}</span>}
              </td>
              <td className="p-4">
                <span className={`rounded-full px-2.5 py-0.5 text-xs ${STATUS_STYLES[b.status] ?? STATUS_STYLES.PENDING}`}>{b.status}</span>
              </td>
              <td className="p-4">
                <select
                  value={b.status}
                  onChange={(e) => setStatus(b, e.target.value)}
                  disabled={busy === b.ref || pending}
                  className="rounded-lg border bg-white px-2 py-1 text-xs outline-none focus:border-brand-400 dark:bg-white/5"
                >
                  {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
                <div className="mt-1.5 max-w-[14rem] space-y-1 text-xs" data-testid={`invoice-${b.ref}`}>
                  {invoice && (
                    <span className={`block ${invoice.action ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-slate-500'}`}>
                      {invoice.text}
                    </span>
                  )}
                  {invoiceAction && (
                    <button
                      onClick={() => patch(b, { action: invoiceAction })}
                      disabled={busy === b.ref}
                      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] text-slate-600 disabled:opacity-50 dark:text-slate-300"
                    >
                      {busy === b.ref ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileText className="h-3 w-3" />}{' '}
                      {invoiceAction === 'send-invoice' ? 'Mandar la factura' : 'Anular la factura'}
                    </button>
                  )}
                  {said?.at === 'status' && (
                    <span className="block text-slate-500" role="status">
                      {said.text}{' '}
                      {said.link && (
                        <a href={said.link} target="_blank" rel="noopener noreferrer" className="break-all font-medium text-brand-700 underline dark:text-brand-300">
                          Abrir la factura
                        </a>
                      )}
                    </span>
                  )}
                </div>
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
