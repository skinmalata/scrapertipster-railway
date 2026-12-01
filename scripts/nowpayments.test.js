const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const nowpayments = require('../src/services/nowpayments');

function withEnv(env, fn) {
  const previous = {};
  Object.keys(env).forEach(function (key) {
    previous[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  });

  function restore() {
    Object.keys(env).forEach(function (key) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    });
  }

  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') {
    return result.then(function (value) {
      restore();
      return value;
    }, function (err) {
      restore();
      throw err;
    });
  }
  restore();
  return result;
}

test('deepSort sorts nested object keys without reordering arrays', () => {
  const sorted = nowpayments.deepSort({ b: 2, a: { d: 4, c: [3, { z: 1, y: 2 }] } });
  assert.deepEqual(sorted, { a: { c: [3, { y: 2, z: 1 }], d: 4 }, b: 2 });
});

test('signPayload signs the canonical sorted JSON body', () => {
  const secret = 'test-ipn-secret';
  const first = '{"b":2,"a":{"d":4,"c":3}}';
  const second = '{"a":{"c":3,"d":4},"b":2}';
  const expected = crypto.createHmac('sha512', secret)
    .update('{"a":{"c":3,"d":4},"b":2}', 'utf8')
    .digest('hex');

  assert.equal(nowpayments.signPayload(first, secret), expected);
  assert.equal(nowpayments.signPayload(second, secret), expected);
});

test('verifyWebhook accepts a valid signature and rejects tampering', async () => {
  await withEnv({ NOWPAYMENTS_IPN_SECRET: 'test-ipn-secret' }, async function () {
    const rawBody = JSON.stringify({ payment_id: 123, payment_status: 'finished', order_id: 'u:abc:monthly:1' });
    const signature = nowpayments.signPayload(rawBody, 'test-ipn-secret');

    assert.equal(await nowpayments.verifyWebhook({
      rawBody: rawBody,
      headers: { 'x-nowpayments-sig': signature }
    }), true);

    assert.equal(await nowpayments.verifyWebhook({
      rawBody: rawBody.replace('finished', 'failed'),
      headers: { 'x-nowpayments-sig': signature }
    }), false);

    assert.equal(await nowpayments.verifyWebhook({
      rawBody: rawBody,
      headers: { 'x-nowpayments-sig': 'not-a-signature' }
    }), false);

    return withEnv({ NOWPAYMENTS_IPN_SECRET: undefined }, function () {
      return nowpayments.verifyWebhook({
        rawBody: rawBody,
        headers: { 'x-nowpayments-sig': signature }
      }).then(function (verified) {
        assert.equal(verified, false);
      });
    });
  });
});

test('parseOrderId understands registration and logged-in orders', () => {
  assert.deepEqual(nowpayments.parseOrderId('r:reg-token:monthly:123'), {
    regToken: 'reg-token',
    planType: 'monthly',
    timestamp: '123'
  });
  assert.deepEqual(nowpayments.parseOrderId('u:user-id:yearly:456'), {
    userId: 'user-id',
    planType: 'yearly',
    timestamp: '456'
  });
  assert.equal(nowpayments.parseOrderId('u:user-id:lifetime:456'), null);
  assert.equal(nowpayments.parseOrderId('bad'), null);
});

test('validateIpnPayment only accepts finished payments for the right amount', () => {
  const base = {
    payment_id: 9001,
    payment_status: 'finished',
    order_id: 'u:user-id:monthly:1',
    price_amount: 40,
    price_currency: 'usd'
  };

  const valid = nowpayments.validateIpnPayment(base);
  assert.equal(valid.valid, true);
  assert.equal(valid.paymentId, '9001');
  assert.equal(valid.planType, 'monthly');
  assert.equal(valid.amount, 40);

  const yearly = nowpayments.validateIpnPayment(Object.assign({}, base, {
    order_id: 'r:reg-token:yearly:1',
    price_amount: 200
  }));
  assert.equal(yearly.valid, true);
  assert.equal(yearly.meta.regToken, 'reg-token');

  const confirming = nowpayments.validateIpnPayment(Object.assign({}, base, { payment_status: 'confirming' }));
  assert.equal(confirming.valid, false);
  assert.equal(confirming.skipped, true);

  const underpaid = nowpayments.validateIpnPayment(Object.assign({}, base, { price_amount: 39.99 }));
  assert.equal(underpaid.valid, false);
  assert.equal(underpaid.skipped, true);

  const wrongCurrency = nowpayments.validateIpnPayment(Object.assign({}, base, { price_currency: 'eur' }));
  assert.equal(wrongCurrency.valid, false);

  const missingCurrency = nowpayments.validateIpnPayment(Object.assign({}, base, { price_currency: undefined }));
  assert.equal(missingCurrency.valid, false);

  const badOrder = nowpayments.validateIpnPayment(Object.assign({}, base, { order_id: 'u:user-id:lifetime:1' }));
  assert.equal(badOrder.valid, false);
});

test('createCheckout posts a USD invoice and returns the hosted URL', async () => {
  await withEnv({
    NOWPAYMENTS_API_KEY: 'test-api-key',
    NOWPAYMENTS_IPN_URL: 'https://example.com/api/webhook/nowpayments',
    NOWPAYMENTS_API_BASE: 'https://api-sandbox.nowpayments.io/v1'
  }, async function () {
    const originalFetch = global.fetch;
    let captured = null;
    global.fetch = function (url, options) {
      captured = { url: url, options: options };
      return Promise.resolve({
        ok: true,
        status: 200,
        text: function () {
          return Promise.resolve(JSON.stringify({ id: 'inv-123', invoice_url: 'https://nowpayments.io/payment/?iid=inv-123' }));
        }
      });
    };

    try {
      const result = await nowpayments.createCheckout({
        userId: 'user-id',
        planType: 'yearly',
        returnUrl: 'https://winfulltime.com/account.html'
      });

      assert.equal(result.checkoutUrl, 'https://nowpayments.io/payment/?iid=inv-123');
      assert.equal(result.invoiceId, 'inv-123');
      assert.equal(result.planType, 'yearly');
      assert.equal(result.amount, 200);

      assert.equal(captured.url, 'https://api-sandbox.nowpayments.io/v1/invoice');
      assert.equal(captured.options.headers['x-api-key'], 'test-api-key');
      const body = JSON.parse(captured.options.body);
      assert.equal(body.price_amount, 200);
      assert.equal(body.price_currency, 'usd');
      assert.match(body.order_id, /^u:user-id:yearly:\d+$/);
      assert.equal(body.ipn_callback_url, 'https://example.com/api/webhook/nowpayments');
      assert.equal(body.success_url, 'https://winfulltime.com/account.html');
      assert.equal(body.is_fixed_rate, true);
      assert.equal(body.is_fee_paid_by_user, false);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('crypto is enabled only with API key, IPN secret and explicit flag', () => {
  withEnv({
    NOWPAYMENTS_API_KEY: 'key',
    NOWPAYMENTS_IPN_SECRET: 'secret',
    NOWPAYMENTS_ENABLED: undefined
  }, function () {
    assert.equal(nowpayments.isEnabled(), false);
  });

  withEnv({
    NOWPAYMENTS_API_KEY: 'key',
    NOWPAYMENTS_IPN_SECRET: 'secret',
    NOWPAYMENTS_ENABLED: 'true'
  }, function () {
    assert.equal(nowpayments.isEnabled(), true);
  });

  withEnv({
    NOWPAYMENTS_API_KEY: undefined,
    NOWPAYMENTS_IPN_SECRET: 'secret',
    NOWPAYMENTS_ENABLED: 'true'
  }, function () {
    assert.equal(nowpayments.isEnabled(), false);
  });
});
