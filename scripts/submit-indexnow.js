const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SITE_HOST = 'winfulltime.com';
const API_KEY = 'ae5787de-64f9-429c-9e87-239b044d0aef';
const INDEXNOW_URL = 'https://api.indexnow.org/indexnow';
const MAX_URLS_PER_REQUEST = 5000;

function normalizeUrl(value) {
  try {
    return new URL(value, `https://${SITE_HOST}/`).href.replace(/\/+$/, '');
  } catch (err) {
    return String(value).replace(/\/+$/, '');
  }
}

function fileUrl(file) {
  const urlPath = file.slice('public'.length);
  return urlPath === '/index.html'
    ? `https://${SITE_HOST}/`
    : `https://${SITE_HOST}${urlPath.replace(/\/index\.html$/, '/')}`;
}

function shouldSubmit(file) {
  const localPath = path.join(process.cwd(), file);
  if (!fs.existsSync(localPath)) return false;
  const html = fs.readFileSync(localPath, 'utf8');
  if (/<meta name="robots"[^>]*noindex/i.test(html)) return false;
  const canonical = (html.match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["']/i) || [])[1];
  return !canonical || normalizeUrl(canonical) === normalizeUrl(fileUrl(file));
}

function getChangedUrls() {
  const before = process.env.INDEXNOW_BEFORE_SHA;
  const after = process.env.INDEXNOW_AFTER_SHA || 'HEAD';
  if (!before || /^0+$/.test(before)) {
    console.log('IndexNow: no previous commit SHA (first push) — skipping URL submission.');
    return [];
  }

  let changedFiles;
  try {
    changedFiles = execFileSync('git', ['diff', '--name-only', before, after, '--', 'public'], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);
  } catch (err) {
    console.warn(`IndexNow: could not diff ${before}..${after} (${err.message}). Skipping URL submission.`);
    return [];
  }

  const urls = changedFiles
    .filter((file) => file.endsWith('.html'))
    .filter(shouldSubmit)
    .map(fileUrl);

  return [...new Set(urls)];
}

function chunk(items, size) {
  const batches = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

async function submitBatch(urls, index, total) {
  const payload = {
    host: SITE_HOST,
    key: API_KEY,
    keyLocation: `https://${SITE_HOST}/${API_KEY}.txt`,
    urlList: urls,
  };

  console.log(`IndexNow: submitting batch ${index}/${total} with ${urls.length} URL(s)...`);
  const response = await fetch(INDEXNOW_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`HTTP ${response.status} - ${body}`);
  }
  console.log(`IndexNow: batch ${index}/${total} success (${response.status})`);
}

async function submit() {
  const urls = getChangedUrls();
  if (urls.length === 0) {
    console.log('IndexNow: no changed indexable HTML pages to submit.');
    return;
  }

  const batches = chunk(urls, MAX_URLS_PER_REQUEST);
  let failed = 0;
  for (let i = 0; i < batches.length; i++) {
    try {
      await submitBatch(batches[i], i + 1, batches.length);
    } catch (err) {
      failed++;
      console.error(`IndexNow: batch ${i + 1}/${batches.length} failed - ${err.message}`);
    }
  }
  if (failed) process.exitCode = 1;
}

submit();
