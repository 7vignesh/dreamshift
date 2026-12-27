// The WhatsApp chat (server/whatsapp.ts): link a number of the person's own as a linked device, who may write.
//   GET  /api/whatsapp           cheap summary: { available, linked, state, number (masked) | null, allowed (count) }
//   GET  /api/whatsapp/status    the whole state: { available, state, number, allow, taskId, notes, line?, qr?, qrText?, qrFile?, code?, error? }
//   POST /api/whatsapp/link      { phone? } starts the link: a QR code (with phone also a pairing code) → status
//   POST /api/whatsapp/unlink    logs the linked device out → status
//   POST /api/whatsapp/allow     { numbers: [...] } who may write (the person only, never an agent) → status
//   POST /api/whatsapp/new       the next message starts a fresh chat task → status
//   POST /api/whatsapp/react     { emoji, to? } a reaction on the person's WhatsApp message number `to` (default: the last; '' removes it) → { ok }
//   POST /api/whatsapp/send      { text, media? } a message to the person's chat on purpose (scheduled runs; in a live turn only progress lines, the turn's end text goes out by itself) → { ok }
//   GET  /api/chat, POST /api/chat/send|react|new: the same for the chat on every messenger (channels.ts); the
//        /api/whatsapp/send|react|new paths stay for routines set up before.
//   POST /api/whatsapp/invite    { person } a one-time code (24 h) another person sends to the number to join → { code, until }
import { byAgent } from '../ctx.ts';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { invite, link, newChat, react, sendText, setAllow, status, summary, unlink, whatsappAvailable } from '../whatsapp.ts';
import { chatSummary } from '../channels.ts';

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || (parts[1] !== 'whatsapp' && parts[1] !== 'chat')) return false;
    const person = ctx.person;
    try {
      // The chat on every messenger (channels.ts): GET /api/chat, POST /api/chat/{send,react,new}.
      if (parts[1] === 'chat') {
        if (parts.length === 2 && method === 'GET') return json(res, 200, chatSummary(person));
        if (parts.length === 3 && method === 'POST') {
          const body = await readBody(req);
          if (parts[2] === 'send') return json(res, 200, await sendText(person, body.text, body.media));
          if (parts[2] === 'react') return json(res, 200, await react(person, body.emoji, body.to));
          if (parts[2] === 'new') {
            newChat(person);
            return json(res, 200, chatSummary(person));
          }
        }
        return false;
      }
      if (parts.length === 2 && method === 'GET') return json(res, 200, summary(person));
      if (!whatsappAvailable()) return json(res, 404, { error: 'WhatsApp is off on this server (TASKDESK_WHATSAPP=off).' });
      if (parts.length === 3 && parts[2] === 'status' && method === 'GET') return json(res, 200, await status(person));
      if (parts.length === 3 && method === 'POST') {
        const body = await readBody(req);
        if (parts[2] === 'link') return json(res, 200, await link(person, body.phone));
        if (parts[2] === 'unlink') return json(res, 200, await unlink(person));
        if (parts[2] === 'allow') {
          // The allowlist is the door to the agent: only the person's own click changes it, never an agent.
          if (byAgent(ctx)) return json(res, 403, { error: 'Only you can change who may write to your agent: Settings › Messenger apps › WhatsApp. Suggest the number to the person on a card.' });
          setAllow(ctx, body.numbers);
          return json(res, 200, await status(person));
        }
        if (parts[2] === 'send') return json(res, 200, await sendText(person, body.text, body.media));
        if (parts[2] === 'react') return json(res, 200, await react(person, body.emoji, body.to));
        if (parts[2] === 'invite') {
          // A code lets a number into another person's agent: only the person's own click, never an agent.
          if (byAgent(ctx)) return json(res, 403, { error: 'Only you can invite someone to your WhatsApp number: Settings › Messenger apps › WhatsApp › Share this number.' });
          return json(res, 200, invite(ctx, body.person));
        }
        if (parts[2] === 'new') {
          newChat(person);
          return json(res, 200, await status(person));
        }
      }
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    return false;
  });
}
