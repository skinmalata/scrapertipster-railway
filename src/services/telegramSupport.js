'use strict';

const chatbot = require('./chatbot');
const { sendTelegramMessage } = require('./telegramBot');
const { sendSiteEnquiry } = require('./siteEnquiryEmail');
const { PLAN_PRICES } = require('./paymentValidation');

let supabase = null;
try {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (url && key) {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(url, key);
  }
} catch (e) {
  console.warn('[telegram-support] Supabase init failed:', e.message);
}

const mem = { messages: {}, lastEscalation: {} };
const MAX_HISTORY = 12;
const MAX_MEM_MESSAGES = 40;
const ESCALATION_COOLDOWN_MS = 30 * 60 * 1000;

function nowIso() { return new Date().toISOString(); }

function getText(update) {
  const msg = update && (update.message || update.edited_message);
  if (!msg || !msg.chat || msg.chat.type !== 'private') return null;
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text) return null;
  return {
    chatId: String(msg.chat.id),
    messageId: msg.message_id,
    text,
    from: msg.from || {},
    chat: msg.chat || {}
  };
}

function userLabel(from, chat) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  const username = from.username ? '@' + from.username : '';
  return [name, username].filter(Boolean).join(' ') || ('Telegram user ' + (chat.id || ''));
}

async function loadHistory(chatId) {
  if (supabase) {
    try {
      const res = await supabase.from('telegram_support_messages')
        .select('role,content,created_at')
        .eq('chat_id', String(chatId))
        .order('created_at', { ascending: false })
        .limit(MAX_HISTORY);
      if (!res.error && Array.isArray(res.data)) {
        return res.data.reverse().map(function (r) { return { role: r.role, content: r.content }; });
      }
      if (res.error) console.warn('[telegram-support] History load failed:', res.error.message);
    } catch (e) {
      console.warn('[telegram-support] History load failed:', e.message);
    }
  }
  const arr = mem.messages[String(chatId)] || [];
  return arr.slice(-MAX_HISTORY).map(function (r) { return { role: r.role, content: r.content }; });
}

async function saveMessage(chatId, role, content, meta) {
  const row = { role, content: String(content || '').slice(0, 4000) };
  const key = String(chatId);
  if (!mem.messages[key]) mem.messages[key] = [];
  mem.messages[key].push({ role: row.role, content: row.content, created_at: nowIso() });
  if (mem.messages[key].length > MAX_MEM_MESSAGES) mem.messages[key] = mem.messages[key].slice(-MAX_MEM_MESSAGES);
  if (!supabase) return;
  try {
    const payload = {
      chat_id: key,
      role,
      content: row.content,
      username: (meta && meta.username) || null,
      full_name: (meta && meta.fullName) || null,
      telegram_message_id: (meta && meta.messageId) || null,
      created_at: nowIso()
    };
    const res = await supabase.from('telegram_support_messages').insert(payload);
    if (res.error) console.warn('[telegram-support] Save failed:', res.error.message);
  } catch (e) {
    console.warn('[telegram-support] Save failed:', e.message);
  }
}

function buildDynamicContext() {
  const monthly = PLAN_PRICES && PLAN_PRICES.monthly ? PLAN_PRICES.monthly : 40;
  const yearly = PLAN_PRICES && PLAN_PRICES.yearly ? PLAN_PRICES.yearly : 200;
  return [
    'Current plans/pricing (source of truth): Free $0 forever; Pro Monthly $' + monthly + '/month; Pro Yearly $' + yearly + '/year.',
    'Payment methods: Whop, PayPal, and crypto via NOWPayments (see /pricing.html). Whop subscriptions auto-renew unless cancelled; PayPal/crypto are one-time for the chosen period and must be renewed manually. Upgrade/downgrade from account/pricing; changes apply next billing cycle where applicable.',
    'Account access: pay at /pricing.html or /signup.html, then sign in at /login.html. After payment confirmation Pro access activates automatically. If a paid user cannot access Pro, ask them to confirm the payment email and sign in with that same email, then contact support with payment details.',
    'Core free markets: 1X2, Over 1.5, Over 2.5, Under 2.5, BTTS. Other markets have a free preview; full list is Pro. Ticket builder, booking code converter, code analyzer are free tools.',
    'Support/contact: officialwinfulltime@gmail.com, contact page https://winfulltime.com/contact.html, Telegram support @officialwinfulltime.',
    'Never guess account-specific payment status, passwords, or private user data. For account/payment issues you cannot verify, direct the user to officialwinfulltime@gmail.com with their account email and payment reference.'
  ].join('\n');
}

function looksLikeAccountIssue(text) {
  const t = String(text || '').toLowerCase();
  return /(paid|payment|charged|debit|deduct|subscri|renew|cancel|refund|receipt|invoice|whop|paypal|crypto|nowpayments|can't log ?in|cannot log ?in|login|sign in|password|reset|verify|verification|activated|access|pro not|my account|wrong plan|upgrade|downgrade)/.test(t);
}

function shouldEscalate(result, userText) {
  if (!result) return true;
  if (result.source === 'fallback') return true;
  const r = String(result.response || '').toLowerCase();
  if (/not sure|can't help with that|cannot help with that|contact support|email us/.test(r) && looksLikeAccountIssue(userText)) return true;
  if (result.source === 'gemini' && /i don't have|i do not have|i can't verify|i cannot verify|i'm not able to verify/.test(r)) return true;
  return false;
}

async function maybeEscalate(meta, userText, botResponse, reason) {
  const key = String(meta.chatId);
  const last = mem.lastEscalation[key] || 0;
  if (Date.now() - last < ESCALATION_COOLDOWN_MS) return { sent: false, reason: 'cooldown' };
  mem.lastEscalation[key] = Date.now();
  const fields = [
    { label: 'Source', value: 'Telegram bot auto-reply (needs human follow-up)' },
    { label: 'Reason', value: reason || 'Bot could not confidently answer' },
    { label: 'Telegram user', value: userLabel(meta.from, meta.chat) },
    { label: 'Telegram username', value: meta.from.username ? '@' + meta.from.username : 'Not available' },
    { label: 'Telegram chat id', value: key },
    { label: 'User message', value: userText },
    { label: 'Bot reply', value: botResponse || '' }
  ];
  try {
    const out = await sendSiteEnquiry({
      subject: 'Telegram support escalation: ' + userLabel(meta.from, meta.chat),
      title: 'Telegram support escalation',
      fields
    });
    if (!out || out.sent === false) {
      console.warn('[telegram-support] Escalation email failed:', out && out.error);
      return { sent: false, reason: (out && out.error) || 'email failed' };
    }
    console.log('[telegram-support] Escalation email sent for chat', key);
    return { sent: true };
  } catch (e) {
    console.warn('[telegram-support] Escalation email failed:', e.message);
    return { sent: false, reason: e.message };
  }
}

function startReply(text) {
  const t = String(text || '').trim();
  if (/^\/start\b/i.test(t)) {
    return 'Hi! I\'m the WinFulltime assistant. I can help with football predictions, plans/pricing, account access, booking code tools, and general website questions. How can I help you today?';
  }
  if (/^\/help\b/i.test(t)) {
    return 'You can ask me about:\n- Today\'s predictions and markets (1X2, Over/Under, BTTS, etc.)\n- Free vs Pro plans, pricing, and payments\n- How to sign up, log in, or access Pro\n- Ticket builder, code converter, and code analyzer\n- In-play tips and best picks\n\nFor account/payment issues I can\'t verify here, email officialwinfulltime@gmail.com.';
  }
  return null;
}

async function handleTelegramUpdate(update) {
  const meta = getText(update);
  if (!meta) return { ignored: true };

  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return { ignored: true, reason: 'missing token' };

  const quick = startReply(meta.text);
  const history = await loadHistory(meta.chatId);
  await saveMessage(meta.chatId, 'user', meta.text, {
    username: meta.from.username || '',
    fullName: [meta.from.first_name, meta.from.last_name].filter(Boolean).join(' ').trim(),
    messageId: meta.messageId
  });

  let result;
  if (quick) {
    result = { response: quick, source: 'command', confident: true };
  } else {
    result = await chatbot.getChatResponse(meta.text, { history, dynamicContext: buildDynamicContext() });
  }

  let responseText = String((result && result.response) || '').trim();
  if (!responseText) {
    responseText = 'Sorry, I could not generate a reply right now. Please try again or contact officialwinfulltime@gmail.com.';
  }

  let escalated = false;
  if (!quick && shouldEscalate(result, meta.text)) {
    const esc = await maybeEscalate(meta, meta.text, responseText, result && result.reason ? result.reason : 'low-confidence/fallback answer');
    escalated = !!(esc && esc.sent);
    if (result && result.source === 'fallback') {
      responseText = responseText + '\n\nIf you need account-specific help, reply with your account email/payment reference and I\'ve also alerted support at officialwinfulltime@gmail.com.';
    } else if (looksLikeAccountIssue(meta.text)) {
      responseText = responseText + '\n\nIf this is about a specific payment/account, email officialwinfulltime@gmail.com with your account email and payment reference so support can verify it quickly.' + (escalated ? ' I\'ve alerted support for you.' : '');
    }
  }

  await saveMessage(meta.chatId, 'assistant', responseText, { username: 'winfulltime_bot', fullName: 'WinFulltime Assistant' });
  await sendTelegramMessage(token, meta.chatId, responseText);
  return { ok: true, source: result && result.source, escalated };
}

module.exports = { handleTelegramUpdate, shouldEscalate, buildDynamicContext };
