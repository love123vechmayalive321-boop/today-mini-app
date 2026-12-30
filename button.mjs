import {createHmac, timingSafeEqual} from 'node:crypto';
import {getStore} from '@netlify/blobs';

const site = 'https://today-delivery.netlify.app';
const username = 'TodayCafeOrdersBot';
export const buttonURL = site + '/.netlify/functions/button';
const openApp = 'https://t.me/' + username + '?startapp=order';
const getState = () => getStore({name:'today-group-button-v1', consistency:'strong'});
const hash = (token, label) => createHmac('sha256', token).update('today-button-v1:' + label).digest('hex');
const secret = token => hash(token, 'webhook');
const startKey = token => 'start-' + hash(token, 'started');
const validToken = token => /^[1-9]\d*:[a-zA-Z0-9_-]{20,}$/.test(token);
const positive = id => Number.isSafeInteger(id) && id > 0;
const inGroup = chat => ['group','supergroup'].includes(chat?.type) && Number.isSafeInteger(chat.id) && chat.id < 0;
const ok = () => new Response(null,{status:204});
const fail = status => new Response(null,{status});
const currentTime = () => Math.floor(Date.now()/1000);
const fresh = (at,now) => Number.isSafeInteger(at) && at >= now - 600 && at <= now + 30;
const read = (store,key) => store.getWithMetadata(key,{type:'json'});

// Nothing from a Telegram API error (especially its URL) is logged or returned.
async function call(send,token,method,body={}) {
  const response = await send('https://api.telegram.org/bot'+token+'/'+method,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    redirect:'error',signal:AbortSignal.timeout(6000)
  });
  const data = await response.json();
  if (response.ok && data?.ok === true) return data.result;
  if (response.status === 429 && data?.error_code === 429) return {throttled:true};
  if (method === 'pinChatMessage') {
    if (response.status === 400 && data?.error_code === 400 &&
        /^Bad Request: message (?:to pin )?not found$/i.test(data.description)) return {missing:true};
    if (response.status === 400 || response.status === 403) return {manual:true};
  }
  throw Error('Telegram request failed');
}

// Called by the signed Netlify deployment event only. Never replace another integration.
export async function installButton(deploy, {env=process.env,send=fetch,store,now=currentTime()}={}) {
  if (deploy?.context !== 'production' || deploy.branch !== 'main' ||
      (deploy.ssl_url !== site && deploy.name !== 'today-delivery') ||
      (deploy.published_at === null && deploy.state !== 'ready')) return 'skipped';
  const token = env.BOT_TOKEN;
  if (!validToken(token)) return 'missing-token';
  try {
    const hook = await call(send,token,'getWebhookInfo');
    if (typeof hook?.url !== 'string') return 'unavailable';
    if (hook.url && hook.url !== buttonURL) return 'existing-webhook-unchanged';
    if (env.TODAY_GROUP_BUTTON === 'off') {
      if (hook.url === buttonURL && await call(send,token,'deleteWebhook',{drop_pending_updates:false}) !== true)
        return 'unavailable';
      return 'off';
    }
    const me = await call(send,token,'getMe');
    if (!me?.is_bot || String(me.id) !== token.split(':')[0] ||
        me.username?.toLowerCase() !== username.toLowerCase()) return 'check-bot';
    if (!me.has_main_web_app) return 'enable-main-mini-app';
    store ??= getState();
    const key = startKey(token);
    const prior = await read(store,key);
    if (!hook.url || !positive(prior?.data?.since)) {
      await store.setJSON(key,{since:now});
    }
    const applied = await call(send,token,'setWebhook',{
      url:buttonURL,secret_token:secret(token),allowed_updates:['my_chat_member','message'],
      max_connections:4,drop_pending_updates:false
    });
    return applied === true ? 'ready' : 'unavailable';
  } catch { return 'unavailable'; }
}

// While Telegram is delivering webhooks it won't serve getUpdates. Keep only
// minimal command records, separated by sender and verb. Ignore expired ones.
const commandKey = (token,uid,verb) => 'cmd-' + hash(token,verb+':'+uid);
async function remember(store,token,msg,verb,now) {
  const key = commandKey(token,msg.from.id,verb);
  const slot = String(msg.chat.id) + ':' + (msg.is_topic_message ? msg.message_thread_id : '');
  const item = {chatId:String(msg.chat.id),
    title:String(msg.chat.title || '').replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim().slice(0,160)};
  if (msg.is_topic_message) item.threadId = msg.message_thread_id;
  for (let i=0;i<4;i++) {
    const old = await read(store,key);
    const rows = (old?.data?.rows || []).filter(row => fresh(row.at,now));
    if (rows.some(row => row.slot === slot && row.messageId >= msg.message_id)) return;
    const updated = rows.filter(row => row.slot !== slot);
    updated.push({slot,item,messageId:msg.message_id,at:msg.date});
    // The two most recent distinct destinations are enough to detect ambiguity.
    const opts = old ? {onlyIfMatch:old.etag} : {onlyIfNew:true};
    const saved = await store.setJSON(key,{rows:updated.sort((a,b)=>b.at-a.at).slice(0,2)},opts);
    if (saved.modified) return;
  }
  throw Error('Command write pending');
}

export async function lookupCommand(token,uid,verb,now,store=getState()) {
  const result = await read(store,commandKey(token,uid,verb));
  const rows = (result?.data?.rows || []).filter(row => fresh(row.at,now));
  if (!rows.length) return {code:'not_found'};
  if (rows.length !== 1) return {code:'ambiguous'};
  const {item,messageId} = rows[0];
  return {item,messageId};
}

function belongs(member) {
  return ['member','administrator','creator'].includes(member?.status) ||
    (member?.status === 'restricted' && member.is_member === true);
}

function joined(change,botId) {
  const before=change?.old_chat_member, after=change?.new_chat_member;
  return inGroup(change?.chat) && before?.user?.id === botId && after?.user?.id === botId &&
    (['left','kicked'].includes(before.status) || (before.status === 'restricted' && before.is_member === false)) &&
    belongs(after) && !(after.status === 'restricted' && after.can_send_messages === false);
}

const mayPin = member => member?.status === 'creator' ||
  (member?.status === 'administrator' && member.can_pin_messages === true);

function gainedPinRight(change,botId) {
  const before=change?.old_chat_member, after=change?.new_chat_member;
  return inGroup(change?.chat) && before?.user?.id === botId && after?.user?.id === botId &&
    belongs(before) && !mayPin(before) && mayPin(after);
}

async function authorizedSender(send,token,chat,uid) {
  try {
    const member = await call(send,token,'getChatMember',{chat_id:chat.id,user_id:uid});
    return member?.user?.id === uid && mayPin(member);
  } catch { return false; }
}

async function postButton({store,token,send,chat,thread,env,updateId,now,at,requester,autoPin}) {
  // Reserve before posting, including when Telegram delivers the same update concurrently.
  const key = 'greet-' + hash(token,String(updateId));
  const old = await read(store,key);
  if (old && old.data?.state !== 'retry') return ok();
  const lock = await store.setJSON(key,{state:'reserved'},old ? {onlyIfMatch:old.etag} : {onlyIfNew:true});
  if (!lock.modified) return ok();
  const retry = async () => {
    if (lock.etag) await store.setJSON(key,{state:'retry'},{onlyIfMatch:lock.etag});
    return fail(503);
  };
  const pin = async messageId => {
    try {
      const result = await call(send,token,'pinChatMessage',{
        chat_id:chat.id,message_id:messageId,disable_notification:true
      });
      if (result === true || result?.missing || result?.throttled) return result;
      // A denied pin leaves the original message usable for manual pinning.
      console.warn('Today: manual pin required');
      return {manual:true};
    } catch { return {throttled:true}; }
  };
  // Only a membership event or a verified moderator may pin a message.
  const shouldPin = autoPin || (requester && await authorizedSender(send,token,chat,requester));
  const panelKey = 'panel-' + hash(token,chat.id + ':' + (thread || 0));
  let panel, claim;
  try {
    panel = await read(store,panelKey);
    const savedId = panel?.data?.messageId;
    if (positive(savedId) && shouldPin) {
      const result = await pin(savedId);
      if (result?.throttled) return retry();
      if (!result?.missing) return ok();
      // Only replace a panel when Telegram explicitly reports it missing.
    } else if (positive(savedId) && !requester && panel.data.at >= at) {
      return ok(); // promotion or command arrived before the join event
    }
    // An ordinary command may request a fresh button, but it cannot replace
    // an existing moderator's panel or trigger a pin.
    if (!positive(savedId) || shouldPin || !requester) {
      if (panel?.data?.pendingUntil > now) return retry();
      claim = await store.setJSON(panelKey,{pendingUntil:now+45},
        panel ? {onlyIfMatch:panel.etag} : {onlyIfNew:true});
      if (!claim.modified || !claim.etag) return retry();
    }
  } catch { return retry(); }
  const text = '🦊 Заявки Today\nВыберите отдел и добавьте товары в заявку.' +
    (String(chat.id) === env.CHAT_ID ? '' : '\n\nКнопка открывает приложение. Получатель заявок задаётся отдельно в настройках Today.');
  const body = {chat_id:chat.id,text,
    reply_markup:{inline_keyboard:[[{text:'Оформить заявку',url:openApp}]]}};
  if (thread) body.message_thread_id = thread;
  try {
    const result = await call(send,token,'sendMessage',body);
    if (result?.throttled) {
      if (claim) await store.setJSON(panelKey,{pendingUntil:0},{onlyIfMatch:claim.etag});
      return retry();
    }
    if (!positive(result?.message_id) || String(result?.chat?.id)!==String(chat.id) ||
        (thread && thread !== result.message_thread_id)) throw Error();
    if (claim) {
      const saved = await store.setJSON(panelKey,{messageId:result.message_id,at},{onlyIfMatch:claim.etag});
      if (!saved.modified) return ok();
    }
    if (shouldPin && (await pin(result.message_id))?.throttled) return retry();
  } catch {
    // On an uncertain result don't duplicate the greeting. /today can request a new one.
    console.warn('Today: group button delivery not confirmed');
  }
  return ok();
}

export async function handleButton(request,{env=process.env,send=fetch,store,now=currentTime()}={}) {
  if (request.method !== 'POST') return fail(405);
  if (new URL(request.url).origin !== site) return fail(403);
  const token = env.BOT_TOKEN;
  const provided = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (!validToken(token) || !/^[a-f0-9]{64}$/.test(provided) ||
      !timingSafeEqual(Buffer.from(provided),Buffer.from(secret(token)))) return fail(403);
  if (env.TODAY_GROUP_BUTTON === 'off') return ok();
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) return fail(415);
  let data;
  try {
    if (+request.headers.get('Content-Length') > 131072) return ok();
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 131072) return ok();
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch { return ok(); }
  if (!Number.isSafeInteger(data?.update_id) || data.update_id < 0) return ok();
  const change=data.my_chat_member, msg=data.message;
  const botId=Number(token.split(':')[0]);
  let chat,thread,at,verb;
  if (joined(change,botId) || gainedPinRight(change,botId)) {
    chat=change.chat; at=change.date;
    if (String(chat.id) === env.CHAT_ID && env.MESSAGE_THREAD_ID) {
      thread=Number(env.MESSAGE_THREAD_ID);
      if (!positive(thread)) return ok();
    }
  } else {
    if (!inGroup(msg?.chat) || !positive(msg.from?.id) || msg.from.is_bot ||
        msg.sender_chat || msg.forward_origin || msg.forward_date || msg.via_bot || msg.edit_date ||
        msg.is_automatic_forward || !positive(msg.message_id) || typeof msg.text!=='string') return ok();
    const command=msg.text.trim().toLowerCase();
    const [name,mention,...extra]=command.split('@');
    if (extra.length || (mention !== username.toLowerCase() && command !== '/today') ||
        !['/today','/todayid','/todayorders'].includes(name)) return ok();
    verb=name; chat=msg.chat; at=msg.date;
    if (msg.is_topic_message) {
      if (!positive(msg.message_thread_id)) return ok();
      thread=msg.message_thread_id;
    }
  }
  if (!fresh(at,now)) return ok();
  try {
    store ??= getState();
    const start = await read(store,startKey(token));
    if (!positive(start?.data?.since)) return fail(503);
    if (at < start.data.since) return ok();
    if (verb && verb !== '/today') {
      await remember(store,token,msg,verb,now);
      return ok();
    }
    return await postButton({store,token,send,chat,thread,env,updateId:data.update_id,now,at,
      requester:verb ? msg.from.id : undefined,autoPin:!verb && mayPin(change.new_chat_member)});
  } catch { return fail(503); }
}

export default request => handleButton(request);
