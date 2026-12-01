var crypto = require('crypto');
var welcomeEmail = require('./welcomeEmail');
var paymentValidation = require('./paymentValidation');
var adminNotification = require('./adminNotification');

var DEFAULT_API_BASE = 'https://api.nowpayments.io/v1';
var DEFAULT_IPN_URL = 'https://winfulltime-api.onrender.com/api/webhook/nowpayments';
var DEFAULT_CANCEL_URL = 'https://winfulltime.com/pricing.html';

function apiBase() {
  return (process.env.NOWPAYMENTS_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '');
}

var PLANS = {
  monthly: { name: 'Pro Monthly', price: String(paymentValidation.PLAN_PRICES.monthly), interval: 'monthly' },
  yearly: { name: 'Pro Yearly', price: String(paymentValidation.PLAN_PRICES.yearly), interval: 'yearly' }
};

var supabase = null;
(function initPaymentDb() {
  var url = process.env.SUPABASE_URL;
  var key = process.env.SUPABASE_SERVICE_KEY;
  if (url && key) {
    try {
      var { createClient } = require('@supabase/supabase-js');
      supabase = createClient(url, key);
    } catch (e) {
      console.warn('[nowpayments] Supabase init failed:', e.message);
    }
  }
})();

function isConfigured() {
  return !!process.env.NOWPAYMENTS_API_KEY;
}

function hasWebhookSecret() {
  return !!process.env.NOWPAYMENTS_IPN_SECRET;
}

function isEnabled() {
  return isConfigured() && hasWebhookSecret() && process.env.NOWPAYMENTS_ENABLED === 'true';
}

function publicConfig() {
  return { enabled: isEnabled(), provider: 'nowpayments', plans: Object.keys(PLANS) };
}

function errorMessage(data, fallback) {
  if (!data) return fallback;
  if (typeof data === 'string') return data;
  if (data.message) return String(data.message);
  if (data.error && typeof data.error === 'string') return data.error;
  if (data.error) return JSON.stringify(data.error);
  return fallback;
}

function deepSort(value) {
  if (Array.isArray(value)) return value.map(deepSort);
  if (value && typeof value === 'object') {
    var out = {};
    Object.keys(value).sort().forEach(function (key) {
      out[key] = deepSort(value[key]);
    });
    return out;
  }
  return value;
}

function signPayload(rawBody, secret) {
  var parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
  var canonical = JSON.stringify(deepSort(parsed));
  return crypto.createHmac('sha512', String(secret)).update(canonical, 'utf8').digest('hex');
}

function verifyWebhook(_a) {
  try {
    var rawBody = _a.rawBody;
    var headers = _a.headers || {};
    if (!hasWebhookSecret()) return Promise.resolve(false);
    if (typeof rawBody !== 'string' || !rawBody) return Promise.resolve(false);

    var signature = String(headers['x-nowpayments-sig'] || '').trim().toLowerCase();
    if (!/^[a-f0-9]{128}$/.test(signature)) return Promise.resolve(false);

    var expected = Buffer.from(signPayload(rawBody, process.env.NOWPAYMENTS_IPN_SECRET), 'hex');
    var received = Buffer.from(signature, 'hex');
    if (expected.length !== received.length) return Promise.resolve(false);
    return Promise.resolve(crypto.timingSafeEqual(expected, received));
  } catch (e) {
    return Promise.resolve(false);
  }
}

function parseOrderId(raw) {
  var parts = String(raw || '').split(/[:|]/);
  if (parts.length < 3) return null;
  var kind = parts[0];
  var owner = parts[1];
  var planType = parts[2];
  if (!owner || !PLANS[planType]) return null;
  if (kind === 'r') return { regToken: owner, planType: planType, timestamp: parts[3] || null };
  if (kind === 'u') return { userId: owner, planType: planType, timestamp: parts[3] || null };
  return null;
}

function validateIpnPayment(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, skipped: true, reason: 'Missing IPN body' };
  }

  var status = String(body.payment_status || '').toLowerCase();
  if (status !== 'finished') {
    return { valid: false, skipped: true, reason: 'Payment status "' + (status || 'missing') + '" is not finished' };
  }

  var paymentId = body.payment_id === 0 ? '0' : String(body.payment_id || '').trim();
  if (!paymentId) return { valid: false, skipped: true, reason: 'Missing payment id' };
  if (!body.price_currency) return { valid: false, skipped: true, reason: 'Missing price currency' };

  var meta = parseOrderId(body.order_id);
  if (!meta) return { valid: false, skipped: true, reason: 'Invalid order id' };

  var check = paymentValidation.validatePayment({
    planType: meta.planType,
    amount: body.price_amount,
    currency: body.price_currency
  });
  if (!check.valid) return { valid: false, skipped: true, reason: check.reason };

  return {
    valid: true,
    paymentId: paymentId,
    meta: meta,
    planType: meta.planType,
    amount: check.amount,
    status: status
  };
}

function createCheckout(_a) {
  var userId = _a.userId;
  var planType = _a.planType;
  var returnUrl = _a.returnUrl;
  var regToken = _a.regToken;

  if (!PLANS[planType]) return Promise.reject(new Error('Invalid plan type'));
  var owner = regToken ? 'r:' + regToken : userId ? 'u:' + userId : null;
  if (!owner) return Promise.reject(new Error('Missing user'));
  if (!isConfigured()) return Promise.reject(new Error('NOWPayments API key not configured'));

  var plan = PLANS[planType];
  var orderId = owner + ':' + planType + ':' + Date.now();
  var invoice = {
    price_amount: Number(plan.price),
    price_currency: 'usd',
    order_id: orderId,
    order_description: 'WinFulltime ' + plan.name,
    ipn_callback_url: process.env.NOWPAYMENTS_IPN_URL || DEFAULT_IPN_URL,
    success_url: returnUrl || 'https://winfulltime.com/account.html',
    cancel_url: process.env.NOWPAYMENTS_CANCEL_URL || DEFAULT_CANCEL_URL,
    is_fixed_rate: true,
    is_fee_paid_by_user: false
  };

  return fetch(apiBase() + '/invoice', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.NOWPAYMENTS_API_KEY,
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(invoice)
  }).then(function (res) {
    return res.text().then(function (text) {
      var data = {};
      try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }
      if (!res.ok) throw new Error(errorMessage(data, 'NOWPayments invoice failed (' + res.status + ')'));
      return data;
    });
  }).then(function (data) {
    var checkoutUrl = data.invoice_url || data.invoiceUrl;
    if (!checkoutUrl) throw new Error(errorMessage(data, 'NOWPayments invoice URL missing'));
    var invoiceId = data.id || data.invoice_id || data.payment_id || null;
    return {
      checkoutUrl: checkoutUrl,
      invoiceId: invoiceId ? String(invoiceId) : null,
      orderId: orderId,
      planType: planType,
      amount: Number(plan.price)
    };
  });
}

function computeExpiry(planType, fromDate) {
  return paymentValidation.computeExpiry(planType, fromDate);
}

function resolveVipExpiry(userId, baseExpiry) {
  if (!supabase || !userId) return Promise.resolve(baseExpiry);
  return supabase.from('subscriptions')
    .select('expires_at')
    .eq('user_id', userId)
    .eq('payment_status', 'active')
    .gt('expires_at', new Date().toISOString())
    .order('expires_at', { ascending: false })
    .limit(1)
    .then(function (res) {
      if (res.error || !res.data || !res.data.length) return baseExpiry;
      return paymentValidation.latestExpiry(baseExpiry, res.data[0].expires_at);
    })
    .catch(function () { return baseExpiry; });
}

function recordPayment(userId, email, planType, providerId, expiresAt, amount, opts) {
  if (!supabase) return Promise.reject(new Error('No database'));
  if (!userId) return Promise.reject(new Error('Missing user id'));
  if (!providerId) return Promise.reject(new Error('Missing payment id'));

  var periodEnd = expiresAt instanceof Date ? expiresAt : computeExpiry(planType);
  var options = opts || {};

  return resolveVipExpiry(userId, periodEnd).then(function (vipExpiry) {
    return supabase.from('payments').select('user_id,payment_method').eq('provider_payment_id', providerId).maybeSingle().then(function (existing) {
      if (existing.error) throw new Error('payment lookup failed: ' + existing.error.message);
      if (existing.data && (existing.data.user_id !== userId || existing.data.payment_method !== 'nowpayments')) {
        throw new Error('Payment ID is already linked to another account');
      }
      return supabase.from('payments').upsert({
        user_id: userId,
        payment_method: 'nowpayments',
        provider_payment_id: providerId,
        amount: amount,
        currency: 'USD',
        status: 'completed',
        payment_details: {
          provider: 'nowpayments',
          providerId: providerId,
          planType: planType,
          email: email,
          status: options.status || 'finished'
        }
      }, { onConflict: 'provider_payment_id' }).then(function (ins) {
        if (ins.error) throw new Error('payments upsert failed: ' + ins.error.message);
        return supabase.from('subscriptions').upsert({
          user_id: userId,
          plan_type: planType,
          payment_id: providerId,
          payment_method: 'nowpayments',
          provider_subscription_id: null,
          payment_status: 'active',
          amount: amount,
          currency: 'USD',
          expires_at: periodEnd.toISOString()
        }, { onConflict: 'payment_id' });
      }).then(function (up) {
        if (up.error) throw new Error('subscriptions upsert failed: ' + up.error.message);
        return supabase.rpc('set_vip_status', {
          user_uuid: userId,
          vip_expires: vipExpiry.toISOString()
        });
      }).then(function (rpc) {
        if (rpc.error) throw new Error('set_vip_status failed: ' + rpc.error.message);
        return adminNotification.notifyPayment({
          client: supabase,
          provider: 'nowpayments',
          providerPaymentId: providerId,
          planType: planType,
          amount: amount,
          currency: 'USD',
          email: email,
          userId: userId,
          expiresAt: vipExpiry.toISOString(),
          registration: !!options.registration
        }).then(function () {
          return { handled: true, reference: providerId, userId: userId, planType: planType, expiresAt: vipExpiry };
        });
      });
    });
  });
}

function completeRegistration(_a) {
  var regToken = _a.regToken;
  var planType = _a.planType;
  var providerId = _a.providerId;
  var expiresAt = _a.expiresAt;
  var amount = _a.amount;
  var status = _a.status;
  if (!supabase) return Promise.resolve({ handled: false, reason: 'No database' });
  if (!regToken) return Promise.resolve({ handled: false, reason: 'Missing reg_token' });

  return supabase.from('pending_registrations')
    .select('*')
    .eq('reg_token', regToken)
    .single()
    .then(function (regResult) {
      if (regResult.error || !regResult.data) {
        return { handled: false, skipped: true, reason: 'Pending registration not found for token' };
      }
      var reg = regResult.data;
      if (!reg.email) return { handled: false, skipped: true, reason: 'Pending registration has no email' };

      var generatedPassword = welcomeEmail.generatePassword();
      return supabase.auth.admin.createUser({
        email: reg.email,
        email_confirm: true,
        password: generatedPassword,
        user_metadata: { full_name: reg.full_name || '' }
      }).then(function (createResult) {
        if (createResult.error) {
          if (createResult.error.message && /already/i.test(createResult.error.message)) {
            return supabase.from('profiles').select('id').eq('email', reg.email).maybeSingle()
              .then(function (profileResult) {
                if (profileResult.error || !profileResult.data) {
                  return { handled: false, reason: 'User exists but profile not found: ' + reg.email };
                }
                return attachRegistration(reg, profileResult.data.id, planType, providerId, expiresAt, amount, null, status);
              });
          }
          return { handled: false, reason: 'Account creation failed: ' + createResult.error.message };
        }
        var userId = createResult.data && createResult.data.user && createResult.data.user.id;
        if (!userId) return { handled: false, reason: 'Account created without a user id' };
        return attachRegistration(reg, userId, planType, providerId, expiresAt, amount, generatedPassword, status);
      });
    });
}

function attachRegistration(reg, userId, planType, providerId, expiresAt, amount, password, status) {
  var cleanExpiry = expiresAt instanceof Date ? expiresAt : computeExpiry(planType);
  return recordPayment(userId, reg.email, planType, providerId, cleanExpiry, amount, { registration: true, status: status })
    .then(function () {
      return supabase.from('pending_registrations')
        .update({ status: 'completed', completed_at: new Date().toISOString() })
        .eq('reg_token', reg.reg_token)
        .then(function (upd) {
          if (upd.error) {
            console.warn('[nowpayments] Failed to mark registration completed:', upd.error.message);
          }
          return welcomeEmail.sendWelcomeEmail(supabase, {
            email: reg.email,
            password: password,
            logPrefix: '[nowpayments]'
          }).then(function (welcome) {
            return { handled: true, registration: true, userId: userId, planType: planType, providerId: providerId, loginEmailSent: welcome.sent };
          });
        });
    })
    .catch(function (err) {
      return { handled: false, reason: 'Payment recording failed: ' + err.message };
    });
}

function handleEvent(body) {
  var check = validateIpnPayment(body);
  if (!check.valid) {
    return Promise.resolve({ handled: false, skipped: true, reason: check.reason });
  }

  var expiresAt = computeExpiry(check.planType);
  if (check.meta.regToken) {
    return completeRegistration({
      regToken: check.meta.regToken,
      planType: check.planType,
      providerId: check.paymentId,
      expiresAt: expiresAt,
      amount: check.amount,
      status: check.status
    });
  }

  if (!check.meta.userId) {
    return Promise.resolve({ handled: false, skipped: true, reason: 'Missing user id or reg_token' });
  }
  if (!supabase) {
    return Promise.resolve({ handled: false, reason: 'No database' });
  }

  return supabase.from('profiles').select('email').eq('id', check.meta.userId).maybeSingle()
    .then(function (profile) {
      var email = profile && profile.data ? profile.data.email : '';
      return recordPayment(check.meta.userId, email, check.planType, check.paymentId, expiresAt, check.amount, { status: check.status });
    })
    .catch(function (err) {
      return { handled: false, reason: 'Payment recording failed: ' + err.message };
    });
}

function createCustomerPortal() {
  return Promise.resolve({ error: 'Crypto payments do not auto-renew. Your Pro access simply expires at the end of the paid period.' });
}

function cancelSubscription() {
  return Promise.resolve({ error: 'This plan was paid with crypto and does not auto-renew - nothing to cancel.' });
}

module.exports = {
  createCheckout, verifyWebhook, handleEvent,
  createCustomerPortal, cancelSubscription,
  PLANS, isConfigured, isEnabled, hasWebhookSecret, publicConfig,
  parseOrderId, validateIpnPayment, deepSort, signPayload
};
