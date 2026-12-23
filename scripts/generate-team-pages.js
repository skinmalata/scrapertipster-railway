'use strict';

const fs = require('fs');
const path = require('path');
const { escapeHtml, slugifyTeam, matchupSlug, wrapPage } = require('./lib/layout');
const { canonicalName, aliasVariantSlugs, deprecatePage } = require('./lib/team-aliases');
const { applyLayoutToHtml } = require('../src/templates/layout');
const { fitTitlePlain, fitDescriptionPlain } = require('./lib/seo-text');

const PUBLIC_PREDICTIONS_FILE = path.join(__dirname, '..', 'public', 'data', 'predictions.json');
const PREDICTIONS_FILE = path.join(__dirname, '..', 'predictions-cache.json');
const H2H_CACHE_FILE = path.join(__dirname, '..', 'h2h-unbeaten-cache.json');
const RESULTS_FILE = path.join(__dirname, '..', 'results-cache.json');
const OUTPUT_DIR = path.join(__dirname, '..', 'public', 'teams');
const H2H_OUTPUT_DIR = path.join(__dirname, '..', 'public', 'h2h');
const ANALYSIS_LINKS_FILE = path.join(__dirname, '..', 'public', 'data', 'analysis-links.json');
const ANALYSIS_ARCHIVE_FILE = path.join(__dirname, '..', 'data', 'analysis-archive.json');
const TEAM_STATS_FILE = path.join(__dirname, '..', 'team-stats-cache.json');
const TEAM_REGISTRY_FILE = path.join(__dirname, '..', 'data', 'team-registry.json');
const MAX_TEAM_STATS_AGE_DAYS = 90;
const RECENT_STREAK_DAYS = 7;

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

function isRecentMatchDate(dateKey, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return false;
  const date = Date.parse(dateKey + 'T00:00:00Z');
  if (!Number.isFinite(date)) return false;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daysOld = Math.round((today - date) / 86400000);
  return daysOld >= -2 && daysOld <= RECENT_STREAK_DAYS;
}

function isUpcomingMatchDate(dateKey, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return false;
  const date = Date.parse(dateKey + 'T00:00:00Z');
  if (!Number.isFinite(date)) return false;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daysAhead = Math.round((date - today) / 86400000);
  return daysAhead >= 0 && daysAhead <= 45;
}

function addVote(votes, value) {
  const key = String(value || '').trim();
  if (!key) return;
  votes.set(key, (votes.get(key) || 0) + 1);
}

function consensus(votes, minimumShare = 0.75) {
  if (!votes || votes.size === 0) return '';
  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = ranked.reduce((sum, item) => sum + item[1], 0);
  if (total < 2 || ranked[0][1] / total < minimumShare) return '';
  return ranked[0][0];
}

function normalizeLabel(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// Accumulates every team name ever seen so team profile pages survive a full
// GitHub Pages redeploy (which replaces the entire site each run). Without this
// a team that drops out of the daily scrape loses its indexed URL -> 404.
function loadTeamRegistry() {
  try {
    if (fs.existsSync(TEAM_REGISTRY_FILE)) {
      const arr = JSON.parse(fs.readFileSync(TEAM_REGISTRY_FILE, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    }
  } catch (e) {
    console.warn('[team-pages] Failed to read team registry:', e.message);
  }
  return [];
}

function saveTeamRegistry(names) {
  try {
    fs.mkdirSync(path.dirname(TEAM_REGISTRY_FILE), { recursive: true });
    const registryTemp = TEAM_REGISTRY_FILE + '.tmp';
    fs.writeFileSync(registryTemp, JSON.stringify([...new Set(names)].sort(), null, 2));
    fs.renameSync(registryTemp, TEAM_REGISTRY_FILE);
  } catch (e) {
    console.warn('[team-pages] Failed to write team registry:', e.message);
  }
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
    console.warn('[team-pages] Failed to read analysis links:', e.message);
  }
  return { rawMap, normMap };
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

function hasNonEmptyLast10(last10) {
  return !!(last10 && (Number(last10.wins) + Number(last10.draws) + Number(last10.losses)) > 0);
}

function loadRecentResultsByTeam() {
  const byTeam = new Map();
  if (!fs.existsSync(RESULTS_FILE)) return byTeam;
  try {
    const data = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
    Object.keys(data || {}).sort().reverse().forEach(dateKey => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return;
      const day = data[dateKey];
      const matches = Array.isArray(day) ? day : (day && Array.isArray(day.matches) ? day.matches : []);
      matches.forEach(m => {
        if (!m) return;
        const parts = (m.home && m.away)
          ? [m.home, m.away]
          : String(m.match || '').split(/\s+-\s+|\s+vs\s+/i);
        if (parts.length !== 2) return;
        const scoreStr = String(m.score || m.result || '');
        const sm = scoreStr.match(/(\d+)\s*[-:]\s*(\d+)/);
        if (!sm) return;
        const hg = parseInt(sm[1], 10);
        const ag = parseInt(sm[2], 10);
        const home = canonicalName(parts[0].trim());
        const away = canonicalName(parts[1].trim());
        const pushResult = (team, opp, gf, ga) => {
          const slug = slugifyTeam(team);
          if (!slug) return;
          if (!byTeam.has(slug)) byTeam.set(slug, []);
          const list = byTeam.get(slug);
          if (list.length < 8) {
            list.push({
              date: dateKey,
              opponent: opp,
              score: gf + '-' + ga,
              result: gf > ga ? 'W' : gf === ga ? 'D' : 'L'
            });
          }
        };
        pushResult(home, away, hg, ag);
        pushResult(away, home, ag, hg);
      });
    });
  } catch (e) {
    console.warn('[team-pages] Failed to read results cache:', e.message);
  }
  return byTeam;
}

function loadArchiveTeamStatsMap() {
  const map = new Map();
  if (!fs.existsSync(ANALYSIS_ARCHIVE_FILE)) return map;
  try {
    const rows = JSON.parse(fs.readFileSync(ANALYSIS_ARCHIVE_FILE, 'utf8'));
    if (!Array.isArray(rows)) return map;
    rows.forEach(row => {
      if (!row || !row.analysis) return;
      const a = row.analysis;
      const date = String(row.date || '');
      const assignSide = (rawName, form, last10, tbl) => {
        const name = canonicalName(rawName);
        const slug = slugifyTeam(name);
        if (!slug) return;
        const hasLast10 = hasNonEmptyLast10(last10);
        const hasTbl = !!(tbl && (tbl.position || tbl.played || tbl.points));
        if (!form && !hasLast10 && !hasTbl) return;
        const prev = map.get(slug);
        if (!prev || date > prev.asOfDate) {
          map.set(slug, {
            name,
            slug,
            league: (tbl && tbl.competition) || row.league || '',
            country: row.country || '',
            table: hasTbl ? {
              position: tbl.position || null,
              played: tbl.played,
              points: tbl.points,
              league: tbl.competition || row.league || ''
            } : null,
            form: form || '',
            record: hasLast10 ? {
              wins: Number(last10.wins) || 0,
              draws: Number(last10.draws) || 0,
              losses: Number(last10.losses) || 0,
              avgScored: Number(last10.avgScored) || 0,
              avgConceded: Number(last10.avgConceded) || 0
            } : null,
            recent: [],
            asOfDate: date
          });
        }
      };
      if (row.home) assignSide(row.home, a.homeForm, a.homeLast10, a.homeLeagueTable);
      if (row.away) assignSide(row.away, a.awayForm, a.awayLast10, a.awayLeagueTable);
    });
  } catch (e) {
    console.warn('[team-pages] Failed to read analysis archive for team fallback:', e.message);
  }
  return map;
}

function loadTeamStatsMap() {
  const map = loadArchiveTeamStatsMap();
  const recentByTeam = loadRecentResultsByTeam();
  recentByTeam.forEach((recent, slug) => {
    if (map.has(slug)) {
      map.get(slug).recent = recent;
    } else if (recent.length > 0) {
      map.set(slug, {
        slug,
        league: '',
        country: '',
        table: null,
        form: recent.slice(0, 5).map(r => r.result).reverse().join(''),
        record: null,
        recent,
        asOfDate: recent[0].date || ''
      });
    }
  });
  try {
    if (fs.existsSync(TEAM_STATS_FILE)) {
      const data = JSON.parse(fs.readFileSync(TEAM_STATS_FILE, 'utf8'));
      const fallbackTime = Date.parse(data.cacheTime || '') || 0;
      const teams = (data && data.teams) || {};
      Object.keys(teams).forEach(slug => {
        const entry = teams[slug];
        if (!entry || typeof entry !== 'object') return;
        const entryTime = Date.parse(entry.updatedAt || '') || fallbackTime;
        const ageDays = (Date.now() - entryTime) / 86400000;
        if (!Number.isFinite(entryTime) || ageDays < -2 || ageDays > MAX_TEAM_STATS_AGE_DAYS) return;
        const canonicalSlug = slugifyTeam(canonicalName(entry.name || slug)) || slug;
        const asOfDate = new Date(entryTime).toISOString().slice(0, 10);
        const enriched = Object.assign({}, entry, { asOfDate });
        if ((!enriched.recent || !enriched.recent.length) && recentByTeam.has(canonicalSlug)) {
          enriched.recent = recentByTeam.get(canonicalSlug);
        }
        map.set(canonicalSlug, enriched);
        if (slug !== canonicalSlug) map.set(slug, enriched);
      });
    }
  } catch (e) {
    console.warn('[team-pages] Failed to read team stats cache:', e.message);
  }
  return map;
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

const h2hIndexability = new Map();
function isIndexableH2h(slug) {
  if (h2hIndexability.has(slug)) return h2hIndexability.get(slug);
  const file = path.join(H2H_OUTPUT_DIR, slug, 'index.html');
  let indexable = false;
  try {
    if (fs.existsSync(file)) {
      const html = fs.readFileSync(file, 'utf8');
      indexable = !/<meta\s+name=["']robots["'][^>]*noindex/i.test(html);
    }
  } catch (e) {}
  h2hIndexability.set(slug, indexable);
  return indexable;
}

function slugifyLeague(name) {
  if (!name) return '';
  let s = String(name).toLowerCase().trim();
  s = s.replace(/^[\w]+\s*-\s*/i, '');
  s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || '';
}

function teamStatsHtml(stats, ctx) {
  if (!stats) return '';
  const formBadges = String(stats.form || '').split('').map(l => {
    const color = l === 'W' ? '#2AD572' : l === 'L' ? '#FF4646' : '#FFD908';
    return `<span style="display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;background:${color};color:#111;font-weight:800;font-size:13px;margin-right:6px;">${l}</span>`;
  }).join('');

  const table = stats.table || {};
  const record = stats.record || {};
  const rows = [];
  if (table.position) {
    rows.push({ label: 'League Position', value: `${table.position}${table.position === 1 ? 'st' : table.position === 2 ? 'nd' : table.position === 3 ? 'rd' : 'th'} ${table.league ? `in ${table.league}` : ''}` });
  }
  if (typeof table.played === 'number') rows.push({ label: 'Matches Played', value: String(table.played) });
  if (typeof table.points === 'number') rows.push({ label: 'Points', value: String(table.points) });
  if (typeof record.wins === 'number') rows.push({ label: 'Last 10 Record', value: `${record.wins}W-${record.draws}D-${record.losses}L` });
  if (typeof record.avgScored === 'number') rows.push({ label: 'Goals Scored (avg)', value: String(record.avgScored) });
  if (typeof record.avgConceded === 'number') rows.push({ label: 'Goals Conceded (avg)', value: String(record.avgConceded) });

  const recentRows = (stats.recent || []).slice(0, 6).map(r => {
    const oppSlug = slugifyTeam(r.opponent);
    const oppLink = ctx.teamExists && ctx.teamExists(oppSlug)
      ? `<a href="/teams/${oppSlug}/" style="color:var(--text-primary);text-decoration:none;">${escapeHtml(r.opponent)}</a>`
      : escapeHtml(r.opponent);
    const badgeColor = r.result === 'W' ? '#2AD572' : r.result === 'L' ? '#FF4646' : '#FFD908';
    return `
      <div style="display:flex;justify-content:space-between;align-items:center;background:var(--bg-card);border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin-bottom:6px;font-size:13px;">
        <span style="color:var(--text-secondary);min-width:74px;">${escapeHtml(r.date || '')}</span>
        <span style="flex:1;font-weight:600;color:var(--text-primary);">${oppLink}</span>
        <span style="font-weight:800;color:var(--text-primary);margin:0 12px;">${escapeHtml(r.score || '')}</span>
        <span style="color:${badgeColor};font-weight:800;width:16px;text-align:center;">${r.result}</span>
      </div>`;
  }).join('\n');

  return `
<h2 style="font-size:20px;font-weight:700;margin:24px 0 16px;">Team Statistics &amp; Recent Form</h2>
<div style="background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:18px 20px;margin-bottom:20px;">
  ${formBadges ? `<div style="margin-bottom:16px;">${formBadges}</div>` : ''}
  <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;">
    ${rows.map(r => `
      <div>
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.5px;color:var(--text-secondary);margin-bottom:2px;">${escapeHtml(r.label)}</div>
        <div style="font-size:15px;font-weight:700;color:var(--text-primary);">${escapeHtml(r.value)}</div>
      </div>`).join('\n')}
  </div>
  ${stats.asOfDate ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:12px;">Recorded as of ${escapeHtml(stats.asOfDate)}</div>` : ''}
</div>
${recentRows ? `<div>${recentRows}</div>` : ''}`;
}

function generateTeamPage(teamName, teamSlug, teamData, ctx) {
  ctx = ctx || {};
  const canonicalUrl = `https://winfulltime.com/teams/${teamSlug}/`;
  const leagueSlug = slugifyLeague(teamData.league || '');
  const leagueName = teamData.league || '';
  const countryLabel = teamData.country ? ` \u2022 ${teamData.country}` : '';

  const metaTitle = fitTitlePlain(`${teamName} Betting Tips, Stats & Predictions | WinFulltime`, 30, 70);
  const upcomingCount = (teamData.upcoming || []).length;
  const streakCount = (teamData.streaks || []).length;
  const hasStats = !!(teamData.stats && (teamData.stats.table || teamData.stats.recent || teamData.stats.form));
  const metaDesc = fitDescriptionPlain(upcomingCount > 0
    ? `${teamName} upcoming football fixtures and WinFulltime prediction picks.${teamData.league ? ` Competition: ${teamData.league}.` : ''}${hasStats && teamData.stats.form ? ` Recent form: ${teamData.stats.form}.` : ''} ${upcomingCount} upcoming fixture${upcomingCount !== 1 ? 's' : ''}.${streakCount > 0 ? ` ${streakCount} current streak${streakCount !== 1 ? 's' : ''} tracked.` : ''}`
    : hasStats
      ? `${teamName} recent football form and team statistics${teamData.league ? ` for ${teamData.league}` : ''}.`
      : `${teamName} team page with current matchup signals when available.`, 70, 170);

  const upcomingCardsHtml = (teamData.upcoming || []).map(m => {
    const homeSlug = slugifyTeam(m.home);
    const awaySlug = slugifyTeam(m.away);
    const homeTeamLink = ctx.teamExists && ctx.teamExists(homeSlug)
      ? `<a href="/teams/${homeSlug}/" style="color:var(--text-primary);text-decoration:none;">${escapeHtml(m.home)}</a>`
      : escapeHtml(m.home);
    const awayTeamLink = ctx.teamExists && ctx.teamExists(awaySlug)
      ? `<a href="/teams/${awaySlug}/" style="color:var(--text-primary);text-decoration:none;">${escapeHtml(m.away)}</a>`
      : escapeHtml(m.away);
    const analysisUrl = ctx.analysisUrl ? ctx.analysisUrl(m.home, m.away) : '';
    const competitionLabel = m.leagueLabel ? ` | ${escapeHtml(m.leagueLabel)}` : '';
    return `
    <div class="match-card" style="background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:16px;margin-bottom:12px;">
      <div style="font-size:12px;color:var(--text-secondary);margin-bottom:6px;">\u23f1 ${escapeHtml(m.time || 'TBD')}${competitionLabel}</div>
      <div style="font-weight:700;font-size:16px;">
        ${homeTeamLink}
         vs
        ${awayTeamLink}
      </div>
      <div style="margin-top:10px;display:flex;justify-content:space-between;align-items:center;">
        <span style="background:rgba(255,36,72,0.15);color:var(--accent);padding:4px 10px;border-radius:6px;font-weight:700;font-size:13px;">Tip: ${escapeHtml(m.tip || '1X2')}</span>
        ${analysisUrl ? `<a href="${analysisUrl}" style="color:var(--accent);font-size:12px;text-decoration:none;font-weight:600;">View Analysis &rarr;</a>` : ''}
      </div>
    </div>`;
  }).join('\n') || `<p style="color:var(--text-secondary);">No upcoming ${escapeHtml(teamName)} fixtures scheduled today.</p>`;

  const h2hRecordsHtml = (teamData.h2hRecords || []).map(r => `
    <div style="display:flex;justify-content:space-between;align-items:center;background:var(--bg-card);border:1px solid var(--border);border-radius:12px;padding:14px 16px;margin-bottom:10px;">
      <span style="font-weight:600;font-size:15px;color:var(--text-primary);">${escapeHtml(r.opponent)}</span>
      <a href="${r.href}" style="color:var(--accent);font-size:13px;font-weight:600;text-decoration:none;">H2H Stats &rarr;</a>
    </div>`).join('\n');

  const streaksHtml = (teamData.streaks || []).map(s => `
    <div style="background:var(--bg-card);border:1px solid var(--border);border-left:4px solid var(--accent);border-radius:8px;padding:12px 16px;margin-bottom:10px;">
      <span style="font-weight:700;color:var(--accent);font-size:14px;">\ud83d\udd25 ${s.count} Match Streak</span>
      <p style="margin:4px 0 0;font-size:13px;color:var(--text-secondary);">${escapeHtml(s.text)}</p>
    </div>
  `).join('\n');

  const schemaJson = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'SportsTeam',
    name: teamName,
    sport: 'Soccer',
    url: canonicalUrl,
    ...(teamData.league ? { memberOf: { '@type': 'SportsOrganization', name: teamData.league } } : {})
  }, null, 2);


  const pageCss = `.team-hero{background:var(--bg-card);border:1px solid var(--border);border-radius:16px;padding:32px 24px;text-align:center;margin-bottom:32px}`;

  const leagueLink = !leagueName ? ''
    : leagueSlug
    ? `<a href="/predictions/league/${leagueSlug}/" style="color:var(--accent);text-decoration:none;font-weight:600;">${escapeHtml(leagueName)}</a>`
    : escapeHtml(leagueName);

  const body = `
<div class="team-hero">
<h1 style="font-size:28px;font-weight:800;margin-bottom:8px;">${escapeHtml(teamName)}</h1>
${leagueLink || countryLabel ? `<p style="color:var(--text-secondary);margin:0;font-size:14px;">${leagueLink}${countryLabel}</p>` : ''}
</div>

${streaksHtml ? `<h2 style="font-size:20px;font-weight:700;margin-bottom:16px;">Active Streaks &amp; Form</h2>${streaksHtml}` : ''}

${teamStatsHtml(teamData.stats, ctx)}

<h2 style="font-size:20px;font-weight:700;margin:24px 0 16px;">Upcoming Fixtures &amp; Predictions</h2>
<div>
  ${upcomingCardsHtml}
</div>

${h2hRecordsHtml ? `<h2 style="font-size:20px;font-weight:700;margin:24px 0 16px;">Head-to-Head Records</h2>\n<div>\n  ${h2hRecordsHtml}\n</div>` : ''}
`;

  const html = wrapPage({
    title: metaTitle,
    description: metaDesc,
    keywords: `${escapeHtml(teamName)} betting tips, ${escapeHtml(teamName)} stats, ${escapeHtml(teamName)} predictions, ${escapeHtml(leagueName)} ${escapeHtml(teamName)}`,
    canonicalUrl,
    schemaJson,
    pageCss,
    breadcrumbs: [
      { href: '/', label: 'Home' },
      ...(leagueSlug ? [{ href: `/predictions/league/${leagueSlug}/`, label: leagueName }] : []),
      { label: teamName }
    ],
    body
  });
  const hasSubstantiveData = upcomingCount > 0 || hasStats || streakCount > 0 || ((teamData.h2hRecords || []).length > 0 && Boolean(teamData.league));
  return hasSubstantiveData && bakedPlainLength(html, `/teams/${teamSlug}/`) >= 1200
    ? html
    : html.replace('<meta name="robots" content="index, follow">', '<meta name="robots" content="noindex,follow">');
}

function main() {
  const teamsMap = new Map();
  const h2hSlugs = listDirSlugs(H2H_OUTPUT_DIR);

  function getOrCreateTeam(name) {
    const canonical = canonicalName(name);
    const slug = slugifyTeam(canonical);
    if (!slug) return null;
    if (!teamsMap.has(slug)) {
      teamsMap.set(slug, {
        name: canonical,
        slug,
        league: '',
        country: '',
        leagueVotes: new Map(),
        countryVotes: new Map(),
        upcoming: [],
        streaks: [],
        h2hRecords: []
      });
    }
    return teamsMap.get(slug);
  }

  function addH2hRecord(teamName, opponent) {
    const t = getOrCreateTeam(teamName);
    if (!t) return;
    const opp = canonicalName(opponent);
    const s1 = matchupSlug(t.name, opp);
    const s2 = matchupSlug(opp, t.name);
    const href = s1 && h2hSlugs.has(s1) && isIndexableH2h(s1) ? `/h2h/${s1}/`
      : s2 && h2hSlugs.has(s2) && isIndexableH2h(s2) ? `/h2h/${s2}/` : '';
    if (!href) return;
    const key = opp.toLowerCase();
    if (!t.h2hRecords.some(r => r.opponent.toLowerCase() === key)) {
      t.h2hRecords.push({ opponent: opp, href });
    }
  }

  // Load predictions file (prefer public/data/predictions.json if present)
  const predSource = fs.existsSync(PUBLIC_PREDICTIONS_FILE) ? PUBLIC_PREDICTIONS_FILE : PREDICTIONS_FILE;
  if (fs.existsSync(predSource)) {
    try {
      const predData = JSON.parse(fs.readFileSync(predSource, 'utf8'));
      const matches = predData.matches || [];
      matches.forEach(m => {
        if (!isUpcomingMatchDate(m.date)) return;
        const homeName = (m.home || (m.match ? m.match.split('-')[0] : '')).trim();
        const awayName = (m.away || (m.match ? m.match.split('-')[1] : '')).trim();

        if (homeName) {
          const t = getOrCreateTeam(homeName);
          if (t) {
            addVote(t.leagueVotes, m.league);
            addVote(t.countryVotes, m.country);
            t.upcoming.push({ home: homeName, away: awayName, time: m.time, tip: m.tip, league: m.league, date: m.date });
          }
          addH2hRecord(homeName, awayName);
        }
        if (awayName) {
          const t = getOrCreateTeam(awayName);
          if (t) {
            addVote(t.leagueVotes, m.league);
            addVote(t.countryVotes, m.country);
            t.upcoming.push({ home: homeName, away: awayName, time: m.time, tip: m.tip, league: m.league, date: m.date });
          }
          addH2hRecord(awayName, homeName);
        }
      });
    } catch (e) {
      console.warn('[team-pages] Error reading predictions cache:', e.message);
    }
  }

  // Load H2H cache for streaks and matchup records
  if (fs.existsSync(H2H_CACHE_FILE)) {
    try {
      const h2hData = JSON.parse(fs.readFileSync(H2H_CACHE_FILE, 'utf8'));
      const datesObj = h2hData.dates || {};
      const latestTeamStreaks = new Map();
      Object.keys(datesObj).sort().reverse().forEach(d => {
        (datesObj[d] || []).forEach(m => {
          const homeName = (m.home || '').trim();
          const awayName = (m.away || '').trim();
          if (homeName && awayName) {
            addH2hRecord(homeName, awayName);
            addH2hRecord(awayName, homeName);
          }
          if (isRecentMatchDate(d)) (m.streaks || []).forEach(s => {
            if (!s.team) return;
            const key = slugifyTeam(canonicalName(s.team)) + '|' + normalizeLabel(s.location || 'overall');
            if (!latestTeamStreaks.has(key)) latestTeamStreaks.set(key, s);
          });
        });
      });
      latestTeamStreaks.forEach(s => {
        const t = getOrCreateTeam(s.team);
        if (t) t.streaks.push(s);
      });
    } catch (e) {
      console.warn('[team-pages] Error reading H2H cache:', e.message);
    }
  }

  // Restore historically-indexed team pages so a full GitHub Pages redeploy
  // never orphans a URL that Google already has in its index.
  loadTeamRegistry().forEach(name => { if (name) getOrCreateTeam(name); });

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const analysisLinks = loadAnalysisLinksMap();
  const teamStats = loadTeamStatsMap();
  teamsMap.forEach(tData => {
    const fixtureLeague = consensus(tData.leagueVotes);
    const fixtureCountry = consensus(tData.countryVotes);
    const stats = teamStats.get(tData.slug) || null;
    const statsLeague = stats && stats.table && stats.table.league ? stats.table.league : '';
    tData.league = statsLeague || fixtureLeague || (stats && stats.league) || '';
    tData.country = fixtureCountry || (stats && stats.country) || '';
    tData.stats = stats;
  });
  const fixtureLabel = match => {
    const league = String(match.league || '').trim();
    if (!league) return '';
    const home = teamsMap.get(slugifyTeam(canonicalName(match.home)));
    const away = teamsMap.get(slugifyTeam(canonicalName(match.away)));
    return home && away && home.league && away.league &&
      normalizeLabel(home.league) === normalizeLabel(league) &&
      normalizeLabel(away.league) === normalizeLabel(league) ? league : '';
  };
  teamsMap.forEach(tData => tData.upcoming.forEach(m => { m.leagueLabel = fixtureLabel(m); }));
  const existingTeamSlugs = listDirSlugs(OUTPUT_DIR);
  // teamExists must include every slug in teamsMap because all of them get a
  // page written this run, even if the on-disk snapshot (from the last commit
  // in CI) doesn't have them yet. Otherwise brand-new teams render their
  // opponent names as plain text instead of links.
  const ctx = {
    teamExists: slug => !!slug && (teamsMap.has(slug) || existingTeamSlugs.has(slug)),
    analysisUrl: (home, away) => findAnalysisLink(home, away, analysisLinks)
  };
  let generated = 0;

  teamsMap.forEach(tData => {
    const html = generateTeamPage(tData.name, tData.slug, tData, ctx);
    const dirPath = path.join(OUTPUT_DIR, tData.slug);
    fs.mkdirSync(dirPath, { recursive: true });
    fs.writeFileSync(path.join(dirPath, 'index.html'), html);
    generated++;
  });

  let retained = 0;
  const variantMap = aliasVariantSlugs();
  listDirSlugs(OUTPUT_DIR).forEach(slug => {
    if (teamsMap.has(slug)) return;
    const abs = path.join(OUTPUT_DIR, slug, 'index.html');
    if (!fs.existsSync(abs)) return;
    retained++;
    // Variant spelling of a team whose canonical page is live this run:
    // keep the URL working but consolidate signals onto the canonical page.
    const canonicalSlug = variantMap.get(slug);
    if (canonicalSlug && canonicalSlug !== slug && teamsMap.has(canonicalSlug)) {
      deprecatePage(abs, `https://winfulltime.com/teams/${canonicalSlug}/`);
    }
  });
  if (retained) console.log(`[team-pages] Retained ${retained} previously published team directories`);

  console.log(`[team-pages] Prerendered ${generated} Team Statistics Pages under ${OUTPUT_DIR}`);

  saveTeamRegistry([...teamsMap.values()].map(t => t.name));

  try { require('./update-sitemap').main(); } catch (e) { console.error('[team-pages] Sitemap refresh failed:', e.message); }
}

if (require.main === module) main();

module.exports = { main };
