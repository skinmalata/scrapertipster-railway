'use strict';

const axios = require('axios');

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function sportradarHeaders(origin) {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
    'Current-Country': 'NG',
    Origin: origin,
    Referer: origin + '/ng/sport/soccer'
  };
}

function bet9jaHeaders() {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://coupon.bet9ja.com/',
    Origin: 'https://coupon.bet9ja.com'
  };
}

function bet9jaSportsHeaders() {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
    Referer: 'https://sports.bet9ja.com/',
    Origin: 'https://sports.bet9ja.com'
  };
}

function betwayHeaders() {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Brand-Id': 'f8a8d16a-d619-4b49-aa8c-f21211403c92',
    'Current-Country': 'NG',
    Origin: 'https://www.betway.com.ng',
    Referer: 'https://www.betway.com.ng/'
  };
}

function betkingHeaders() {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://m.betking.com/en-ng/sports/book-bet/'
  };
}

function bangbetHeaders() {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: 'https://www.bangbet.com',
    Referer: 'https://www.bangbet.com/'
  };
}

// betPawa exposes a JSON gateway at the brand origin. The web app (www.betpawa.ng)
// calls the same /api/sportsbook/... endpoints same-origin; the gateway is
// brand-aware via X-Pawa-Brand. The brand string is the full identifier used by
// the SPA (e.g. "betpawa-nigeria"), NOT the two-letter country code.
function betpawaHeaders(brand) {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json',
    'Accept-Language': 'en-GB,en-US;q=0.9,en;q=0.8',
    devicetype: 'web',
    'x-pawa-brand': brand || 'betpawa-nigeria'
  };
}

// 1xBet family service API (line feed + booking codes). 1xbet.ng is challenged
// by Cloudflare for API clients, so the adapter talks to 22bet.ng, which serves
// the same backend and returns codes valid across the 1xBet family.
function xbetHeaders(origin) {
  const base = origin || 'https://22bet.ng';
  return {
    'User-Agent': BROWSER_UA,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    Origin: base,
    Referer: base + '/en/line/football'
  };
}

function wrapUpstreamError(err, label) {
  const status = err && err.response ? err.response.status : null;
  const reason = status
    ? (label + ' returned an error (HTTP ' + status + ').')
    : 'Could not reach ' + label + '.';
  const wrapped = new Error(reason + ' Please try again shortly.');
  wrapped.code = 'NETWORK_ERROR';
  return wrapped;
}

function blockedError(status) {
  const wrapped = new Error(
    status === 429
      ? 'The bookmaker service is rate-limiting requests right now. Please try again shortly.'
      : 'The bookmaker service blocked the request (HTTP ' + status + '). Please try again shortly.'
  );
  wrapped.code = 'NETWORK_ERROR';
  return wrapped;
}

async function getJsonWithRetry(url, headers, timeout, retries = 2) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await axios.get(url, { headers, timeout: timeout || 15000, validateStatus: function () { return true; } });
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw blockedError(res.status);
      }
      if (res.status >= 500 || res.status === 429 || res.status === 403) {
        throw blockedError(res.status);
      }
      return res.data;
    } catch (err) {
      if (err.code === 'NETWORK_ERROR') {
        lastError = err;
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw err;
      }
      if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw wrapUpstreamError(err, 'the bookmaker service');
      }
      throw wrapUpstreamError(err, 'the bookmaker service');
    }
  }
  throw lastError || wrapUpstreamError(new Error('Unknown error'), 'the bookmaker service');
}

async function getJson(url, headers, timeout, retries) {
  return getJsonWithRetry(url, headers, timeout, retries === undefined ? 2 : retries);
}

async function postJson(url, body, headers, timeout) {
  try {
    const res = await axios.post(url, body, { headers, timeout: timeout || 15000, validateStatus: function () { return true; } });
    if (res.status >= 500 || res.status === 429 || res.status === 403) {
      throw blockedError(res.status);
    }
    return res.data;
  } catch (err) {
    if (err.code === 'NETWORK_ERROR') throw err;
    throw wrapUpstreamError(err, 'the bookmaker service');
  }
}

async function postFormWithRetry(url, formBody, headers, timeout, retries = 2) {
  const params = new URLSearchParams();
  for (const key of Object.keys(formBody)) params.append(key, formBody[key]);
  const fullHeaders = Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, headers);
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await axios.post(url, params.toString(), { headers: fullHeaders, timeout: timeout || 15000, validateStatus: function () { return true; } });
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw blockedError(res.status);
      }
      if (res.status >= 500 || res.status === 429 || res.status === 403) {
        throw blockedError(res.status);
      }
      return res.data;
    } catch (err) {
      if (err.code === 'NETWORK_ERROR') {
        lastError = err;
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw err;
      }
      if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw wrapUpstreamError(err, 'the bookmaker service');
      }
      throw wrapUpstreamError(err, 'the bookmaker service');
    }
  }
  throw lastError || wrapUpstreamError(new Error('Unknown error'), 'the bookmaker service');
}

async function postForm(url, formBody, headers, timeout) {
  return postFormWithRetry(url, formBody, headers, timeout, 2);
}

module.exports = { sportradarHeaders, bet9jaHeaders, bet9jaSportsHeaders, betwayHeaders, betkingHeaders, bangbetHeaders, betpawaHeaders, xbetHeaders, getJson, postJson, postForm, BROWSER_UA };
