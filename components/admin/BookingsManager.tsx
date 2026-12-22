'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { UserPlus, Loader2, Send, Link2, DoorClosed } from 'lucide-react';
import { formatCurrency } from '@/lib/utils';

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
  /** The cancellation policy for this booking (lib/bookings). */
  policy?: {
    signedAt: string | null;
    feeCents: number | null;
    card: string | null;
    fee: { state: 'charged' | 'invoiced' | 'paid' | 'owed' | 'failed'; cents: number | null } | null;
    lastChange: string | null;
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

const CHANGE_WORDS: Record<string, string> = {
  move: 'fecha cambiada',
  cancel: 'cancelada por el cliente',
  no_show: 'no pudimos entrar',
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

  async function patch(ref: string, body: object) {
    setBusy(ref);
    await fetch(`/api/admin/bookings/${ref}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    setBusy('');
    startTransition(() => router.refresh());
  }

  const [note, setNote] = useState<{ ref: string; text: string } | null>(null);

  /** "No pudimos entrar": closes the booking and takes the fee the customer signed for. */
  async function noShow(b: Booking) {
    const amount = money(b.policy?.feeCents ?? null);
    if (!window.confirm(`¿Quien iba a limpiar no pudo entrar en ${b.ref}? Se cierra la reserva y se cobra el cargo de ${amount}.`)) return;
    setBusy(b.ref);
    const res = await fetch(`/api/admin/bookings/${b.ref}/no-show`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    setBusy('');
    setNote({ ref: b.ref, text: res.ok ? 'Reserva cerrada y cargo en camino.' : `No se pudo: ${data.error ?? res.status}` });
    startTransition(() => router.refresh());
  }

  async function copyLink(b: Booking) {
    if (!b.policy?.customerLink) return;
    const url = `${window.location.origin}${b.policy.customerLink}`;
    await navigator.clipboard?.writeText(url).catch(() => {});
    setNote({ ref: b.ref, text: 'Enlace del cliente copiado.' });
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
          {bookings.map((b) => (
            <tr key={b.ref} className="border-b last:border-0">
              <td className="p-4 font-mono text-xs">{b.ref}</td>
              <td className="p-4">{b.customerName}<span className="block text-xs text-slate-400">{b.city}</span></td>
              <td className="p-4">{b.serviceName}</td>
              <td className="p-4">{b.date}<span className="block text-xs text-slate-400">{b.time}</span></td>
              <td className="p-4 font-medium">{b.quoteLow ? `${formatCurrency(b.quoteLow)}+` : '—'}</td>
              <td className="p-4">
                {b.proName ? (
                  <span>{b.proName}</span>
                ) : (
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-amber-600 dark:text-amber-400">Unclaimed</span>
                    <div className="flex gap-1">
                      <button
                        onClick={() => patch(b.ref, { action: 're-offer' })}
                        disabled={busy === b.ref}
                        title="Send a new offer round to available pros"
                        className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs text-slate-600 hover:border-brand-300 hover:text-brand-700 disabled:opacity-50 dark:text-slate-300"
                      >
                        {busy === b.ref ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />} Re-offer
                      </button>
                      <button
                        onClick={() => patch(b.ref, { action: 'force-assign' })}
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
                {b.policy?.lastChange && CHANGE_WORDS[b.policy.lastChange] && (
                  <span className="block text-slate-500">{CHANGE_WORDS[b.policy.lastChange]}</span>
                )}
                {b.policy?.fee && (
                  <span className="block font-medium text-amber-700 dark:text-amber-300">
                    {FEE_WORDS[b.policy.fee.state]} {money(b.policy.fee.cents)}
                  </span>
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
                {note?.ref === b.ref && <span className="mt-1 block text-slate-500">{note.text}</span>}
              </td>
              <td className="p-4">
                <span className={`rounded-full px-2.5 py-0.5 text-xs ${STATUS_STYLES[b.status] ?? STATUS_STYLES.PENDING}`}>{b.status}</span>
              </td>
              <td className="p-4">
                <select
                  value={b.status}
                  onChange={(e) => patch(b.ref, { status: e.target.value })}
                  disabled={busy === b.ref || pending}
                  className="rounded-lg border bg-white px-2 py-1 text-xs outline-none focus:border-brand-400 dark:bg-white/5"
                >
                  {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
