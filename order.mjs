import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { buttonURL, lookupCommand } from './button.mjs';

const appOrigin = 'https://love123vechmayalive321-boop.github.io';
const sha = s => createHash('sha256').update(s).digest('hex');
const positiveId = s => /^[1-9][0-9]{0,15}$/.test(s) && Number.isSafeInteger(Number(s));

function telegramUser(init, token, now) {
  if (typeof init !== 'string' || init.length > 16384) return;
  const fields = new URLSearchParams(init);
  const hash = fields.get('hash');
  if (!/^[0-9a-f]{64}$/.test(hash) || new Set(fields.keys()).size !== fields.size) return;
  fields.delete('hash');
  fields.sort();
  const lines = [];
  for (const [k,v] of fields) {
    if (!/^[a-zA-Z0-9_]+$/.test(k) || /[\r\n]/.test(v)) return;
    lines.push(k + '=' + v);
  }
  const key = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', key).update(lines.join('\n')).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return;
  const date = Number(fields.get('auth_date'));
  if (!Number.isSafeInteger(date) || date < now - 3600 || date > now + 60) return;
  try {
    const user = JSON.parse(fields.get('user'));
    if (Number.isSafeInteger(user?.id) && user.id > 0 && !user.is_bot) return user;
  } catch { /* malformed signed data */ }
}

// Reserve before sending. A pending receipt is intentionally never retried automatically.
async function reserve(store, key, digest) {
  const pending = { digest, state: 'pending' };
  let receipt = await store.setJSON(key, pending, { onlyIfNew: true });
  if (receipt.modified === false) {
    const old = await store.getWithMetadata(key, { type: 'json' });
    if (!old?.data || !old.etag) return { state: 'unknown' };
    if (old.data.digest !== digest) return { state: 'conflict' };
    if (old.data.state === 'sent') return { state: 'sent' };
    if (old.data.state !== 'rejected') return { state: 'unknown' };
    receipt = await store.setJSON(key, pending, { onlyIfMatch: old.etag });
  }
  if (receipt.modified !== true || !receipt.etag) return { state: 'unknown' };
  return { state: 'reserved', etag: receipt.etag };
}

async function telegram(send, config, text, reply) {
  const body = { chat_id: config.CHAT_ID, text, link_preview_options: { is_disabled: true } };
  if (config.MESSAGE_THREAD_ID) body.message_thread_id = Number(config.MESSAGE_THREAD_ID);
  if (reply) {
    // Do not activate the group if its pairing message was removed.
    body.reply_parameters = { message_id: reply.messageId, allow_sending_without_reply: false };
  }
  try {
    const res = await send('https://api.telegram.org/bot' + config.BOT_TOKEN + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: reply?.signal ?? AbortSignal.timeout(8000), redirect: 'error'
    });
    const data = await res.json();
    if (res.ok && data.ok === true && data.result?.message_id > 0 &&
        String(data.result.chat?.id) === config.CHAT_ID &&
        (!config.MESSAGE_THREAD_ID || data.result.message_thread_id === Number(config.MESSAGE_THREAD_ID))) return 'sent';
    if (data.ok === false && res.status >= 400 && res.status < 500 && data.error_code === res.status) return 'rejected';
  } catch { /* Never log a request URL containing a token. */ }
  return 'unknown';
}

// No automatic retry after a lost confirmation.
async function deliverOnce(receipts, key, digest, deliver) {
  let store, lock;
  try {
    store = receipts();
    lock = await reserve(store, key, digest);
  } catch { return 'unavailable'; }
  if (lock.state !== 'reserved') return lock.state;
  const state = await deliver();
  if (state !== 'unknown') {
    try {
      await store.setJSON(key, { digest, state }, { onlyIfMatch: lock.etag });
    } catch { /* Pending still prevents a duplicate. */ }
  }
  return state;
}

// Read only. Do not consume Telegram updates, change webhooks or guess among groups.
async function findGroup(send, token, userId, now, verb, signal, commands) {
  const error = code => ({ code });
  async function ask(method, params = {}) {
    const response = await send('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params), redirect: 'error', signal
    });
    if (!response.ok) throw Error();
    const data = await response.json();
    if (data?.ok !== true || !data.result) throw Error();
    return data.result;
  }
  try {
    const hook = await ask('getWebhookInfo');
    if (typeof hook.url !== 'string') throw Error();
    if (hook.url === buttonURL) return await lookupCommand(token, userId, verb, now, commands?.());
    if (hook.url) return error('webhook');
    if (hook.pending_update_count > 100) return error('ambiguous');
    const me = await ask('getMe');
    if (!me.is_bot || typeof me.username !== 'string' || !/^[a-z0-9_]+$/i.test(me.username)) throw Error();
    const command = verb + '@' + me.username.toLowerCase();
    const updates = await ask('getUpdates', { timeout: 0, limit: 100 });
    if (!Array.isArray(updates)) throw Error();
    // A full page can conceal a newer command in another group.
    if (updates.length >= 100) return error('ambiguous');
    const found = new Map();
    for (const update of updates) {
      const msg = update?.message, chat = msg?.chat;
      if (!['group', 'supergroup'].includes(chat?.type) ||
          !Number.isSafeInteger(chat.id) || chat.id >= 0 ||
          !Number.isSafeInteger(msg.message_id) || msg.message_id <= 0 ||
          msg.from?.id !== userId || msg.from.is_bot || msg.sender_chat ||
          msg.forward_origin || msg.forward_date || msg.via_bot || msg.edit_date || msg.is_automatic_forward ||
          !Number.isSafeInteger(msg.date) || msg.date < now - 600 || msg.date > now + 30 ||
          typeof msg.text !== 'string' || msg.text.trim().toLowerCase() !== command) continue;
      const chatId = String(chat.id);
      const title = String(chat.title || '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, 160);
      const item = { chatId, title };
      if (msg.is_topic_message === true) {
        if (!Number.isSafeInteger(msg.message_thread_id) || msg.message_thread_id <= 0) continue;
        item.threadId = msg.message_thread_id;
      }
      const slot = chatId + ':' + (item.threadId || '');
      if (!found.has(slot) || found.get(slot).messageId < msg.message_id) {
        found.set(slot, { item, messageId: msg.message_id });
      }
    }
    if (!found.size) return error('not_found');
    if (found.size !== 1) return error('ambiguous');
    return found.values().next().value;
  } catch { return error('unavailable'); }
}

const validDestination = (chat, thread) => typeof chat === 'string' && chat.startsWith('-') &&
  positiveId(chat.slice(1)) && (thread === undefined || thread === '' || positiveId(thread));

// A single trusted operator opts into shared ordering with their own explicit
// group command AND a signed test order. No account can change an active route
// via Telegram. Fixed CHAT_ID / setup / none always take precedence.
async function activate({store, routeKey, saved, send, token, userId, now, key, digest, message, commands}) {
  const signal = AbortSignal.timeout(10500);
  const match = await findGroup(send, token, userId, now, '/todayorders', signal, commands);
  if (!match.item) return match.code === 'unavailable' ? 'unavailable' : 'config';
  const { chatId, threadId } = match.item;
  if (!validDestination(chatId, threadId)) return 'config';
  const destination = {BOT_TOKEN: token, CHAT_ID: chatId, MESSAGE_THREAD_ID: threadId};
  const pending = {state:'pending', key, digest};
  let claim;
  try {
    if (saved && (saved.data?.state !== 'rejected' || !saved.etag)) return 'unknown';
    claim = await store.setJSON(routeKey, pending, saved ? {onlyIfMatch:saved.etag} : {onlyIfNew:true});
  } catch { return 'unavailable'; }
  if (claim.modified !== true || !claim.etag) return 'unknown';
  // A previously delivered test in fixed-chat mode is not evidence of delivery here.
  const testDigest = sha([digest, routeKey, chatId, threadId || ''].join(':'));
  const state = await deliverOnce(() => store, key, testDigest, () =>
    telegram(send, destination, message, {messageId:match.messageId, signal}));
  if (state === 'unknown') return state;
  const record = state === 'sent'
    ? {state:'active', key, digest, chatId, ...(threadId ? {threadId} : {})}
    : {state:'rejected'};
  try {
    const result = await store.setJSON(routeKey, record, {onlyIfMatch:claim.etag});
    if (!result.modified) return 'unknown';
  } catch { return 'unknown'; }
  return state;
}

export async function handle(request, {
  env = process.env, now = Math.floor(Date.now() / 1000), send = fetch,
  commands,
  receipts = () => getStore({ name: 'today-receipts-v1', consistency: 'strong' })
} = {}) {
  const origin = env.APP_ORIGIN || appOrigin;
  if (!/^https:\/\/[a-z0-9.-]+$/.test(origin) || request.headers.get('Origin') !== origin)
    return new Response(null, { status: 403 });
  const headers = {
    'Access-Control-Allow-Origin': origin, 'Vary': 'Origin', 'Cache-Control': 'no-store',
    'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type'
  };
  const error = (code, status, extra = {}) => Response.json({ ok: false, code, ...extra }, { status, headers });
  const success = () => Response.json({ ok: true }, { headers });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return error('invalid', 405);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) return error('invalid', 415);
  if (Number(request.headers.get('Content-Length')) > 49152) return error('invalid', 413);
  let data;
  try {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 49152) return error('invalid', 413);
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { return error('invalid', 400); }

  const { initData, id, text, action } = data || {};
  const lookup = action === 'findGroup';
  if (!lookup && (action !== undefined || typeof id !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id) ||
      typeof text !== 'string' || text.length > 3800 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text) ||
      !/^ЗАЯВКА TODAY\nОтдел: (?:Касса|Кухня|Заготовочная)\n\n\S/.test(text)))
    return error('invalid', 400);

  const { BOT_TOKEN, CHAT_ID, ALLOWED_USER_IDS, MESSAGE_THREAD_ID } = env;
  if (!/^[1-9]\d*:[a-zA-Z0-9_-]{20,}$/.test(BOT_TOKEN)) return error('config', 503);
  const user = telegramUser(initData, BOT_TOKEN, now);
  if (!user) return error('auth', 401);
  // Fixed chat mode keeps the existing numeric allowlist or explicit "telegram" access.
  const access = (ALLOWED_USER_IDS || '').trim();
  const allTelegram = access === 'telegram';
  const ids = !access || allTelegram || access === 'none' ? [] : access.split(',').map(v => v.trim());
  if (!ids.every(positiveId)) return error('config', 503);
  const operator = ids.includes(String(user.id));
  const automatic = !CHAT_ID && ids.length === 1 && !MESSAGE_THREAD_ID &&
    new URL(request.url).hostname === 'today-delivery.netlify.app';
  if (!allTelegram && !operator && !(lookup && !access) && !(automatic && !lookup))
    return error('forbidden', 403, lookup ? {} : { userId: user.id });
  if (lookup) {
    // Show only the requester's own fresh group command. No changes to delivery.
    if ((CHAT_ID && CHAT_ID !== 'setup' && !validDestination(CHAT_ID, MESSAGE_THREAD_ID)) || ids.length > 1 ||
        Object.keys(data).some(k => !['action','initData'].includes(k)))
      return error('config', 403);
    const result = await findGroup(send, BOT_TOKEN, user.id, now, '/todayid', AbortSignal.timeout(9500), commands);
    if (!result.item) return error(result.code, result.code === 'not_found' ? 404 : result.code === 'unavailable' ? 503 : 409);
    return Response.json({ok:true,...result.item},{headers});
  }
  if (!automatic && !validDestination(CHAT_ID, MESSAGE_THREAD_ID)) return error('config', 503);

  // Keep only opaque receipt identifiers, a fingerprint of the order and its status.
  const key = sha(user.id + ':' + id.toLowerCase());
  const digest = sha(key + '\n' + text);
  const test = /\n\nКомментарий: тест$/iu.test(text);
  const message = test ? '🧪 ТЕСТ • НЕ ЗАКУПАТЬ\n\n' + text : text;
  let destination = env, state;
  if (automatic) {
    const routeKey = 'route-' + sha('today-orders-v1:' + BOT_TOKEN.split(':')[0] + ':' + ids[0]);
    let store, saved;
    try {
      store = receipts();
      saved = await store.getWithMetadata(routeKey, {type:'json'});
    } catch { return error('unavailable', 503); }
    const route = saved?.data;
    if (route?.state === 'active') {
      if (!validDestination(route.chatId, route.threadId)) return error('config', 503);
      if (route.key === key) return route.digest === digest ? success() : error('conflict', 409);
      destination = {BOT_TOKEN, CHAT_ID:route.chatId, MESSAGE_THREAD_ID:route.threadId};
    } else if (route?.state === 'pending' && route.key === key) {
      return error('unknown', 409);
    } else {
      if (!operator) return error('forbidden', 403, {userId:user.id});
      if (!test || (saved && route?.state !== 'rejected')) return error('config', 503);
      state = await activate({store, routeKey, saved, send, token:BOT_TOKEN, userId:user.id, now, key, digest, message, commands});
    }
  }
  if (!state) state = await deliverOnce(receipts, key, digest, () => telegram(send, destination, message));
  if (state === 'sent') return success();
  if (state === 'config') return error('config', 503);
  if (state === 'unavailable') return error(state, 503);
  if (state === 'conflict') return error(state, 409);
  return error(state, 502);
}

export default request => handle(request);
