import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || Deno.env.get('SUPABASE_SERVICE_KEY') || '';
const WHOP_API_KEY = Deno.env.get('WHOP_API_KEY') || '';
const WHOP_COMPANY_ID = Deno.env.get('WHOP_COMPANY_ID') || '';
const WHOP_WEBHOOK_SECRET = Deno.env.get('WHOP_WEBHOOK_SECRET') || '';
const SITE_URL = 'https://winfulltime.com';
const EDGE_URL = `${SUPABASE_URL}/functions/v1/whop-payments`;
const PLANS: Record<string, { price: number; productId: string; interval: number }> = {
  monthly: { price: 40, productId: Deno.env.get('WHOP_PRODUCT_MONTHLY') || 'prod_nefnMoSf6OLTC', interval: 30 },
  yearly: { price: 200, productId: Deno.env.get('WHOP_PRODUCT_YEARLY') || 'prod_gfimWW2Emb3OA', interval: 365 },
};
const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', '10minutemail.com', 'throwaway.email', 'yopmail.com',
  'trashmail.com', 'temp-mail.org', 'disposablemail.com', 'mailmetrash.com', 'trash2009.com',
  'spamgourmet.com', '33mail.com', 'jetable.org', 'trashmail.net', 'mailexpire.com', 'spambox.us',
  'mytrashmail.com', 'mytemp.email', 'fakemailgenerator.com', 'getairmail.com', 'emailondeck.com',
  'maildrop.cc', 'inboxbear.com', 'tempinbox.com', 'sharklasers.com', 'guerrillamail.info', 'grr.la',
  'pokemail.net', 'spam4.me',
]);

const corsHeaders = {
  'Access-Control-Allow-Origin': 'https://winfulltime.com',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, webhook-id, webhook-timestamp, webhook-signature',
  'Vary': 'Origin',
};

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const signupRequests = new Map<string, { count: number; resetAt: number }>();

function signupRateLimited(req: Request) {
  const ip = req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
  const now = Date.now();
  const entry = signupRequests.get(ip);
  if (!entry || entry.resetAt <= now) {
    signupRequests.set(ip, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  if (entry.count >= 10) return true;
  entry.count++;
  return false;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

function redirect(url: string) {
  return new Response(null, { status: 302, headers: { ...corsHeaders, Location: url } });
}

function parseAmount(value: unknown): number | null {
  if (value && typeof value === 'object') value = (value as Record<string, unknown>).amount;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined) return null;
  let raw = String(value).trim().replace(/[^0-9.,()-]/g, '');
  const negative = /^\(.*\)$/.test(raw) || raw.startsWith('-');
  raw = raw.replace(/[()\-]/g, '');
  const comma = raw.lastIndexOf(','), dot = raw.lastIndexOf('.');
  if (comma > -1 && dot > -1) raw = comma > dot ? raw.replace(/\./g, '').replace(',', '.') : raw.replace(/,/g, '');
  else if (comma > -1) raw = /,\d{1,2}$/.test(raw) ? raw.replace(',', '.') : raw.replace(/,/g, '');
  const amount = Number(raw);
  return Number.isFinite(amount) ? (negative ? -amount : amount) : null;
}

function planFromProduct(data: Record<string, any>, meta: Record<string, any>) {
  const productId = String(data.product_id || data.product?.id || '');
  if (productId) {
    for (const [name, plan] of Object.entries(PLANS)) if (plan.productId === productId) return name;
    return null;
  }
  return Object.hasOwn(PLANS, meta.plan_type) ? meta.plan_type : null;
}

function isDisposableEmail(email: string) {
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const domainParts = parts[1].toLowerCase().trim().split('.');
  while (domainParts.length > 2) domainParts.shift();
  return DISPOSABLE_DOMAINS.has(domainParts.join('.'));
}

function validPayment(data: Record<string, any>, planType: string) {
  const plan = PLANS[planType];
  if (!plan) return false;
  const status = String(data.status || '').toLowerCase();
  const substatus = String(data.substatus || '').toLowerCase();
  if (status ? status !== 'paid' : substatus !== 'succeeded') return false;
  if (['failed', 'blocked', 'canceled', 'refunded', 'partially_refunded', 'void', 'requires_capture', 'incomplete'].includes(substatus)) return false;
  const money = [parseAmount(data.total), parseAmount(data.settlement_amount)].filter((n): n is number => n !== null);
  const amount = money.length ? Math.max(...money) : null;
  const currency = String(data.currency || data.total?.currency || data.settlement_amount?.currency || '').toUpperCase();
  return amount !== null && amount >= plan.price - 0.005 && (!currency || currency === 'USD');
}

function expiry(planType: string, source?: Record<string, any>) {
  const value = source?.renewal_period_end || source?.expires_at || source?.end_at;
  if (value) {
    const parsed = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > Date.now()) return parsed;
  }
  const date = new Date();
  date.setDate(date.getDate() + (PLANS[planType]?.interval || 30));
  return date;
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function verifyWhop(raw: string, req: Request) {
  const id = req.headers.get('webhook-id') || '';
  const timestamp = req.headers.get('webhook-timestamp') || '';
  const signatures = req.headers.get('webhook-signature') || '';
  const seconds = Number(timestamp);
  if (!WHOP_WEBHOOK_SECRET || !id || !timestamp || !signatures || !Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(WHOP_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = bytesToBase64(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${raw}`))));
  const expected = new TextEncoder().encode(signature);
  return signatures.split(/\s+/).some((part) => {
    if (!part.startsWith('v1,')) return false;
    const received = new TextEncoder().encode(part.slice(3));
    if (received.length !== expected.length) return false;
    let difference = 0;
    for (let i = 0; i < expected.length; i++) difference |= expected[i] ^ received[i];
    return difference === 0;
  });
}

async function whopCheckout({ userId, email, fullName = '', planType, regToken }: {
  userId: string | null; email: string; fullName?: string; planType: string; regToken?: string;
}) {
  const plan = PLANS[planType];
  if (!plan || !WHOP_API_KEY || !WHOP_COMPANY_ID) throw new Error('Whop checkout is not configured for this plan');
  const metadata: Record<string, string> = { plan_type: planType, email };
  if (regToken) Object.assign(metadata, { reg_token: regToken, full_name: fullName });
  else if (userId) metadata.user_id = userId;
  const planBody = {
    company_id: WHOP_COMPANY_ID,
    product_id: plan.productId,
    currency: 'usd',
    plan_type: 'renewal',
    renewal_price: plan.price,
    initial_price: 0,
    billing_period: plan.interval,
    force_create_new_plan: false,
  };
  const returnUrl = regToken
    ? `${EDGE_URL}?action=welcome&token=${encodeURIComponent(regToken)}`
    : `${SITE_URL}/account.html?payment=success`;
  const response = await fetch('https://api.whop.com/api/v1/checkout_configurations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${WHOP_API_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ plan: planBody, metadata, redirect_url: returnUrl, mode: 'payment' }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result?.error?.message || 'Whop checkout creation failed');
  const config = result?.data || result;
  if (!config?.id) throw new Error('Whop did not return a checkout configuration');
  return {
    checkoutUrl: config.purchase_url || config.url || config.checkout_url || `https://whop.com/checkout/${config.id}`,
    sessionId: config.id,
    planType,
    amount: plan.price,
  };
}

async function signup(req: Request) {
  if (signupRateLimited(req)) return json({ error: 'Too many signup attempts. Please try again in a minute.' }, 429);
  const body = await req.json();
  const email = String(body.email || '').trim().toLowerCase();
  const fullName = String(body.fullName || '').trim();
  const planType = String(body.planType || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Invalid email format' }, 400);
  if (!fullName) return json({ error: 'Full name is required' }, 400);
  if (!PLANS[planType]) return json({ error: 'Invalid plan' }, 400);
  if (isDisposableEmail(email)) return json({ error: 'Temporary email addresses are not allowed' }, 400);
  const { data: existing, error: lookupError } = await db.from('profiles').select('id').eq('email', email).maybeSingle();
  if (lookupError) throw lookupError;
  if (existing) return json({ error: 'An account with this email already exists. Please sign in instead.', code: 'EMAIL_EXISTS' }, 409);
  const regToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  const { error: insertError } = await db.from('pending_registrations').insert({ reg_token: regToken, email, full_name: fullName, plan_type: planType, status: 'pending' });
  if (insertError) {
    console.error('[whop-payments] pending registration insert failed', insertError.message);
    throw insertError;
  }
  return json(await whopCheckout({ userId: null, email, fullName, planType, regToken }));
}

async function authenticatedCheckout(req: Request) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 401);
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user?.email) return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 401);
  const body = await req.json();
  const planType = String(body.planType || '');
  if (!PLANS[planType]) return json({ error: 'Invalid plan' }, 400);
  return json(await whopCheckout({ userId: data.user.id, email: data.user.email, planType }));
}

async function membershipPortal(req: Request) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 401);
  const { data: auth, error: authError } = await db.auth.getUser(token);
  if (authError || !auth.user) return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 401);
  const subscription = await db.from('subscriptions').select('payment_id,provider_subscription_id').eq('user_id', auth.user.id).eq('payment_method', 'whop').eq('payment_status', 'active').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (subscription.error) throw subscription.error;
  const membershipId = subscription.data?.provider_subscription_id || subscription.data?.payment_id;
  if (!membershipId) return json({ error: 'No active Whop subscription found' }, 404);
  return json({ url: `https://whop.com/memberships/${encodeURIComponent(membershipId)}` });
}

async function setVip(userId: string, expiresAt: Date) {
  const { error } = await db.rpc('set_vip_status', { user_uuid: userId, vip_expires: expiresAt.toISOString() });
  if (error) throw error;
}

async function syncVipStatus(userId: string) {
  const active = await db.from('subscriptions').select('expires_at').eq('user_id', userId).eq('payment_status', 'active').gt('expires_at', new Date().toISOString()).order('expires_at', { ascending: false }).limit(1);
  if (active.error) throw active.error;
  if (active.data?.[0]) return setVip(userId, new Date(active.data[0].expires_at));
  const { error } = await db.rpc('revoke_vip_status', { user_uuid: userId });
  if (error) throw error;
}

async function sendBuyerEmail(email: string) {
  const resendKey = Deno.env.get('RESEND_API_KEY');
  if (!resendKey) {
    const { error } = await db.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: `${SITE_URL}/account.html?welcome=1&credentials=ready` } });
    if (error) console.error('[whop-payments] Supabase welcome email failed', error.message);
    return;
  }
  const { data, error } = await db.auth.admin.generateLink({ type: 'magiclink', email, options: { redirectTo: `${SITE_URL}/account.html?welcome=1&credentials=ready` } });
  if (error) throw error;
  const link = data?.properties?.action_link;
  if (!link) return;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: Deno.env.get('WELCOME_EMAIL_FROM') || Deno.env.get('ADMIN_NOTIFICATION_FROM') || 'WinFulltime <payments@winfulltime.com>',
      to: [email], subject: 'Your WinFulltime Pro account is ready',
      text: `Your Pro access is active. Sign in securely here, then set your password in your account settings: ${link}`,
      html: `<p>Your WinFulltime Pro access is active. Use the secure sign-in link below, then set your password in your account settings.</p><p><a href="${link}">Open your account securely</a></p>`,
    }),
  });
  if (!response.ok) console.error('[whop-payments] welcome email failed', response.status, (await response.text()).slice(0, 200));
}

async function sendAdminSubscriberEmail(details: { email: string; planType: string; amount: number; providerId: string; expiresAt: string }) {
  const to = Deno.env.get('ADMIN_NOTIFICATION_EMAIL');
  const resendKey = Deno.env.get('RESEND_API_KEY');
  if (!to) {
    console.warn('[whop-payments] ADMIN_NOTIFICATION_EMAIL is not configured; subscriber notification skipped');
    return;
  }
  if (!resendKey) {
    console.warn('[whop-payments] RESEND_API_KEY is not configured; subscriber notification skipped');
    return;
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: Deno.env.get('ADMIN_NOTIFICATION_FROM') || 'WinFulltime Payments <payments@winfulltime.com>',
      to: [to], subject: `New WinFulltime subscriber: ${details.planType}`,
      text: `New paid subscriber\n\nEmail: ${details.email}\nPlan: ${details.planType}\nAmount: ${details.amount} USD\nPayment: ${details.providerId}\nAccess expires: ${details.expiresAt}`,
    }),
  });
  if (!response.ok) console.error('[whop-payments] subscriber notification failed', response.status, (await response.text()).slice(0, 200));
}

async function grantPayment(data: Record<string, any>, event: Record<string, any>, eventName: string) {
  const meta = data.metadata || event.metadata || {};
  const planType = planFromProduct(data, meta);
  if (!planType) return { handled: false, skipped: true, reason: 'Unknown Whop product or plan' };
  const isMembership = eventName === 'membership.activated';
  let amount = 0;
  if (isMembership) {
    const status = String(data.status || '').toLowerCase();
    const membershipAmount = [data.initial_price_paid, data.formatted_renewal_price, data.renewal_price, data.plan?.renewal_price]
      .map(parseAmount).find((value) => value !== null && value > 0);
    const currency = String(data.currency || data.plan?.currency || '').toUpperCase();
    if (status !== 'active' || membershipAmount === undefined || membershipAmount < PLANS[planType].price || (currency && currency !== 'USD')) {
      return { handled: false, skipped: true, reason: 'Membership was not active at the configured plan price' };
    }
    amount = membershipAmount;
  } else {
    if (!validPayment(data, planType)) return { handled: false, skipped: true, reason: 'Payment was not valid for a configured Pro plan' };
    amount = Math.max(parseAmount(data.total) || 0, parseAmount(data.settlement_amount) || 0);
  }
  const paymentId = String(data.id || '');
  const membershipId = String(isMembership ? data.id || '' : (data.membership_id || data.membership?.id || ''));
  const linkedPaymentId = String(isMembership ? data.payment_id || data.payment?.id || '' : paymentId);
  if (!paymentId && !membershipId) return { handled: false, skipped: true, reason: 'Missing payment or membership id' };
  let userId = String(meta.user_id || data.user?.id || data.member?.id || data.user_id || '');
  let regToken = String(meta.reg_token || '');
  let email = String(meta.email || data.email || data.member?.email || '').trim().toLowerCase();
  let registration = false;
  let reg: Record<string, any> | null = null;
  if (!userId && !regToken && email) {
    let pending = db.from('pending_registrations').select('*').eq('email', email).eq('status', 'pending').order('created_at', { ascending: false }).limit(1);
    if (planType) pending = pending.eq('plan_type', planType);
    const recovery = await pending.maybeSingle();
    if (recovery.error) throw recovery.error;
    regToken = recovery.data?.reg_token || '';
  }
  if (!userId && regToken) {
    const lookup = await db.from('pending_registrations').select('*').eq('reg_token', regToken).maybeSingle();
    if (lookup.error || !lookup.data) throw new Error('Pending registration not found for paid checkout');
    reg = lookup.data;
    var welcomeNeeded = reg.status !== 'completed';
    email = String(reg.email || email).toLowerCase();
    const profile = await db.from('profiles').select('id').eq('email', email).maybeSingle();
    if (profile.error) throw profile.error;
    if (profile.data) userId = profile.data.id;
    else {
      const created = await db.auth.admin.createUser({ email, password: crypto.randomUUID() + 'A9!', email_confirm: true, user_metadata: { full_name: reg.full_name || '' } });
      if (created.error) throw created.error;
      userId = created.data.user.id;
    }
    registration = true;
  }
  if (!userId) return { handled: false, skipped: true, reason: 'Missing user id or registration token' };
  const plan = PLANS[planType];
  const notificationPaymentId = linkedPaymentId || membershipId;
  let notifyAdmin = false;
  if (notificationPaymentId) {
    const priorPayment = await db.from('payments').select('provider_payment_id').eq('payment_method', 'whop').eq('provider_payment_id', notificationPaymentId).maybeSingle();
    if (priorPayment.error) throw priorPayment.error;
    notifyAdmin = !priorPayment.data;
  }
  let periodEnd = expiry(planType, data.membership || data);
  const current = await db.from('subscriptions').select('expires_at').eq('user_id', userId).eq('payment_status', 'active').gt('expires_at', new Date().toISOString()).order('expires_at', { ascending: false }).limit(1);
  if (current.error) throw current.error;
  if (current.data?.[0] && new Date(current.data[0].expires_at) > periodEnd) periodEnd = new Date(current.data[0].expires_at);
  if (!isMembership || linkedPaymentId) {
    const { error: paymentError } = await db.from('payments').upsert({
      user_id: userId, payment_method: 'whop', provider_payment_id: linkedPaymentId || membershipId,
      amount: amount || plan.price, currency: 'USD', status: 'completed',
      payment_details: { provider: 'whop', providerId: linkedPaymentId || membershipId, planType, email, membershipId: membershipId || null },
    }, { onConflict: 'provider_payment_id' });
    if (paymentError) throw paymentError;
  }
  const subscriptionRow = {
    user_id: userId, plan_type: planType, payment_id: linkedPaymentId || (isMembership ? null : paymentId || membershipId),
    payment_method: 'whop', provider_subscription_id: membershipId || null,
    payment_status: 'active', amount: amount || PLANS[planType].price, currency: 'USD', expires_at: periodEnd.toISOString(),
  };
  const { error: subscriptionError } = await (membershipId
    ? db.from('subscriptions').upsert(subscriptionRow, { onConflict: 'payment_method,provider_subscription_id' })
    : db.from('subscriptions').upsert(subscriptionRow, { onConflict: 'payment_id' }));
  if (subscriptionError) throw subscriptionError;
  const active = await db.from('subscriptions').select('expires_at').eq('user_id', userId).eq('payment_status', 'active').gt('expires_at', new Date().toISOString()).order('expires_at', { ascending: false }).limit(1);
  if (active.error) throw active.error;
  await setVip(userId, active.data?.length ? new Date(active.data[0].expires_at) : periodEnd);
  if (notifyAdmin && email) {
    const adminEmailTask = sendAdminSubscriberEmail({ email, planType, amount: amount || plan.price, providerId: notificationPaymentId, expiresAt: periodEnd.toISOString() })
      .catch((error) => console.error('[whop-payments] subscriber notification error', error.message));
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(adminEmailTask);
    else await adminEmailTask;
  }
  if (reg) {
    const { error } = await db.from('pending_registrations').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('reg_token', reg.reg_token);
    if (error) console.error('[whop-payments] registration status update failed', error.message);
  }
  if (registration && reg && welcomeNeeded && email) {
    const emailTask = sendBuyerEmail(email).catch((error) => console.error('[whop-payments] email error', error.message));
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(emailTask);
    else await emailTask;
  }
  return { handled: true, eventName, userId, planType, registration };
}

async function handleWebhook(req: Request) {
  const raw = await req.text();
  if (!(await verifyWhop(raw, req))) return json({ error: 'Invalid signature' }, 400);
  const event = JSON.parse(raw);
  const eventId = req.headers.get('webhook-id') || String(event.id || 'unknown');
  const eventName = String(event.type || 'unknown');
  if (!['payment.succeeded', 'membership.activated', 'membership.deactivated', 'refund.created'].includes(eventName)) return json({ received: true, handled: false });
  const claim = await db.from('payment_events').insert({ provider: 'whop', event_id: eventId });
  if (claim.error) {
    if (claim.error.code === '23505') return json({ received: true, duplicate: true });
    throw claim.error;
  }
  try {
    if (eventName === 'membership.deactivated') {
      const membershipId = String(event.data?.id || '');
      let update = await db.from('subscriptions').update({ payment_status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('payment_method', 'whop').eq('provider_subscription_id', membershipId).select('user_id');
      if (update.error) throw update.error;
      if (!update.data?.length) {
        update = await db.from('subscriptions').update({ payment_status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('payment_method', 'whop').eq('payment_id', membershipId).select('user_id');
        if (update.error) throw update.error;
      }
      if (update.data?.[0]?.user_id) await syncVipStatus(update.data[0].user_id);
      return json({ received: true, handled: true, eventName });
    }
    if (eventName === 'refund.created') {
      const paymentId = String(event.data?.payment_id || event.data?.payment?.id || '');
      const payment = await db.from('payments').select('user_id,payment_details').eq('payment_method', 'whop').eq('provider_payment_id', paymentId).maybeSingle();
      if (payment.error) throw payment.error;
      if (!payment.data) throw new Error('Refunded payment not found');
      const changed = await db.from('payments').update({ status: 'refunded' }).eq('payment_method', 'whop').eq('provider_payment_id', paymentId);
      if (changed.error) throw changed.error;
      const membershipId = String(payment.data.payment_details?.membershipId || event.data?.membership_id || event.data?.payment?.membership_id || '');
      let subs = db.from('subscriptions').update({ payment_status: 'cancelled', cancelled_at: new Date().toISOString() }).eq('payment_method', 'whop');
      subs = membershipId ? subs.eq('provider_subscription_id', membershipId) : subs.eq('user_id', payment.data.user_id).eq('payment_status', 'active');
      const cancelled = await subs.select('user_id');
      if (cancelled.error) throw cancelled.error;
      await syncVipStatus(payment.data.user_id);
      if (membershipId && WHOP_API_KEY) {
        const cancellation = fetch(`https://api.whop.com/api/v1/memberships/${encodeURIComponent(membershipId)}/cancel`, {
          method: 'POST', headers: { Authorization: `Bearer ${WHOP_API_KEY}`, Accept: 'application/json' },
        }).then(async (response) => {
          if (!response.ok) console.error('[whop-payments] Whop cancellation failed', response.status);
        }).catch((error) => console.error('[whop-payments] Whop cancellation request failed', error.message));
        const runtime = (globalThis as any).EdgeRuntime;
        if (runtime?.waitUntil) runtime.waitUntil(cancellation);
        else await cancellation;
      }
      return json({ received: true, handled: true, eventName });
    }
    const result = await grantPayment(event.data || {}, event, eventName);
    if (!result.handled && !result.skipped) throw new Error(result.reason || 'Payment could not be applied');
    if (!result.handled && result.skipped) {
      await db.from('payment_events').delete().eq('provider', 'whop').eq('event_id', eventId);
      return json({ received: true, handled: false, reason: result.reason }, 422);
    }
    return json({ received: true, ...result });
  } catch (error) {
    await db.from('payment_events').delete().eq('provider', 'whop').eq('event_id', eventId);
    console.error('[whop-payments] webhook processing failed', (error as Error).message);
    return json({ error: 'Webhook processing failed' }, 500);
  }
}

async function welcomeRedirect(token: string) {
  const fallback = `${SITE_URL}/account.html?welcome=1&payment=pending`;
  if (!token) return redirect(fallback);
  for (let i = 0; i < 30; i++) {
    if (i) await new Promise((resolve) => setTimeout(resolve, 1000));
    const { data, error } = await db.from('pending_registrations').select('email,status').eq('reg_token', token).maybeSingle();
    if (error || !data) return redirect(fallback);
    if (data.status !== 'completed') continue;
    const link = await db.auth.admin.generateLink({ type: 'magiclink', email: data.email, options: { redirectTo: `${SITE_URL}/account.html?welcome=1&credentials=ready` } });
    if (link.error || !link.data?.properties?.action_link) return redirect(fallback);
    return redirect(link.data.properties.action_link);
  }
  return redirect(fallback);
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...corsHeaders, ...(origin === 'https://www.winfulltime.com' ? { 'Access-Control-Allow-Origin': origin } : {}) } });
  if (origin && !['https://winfulltime.com', 'https://www.winfulltime.com'].includes(origin)) return json({ error: 'Origin not allowed' }, 403);
  const withOrigin = (response: Response) => {
    if (origin === 'https://www.winfulltime.com') {
      const headers = new Headers(response.headers);
      headers.set('Access-Control-Allow-Origin', origin);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    return response;
  };
  const url = new URL(req.url);
  const action = url.searchParams.get('action') || '';
  if (!SUPABASE_URL || !SERVICE_KEY) return json({ error: 'Payment function is not configured' }, 503);
  try {
    if (action === 'signup' && req.method === 'POST') return withOrigin(await signup(req));
    if (action === 'checkout' && req.method === 'POST') return withOrigin(await authenticatedCheckout(req));
    if (action === 'portal' && req.method === 'GET') return withOrigin(await membershipPortal(req));
    if (action === 'webhook' && req.method === 'POST') return withOrigin(await handleWebhook(req));
    if (action === 'welcome' && req.method === 'GET') return withOrigin(await welcomeRedirect(url.searchParams.get('token') || ''));
    return withOrigin(json({ error: 'Not found' }, 404));
  } catch (error) {
    console.error('[whop-payments] request failed', (error as Error).message);
    return withOrigin(json({ error: 'Payment request failed. Please try again.' }, 500));
  }
});
