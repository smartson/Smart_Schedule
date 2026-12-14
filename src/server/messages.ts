import { Ctx, newId } from './context.ts';
import { all, get, json, run } from './db.ts';
import { iso } from './time.ts';

/**
 * Patient and party messages (FR-60 to FR-65, FR-92, FR-97). Messages are written to
 * an outbox; this build does not send real texts or emails. Patient messages carry
 * only time, place, preparation steps and links: no exam names or clinical detail.
 */
export const DEFAULT_TEMPLATES: Record<string, { en: string; fr: string }> = {
  expected_week: {
    en: 'Your imaging appointment is expected in the week of {{week}} at {{site}}. We will contact you to confirm before booking.',
    fr: 'Votre rendez-vous d’imagerie est prévu la semaine du {{week}} à {{site}}. Nous vous contacterons pour confirmer avant de le fixer.',
  },
  expected_week_moved: {
    en: 'Update: your imaging appointment is now expected in the week of {{week}} at {{site}}.',
    fr: 'Mise à jour : votre rendez-vous d’imagerie est maintenant prévu la semaine du {{week}} à {{site}}.',
  },
  validation: {
    en: 'Do you still need your imaging appointment at {{site}}? Reply or use this link to confirm and tell us when you are available: {{link}}',
    fr: 'Avez-vous toujours besoin de votre rendez-vous d’imagerie à {{site}}? Confirmez vos disponibilités ici : {{link}}',
  },
  booked: {
    en: 'Your appointment is booked for {{time}} at {{site}}. {{prep}} Confirm, cancel or ask to change: {{link}}',
    fr: 'Votre rendez-vous est fixé au {{time}} à {{site}}. {{prep}} Confirmer, annuler ou modifier : {{link}}',
  },
  offer: {
    en: 'An earlier appointment is available at {{time}} at {{site}}. Reply by {{expires}} to take it: {{link}}',
    fr: 'Un rendez-vous plus tôt est disponible le {{time}} à {{site}}. Répondez avant {{expires}} : {{link}}',
  },
  choice: {
    en: 'Please choose an appointment time at {{site}} before {{expires}}: {{link}}',
    fr: 'Veuillez choisir une heure de rendez-vous à {{site}} avant {{expires}} : {{link}}',
  },
  filled: {
    en: 'The earlier appointment we offered has been taken. You keep your place on the list.',
    fr: 'Le rendez-vous plus tôt offert a été pris. Vous gardez votre place sur la liste.',
  },
  rescheduled: {
    en: 'Your appointment has moved to {{time}} at {{site}}. Reason: {{reason}}. If this time does not work: {{link}}',
    fr: 'Votre rendez-vous est déplacé au {{time}} à {{site}}. Raison : {{reason}}. Si cette heure ne convient pas : {{link}}',
  },
  cancelled: {
    en: 'Your appointment at {{site}} on {{time}} is cancelled. {{next}}',
    fr: 'Votre rendez-vous à {{site}} le {{time}} est annulé. {{next}}',
  },
  reminder: {
    en: 'Reminder: appointment {{time}} at {{site}}. {{prep}}',
    fr: 'Rappel : rendez-vous le {{time}} à {{site}}. {{prep}}',
  },
  no_show: {
    en: 'We missed you at your appointment at {{site}}. We will contact you about a new time.',
    fr: 'Vous avez manqué votre rendez-vous à {{site}}. Nous vous contacterons pour une nouvelle heure.',
  },
  // Party notices (referrer, hub coordinator, clerk, manager). Internal channel.
  party_notice: { en: '{{text}}', fr: '{{text}}' },
};

export function seedTemplates(ctx: Ctx) {
  for (const [key, t] of Object.entries(DEFAULT_TEMPLATES)) {
    for (const lang of ['en', 'fr'] as const) {
      run(ctx.db, `INSERT OR IGNORE INTO message_templates(key,language,version,body,created_at) VALUES(?,?,1,?,?)`, key, lang, t[lang], ctx.now());
    }
  }
}

function template(ctx: Ctx, key: string, lang: string): string {
  const row = get<{ body: string }>(ctx.db, `SELECT body FROM message_templates WHERE key=? AND language=? ORDER BY version DESC LIMIT 1`, key, lang);
  return row?.body ?? DEFAULT_TEMPLATES[key]?.[lang === 'fr' ? 'fr' : 'en'] ?? key;
}

export function render(body: string, vars: Record<string, string>) {
  return body.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');
}

export function fmtTime(t: number, lang = 'en') {
  const d = new Date(t);
  return d.toLocaleString(lang === 'fr' ? 'fr-CA' : 'en-CA', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Message a patient on every channel they consented to (FR-61). */
export function messagePatient(ctx: Ctx, patientId: string, requestId: string | null, key: string, vars: Record<string, string>) {
  const p = get<any>(ctx.db, `SELECT * FROM patients WHERE id=?`, patientId);
  if (!p) return [];
  const consent = json<Record<string, boolean>>(p.consent, {});
  const channels = (['sms', 'email', 'voice'] as const).filter(c => consent[c]);
  const lang = p.language === 'fr' ? 'fr' : 'en';
  const body = render(template(ctx, key, lang), vars);
  const ids: string[] = [];
  for (const ch of channels.length ? channels : (['letter'] as const)) {
    const id = newId('msg');
    const to = ch === 'sms' || ch === 'voice' ? p.phone : ch === 'email' ? p.email : 'mail';
    run(ctx.db, `INSERT INTO messages(id,patient_id,request_id,recipient,channel,language,template,body,at) VALUES(?,?,?,?,?,?,?,?,?)`,
      id, patientId, requestId, to ?? '', ch, lang, key, body, ctx.now());
    ids.push(id);
  }
  return ids;
}

/** Notice to a party such as the referrer, the hub coordinator, a clerk or the manager. */
export function notifyParty(ctx: Ctx, recipient: string, requestId: string | null, text: string) {
  run(ctx.db, `INSERT INTO messages(id,patient_id,request_id,recipient,channel,language,template,body,at) VALUES(?,?,?,?,?,?,?,?,?)`,
    newId('msg'), null, requestId, recipient, 'internal', 'en', 'party_notice', text, ctx.now());
}

export function contactHistory(ctx: Ctx, requestId: string) {
  const r = get<any>(ctx.db, `SELECT patient_id FROM requests WHERE id=?`, requestId);
  return all<any>(ctx.db, `SELECT * FROM messages WHERE request_id=? OR (patient_id=? AND request_id IS NULL) ORDER BY at DESC`, requestId, r?.patient_id ?? '');
}

export const weekLabel = (t: number) => iso(t).slice(0, 10);
