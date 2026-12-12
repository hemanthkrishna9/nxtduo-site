// Order email to support@nxtduo.com. No photo links and no attachments.
import { MOODS, WHO } from './validate.js';

export function buildOrderEmail(o) {
  const mood = MOODS[o.mood] || o.mood;
  const who = WHO[o.who] || o.who;
  const subject = `${o.test ? 'TEST — ' : ''}New theme order ${o.ref} — ${mood} — ${who}`;
  const when = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '-');
  const text = [
    `New theme order ${o.ref}`,
    o.test ? 'TEST PURCHASE (Play license tester). No money was taken.' : null,
    '',
    `Mood: ${mood}`,
    `Who can use it: ${who}`,
    'Idea:',
    o.idea,
    '',
    `Name: ${o.name}`,
    `Email: ${o.email}`,
    `Mobile: ${o.mobile || '(not given)'}`,
    `Theme name: ${o.theme_name || '(not given)'}`,
    '',
    `${o.photo_count} photos — get them with tools/orders.mjs photos ${o.ref}`,
    `Consent (my photos; parent or guardian if a child is in them): ${o.consent_given ? 'yes, ' + when(o.consent_at) : 'no'}`,
    '',
    `Play order: ${o.play_order_id || '-'}`,
    `App: ${o.app_version || '-'} · locale ${o.locale || '-'}`,
    `Received: ${when(o.created_at)}`,
  ].filter((l) => l !== null).join('\n');
  return { subject, text };
}

const b64 = (s) => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

export function toMime({ from, to, subject, text, messageId, date = new Date() }) {
  const body = b64(text).replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: NxtDuo orders <${from}>`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${messageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}

// Mailer interface: send({ subject, text, id }) -> void, throws on failure.
export function mailerFor(env) {
  if (env.MAIL_MODE === 'mock') {
    return { async send(m) { console.log(`[mock mail] to ${env.MAIL_TO}\nSubject: ${m.subject}\n\n${m.text}\n`); } };
  }
  if (env.MAIL_MODE === 'fail') {
    return { async send() { throw new Error('MAIL_MODE=fail'); } };
  }
  return {
    async send({ subject, text, id }) {
      const { EmailMessage } = await import('cloudflare:email');
      const raw = toMime({ from: env.MAIL_FROM, to: env.MAIL_TO, subject, text, messageId: `${id}.${Date.now()}@nxtduo.com` });
      await env.EMAIL.send(new EmailMessage(env.MAIL_FROM, env.MAIL_TO, raw));
    },
  };
}
