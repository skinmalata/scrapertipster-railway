'use strict';

const fs = require('fs');
const path = require('path');

const H2H_CACHE_FILE = path.join(__dirname, '..', 'h2h-unbeaten-cache.json');
const PUBLIC_PREDICTIONS_FILE = path.join(__dirname, '..', 'public', 'data', 'predictions.json');
const PREDICTIONS_FILE = path.join(__dirname, '..', 'predictions-cache.json');
const OUTPUT_DIR = path.join(__dirname, '..', 'public', 'h2h');
const TEAMS_OUTPUT_DIR = path.join(__dirname, '..', 'public', 'teams');
const LEAGUE_OUTPUT_DIR = path.join(__dirname, '..', 'public', 'predictions', 'league');
const PREDICTIONS_OUTPUT_DIR = path.join(__dirname, '..', 'public', 'predictions');
const ANALYSIS_LINKS_FILE = path.join(__dirname, '..', 'public', 'data', 'analysis-links.json');
const ANALYSIS_ARCHIVE_FILE = path.join(__dirname, '..', 'data', 'analysis-archive.json');
const H2H_REGISTRY_FILE = path.join(__dirname, '..', 'data', 'h2h-registry.json');
const { canonicalName, canonicalPair, aliasVariantSlugs, deprecatePage } = require('./lib/team-aliases');
const { applyLayoutToHtml } = require('../src/templates/layout');
const { fitTitle, fitDescription } = require('./lib/seo-text');

// Accumulates every H2H matchup ever seen so H2H pages survive a full GitHub
// Pages redeploy (which replaces the entire site each run). Without this a
// fixture that drops out of the daily scrape loses its indexed URL -> 404.
function loadH2hRegistry() {
  try {
    if (fs.existsSync(H2H_REGISTRY_FILE)) {
      const arr = JSON.parse(fs.readFileSync(H2H_REGISTRY_FILE, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    }
  } catch (e) {
    console.warn('[h2h-pages] Failed to read H2H registry:', e.message);
  }
  return [];
}

function saveH2hRegistry(list) {
  try {
    fs.mkdirSync(path.dirname(H2H_REGISTRY_FILE), { recursive: true });
    const seen = new Set();
    const out = [];
    list.forEach(item => {
      if (!item || !item.home || !item.away) return;
      const key = String(item.home).toLowerCase() + '|' + String(item.away).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ home: item.home, away: item.away });
    });
    const registryTemp = H2H_REGISTRY_FILE + '.tmp';
    fs.writeFileSync(registryTemp, JSON.stringify(out, null, 2));
    fs.renameSync(registryTemp, H2H_REGISTRY_FILE);
  } catch (e) {
    console.warn('[h2h-pages] Failed to write H2H registry:', e.message);
  }
}

const CATEGORY_KEYS = ['matches', 'over15Matches', 'over25Matches', 'under25Matches', 'bttsMatches', 'bttsNoMatches', 'cornersMatches', 'cardsMatches'];

const DATA_KEY_TO_MARKET = {
  matches: '1x2',
  over15Matches: 'over-1-5',
  over25Matches: 'over-2-5',
  under25Matches: 'under-2-5',
  bttsMatches: 'btts',
  bttsNoMatches: 'btts-no',
  cornersMatches: 'corners',
  cardsMatches: 'cards'
};

const MARKET_LABELS = {
  '1x2': '1X2',
  'over-1-5': 'Over 1.5 Goals',
  'over-2-5': 'Over 2.5 Goals',
  'under-2-5': 'Under 2.5 Goals',
  'btts': 'BTTS Yes',
  'btts-no': 'BTTS No',
  'corners': 'Corners',
  'cards': 'Cards & Bookings'
};

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function bakedPlainLength(html, activePath) {
  return applyLayoutToHtml(html, activePath)
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .length;
}

function slugifyTeam(name) {
  if (!name) return '';
  return String(name)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function analysisSlugifyTeam(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split('(')[0]
    .replace(/['’]/g, '')
    .replace(/&/g, 'and')
    .replace(/\b(?:fc|afc|cf|sc|ac)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function slugifyLeague(name) {
  if (!name) return '';
  let s = String(name).toLowerCase().trim();
  s = s.replace(/^(england|spain|italy|germany|france|netherlands|portugal|brazil|argentina|turkey)\s*-\s*/i, '');
  s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || '';
}

function matchupSlug(home, away) {
  const h = slugifyTeam(home);
  const a = slugifyTeam(away);
  if (!h || !a) return '';
  return h + '-vs-' + a;
}

function generateH2hBreadcrumbSchema(home, away) {
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Home',
        item: 'https://winfulltime.com/'
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Predictions',
        item: 'https://winfulltime.com/predictions/1x2'
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: `${home} vs ${away} H2H`
      }
    ]
  }, null, 2);
}

function hasNonEmptyLast10(last10) {
  return !!(last10 && (Number(last10.wins) + Number(last10.draws) + Number(last10.losses)) > 0);
}

function loadArchiveH2hData() {
  const bySlug = new Map();
  const byTeam = new Map();
  if (!fs.existsSync(ANALYSIS_ARCHIVE_FILE)) return { bySlug, byTeam };
  try {
    const rows = JSON.parse(fs.readFileSync(ANALYSIS_ARCHIVE_FILE, 'utf8'));
    if (!Array.isArray(rows)) return { bySlug, byTeam };
    rows.forEach(row => {
      if (!row || !row.home || !row.away || !row.analysis) return;
      const ch = canonicalName(row.home);
      const ca = canonicalName(row.away);
      const slug = matchupSlug(ch, ca);
      const a = row.analysis;
      const date = String(row.date || '');
      const hasH2h = Array.isArray(a.h2h) && a.h2h.length > 0;
      const hasHomeStats = !!(a.homeForm || hasNonEmptyLast10(a.homeLast10) || a.homeLeagueTable);
      const hasAwayStats = !!(a.awayForm || hasNonEmptyLast10(a.awayLast10) || a.awayLeagueTable);

      if (slug && (hasH2h || hasHomeStats || hasAwayStats)) {
        const prev = bySlug.get(slug);
        const score = (hasH2h ? 10 : 0) + (hasHomeStats && hasAwayStats ? 5 : 0);
        const prevScore = prev ? ((prev.h2h.length > 0 ? 10 : 0) + (prev.hasBothStats ? 5 : 0)) : -1;
        if (!prev || date > prev.date || (date === prev.date && score > prevScore)) {
          bySlug.set(slug, {
            date,
            league: row.league || '',
            country: row.country || '',
            h2h: hasH2h ? a.h2h : [],
            homeForm: a.homeForm || '',
            awayForm: a.awayForm || '',
            homeLast10: hasNonEmptyLast10(a.homeLast10) ? a.homeLast10 : null,
            awayLast10: hasNonEmptyLast10(a.awayLast10) ? a.awayLast10 : null,
            homeTable: a.homeLeagueTable || null,
            awayTable: a.awayLeagueTable || null,
            hasBothStats: hasHomeStats && hasAwayStats
          });
        }
      }

      const updateTeam = (teamName, form, last10, table) => {
        const ts = slugifyTeam(teamName);
        if (!ts || (!form && !hasNonEmptyLast10(last10) && !table)) return;
        const prevT = byTeam.get(ts);
        if (!prevT || date > prevT.date) {
          byTeam.set(ts, {
            date,
            league: row.league || '',
            country: row.country || '',
            form: form || '',
            last10: hasNonEmptyLast10(last10) ? last10 : null,
            table: table || null
          });
        }
      };
      updateTeam(ch, a.homeForm, a.homeLast10, a.homeLeagueTable);
      updateTeam(ca, a.awayForm, a.awayLast10, a.awayLeagueTable);
    });
  } catch (e) {
    console.warn('[h2h-pages] Failed to read analysis archive:', e.message);
  }
  return { bySlug, byTeam };
}

function renderFormBadges(form) {
  return String(form || '').split('').filter(c => c === 'W' || c === 'D' || c === 'L').map(l => {
    const color = l === 'W' ? '#2AD572' : l === 'L' ? '#FF4646' : '#FFD908';
    return `<span style="display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:50%;background:${color};color:#111;font-weight:800;font-size:12px;margin-right:4px;">${l}</span>`;
  }).join('');
}

function renderH2hMeetingsHtml(home, away, meetings, snapshotDate) {
  if (!Array.isArray(meetings) || meetings.length === 0) return '';
  let homeWins = 0;
  let awayWins = 0;
  let draws = 0;
  let totalGoals = 0;
  const homeNorm = slugifyTeam(canonicalName(home));
  const awayNorm = slugifyTeam(canonicalName(away));

  const rowsHtml = meetings.slice(0, 10).map(m => {
    const hg = Number(m.homeGoals) || 0;
    const ag = Number(m.awayGoals) || 0;
    totalGoals += hg + ag;
    if (hg === ag) {
      draws++;
    } else {
      const mHomeNorm = slugifyTeam(canonicalName(m.homeTeam || ''));
      const homeWonMatch = hg > ag;
      if (mHomeNorm && mHomeNorm === homeNorm) {
        if (homeWonMatch) homeWins++; else awayWins++;
      } else if (mHomeNorm && mHomeNorm === awayNorm) {
        if (homeWonMatch) awayWins++; else homeWins++;
      } else if (homeWonMatch) {
        homeWins++;
      } else {
        awayWins++;
      }
    }
    return `<div style="display:flex;justify-content:space-between;align-items:center;background:var(--bg-card);border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin-bottom:8px;font-size:14px;">
      <span style="flex:1;font-weight:600;color:var(--text-primary);">${escapeHtml(m.homeTeam || '')}</span>
      <span style="font-weight:800;color:var(--accent);padding:2px 10px;border-radius:6px;background:rgba(255,36,72,0.12);margin:0 10px;">${hg} - ${ag}</span>
      <span style="flex:1;text-align:right;font-weight:600;color:var(--text-primary);">${escapeHtml(m.awayTeam || '')}</span>
    </div>`;
  }).join('\n');

  const count = Math.min(meetings.length, 10);
  const avgGoals = (totalGoals / count).toFixed(1);
  return `
<h2 style="font-size:20px;font-weight:700;margin-bottom:16px;">Head-to-Head Meetings (${count} Recorded)</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px;background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:14px 16px;margin-bottom:16px;text-align:center;">
  <div><div style="font-size:11px;color:var(--text-secondary);text-transform:uppercase;">${escapeHtml(home)} Wins</div><div style="font-size:18px;font-weight:800;color:#2AD572;">${homeWins}</div></div>
  <div><div style="font-size:11px;color:var(--text-secondary);text-transform:uppercase;">Draws</div><div style="font-size:18px;font-weight:800;color:#FFD908;">${draws}</div></div>
  <div><div style="font-size:11px;color:var(--text-secondary);text-transform:uppercase;">${escapeHtml(away)} Wins</div><div style="font-size:18px;font-weight:800;color:#60A5FA;">${awayWins}</div></div>
  <div><div style="font-size:11px;color:var(--text-secondary);text-transform:uppercase;">Avg Goals</div><div style="font-size:18px;font-weight:800;color:var(--text-primary);">${avgGoals}</div></div>
</div>
<div style="margin-bottom:28px;">
  ${rowsHtml}
  ${snapshotDate ? `<p style="font-size:12px;color:var(--text-secondary);margin-top:8px;">Based on recorded meetings in WinFulltime match data (as of ${escapeHtml(snapshotDate)}).</p>` : ''}
</div>`;
}

function renderTeamComparisonHtml(home, away, homeStats, awayStats) {
  if (!homeStats && !awayStats) return '';
  const card = (name, s) => {
    if (!s) return `<div style="background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:16px;"><h3 style="margin:0 0 8px;font-size:16px;">${escapeHtml(name)}</h3><p style="color:var(--text-secondary);font-size:13px;margin:0;">Recent form snapshot unavailable.</p></div>`;
    const badges = renderFormBadges(s.form);
    const l10 = s.last10;
    const tbl = s.table;
    return `<div style="background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:16px;">
      <h3 style="margin:0 0 10px;font-size:16px;">${escapeHtml(name)}</h3>
      ${badges ? `<div style="margin-bottom:10px;">${badges}</div>` : ''}
      ${l10 ? `<div style="font-size:13px;color:var(--text-secondary);line-height:1.6;">Last 10: <strong style="color:var(--text-primary);">${l10.wins}W-${l10.draws}D-${l10.losses}L</strong> &middot; Avg Scored: <strong style="color:var(--text-primary);">${l10.avgScored}</strong> &middot; Avg Conceded: <strong style="color:var(--text-primary);">${l10.avgConceded}</strong></div>` : ''}
      ${tbl && tbl.position ? `<div style="font-size:13px;color:var(--text-secondary);margin-top:4px;">Table: <strong style="color:var(--text-primary);">#${tbl.position}</strong> (${tbl.points} pts${tbl.competition ? ` in ${escapeHtml(tbl.competition)}` : ''})</div>` : ''}
      ${s.date ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:6px;">Snapshot: ${escapeHtml(s.date)}</div>` : ''}
    </div>`;
  };
  return `
<h2 style="font-size:20px;font-weight:700;margin-bottom:16px;">Team Form &amp; Performance Snapshot</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-bottom:28px;">
  ${card(home, homeStats)}
  ${card(away, awayStats)}
</div>`;
}

function generateH2hPage(home, away, slug, streaks, league, country, links, archiveCtx) {
  links = links || {};
  archiveCtx = archiveCtx || {};
  const canonicalUrl = `https://winfulltime.com/h2h/${slug}/`;
  const activeStreaks = (streaks || []).filter(s => Number(s.count) > 0 && String(s.text || '').trim());
  const h2hMeetings = archiveCtx.h2h || [];
  const hasFormStats = Boolean(archiveCtx.homeStats || archiveCtx.awayStats);
  const hasMatchupData = activeStreaks.length > 0 || h2hMeetings.length > 0 || hasFormStats || Boolean(links.analysis);
  const metaTitle = fitTitle(h2hMeetings.length > 0
    ? `${home} vs ${away} Head to Head Stats & Matchup History | WinFulltime`
    : `${home} vs ${away} Matchup Stats & Streaks | WinFulltime`, 30, 70);
  const metaDesc = fitDescription(h2hMeetings.length > 0
    ? `${home} vs ${away} head-to-head results (${h2hMeetings.length} recorded meetings), recent team form, and matchup statistics on WinFulltime.`
    : hasMatchupData
      ? `Matchup statistics, recorded team form, and active streaks for ${home} vs ${away} on WinFulltime.`
      : `Matchup page for ${home} vs ${away}. Current matchup-specific data is not available.`, 70, 170);

  const streakItemsHtml = activeStreaks.map(s => `
    <div class="streak-badge" style="background:var(--bg-card);border:1px solid var(--border);border-left:4px solid var(--accent);border-radius:8px;padding:12px 16px;margin-bottom:10px;">
      <span style="font-weight:700;color:var(--accent);font-size:16px;">🔥 ${s.count || 'Long'} Streak</span>
      <p style="margin:4px 0 0;font-size:14px;color:var(--text-secondary);">${escapeHtml(s.text || 'Unbeaten streak recorded in competitive matches.')}</p>
    </div>
  `).join('\n');

  const h2hMeetingsHtml = renderH2hMeetingsHtml(home, away, h2hMeetings, archiveCtx.date);
  const comparisonHtml = renderTeamComparisonHtml(home, away, archiveCtx.homeStats, archiveCtx.awayStats);

  const relatedItems = [];
  if (links.homeTeam) relatedItems.push(`<a href="${links.homeTeam}">${escapeHtml(home)} Team Stats</a>`);
  if (links.awayTeam) relatedItems.push(`<a href="${links.awayTeam}">${escapeHtml(away)} Team Stats</a>`);
  if (links.league) relatedItems.push(`<a href="${links.league}">${escapeHtml(league || 'League')} Predictions</a>`);
  if (links.analysis) relatedItems.push(`<a href="${links.analysis}">Match Analysis</a>`);
  (links.categories || []).forEach(c => relatedItems.push(`<a href="${c.href}">${escapeHtml(c.label)}</a>`));
  const relatedHtml = relatedItems.length
    ? `<h2>Related Pages</h2>\n<div class="related-links">\n  ${relatedItems.join('\n  ')}\n</div>`
    : '';
  const pageHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<script async src="https://www.googletagmanager.com/gtag/js?id=G-HMGZMW9EDP"></script>
<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','G-HMGZMW9EDP');</script>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${metaTitle}</title>
<meta name="description" content="${metaDesc}">
<meta name="robots" content="noindex,follow">
<meta name="keywords" content="${escapeHtml(home)} vs ${escapeHtml(away)}, h2h stats, head to head record, ${escapeHtml(home)} stats, ${escapeHtml(away)} stats">
<meta property="og:title" content="${metaTitle}">
<meta property="og:url" content="${canonicalUrl}">
<meta property="og:description" content="${metaDesc}">
<meta property="og:image" content="https://winfulltime.com/winfulltimelogo.png">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:url" content="${canonicalUrl}">
<meta name="twitter:title" content="${metaTitle}">
<meta name="twitter:description" content="${metaDesc}">
<meta name="twitter:image" content="https://winfulltime.com/winfulltimelogo.png">
<link rel="canonical" href="${canonicalUrl}">
<link rel="icon" href="/icons/icon-192.png" type="image/png">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="manifest" href="/manifest.json">
<meta name="theme-color" content="#ff2448">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/styles.css">
<link rel="stylesheet" href="/app.css?v=11">
<script type="application/ld+json">
${generateH2hBreadcrumbSchema(home, away)}
</script>
<style>
.crumbs{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-secondary);margin:16px 0 24px}
.crumbs a{color:var(--text-secondary);text-decoration:none}
.crumbs a:hover{color:var(--text-primary)}
.matchup-header{background:var(--bg-card);border:1px solid var(--border);border-radius:16px;padding:32px 24px;text-align:center;margin-bottom:32px}
.team-names{display:flex;justify-content:center;align-items:center;gap:24px;font-size:24px;font-weight:800;margin:16px 0}
.vs-badge{background:var(--accent);color:#fff;font-size:14px;padding:4px 12px;border-radius:20px}
.related-links{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}
.related-links a{display:inline-block;background:var(--bg-card);border:1px solid var(--border);border-radius:8px;padding:6px 14px;font-size:13px;font-weight:600;color:var(--text-secondary);text-decoration:none;transition:background 0.15s,color 0.15s}
.related-links a:hover{background:rgba(255,36,72,0.15);color:#fff}
.seo-content{margin-top:48px;border-top:1px solid var(--border);padding-top:32px}
.seo-content h2{font-size:22px;font-weight:700;margin-bottom:16px;color:var(--text-primary)}
.faq-list{display:flex;flex-direction:column;gap:8px}
.faq-item{background:var(--bg-card);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden}
.faq-item summary{padding:16px 20px;font-weight:600;font-size:15px;cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center}
.faq-item summary::after{content:'+';font-size:18px;font-weight:700;color:var(--accent)}
.faq-item[open] summary::after{content:'\\2212'}
.faq-item p{padding:0 20px 16px;font-size:14px;line-height:1.6;color:var(--text-secondary);margin:0}
</style>
<script async src="https://news.google.com/swg/js/v1/publisher.js"></script>
</head>
<body>
<div>
<header>
<div class="header-content">
<div class="logo"><a href="/" class="logo"><img src="/winfulltimelogo.png" alt="WinFulltime" class="logo-icon" width="28" height="28">Win<span>Fulltime</span></a></div>
<button class="hamburger" id="hamburger" aria-label="Menu"><span></span><span></span><span></span></button>
<nav id="nav">
<a href="/">Home</a>
<a href="/ticket-builder.html">Sporty Code Generator</a>
<a href="/best-picks.html">Best Picks</a>
<a href="/author-picks.html">H2H Picks</a>
<a href="/blog/">Blog</a>
</nav>
</div>
</header>
<main class="container">
<nav class="crumbs" aria-label="Breadcrumb">
  <a href="/">Home</a><span>/</span>
  <a href="/predictions/1x2">Predictions</a><span>/</span>
  <span aria-current="page">${escapeHtml(home)} vs ${escapeHtml(away)} H2H</span>
</nav>

<div class="matchup-header">
<div style="font-size:13px;color:var(--text-secondary);text-transform:uppercase;letter-spacing:1px;font-weight:600;">Matchup Information</div>
  <h1 class="team-names" style="margin:0;">
    <div>${links.homeTeam ? `<a href="${links.homeTeam}" style="color:var(--text-primary);text-decoration:none;">${escapeHtml(home)}</a>` : escapeHtml(home)}</div>
    <div class="vs-badge">VS</div>
    <div>${links.awayTeam ? `<a href="${links.awayTeam}" style="color:var(--text-primary);text-decoration:none;">${escapeHtml(away)}</a>` : escapeHtml(away)}</div>
  </h1>
  ${links.league && league ? `<p style="color:var(--text-secondary);margin:0;font-size:14px;"><a href="${links.league}" style="color:var(--accent);text-decoration:none;">${escapeHtml(league)}</a></p>` : ''}
  ${links.analysis ? `<a href="${links.analysis}" style="display:inline-block;margin-top:16px;background:var(--accent);color:#fff;padding:10px 24px;border-radius:8px;font-weight:700;font-size:14px;text-decoration:none;">View Full Match Analysis &rarr;</a>` : ''}
</div>

${h2hMeetingsHtml}

${comparisonHtml}

${streakItemsHtml ? `<h2 style="font-size:20px;font-weight:700;margin-bottom:16px;">Currently Recorded Streaks</h2>
<div class="streaks-list" style="margin-bottom:32px;">
  ${streakItemsHtml}
</div>` : (h2hMeetingsHtml || comparisonHtml ? '' : `<h2 style="font-size:20px;font-weight:700;margin-bottom:16px;">Currently Recorded Streaks</h2>
<div class="streaks-list" style="margin-bottom:32px;">
  <p style="color:var(--text-secondary);">No current matchup-specific data is available.</p>
</div>`)}

<section class="seo-content">
<h2>About ${escapeHtml(home)} vs ${escapeHtml(away)} Matchup</h2>
<p style="color:var(--text-secondary);line-height:1.7;margin-bottom:20px;">
${h2hMeetings.length > 0
  ? `This page summarizes ${h2hMeetings.length} recorded head-to-head meeting${h2hMeetings.length === 1 ? '' : 's'} and team performance metrics for ${escapeHtml(home)} vs ${escapeHtml(away)}.`
  : `This page shows matchup-specific statistics and recent streaks available in WinFulltime's fixture data for ${escapeHtml(home)} vs ${escapeHtml(away)}.`}
 ${links.analysis ? `For full match predictions and probability breakdowns, view the <a href="${links.analysis}" style="color:var(--accent);">match analysis page</a>.` : ''}
</p>

${relatedHtml}
</section>
</main>
<footer>
<div class="footer-content">
<p style="text-align:center;color:var(--text-secondary);font-size:13px;">&copy; ${new Date().getFullYear()} WinFulltime. All rights reserved.</p>
</div>
</footer>
</div>
</body>
</html>`;

  return hasMatchupData && bakedPlainLength(pageHtml, `/h2h/${slug}/`) >= 1800
    ? pageHtml.replace(/<meta name="robots" content="noindex,follow">/i, '<meta name="robots" content="index, follow">')
    : pageHtml;
}

function loadAnalysisLinksMap() {
  const rawMap = new Map();
  const normMap = new Map();
  try {
    if (fs.existsSync(ANALYSIS_LINKS_FILE)) {
      const links = JSON.parse(fs.readFileSync(ANALYSIS_LINKS_FILE, 'utf8'));
      Object.keys(links).forEach(key => {
        const parts = key.split('|');
        if (parts.length !== 2) return;
        rawMap.set(key, links[key]);
        normMap.set(analysisSlugifyTeam(parts[0]) + '|' + analysisSlugifyTeam(parts[1]), links[key]);
      });
    }
  } catch (e) {
    console.warn('[h2h-pages] Failed to read analysis links:', e.message);
  }
  return { rawMap, normMap };
}

function listDirSlugs(dir) {
  const set = new Set();
  try {
    if (fs.existsSync(dir)) {
      fs.readdirSync(dir).forEach(entry => {
        const full = path.join(dir, entry);
        if (fs.statSync(full).isDirectory()) set.add(entry);
      });
    }
  } catch (e) {}
  return set;
}

function findAnalysisLink(home, away, analysisLinks) {
  const h = home.trim().toLowerCase();
  const a = away.trim().toLowerCase();
  const direct = analysisLinks.rawMap.get(h + '|' + a);
  if (direct) return direct;
  const reverse = analysisLinks.rawMap.get(a + '|' + h);
  if (reverse) return reverse;
  const normDirect = analysisLinks.normMap.get(analysisSlugifyTeam(home) + '|' + analysisSlugifyTeam(away));
  if (normDirect) return normDirect;
  return analysisLinks.normMap.get(analysisSlugifyTeam(away) + '|' + analysisSlugifyTeam(home)) || '';
}

function isRecentH2hDate(dateKey, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return false;
  const date = Date.parse(dateKey + 'T00:00:00Z');
  if (!Number.isFinite(date)) return false;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daysOld = Math.round((today - date) / 86400000);
  return daysOld >= -2 && daysOld <= 7;
}

function scanMatrixMarkets() {
  const map = new Map();
  try {
    if (fs.existsSync(PREDICTIONS_OUTPUT_DIR)) {
      fs.readdirSync(PREDICTIONS_OUTPUT_DIR).forEach(leagueDir => {
        if (leagueDir === 'league') return;
        const leaguePath = path.join(PREDICTIONS_OUTPUT_DIR, leagueDir);
        if (!fs.statSync(leaguePath).isDirectory()) return;
        const markets = new Set();
        fs.readdirSync(leaguePath).forEach(m => {
          if (fs.statSync(path.join(leaguePath, m)).isDirectory()) markets.add(m);
        });
        if (markets.size) map.set(leagueDir, markets);
      });
    }
  } catch (e) {}
  return map;
}

function buildCategoryLinks(leagueSlug, matrixMarkets) {
  const markets = matrixMarkets.get(leagueSlug);
  if (!markets) return [];
  return CATEGORY_KEYS
    .map(k => DATA_KEY_TO_MARKET[k])
    .filter(m => markets.has(m))
    .map(m => ({ href: `/predictions/${leagueSlug}/${m}/`, label: MARKET_LABELS[m] }));
}

function main() {
  const matchupsMap = new Map();
  const existingH2hSlugs = listDirSlugs(OUTPUT_DIR);
  const rawPairs = [];

  // Load from H2H cache file
  if (fs.existsSync(H2H_CACHE_FILE)) {
    try {
      const raw = fs.readFileSync(H2H_CACHE_FILE, 'utf8');
      const h2hData = JSON.parse(raw);
      const datesObj = h2hData.dates || {};

      Object.keys(datesObj).sort().reverse().forEach(dateKey => {
        const matchesArr = datesObj[dateKey] || [];
        matchesArr.forEach(m => {
          const home = (m.home || '').trim();
          const away = (m.away || '').trim();
          const ch = canonicalName(home);
          const ca = canonicalName(away);
          rawPairs.push([home, away]);
          const slug = matchupSlug(ch, ca);
          if (!slug) return;

          if (!matchupsMap.has(slug)) {
            matchupsMap.set(slug, {
              home: ch,
              away: ca,
              slug,
              // The cache is historical. Only treat recent snapshots as active
              // so expired fixture streaks do not remain presented as current.
              streaks: isRecentH2hDate(dateKey) ? (m.streaks || []) : [],
              league: m.league || '',
              country: m.country || ''
            });
          }
        });
      });
    } catch (e) {
      console.warn('[h2h-pages] Failed to read H2H cache:', e.message);
    }
  }

  // Load from predictions file (prefer public/data/predictions.json if fresher)
  const predSource = fs.existsSync(PUBLIC_PREDICTIONS_FILE) ? PUBLIC_PREDICTIONS_FILE : PREDICTIONS_FILE;
  if (fs.existsSync(predSource)) {
    try {
      const raw = fs.readFileSync(predSource, 'utf8');
      const predData = JSON.parse(raw);
      const matchesArr = predData.matches || [];

      matchesArr.forEach(m => {
        const home = (m.home || (m.match ? m.match.split('-')[0] : '')).trim();
        const away = (m.away || (m.match ? m.match.split('-')[1] : '')).trim();
        const ch = canonicalName(home);
        const ca = canonicalName(away);
        rawPairs.push([home, away]);
        const slug = matchupSlug(ch, ca);
        if (!slug) return;

        if (!matchupsMap.has(slug)) {
          matchupsMap.set(slug, {
            home: ch,
            away: ca,
            slug,
            streaks: [],
            league: m.league || '',
            country: m.country || ''
          });
        }
      });
    } catch (e) {
      console.warn('[h2h-pages] Failed to read predictions cache:', e.message);
    }
  }

  // Restore historically-indexed H2H pages so a full redeploy never orphans a
  // URL Google already has indexed. Canonicalized so variant spellings rejoin
  // their canonical matchup instead of surviving as duplicates.
  loadH2hRegistry().forEach(item => {
    if (!item || !item.home || !item.away) return;
    const ch = canonicalName(item.home);
    const ca = canonicalName(item.away);
    rawPairs.push([item.home, item.away]);
    const slug = matchupSlug(ch, ca);
    if (!slug || matchupsMap.has(slug)) return;
    matchupsMap.set(slug, { home: ch, away: ca, slug, streaks: [], league: '', country: '' });
  });

  const finalMatchups = new Map();
  const keyToTarget = new Map();

  // Group deployed H2H dirs by canonical matchup: variant spellings of the same
  // two teams (e.g. club-brugge-kv-vs-kortrijk) collapse onto ONE existing URL.
  // Reversed-orientation matchups are different keys and never merged.
  const variantMap = aliasVariantSlugs();
  const deployedByKey = new Map();
  const exactCanonical = new Map();
  existingH2hSlugs.forEach(slug => {
    const parts = slug.split('-vs-');
    if (parts.length !== 2) return;
    const key = `${variantMap.get(parts[0]) || parts[0]}-vs-${variantMap.get(parts[1]) || parts[1]}`;
    if (key === slug) exactCanonical.set(key, slug);
    if (!deployedByKey.has(key)) deployedByKey.set(key, []);
    deployedByKey.get(key).push(slug);
  });
  // Prefer the canonical URL when it already exists; otherwise reuse the variant
  // dir the caches/registry mention most often (ties -> alphabetical) so we never
  // mint a NEW url when a deployed one already covers the same matchup.
  const rawCount = new Map();
  rawPairs.forEach(([h, a]) => {
    if (!h || !a) return;
    const s = matchupSlug(h, a);
    if (s && existingH2hSlugs.has(s)) rawCount.set(s, (rawCount.get(s) || 0) + 1);
  });
  const targetMap = new Map();
  deployedByKey.forEach((slugs, key) => {
    if (exactCanonical.has(key)) { targetMap.set(key, exactCanonical.get(key)); return; }
    targetMap.set(key, slugs.slice().sort((x, y) => ((rawCount.get(y) || 0) - (rawCount.get(x) || 0)) || x.localeCompare(y))[0]);
  });
  matchupsMap.forEach((item, desired) => {
    const target = targetMap.get(desired) || desired;
    if (!finalMatchups.has(target)) finalMatchups.set(target, { ...item, slug: target });
    keyToTarget.set(desired, target);
  });

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const analysisLinks = loadAnalysisLinksMap();
  const archiveData = loadArchiveH2hData();
  const teamSlugs = listDirSlugs(TEAMS_OUTPUT_DIR);
  const leagueHubSlugs = listDirSlugs(LEAGUE_OUTPUT_DIR);
  const matrixMarkets = scanMatrixMarkets();
  let generated = 0;

  finalMatchups.forEach(item => {
    const teamHomeSlug = slugifyTeam(item.home);
    const teamAwaySlug = slugifyTeam(item.away);
    const canonicalSlug = matchupSlug(item.home, item.away);
    const reverseSlug = matchupSlug(item.away, item.home);
    const archived = archiveData.bySlug.get(item.slug) ||
      archiveData.bySlug.get(canonicalSlug) ||
      archiveData.bySlug.get(reverseSlug) ||
      null;
    const effectiveLeague = item.league || (archived && archived.league) || '';
    const effectiveCountry = item.country || (archived && archived.country) || '';
    const leagueSlug = slugifyLeague(effectiveLeague);
    const links = {
      homeTeam: teamHomeSlug && teamSlugs.has(teamHomeSlug) ? `/teams/${teamHomeSlug}/` : '',
      awayTeam: teamAwaySlug && teamSlugs.has(teamAwaySlug) ? `/teams/${teamAwaySlug}/` : '',
      analysis: findAnalysisLink(item.home, item.away, analysisLinks),
      league: leagueSlug && leagueHubSlugs.has(leagueSlug) ? `/predictions/league/${leagueSlug}/` : '',
      categories: buildCategoryLinks(leagueSlug, matrixMarkets)
    };
    const forwardArchived = archiveData.bySlug.get(item.slug) || archiveData.bySlug.get(canonicalSlug) || null;
    const homeStats = (forwardArchived && (forwardArchived.homeForm || forwardArchived.homeLast10 || forwardArchived.homeTable))
      ? { date: forwardArchived.date, form: forwardArchived.homeForm, last10: forwardArchived.homeLast10, table: forwardArchived.homeTable }
      : (archiveData.byTeam.get(teamHomeSlug) || null);
    const awayStats = (forwardArchived && (forwardArchived.awayForm || forwardArchived.awayLast10 || forwardArchived.awayTable))
      ? { date: forwardArchived.date, form: forwardArchived.awayForm, last10: forwardArchived.awayLast10, table: forwardArchived.awayTable }
      : (archiveData.byTeam.get(teamAwaySlug) || null);
    const archiveCtx = {
      h2h: (archived && archived.h2h) || [],
      date: (archived && archived.date) || '',
      homeStats,
      awayStats
    };
    const pageHtml = generateH2hPage(item.home, item.away, item.slug, item.streaks, effectiveLeague, effectiveCountry, links, archiveCtx);
    const dir = path.join(OUTPUT_DIR, item.slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), pageHtml);
    generated++;
  });

  let retained = 0;
  listDirSlugs(OUTPUT_DIR).forEach(slug => {
    if (finalMatchups.has(slug)) return;
    if (!fs.existsSync(path.join(OUTPUT_DIR, slug, 'index.html'))) return;
    retained++;
    // Same-orientation variant spelling (e.g. club-brugge-kv-vs-kortrijk): keep
    // the URL working but consolidate onto its canonical matchup page. A
    // reversed-orientation matchup is a DIFFERENT, legitimate page - untouched.
    const parts = slug.split('-vs-');
    if (parts.length === 2) {
      const key = `${variantMap.get(parts[0]) || parts[0]}-vs-${variantMap.get(parts[1]) || parts[1]}`;
      const target = keyToTarget.get(key);
      if (target && target !== slug) {
        deprecatePage(path.join(OUTPUT_DIR, slug, 'index.html'), `https://winfulltime.com/h2h/${target}/`);
      }
    }
  });
  if (retained) console.log(`[h2h-pages] Retained ${retained} previously published H2H directories`);

  console.log(`[h2h-pages] Prerendered ${generated} Evergreen H2H Pages under ${OUTPUT_DIR}`);

  saveH2hRegistry([...finalMatchups.values()].map(v => ({ home: v.home, away: v.away })));

  try { require('./update-sitemap').main(); } catch (e) { console.error('[h2h-pages] Sitemap refresh failed:', e.message); }
}

if (require.main === module) main();

module.exports = { main, matchupSlug };
