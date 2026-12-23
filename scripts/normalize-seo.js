'use strict';

const fs = require('fs');
const path = require('path');
const { escapeHtml } = require('./lib/layout');
const {
  fitEscapedTitle,
  fitEscapedDescription,
  truncateEscaped,
  datedAnalysisTitle,
  datedAnalysisDescription
} = require('./lib/seo-text');

const ROOT = path.join(__dirname, '..', 'public');
const BASE = 'https://winfulltime.com';
const LOGO = `${BASE}/winfulltimelogo.png`;

function collectUrls() {
  const urls = new Set();
  const dir = path.join(ROOT, 'sitemaps');
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.xml')) continue;
    const xml = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) urls.add(m[1]);
  }
  return [...urls].sort();
}

function fileFor(url) {
  const rel = url.slice(BASE.length).replace(/^\//, '');
  for (const candidate of [
    path.join(ROOT, rel, 'index.html'),
    path.join(ROOT, rel),
    path.join(ROOT, rel + '.html')
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function metaTag(key, value, prop = false) {
  return `<meta ${prop ? 'property' : 'name'}="${key}" content="${value}">`;
}

function replaceOrInsert(head, re, replacement) {
  if (re.test(head)) return head.replace(re, replacement);
  return head.replace('</head>', `${replacement}\n</head>`);
}

function stripExtra(head, re, keepFirst = true) {
  let seen = false;
  const globalRe = re.global ? re : new RegExp(re.source, re.flags + 'g');
  return head.replace(globalRe, match => {
    if (keepFirst && !seen) { seen = true; return match; }
    return '';
  });
}

function attr(tag, name) {
  const m = tag.match(new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']*)["\']', 'i'));
  return m ? m[1] : null;
}

function metaContent(head, key, prop = false) {
  const re = prop
    ? new RegExp('<meta[^>]+property=["\']' + key + '["\'][^>]*>', 'gi')
    : new RegExp('<meta[^>]+name=["\']' + key + '["\'][^>]*>', 'gi');
  for (const m of head.matchAll(re)) {
    const c = attr(m[0], 'content');
    if (c !== null) return c;
  }
  return null;
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&#8217;/g, "'")
    .replace(/&#8212;/g, '—')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function analysisMatchup(html, slug) {
  const h1 = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '';
  const plain = decodeEntities(h1.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  const parts = plain.split(/\s+vs\.?\s+/i);
  if (parts.length >= 2 && parts[0].trim() && parts[1].trim()) {
    return [parts[0].trim(), parts[1].trim()];
  }
  const words = slug.split('-vs-')[0].split('-').filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return [words || 'Match', 'Opponent'];
}

function firstLeadParagraph(html) {
  const h1Match = html.match(/<h1[^>]*>[\s\S]*?<\/h1>/i);
  const start = h1Match ? h1Match.index + h1Match[0].length : html.search(/<body/i);
  const body = html.slice(Math.max(0, start));
  for (const m of body.matchAll(/<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/gi)) {
    if (/class=["'][^"']*\bmeta\b/i.test(m[0])) continue;
    const text = decodeEntities(m[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (text.length >= 70 && !/^updated\b/i.test(text)) return escapeHtml(text.replace(/'/g, '’'));
  }
  return '';
}

function blogHeadline(html) {
  const h1 = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '';
  const plain = decodeEntities(h1.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  return plain ? escapeHtml(plain.replace(/'/g, '’')) : '';
}

function disambiguate(value, token, max) {
  const suffix = ` (${token})`;
  if (value.length + suffix.length <= max) return `${value}${suffix}`;
  return fitEscapedTitle(value.slice(0, Math.max(10, max - suffix.length)) + suffix, 30, max);
}

function normalize(url, html, seenTitles, seenDescs) {
  if (/<meta[^>]+name=["']robots["'][^>]*noindex/i.test(html)) return null;
  const headStart = html.indexOf('<head');
  const headEnd = html.indexOf('</head>');
  if (headStart < 0 || headEnd < 0) return null;
  const prefix = html.slice(0, headStart);
  const head = html.slice(headStart, headEnd + 7);
  const rest = html.slice(headEnd + 7);

  let title = (head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  let desc = metaContent(head, 'description') || '';
  const analysisMatch = url.match(/^https:\/\/winfulltime\.com\/analysis\/(\d{4}-\d{2}-\d{2})\/([\w-]+)\/$/);

  if (analysisMatch) {
    const [home, away] = analysisMatchup(html, analysisMatch[2]);
    title = datedAnalysisTitle(home, away, analysisMatch[1]);
    desc = datedAnalysisDescription(home, away, analysisMatch[1]);
  } else {
    const isBlog = /\/blog\//.test(url);
    if (isBlog) {
      const headline = blogHeadline(html);
      if (headline) title = fitEscapedTitle(headline, 30, 70);
      else title = fitEscapedTitle(title, 30, 70);
    } else {
      title = fitEscapedTitle(title, 30, 70);
    }
    if (desc.trim().length < 70) {
      const isRootStatic = !url.slice(BASE.length + 1).includes('/');
      const lead = (isBlog || isRootStatic) ? firstLeadParagraph(html) : '';
      if (lead) {
        desc = fitEscapedDescription(lead, 70, 170);
      } else {
        const suffix = url.startsWith(BASE + '/teams/')
          ? ' Explore upcoming fixtures, recent form, streaks and data-driven predictions on WinFulltime.'
          : ' Find form, fixtures and predictions on WinFulltime.';
        desc = fitEscapedDescription(`${desc} ${suffix}`, 70, 170);
      }
    } else {
      desc = fitEscapedDescription(desc, 70, 170);
    }
  }

  const token = url.replace(BASE + '/', '').replace(/\/$/, '').split('/').slice(-2).join(' ')
    .replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
  if (seenTitles.has(title)) title = disambiguate(title, token, 70);
  if (seenDescs.has(desc)) desc = fitEscapedDescription(`${truncateEscaped(desc, 120)} ${token}.`, 70, 170);
  seenTitles.add(title);
  seenDescs.add(desc);

  let outPrefix = prefix;
  if (!/<html[^>]*\blang\s*=/i.test(html)) {
    outPrefix = outPrefix.replace(/<html[^>]*>/i, m => m.replace(/>$/, ' lang="en">'));
  }
  let next = head;
  next = replaceOrInsert(next, /<title[^>]*>[\s\S]*?<\/title>/i, `<title>${title}</title>`);
  next = replaceOrInsert(next, /<meta[^>]+name=["']description["'][^>]*>/i, metaTag('description', desc));
  next = stripExtra(next, /<meta[^>]+name=["']description["'][^>]*>\r?\n?/i, true);

  const robotsRe = /<meta[^>]+name=["']robots["'][^>]*>/gi;
  const robotsContent = metaContent(next, 'robots');
  if (robotsContent) {
    if (!/\bindex\b/i.test(robotsContent) || !/\bfollow\b/i.test(robotsContent)) {
      const extras = robotsContent.split(',')
        .map(s => s.trim())
        .filter(s => s && !/^(noindex|nofollow)$/i.test(s));
      const merged = ['index', 'follow', ...extras].join(', ');
      next = next.replace(robotsRe, () => metaTag('robots', merged));
    }
    next = stripExtra(next, /<meta[^>]+name=["']robots["'][^>]*>\r?\n?/i, true);
  } else {
    next = replaceOrInsert(next, /<meta[^>]+name=["']description["'][^>]*>/i,
      `<meta name="description" content="${desc}">\n<meta name="robots" content="index, follow">`);
  }

  const canonicalRe = /<link[^>]+rel=["']canonical["'][^>]*>/gi;
  if (canonicalRe.test(next)) {
    next = next.replace(canonicalRe, () => `<link rel="canonical" href="${url}">`);
    next = stripExtra(next, /<link[^>]+rel=["']canonical["'][^>]*>\r?\n?/i, true);
  } else {
    next = replaceOrInsert(next, /<\/head>/i, `<link rel="canonical" href="${url}">\n</head>`);
  }

  const ogType = url.includes('/blog/') ? 'article' : 'website';
  const pairs = [
    ['og:title', title, true],
    ['og:description', desc, true],
    ['og:url', url, true],
    ['og:type', ogType, true],
    ['og:image', LOGO, true],
    ['twitter:card', 'summary_large_image', false],
    ['twitter:title', title, false],
    ['twitter:description', desc, false],
    ['twitter:url', url, false],
    ['twitter:image', LOGO, false],
    ['viewport', 'width=device-width, initial-scale=1.0', false]
  ];
  for (const [key, value, prop] of pairs) {
    const re = new RegExp('<meta[^>]+(?:name|property)=["\']' + key + '["\'][^>]*>', 'gi');
    next = replaceOrInsert(next, re, metaTag(key, value, prop));
    next = stripExtra(next, new RegExp('<meta[^>]+(?:name|property)=["\']' + key + '["\'][^>]*>\\r?\\n?', 'gi'), true);
  }

  const result = outPrefix + next + rest;
  return result === html ? null : result;
}

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.name.endsWith('.html')) files.push(full);
  }
  return files;
}

function deriveUrl(file) {
  let rel = path.relative(ROOT, file).replace(/\\/g, '/');
  rel = rel.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '');
  return `${BASE}/${rel}`;
}

function collectTargets() {
  const sitemapUrlByFile = new Map();
  for (const url of collectUrls()) {
    const file = fileFor(url);
    if (file) sitemapUrlByFile.set(file, url);
  }
  const targets = [];
  const files = new Set([...sitemapUrlByFile.keys(), ...walk(ROOT)]);
  for (const file of [...files].sort()) {
    const html = fs.readFileSync(file, 'utf8');
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    if (/<meta[^>]+name=["']robots["'][^>]*noindex/i.test(html)) continue;
    if (/^Redirecting/i.test(title.trim())) continue;
    const url = sitemapUrlByFile.get(file) || deriveUrl(file);
    targets.push({ url, file, html });
  }
  return targets;
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const targets = collectTargets();
  const seenTitles = new Set();
  const seenDescs = new Set();
  let changed = 0;
  for (const { url, file, html } of targets) {
    const updated = normalize(url, html, seenTitles, seenDescs);
    if (updated) {
      changed++;
      if (!dryRun) fs.writeFileSync(file, updated);
    }
  }
  console.log({ dryRun, urls: targets.length, changed });
}

if (require.main === module) main();
module.exports = { normalize, collectUrls, collectTargets, fileFor, deriveUrl };
