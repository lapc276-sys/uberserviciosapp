import { site } from './config/site';

/**
 * Transactional email via Resend. Env-gated: no-ops (dry-run) without
 * RESEND_API_KEY so the app runs everywhere. Set RESEND_API_KEY and
 * RESEND_FROM (e.g. "Klaudy <hello@homigo.com>") to activate.
 */
export const isEmailConfigured = Boolean(process.env.RESEND_API_KEY);

interface EmailInput {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
  /**
   * Marks promotional mail. Marketing sends honor the opt-out list (CAN-SPAM);
   * transactional mail (confirmations, reminders) is always delivered.
   */
  marketing?: boolean;
}

/**
 * `suppressed` = recipient opted out of marketing (never send).
 * `skipped`    = no provider configured (dry-run).
 */
export type EmailOutcome = 'sent' | 'suppressed' | 'skipped' | 'failed';

export async function sendEmail({ to, subject, html, replyTo, marketing }: EmailInput): Promise<EmailOutcome> {
  if (marketing) {
    const { isUnsubscribed } = await import('./data');
    if (await isUnsubscribed(to)) {
      if (process.env.NODE_ENV !== 'production') console.log(`[email] suppressed (opted out) → ${to}`);
      return 'suppressed';
    }
  }

  if (!isEmailConfigured) {
    if (process.env.NODE_ENV !== 'production') console.log(`[email] (dry-run) → ${to}: ${subject}`);
    return 'skipped';
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        // `||`: .env.example has it blank, and Resend refuses a blank sender.
        from: process.env.RESEND_FROM?.trim() || `${site.name} <onboarding@resend.dev>`,
        to: [to],
        subject,
        html,
        // Left out when there is none: an address that is null is not an address.
        reply_to: replyTo ?? site.email ?? undefined,
      }),
      // As in lib/sms.ts: the page is waiting for this one.
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error('[email] send failed', res.status, await res.text().catch(() => ''));
      return 'failed';
    }
    return 'sent';
  } catch (err) {
    console.error('[email] send error', err);
    return 'failed';
  }
}

/**
 * Whether promotional email may legally be sent yet.
 *
 * CAN-SPAM requires a valid physical postal address in every commercial
 * message. Sending without one is not a cosmetic gap — it is the violation
 * itself, per message. Campaigns check this before sending rather than
 * substituting a plausible-looking address, which would be worse.
 */
export function canSendMarketing(): boolean {
  return site.address !== null;
}

// ── Templates ────────────────────────────────────────────────────────────────
/**
 * @param unsubscribeFor  Recipient address. Present only on promotional mail,
 *   which CAN-SPAM requires to carry a physical postal address and a working
 *   opt-out link. Transactional mail omits both.
 */
function shell(inner: string, unsubscribeFor?: string): string {
  const a = site.address;
  const postal = a ? `${a.street}, ${a.city}, ${a.region} ${a.postalCode}` : null;

  const footer = unsubscribeFor
    ? `<p style="text-align:center;color:#9ca3af;font-size:12px;margin-top:20px;line-height:1.6">
         ${site.legalName ?? site.name}${postal ? `<br>${postal}` : ''}<br>
         <a href="${site.url}/unsubscribe?e=${encodeURIComponent(unsubscribeFor)}" style="color:#9ca3af">Unsubscribe</a>
         · <a href="${site.url}" style="color:#9ca3af">${site.url.replace('https://', '')}</a>
       </p>`
    : `<p style="text-align:center;color:#9ca3af;font-size:12px;margin-top:20px">
         ${site.legalName ?? site.name} · <a href="${site.url}" style="color:#9ca3af">${site.url.replace('https://', '')}</a>${site.phone ? ` · ${site.phone}` : ''}
       </p>`;

  return `<div style="font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:0 auto;color:#0a0a0b">
    <div style="padding:24px 0;text-align:center">
      <span style="display:inline-block;background:#1b6ff5;color:#fff;width:36px;height:36px;line-height:36px;border-radius:9px;font-weight:700">H</span>
      <span style="font-weight:600;font-size:18px;margin-left:8px;vertical-align:middle">${site.name}</span>
    </div>
    <div style="border:1px solid #e5e7eb;border-radius:18px;padding:28px">${inner}</div>
    ${footer}
  </div>`;
}

export function bookingConfirmationEmail(p: {
  name: string;
  ref: string;
  serviceName: string;
  date: string;
  time: string;
  quoteLow?: number | null;
  quoteHigh?: number | null;
  /** The customer's own booking page (signed link). Without one, the booking form. */
  manageUrl?: string | null;
}): { subject: string; html: string } {
  const price =
    p.quoteLow && p.quoteHigh ? `$${p.quoteLow}–$${p.quoteHigh}` : 'Confirmed at booking';
  return {
    subject: `Your ${site.name} booking is confirmed (${p.ref})`,
    html: shell(`
      <h1 style="font-size:20px;margin:0 0 8px">You're booked, ${p.name.split(' ')[0]}! 🎉</h1>
      <p style="color:#4b5563;margin:0 0 20px">Everything's set. We'll send reminders before your appointment — no action needed.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        ${row('Confirmation', p.ref)}
        ${row('Service', p.serviceName)}
        ${row('Date', p.date)}
        ${row('Time', p.time)}
        ${row('Estimate', price)}
      </table>
      <a href="${p.manageUrl ?? `${site.url}/book`}" style="display:inline-block;margin-top:24px;background:#1b6ff5;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600;font-size:14px">Manage booking</a>
      <p style="color:#9ca3af;font-size:12px;margin-top:16px">You're only charged after the service. Free cancellation up to 24h before.</p>
    `),
  };
}

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function button(href: string, label: string): string {
  return `<a href="${esc(href)}" style="display:inline-block;margin-top:20px;background:#1b6ff5;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600;font-size:14px">${esc(label)}</a>`;
}

/**
 * The copy of the cancellation policy the customer just signed, word for word
 * (lib/bookings/policy.ts). The law on electronic signatures expects the
 * person to be able to keep what they signed; this is how they keep it.
 */
export function signedPolicyEmail(p: {
  lang: 'es' | 'en';
  name: string;
  text: string;
  signedAt: string;
  manageUrl: string | null;
}): { subject: string; html: string } {
  const en = p.lang === 'en';
  const when = new Date(p.signedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  return {
    subject: en ? `Your signed cancellation policy — ${site.name}` : `Tu política de cancelación firmada — ${site.name}`,
    html: shell(`
      <h1 style="font-size:20px;margin:0 0 8px">${en ? 'What you signed' : 'Lo que firmaste'}</h1>
      <p style="color:#4b5563;margin:0 0 16px">${
        en ? `Signed as “${esc(p.name)}” on ${when}.` : `Firmado como «${esc(p.name)}» el ${when}.`
      }</p>
      <pre style="white-space:pre-wrap;font-family:inherit;font-size:14px;line-height:1.55;background:#f9fafb;border-radius:12px;padding:16px;margin:0">${esc(p.text)}</pre>
      ${p.manageUrl ? button(p.manageUrl, en ? 'My booking' : 'Mi reserva') : ''}
    `),
  };
}

export interface FeeNotice {
  cents: number;
  /**
   * charged to the saved card | invoiced (pay at the link) | owed (to be
   * settled with the company) | failed (same, after trying) | unclear (the card
   * may have been charged: nobody should be asked to pay until it is known).
   */
  state: 'charged' | 'invoiced' | 'owed' | 'failed' | 'unclear';
  cardLabel?: string;
  invoiceUrl?: string;
}

function feeLine(fee: FeeNotice, en: boolean): string {
  const amount = `$${(fee.cents / 100).toFixed(fee.cents % 100 === 0 ? 0 : 2)}`;
  if (fee.state === 'charged') {
    return en
      ? `The late fee of ${amount} was charged to your card${fee.cardLabel ? ` (${esc(fee.cardLabel)})` : ''}.`
      : `Se cobró el cargo de ${amount} a tu tarjeta${fee.cardLabel ? ` (${esc(fee.cardLabel)})` : ''}.`;
  }
  if (fee.state === 'invoiced' && fee.invoiceUrl) {
    return en
      ? `The late fee is ${amount}. You can pay it here: <a href="${esc(fee.invoiceUrl)}">invoice</a>.`
      : `El cargo es de ${amount}. Puedes pagarlo aquí: <a href="${esc(fee.invoiceUrl)}">factura</a>.`;
  }
  if (fee.state === 'unclear') {
    return en
      ? `The late fee is ${amount}. We are checking whether your card was charged. There is nothing to pay for now; we will write to you.`
      : `El cargo es de ${amount}. Estamos comprobando si se cobró a tu tarjeta. No tienes que pagar nada por ahora; te escribimos.`;
  }
  return en
    ? `The late fee is ${amount}. We will contact you to settle it.`
    : `El cargo es de ${amount}. Te contactaremos para cobrarlo.`;
}

/** A booking the customer moved or cancelled from their link, or that the cleaner could not get into. */
export function bookingChangeEmail(p: {
  lang: 'es' | 'en';
  name: string;
  ref: string;
  serviceName: string;
  kind: 'moved' | 'canceled' | 'no_show';
  date: string;
  time: string;
  newDate?: string;
  newTime?: string;
  fee?: FeeNotice | null;
  manageUrl?: string | null;
}): { subject: string; html: string } {
  const en = p.lang === 'en';
  const first = esc(p.name.split(' ')[0] ?? p.name);
  const titles = {
    moved: en ? `Your cleaning has a new date` : `Tu limpieza tiene nueva fecha`,
    canceled: en ? `Your cleaning is cancelled` : `Tu limpieza está cancelada`,
    no_show: en ? `We could not get in` : `No pudimos entrar`,
  };
  const lead = {
    moved: en
      ? `Hi ${first}, your ${esc(p.serviceName)} moved from ${p.date} ${p.time} to <strong>${p.newDate} ${p.newTime}</strong>.`
      : `Hola, ${first}. Tu ${esc(p.serviceName)} pasó del ${p.date} ${p.time} al <strong>${p.newDate} ${p.newTime}</strong>.`,
    canceled: en
      ? `Hi ${first}, your ${esc(p.serviceName)} on ${p.date} at ${p.time} is cancelled.`
      : `Hola, ${first}. Tu ${esc(p.serviceName)} del ${p.date} a las ${p.time} está cancelada.`,
    no_show: en
      ? `Hi ${first}, the cleaner arrived for your ${esc(p.serviceName)} on ${p.date} at ${p.time} and could not get in, so the booking is closed.`
      : `Hola, ${first}. Quien iba a limpiar llegó a tu ${esc(p.serviceName)} del ${p.date} a las ${p.time} y no pudo entrar, así que la reserva queda cerrada.`,
  };
  return {
    subject: `${titles[p.kind]} (${p.ref})`,
    html: shell(`
      <h1 style="font-size:20px;margin:0 0 8px">${titles[p.kind]}</h1>
      <p style="color:#4b5563;margin:0 0 12px">${lead[p.kind]}</p>
      ${p.fee ? `<p style="color:#4b5563;margin:0 0 12px">${feeLine(p.fee, en)}</p>` : ''}
      ${p.manageUrl ? button(p.manageUrl, en ? 'My booking' : 'Mi reserva') : ''}
      <p style="color:#9ca3af;font-size:12px;margin-top:16px">${
        en ? `Questions? Reply to this email${site.phone ? ` or call ${site.phone}` : ''}.` : `¿Dudas? Responde a este correo${site.phone ? ` o llama al ${site.phone}` : ''}.`
      }</p>
    `),
  };
}

export function reminderEmail(p: { name: string; serviceName: string; date: string; time: string; when: '24h' | '2h' }): {
  subject: string;
  html: string;
} {
  const lead = p.when === '24h' ? 'is tomorrow' : 'is in about 2 hours';
  return {
    subject: `Reminder: your ${site.name} cleaning ${lead}`,
    html: shell(`
      <h1 style="font-size:20px;margin:0 0 8px">See you soon, ${p.name.split(' ')[0]}! 🧼</h1>
      <p style="color:#4b5563;margin:0 0 20px">Your ${p.serviceName} ${lead}.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        ${row('Date', p.date)}
        ${row('Time', p.time)}
      </table>
      <p style="color:#4b5563;margin-top:20px">Please make sure our pro can access the space. Questions? Reply to this email${site.phone ? ` or call ${site.phone}` : ''}.</p>
    `),
  };
}

/**
 * Two days before: the reminder that arrives while changing or cancelling is
 * still free, and says until when. A first reminder on the day the free window
 * closes would read like a trap (lib/bookings/policy.ts).
 */
export function deadlineReminderEmail(p: {
  lang: 'es' | 'en';
  name: string;
  serviceName: string;
  date: string;
  time: string;
  /** "lunes 28 de diciembre, 10:00 a. m." — null for an unsigned booking, which cancels free anyway. */
  freeUntil: string | null;
  manageUrl: string | null;
}): { subject: string; html: string } {
  const en = p.lang === 'en';
  const first = esc(p.name.split(' ')[0] ?? p.name);
  return {
    subject: en ? `Your ${site.name} cleaning is in two days` : `Tu limpieza con ${site.name} es en dos días`,
    html: shell(`
      <h1 style="font-size:20px;margin:0 0 8px">${en ? `See you soon, ${first}!` : `¡Nos vemos pronto, ${first}!`}</h1>
      <p style="color:#4b5563;margin:0 0 16px">${
        en
          ? `Your ${esc(p.serviceName)} is on ${p.date} at ${p.time}.`
          : `Tu ${esc(p.serviceName)} es el ${p.date} a las ${p.time}.`
      }</p>
      ${
        p.freeUntil
          ? `<p style="color:#4b5563;margin:0 0 8px">${
              en
                ? `If you need to, you can change the date or cancel free of charge until <strong>${esc(p.freeUntil)}</strong>${p.freeUntil.endsWith('.') ? '' : '.'}`
                : `Si lo necesitas, puedes cambiar la fecha o cancelar sin cargo hasta el <strong>${esc(p.freeUntil)}</strong>${p.freeUntil.endsWith('.') ? '' : '.'}`
            }</p>`
          : ''
      }
      ${p.manageUrl ? button(p.manageUrl, en ? 'My booking' : 'Mi reserva') : ''}
    `),
  };
}

export function reviewRequestEmail(p: { name: string; serviceName: string }): { subject: string; html: string } {
  return {
    subject: `How did we do, ${p.name.split(' ')[0]}?`,
    html: shell(`
      <h1 style="font-size:20px;margin:0 0 8px">Thanks for choosing ${site.name}! ⭐</h1>
      <p style="color:#4b5563;margin:0 0 20px">We hope your ${p.serviceName} was spotless. A quick review helps us — and earns you <strong>10% off</strong> your next booking.</p>
      <a href="${site.social.google}" style="display:inline-block;background:#1b6ff5;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600;font-size:14px">Leave a review</a>
      <p style="color:#9ca3af;font-size:12px;margin-top:16px">Book again anytime at ${site.url}/book</p>
    `),
  };
}

/**
 * Wraps promotional content in the branded shell **with** the CAN-SPAM footer
 * (postal address + working unsubscribe). Any marketing send must go through
 * this — raw HTML bodies would ship without the required footer.
 */
export function marketingShell(inner: string, recipientEmail: string): string {
  return shell(inner, recipientEmail);
}

export function winbackEmail(p: { name: string; email: string }): { subject: string; html: string } {
  return {
    subject: `We miss you, ${p.name.split(' ')[0]} — here's 15% off`,
    html: shell(
      `
      <h1 style="font-size:20px;margin:0 0 8px">Ready for another spotless day? ✨</h1>
      <p style="color:#4b5563;margin:0 0 20px">It's been a little while. Come back and take <strong>15% off</strong> your next cleaning — our thanks for being a ${site.name} customer.</p>
      <a href="${site.url}/book" style="display:inline-block;background:#1b6ff5;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600;font-size:14px">Book &amp; save 15%</a>
      <p style="color:#9ca3af;font-size:12px;margin-top:16px">Offer applied automatically at checkout for a limited time.</p>
    `,
      p.email,
    ),
  };
}

function row(label: string, value: string): string {
  return `<tr>
    <td style="padding:8px 0;color:#6b7280;border-bottom:1px dashed #e5e7eb">${label}</td>
    <td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px dashed #e5e7eb">${value}</td>
  </tr>`;
}
