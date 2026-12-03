const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.WHOP_WEBHOOK_SECRET = 'test-whop-secret';
const whop = require('../src/services/whop');
const internals = whop._test;

const NATIVE_PAYMENT = {
  id: 'pay_native_123',
  status: 'paid',
  substatus: 'succeeded',
  currency: 'usd',
  total: { amount: '40.00', currency: 'usd', decimals: 2, display_decimals: 2 },
  product_id: 'prod_nefnMoSf6OLTC',
  membership_id: 'mem_native_123'
};

test('collectedAmount reads legacy numbers and current Money objects', () => {
  assert.equal(internals.collectedAmount({ total: 40 }), 40);
  assert.equal(internals.collectedAmount({ total: '40.00' }), 40);
  assert.equal(internals.collectedAmount(NATIVE_PAYMENT), 40);
  assert.equal(internals.collectedAmount({ settlement_amount: { amount: '200.00', currency: 'usd' } }), 200);
  assert.equal(internals.collectedAmount({ total: null }), null);
});

test('currencyValue reads currency from legacy and Money-shaped payloads', () => {
  assert.equal(internals.currencyValue({ currency: 'usd' }), 'usd');
  assert.equal(internals.currencyValue({ total: { amount: '40.00', currency: 'usd' } }), 'usd');
  assert.equal(internals.currencyValue({}), null);
});

test('productIdFor reads scalar and expanded product ids', () => {
  assert.equal(internals.productIdFor(NATIVE_PAYMENT), 'prod_nefnMoSf6OLTC');
  assert.equal(internals.productIdFor({ product: { id: 'prod_gfimWW2Emb3OA' } }), 'prod_gfimWW2Emb3OA');
  assert.equal(internals.productIdFor({}), '');
});

test('validatePayment accepts legacy and current Whop payment payloads', () => {
  const legacy = internals.validatePayment({
    status: 'paid',
    substatus: 'succeeded',
    total: 40,
    currency: 'usd',
    product: { id: 'prod_nefnMoSf6OLTC' }
  }, 'monthly');
  assert.equal(legacy.valid, true);
  assert.equal(legacy.amount, 40);

  const native = internals.validatePayment(NATIVE_PAYMENT, 'monthly');
  assert.equal(native.valid, true);
  assert.equal(native.amount, 40);
});

test('validatePayment fails closed on underpayment and wrong currency', () => {
  const underpaid = internals.validatePayment(Object.assign({}, NATIVE_PAYMENT, {
    total: { amount: '39.99', currency: 'usd' }
  }), 'monthly');
  assert.equal(underpaid.valid, false);

  const wrongCurrency = internals.validatePayment(Object.assign({}, NATIVE_PAYMENT, {
    currency: 'eur',
    total: { amount: '40.00', currency: 'eur' }
  }), 'monthly');
  assert.equal(wrongCurrency.valid, false);
});

test('validateMembership accepts current Money-shaped renewal prices', () => {
  const current = internals.validateMembership({
    id: 'mem_native_123',
    status: 'active',
    currency: 'usd',
    renewal_price: { amount: '40.00', currency: 'usd', decimals: 2 }
  }, 'monthly');
  assert.equal(current.valid, true);
  assert.equal(current.amount, 40);

  const legacy = internals.validateMembership({
    id: 'mem_legacy_123',
    status: 'active',
    initial_price_paid: '$40.00',
    formatted_renewal_price: '$40.00 / month'
  }, 'monthly');
  assert.equal(legacy.valid, true);
});

test('verifyWebhook accepts a valid Standard Webhooks signature', async () => {
  const rawBody = JSON.stringify({ id: 'msg_test', type: 'payment.succeeded' });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const msgId = 'msg_test';
  const signature = crypto.createHmac('sha256', 'test-whop-secret')
    .update(msgId + '.' + timestamp + '.' + rawBody, 'utf8')
    .digest('base64');

  assert.equal(await whop.verifyWebhook({
    rawBody: rawBody,
    headers: {
      'webhook-id': msgId,
      'webhook-timestamp': timestamp,
      'webhook-signature': 'v1,' + signature
    }
  }), true);

  assert.equal(await whop.verifyWebhook({
    rawBody: rawBody.replace('payment.succeeded', 'payment.failed'),
    headers: {
      'webhook-id': msgId,
      'webhook-timestamp': timestamp,
      'webhook-signature': 'v1,' + signature
    }
  }), false);
});
