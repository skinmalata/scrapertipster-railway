'use strict';

const https = require('https');
const crypto = require('crypto');

// FotMob now rejects unsigned calls to its /api/data/* endpoints with a 401.
// The web app signs every request with an `x-mas` header:
//   body      = { url, code: <epoch ms>, foo, ...build fields }
//   signature = MD5(JSON.stringify(body) + <secret>).toUpperCase()
//   x-mas     = base64(JSON.stringify({ body, signature }))
// The `foo`/`buildTime` constants and the signing secret live in the deployed
// `_app-*.js` bundle, so we extract them at runtime and refresh periodically
// instead of hardcoding values that rotate on every deploy.

const HOME_URL = 'https://www.fotmob.com/';
const MATERIAL_TTL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let material = null;
let materialFetchedAt = 0;
let pendingMaterial = null;

function fetchText(url) {
  return new Promise(function (resolve, reject) {
    const req = https.get(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      timeout: REQUEST_TIMEOUT_MS
    }, function (res) {
      let body = '';
      res.on('data', function (chunk) { body += chunk; });
      res.on('end', function () { resolve({ status: res.statusCode, body: body }); });
    });
    req.on('timeout', function () { req.destroy(new Error('FotMob signing material request timed out')); });
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function fetchTextWithRetry(url, attempts) {
  const maxAttempts = attempts || 3;
  let lastErr = null;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      return await fetchText(url);
    } catch (err) {
      lastErr = err;
      if (i < maxAttempts - 1) await sleep(400 * (i + 1));
    }
  }
  throw lastErr;
}

function parseMaterial(bundle) {
  const bodyLiteral = /\{url:[\w$]+,code:[^,]+,((?:[\w$]+:"[^"]*",?)+)\}/.exec(bundle);
  const extraFields = [];
  let foo = null;
  if (bodyLiteral) {
    const fieldRe = /([\w$]+):"([^"]*)"/g;
    let field = null;
    while ((field = fieldRe.exec(bodyLiteral[1])) !== null) {
      extraFields.push([field[1], field[2]]);
      if (field[1] === 'foo') foo = field[2];
    }
  }
  if (!foo) {
    const fooMatch = /foo:"(production:[0-9a-f]+)"/.exec(bundle);
    if (fooMatch) {
      foo = fooMatch[1];
      extraFields.push(['foo', foo]);
    }
  }
  if (!foo) throw new Error('FotMob signing build hash not found');

  const secretMatch = /\$\{JSON\.stringify\([\w$]+\)\}((?:[^`\\$]|\\.)+)`/.exec(bundle);
  if (!secretMatch || !secretMatch[1]) throw new Error('FotMob signing secret not found');

  return { foo: foo, extraFields: extraFields, secret: secretMatch[1] };
}

async function loadMaterial() {
  const home = await fetchTextWithRetry(HOME_URL, 3);
  if (home.status !== 200 || !home.body) throw new Error('FotMob home page unavailable (' + home.status + ')');
  const appMatch = /src="([^"]*_app-[^"]+\.js)"/.exec(home.body);
  if (!appMatch) throw new Error('FotMob _app bundle not referenced');
  const appUrl = appMatch[1].indexOf('http') === 0 ? appMatch[1] : HOME_URL + appMatch[1].replace(/^\//, '');
  const bundle = await fetchTextWithRetry(appUrl, 3);
  if (bundle.status !== 200 || !bundle.body) throw new Error('FotMob _app bundle unavailable (' + bundle.status + ')');
  return parseMaterial(bundle.body);
}

async function getMaterial(force) {
  if (!force && material && Date.now() - materialFetchedAt < MATERIAL_TTL_MS) return material;
  if (!pendingMaterial) {
    pendingMaterial = loadMaterial().then(function (loaded) {
      material = loaded;
      materialFetchedAt = Date.now();
      return loaded;
    }).catch(function (e) {
      console.warn('[fotmob-auth] Could not load request signing material:', e.message);
      return material;
    }).then(function (loaded) {
      pendingMaterial = null;
      return loaded;
    });
  }
  return pendingMaterial;
}

function buildToken(materialValue, path) {
  const body = { url: path, code: Date.now() };
  materialValue.extraFields.forEach(function (pair) { body[pair[0]] = pair[1]; });
  const bodyJson = JSON.stringify(body);
  const signature = crypto.createHash('md5').update(bodyJson + materialValue.secret).digest('hex').toUpperCase();
  return Buffer.from(JSON.stringify({ body: body, signature: signature }), 'utf8').toString('base64');
}

async function headersFor(path) {
  if (!path || path.indexOf('/api/data/') !== 0) return {};
  const materialValue = await getMaterial(false);
  if (!materialValue) return {};
  return {
    'x-mas': buildToken(materialValue, path),
    'Referer': HOME_URL,
    'Origin': 'https://www.fotmob.com'
  };
}

function invalidate() {
  material = null;
  materialFetchedAt = 0;
}

function getJsonOnce(url, headers, timeoutMs) {
  return new Promise(function (resolve) {
    const req = https.get(url, {
      headers: headers,
      timeout: timeoutMs || 10000
    }, function (res) {
      let body = '';
      res.on('data', function (chunk) { body += chunk; });
      res.on('end', function () {
        try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
        catch (e) { resolve({ status: res.statusCode, data: null }); }
      });
    });
    req.on('timeout', function () { req.destroy(); resolve({ status: 0, data: null }); });
    req.on('error', function () { resolve({ status: 0, data: null }); });
  });
}

async function signedHeadersForUrl(url) {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)fotmob\.com$/i.test(parsed.hostname)) return {};
    return await headersFor(parsed.pathname + parsed.search);
  } catch (e) {
    return {};
  }
}

/** Fetch JSON with automatic FotMob x-mas signing and a single refresh-retry on 401/transient failure. */
async function httpGetJson(url, timeoutMs) {
  const baseHeaders = {
    'User-Agent': USER_AGENT,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9'
  };
  let headers = Object.assign({}, baseHeaders, await signedHeadersForUrl(url));
  let res = await getJsonOnce(url, headers, timeoutMs);
  if (res && (res.status === 401 || res.status === 0)) {
    if (res.status === 401) invalidate();
    await sleep(300);
    headers = Object.assign({}, baseHeaders, await signedHeadersForUrl(url));
    res = await getJsonOnce(url, headers, timeoutMs);
  }
  return res;
}

async function fetchJson(url, timeoutMs) {
  const res = await httpGetJson(url, timeoutMs);
  return (res && res.status === 200 && res.data) ? res.data : null;
}

module.exports = { headersFor, invalidate, httpGetJson, fetchJson };
