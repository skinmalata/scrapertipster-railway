const https = require('https');
const { fetchTodayStreaks, findStreakForTeam, findMatchStreak, findAllStreaksForMatch } = require('./h2hWinningStreaks');
const { buildGoldenTips } = require('./goldenOpportunities');
const { recordTips, settleTips, getPendingTipsForDate, getPendingCornerFixtureIds } = require('./liveTipHistory');

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
// Keyless live-score fallback used when FotMob's /api/data/* endpoints are
// blocked by its edge challenge (HTTP 403 TURNSTILE_SILENT).
const ESPN_LIVE_LEAGUES = [
  { slug: 'eng.1', label: 'Premier League' },
  { slug: 'eng.2', label: 'Championship' },
  { slug: 'eng.3', label: 'League One' },
  { slug: 'eng.4', label: 'League Two' },
  { slug: 'ger.1', label: 'Bundesliga' },
  { slug: 'ger.2', label: '2. Bundesliga' },
  { slug: 'ita.1', label: 'Serie A' },
  { slug: 'ita.2', label: 'Serie B' },
  { slug: 'esp.1', label: 'La Liga' },
  { slug: 'esp.2', label: 'La Liga 2' },
  { slug: 'fra.1', label: 'Ligue 1' },
  { slug: 'fra.2', label: 'Ligue 2' },
  { slug: 'ned.1', label: 'Eredivisie' },
  { slug: 'bel.1', label: 'Belgian Pro League' },
  { slug: 'por.1', label: 'Primeira Liga' },
  { slug: 'tur.1', label: 'Super Lig' },
  { slug: 'gre.1', label: 'Super League Greece' },
  { slug: 'sco.1', label: 'Scottish Premiership' },
  { slug: 'aut.1', label: 'Austrian Bundesliga' },
  { slug: 'den.1', label: 'Danish Superliga' },
  { slug: 'swe.1', label: 'Allsvenskan' },
  { slug: 'nor.1', label: 'Eliteserien' },
  { slug: 'uefa.champions', label: 'UEFA Champions League' },
  { slug: 'uefa.europa', label: 'UEFA Europa League' },
  { slug: 'uefa.europa.conf', label: 'UEFA Conference League' },
  { slug: 'uefa.nations', label: 'UEFA Nations League' },
  { slug: 'eng.league_cup', label: 'EFL Cup' },
  { slug: 'esp.copa_del_rey', label: 'Copa del Rey' },
  { slug: 'ita.coppa_italia', label: 'Coppa Italia' },
  { slug: 'ger.dfb_pokal', label: 'DFB Pokal' },
  { slug: 'fra.coupe_de_france', label: 'Coupe de France' },
  { slug: 'bra.1', label: 'Brazilian Serie A' },
  { slug: 'arg.1', label: 'Argentine Liga Profesional' },
  { slug: 'chi.1', label: 'Chilean Primera Division' },
  { slug: 'col.1', label: 'Colombian Primera A' },
  { slug: 'usa.1', label: 'MLS' },
  { slug: 'mex.1', label: 'Liga MX' },
  { slug: 'jpn.1', label: 'J.League' },
  { slug: 'aus.1', label: 'A-League Men' },
  { slug: 'conmebol.libertadores', label: 'Copa Libertadores' },
  { slug: 'conmebol.sudamericana', label: 'Copa Sudamericana' },
  { slug: 'afc.cup', label: 'AFC Champions League Two' }
];
const ESPN_DETAIL_CONCURRENCY = 4;
const ESPN_FALLBACK_DETAIL_LIMIT = 30;

const SCRAPE_INTERVAL_MS = 5 * 60 * 1000;
// Adaptive backoff: nothing is in-play for most of the day, so the idle tiers
// cut wasted FotMob classification work without ever relaxing below the 5 min
// cadence required while matches are actually live.
const IDLE_SCRAPE_INTERVAL_MS = 20 * 60 * 1000;
const DORMANT_SCRAPE_INTERVAL_MS = 60 * 60 * 1000;
const DORMANT_MAX_EMPTY_CYCLES = 5;
const FOTMOB_STATS_DELAY_MS = 300;
const MAX_FOTMOB_DETAIL_MATCHES = 60;
const FOTMOB_DETAIL_CONCURRENCY = 4;
const MAX_FORM_MATCHES_PER_CYCLE = 4;
const HTTP_TIMEOUT_MS = 8000;
const TEAM_FORM_CACHE_MS = 6 * 60 * 60 * 1000;
const CORNER_HISTORY_CACHE_MS = 24 * 60 * 60 * 1000;
const MAX_CORNER_CONTEXT_MATCHES = 2;
const MAX_CORNER_HISTORY_FIXTURES = 2;
const RECENT_PRESSURE_WINDOW_MINUTES = 15;
const MAX_TEAM_FORM_CACHE = 300;
const MAX_CORNER_HISTORY_CACHE = 200;
const MAX_DAILY_RESULTS_CACHE = 500;
const MAX_FIXTURE_INDEX = 500;
const MAX_MEMORY_MB = parseInt(process.env.MAX_MEMORY_MB || '400', 10);
// Escalating backoff when FotMob returns 429/403: 5 -> 10 -> 15 min, so a
// hard block is not probed again until it has had time to clear.
const FOTMOB_BLOCK_BASE_MS = 5 * 60 * 1000;
const FOTMOB_BLOCK_MAX_MS = 15 * 60 * 1000;
// Small random jitter per cycle so the 5-minute cadence is not a fixed,
// easily-fingerprinted pattern.
const SCRAPE_JITTER_MS = 45 * 1000;

let liveCache = null;
let isScraping = false;
let scrapeTimer = null;
const teamFormCache = new Map();
const cornerHistoryCache = new Map();
let dailyMatchResults = new Map();
let dailyMatchResultsDate = '';
let fotmobFixtureIndex = new Map();
let streakCandidateQueue = new Map();
let fotMobBlockedUntil = 0;
let fotMobBlockAttempts = 0;

function evictOldest(map, maxSize) {
  if (map.size <= maxSize) return;
  const toDelete = map.size - maxSize;
  var keys = map.keys();
  for (var i = 0; i < toDelete; i++) {
    var key = keys.next().value;
    if (key !== undefined) map.delete(key);
  }
}

function getMemoryUsageMB() {
  try { return Math.round(process.memoryUsage().heapUsed / 1024 / 1024); }
  catch (e) { return 0; }
}

function isMemoryPressure() {
  var usedMB = getMemoryUsageMB();
  if (usedMB > MAX_MEMORY_MB) {
    console.warn('[fotmob-live] Memory pressure: ' + usedMB + 'MB > ' + MAX_MEMORY_MB + 'MB limit — skipping scrape');
    return true;
  }
  return false;
}

function isFotMobBlocked() {
  return Date.now() < fotMobBlockedUntil;
}

// Escalating cooldown on a 429/403 so a hard block is probed after 5 min,
// then 10, then 15 (capped) instead of every five-minute cycle.
function markFotMobBlocked(status) {
  const attempts = fotMobBlockAttempts + 1;
  fotMobBlockAttempts = attempts;
  const cooldownMs = Math.min(FOTMOB_BLOCK_MAX_MS, FOTMOB_BLOCK_BASE_MS * Math.pow(2, attempts - 1));
  fotMobBlockedUntil = Date.now() + cooldownMs;
  console.warn('[fotmob-live] Upstream block detected (HTTP ' + status + ') — backing off ' + Math.round(cooldownMs / 60000) + ' min (attempt ' + attempts + ')');
}

function resetFotMobBlock() {
  if (fotMobBlockAttempts === 0 && fotMobBlockedUntil === 0) return;
  fotMobBlockAttempts = 0;
  fotMobBlockedUntil = 0;
  console.log('[fotmob-live] Upstream healthy again — block cleared');
}

function fotMobDateStr(dayOffset) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const values = {};
  parts.forEach(function(part) { values[part.type] = part.value; });
  const date = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)));
  date.setUTCDate(date.getUTCDate() + (dayOffset || 0));
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

function todayStr() {
  return fotMobDateStr(0);
}

function normaliseTeam(name) {
  return String(name || '').toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseLiveMinute(time) {
  if (!time) return 0;
  if (time.liveTime && time.liveTime.short) {
    const n = parseInt(String(time.liveTime.short).replace(/[^0-9]/g, ''), 10);
    if (Number.isFinite(n)) return n;
  }
  if (time.currentPeriodStartTimestamp) {
    const periodElapsed = Math.floor((Date.now() / 1000 - time.currentPeriodStartTimestamp) / 60);
    return 45 + Math.max(1, periodElapsed);
  }
  return 0;
}

function parseScore(status) {
  if (!status || !status.scoreStr) return { home: 0, away: 0 };
  const m = String(status.scoreStr).match(/(\d+)\s*-\s*(\d+)/);
  if (!m) return { home: 0, away: 0 };
  return { home: parseInt(m[1], 10), away: parseInt(m[2], 10) };
}

const fotmobAuth = require('./fotmobAuth');

async function fotmobSignedHeaders(url) {
  try {
    var parsed = new URL(url);
    if (!/(^|\.)fotmob\.com$/i.test(parsed.hostname)) return {};
    return await fotmobAuth.headersFor(parsed.pathname + parsed.search);
  } catch (e) {
    return {};
  }
}

function httpGetOnce(url, headers, timeout) {
  return new Promise(function (resolve, reject) {
    var req = https.get(url, {
      headers: headers,
      timeout: timeout
    }, function (res) {
      var body = '';
      res.on('data', function (c) { body += c; });
      res.on('end', function () {
        if (res.statusCode === 429 || res.statusCode === 403) markFotMobBlocked(res.statusCode);
        try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
        catch (e) { console.warn('[fotmob-live] JSON parse failed for', url, '— status:', res.statusCode, 'body length:', body.length, 'preview:', body.slice(0, 120)); resolve({ status: res.statusCode, data: null }); }
      });
    });
    req.on('timeout', function () { req.destroy(); reject(new Error('Request timeout for ' + url)); });
    req.on('error', reject);
  });
}

async function httpGet(url, timeoutMs) {
  var timeout = timeoutMs || HTTP_TIMEOUT_MS;
  var headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9'
  };
  Object.assign(headers, await fotmobSignedHeaders(url));
  var result = await httpGetOnce(url, headers, timeout);
  // FotMob rotates the signing constants with each deploy. If a cached token
  // is rejected, re-extract from the live bundle and retry once.
  if (result && result.status === 401 && headers['x-mas']) {
    fotmobAuth.invalidate();
    var retryHeaders = Object.assign({}, headers);
    delete retryHeaders['x-mas'];
    Object.assign(retryHeaders, await fotmobSignedHeaders(url));
    if (retryHeaders['x-mas']) result = await httpGetOnce(url, retryHeaders, timeout);
  }
  return result;
}

function addFotMobResults(data) {
  if (!data || !data.leagues) return;
  data.leagues.forEach(function (league) {
    league.matches.forEach(function (m) {
      var isFinished = Boolean(m.status && m.status.finished) && !m.status.ongoing;
      var liveShort = m.status && m.status.liveTime && m.status.liveTime.short;
      if (isFinished && liveShort && /^HT/i.test(String(liveShort))) isFinished = false;
      dailyMatchResults.set(String(m.id), { finished: isFinished, score: parseScore(m.status) });
    });
  });
  evictOldest(dailyMatchResults, MAX_DAILY_RESULTS_CACHE);
}

function appendLiveMatches(data, matches, seenMatchIds) {
  if (!data || !data.leagues) return;
  var totalScanned = 0;
  var filteredOut = { notStarted: 0, finished: 0, notOngoing: 0, noStatus: 0, duplicate: 0 };
  data.leagues.forEach(function (league) {
    (league.matches || []).forEach(function (m) {
      totalScanned++;
      if (!m.status || !m.status.started) { filteredOut.notStarted++; return; }
      if (m.status.finished) { filteredOut.finished++; return; }
      if (!m.status.ongoing) { filteredOut.notOngoing++; return; }
      var matchId = String(m.id);
      if (!matchId || seenMatchIds.has(matchId)) { filteredOut.duplicate++; return; }
      seenMatchIds.add(matchId);
      matches.push({
        matchId: matchId,
        home: m.home ? m.home.name : '',
        away: m.away ? m.away.name : '',
        homeId: m.home ? m.home.id : null,
        awayId: m.away ? m.away.id : null,
        homeNormal: normaliseTeam(m.home ? m.home.name : ''),
        awayNormal: normaliseTeam(m.away ? m.away.name : ''),
        league: league.name || '',
        leagueId: league.id || null,
        minute: parseLiveMinute(m.status),
        score: parseScore(m.status),
        htScore: null
      });
    });
  });
  console.log('[fotmob-live] appendLiveMatches scanned=' + totalScanned + ' live=' + matches.length + ' (notStarted=' + filteredOut.notStarted + ' finished=' + filteredOut.finished + ' notOngoing=' + filteredOut.notOngoing + ' duplicate=' + filteredOut.duplicate + ')');
}

function indexFotMobFixtures(data, fixtureIndex) {
  if (!data || !data.leagues) return;
  data.leagues.forEach(function(league) {
    (league.matches || []).forEach(function(match) {
      if (!match || !match.id || !match.home || !match.away || (match.status && match.status.finished)) return;
      var fixtureId = String(match.id);
      if (fixtureIndex.has(fixtureId)) return;
      fixtureIndex.set(fixtureId, {
        fixtureId: fixtureId,
        home: match.home.name || '',
        away: match.away.name || '',
        homeNormal: normaliseTeam(match.home.name),
        awayNormal: normaliseTeam(match.away.name),
        league: league.name || ''
      });
    });
  });
  evictOldest(fixtureIndex, MAX_FIXTURE_INDEX);
}

function rebuildStreakCandidateQueue() {
  var queue = new Map();
  fotmobFixtureIndex.forEach(function(fixture) {
    var streaks = findAllStreaksForMatch(fixture.home, fixture.away);
    if (!streaks.length) return;
    queue.set(fixture.fixtureId, {
      fixtureId: fixture.fixtureId,
      home: fixture.home,
      away: fixture.away,
      league: fixture.league,
      streaks: streaks
    });
  });
  streakCandidateQueue = queue;
  return queue;
}

async function fetchFotMobLive() {
  var date = todayStr();
  if (date !== dailyMatchResultsDate) {
    dailyMatchResults = new Map();
    dailyMatchResultsDate = date;
  }

  console.log('[fotmob-live] Fetching FotMob for dates:', date, 'and', fotMobDateStr(-1));

  // FotMob assigns late-night fixtures to its prior date. Querying only the
  // new WAT date after midnight leaves those completed fixtures without a
  // final score and strands their tips as pending.
  var responses = await Promise.all([
    httpGet('https://www.fotmob.com/api/data/matches?date=' + date),
    httpGet('https://www.fotmob.com/api/data/matches?date=' + fotMobDateStr(-1)).catch(function() { return null; })
  ]);
  var res = responses[0];
  var previousRes = responses[1];
  // httpGet resolves { status, data } - there is no statusCode property, so
  // logging res.statusCode here always printed "undefined" and hid real failures.
  console.log('[fotmob-live] API responses — today:', res ? 'status=' + res.status + ' hasLeagues=' + Boolean(res.data && res.data.leagues) : 'null', '| yesterday:', previousRes ? 'status=' + previousRes.status + ' hasLeagues=' + Boolean(previousRes.data && previousRes.data.leagues) : 'null');
  var isUsable = function(response) { return response && response.status === 200 && response.data && response.data.leagues; };
  var todayResponse = isUsable(res) ? res : null;
  var previousResponse = isUsable(previousRes) ? previousRes : null;
  var validResponses = [previousResponse, todayResponse].filter(Boolean);
  if (!validResponses.length) {
    console.warn('[fotmob-live] No valid FotMob responses — both today and yesterday returned no data');
    return [];
  }
  resetFotMobBlock();

  validResponses.forEach(function(response) { addFotMobResults(response.data); });
  fotmobFixtureIndex = new Map();
  validResponses.forEach(function(response) { indexFotMobFixtures(response.data, fotmobFixtureIndex); });

  // Around midnight, FotMob can keep a match on its previous-date feed until
  // it is finished. Classify yesterday's feed only when today's produced no
  // live matches: in practice today's feed holds all the live games and
  // yesterday's is a large finished pile, so this skips hundreds of needless
  // per-fixture classifications while still covering the late-night case.
  var matches = [];
  var seenMatchIds = new Set();
  if (todayResponse) appendLiveMatches(todayResponse.data, matches, seenMatchIds);
  var todayLiveCount = matches.length;
  if (!todayLiveCount && previousResponse) {
    appendLiveMatches(previousResponse.data, matches, seenMatchIds);
  }
  console.log('[fotmob-live] Live matches after filtering:', matches.length, '(today feed:', todayLiveCount + ')');
  return matches;
}

function httpGetJson(url, timeoutMs) {
  return new Promise(function (resolve) {
    var req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      timeout: timeoutMs || HTTP_TIMEOUT_MS
    }, function (res) {
      var body = '';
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

function parseEspnMinute(status) {
  var display = String((status && (status.displayClock || (status.type && status.type.shortDetail))) || '');
  var match = /(\d+)/.exec(display);
  var period = (status && status.period) || 1;
  if (match) {
    var minute = parseInt(match[1], 10);
    if (period <= 1) return Math.min(45, minute);
    return minute <= 45 ? 45 + minute : minute;
  }
  var clock = parseInt((status && status.clock) || 0, 10);
  if (!Number.isFinite(clock) || clock <= 0) return 0;
  var elapsed = Math.floor(clock / 60);
  return period <= 1 ? Math.min(45, elapsed) : 45 + elapsed;
}

function parseEspnForm(form) {
  var raw = String(form || '').toUpperCase();
  if (!/^[WDL]{4,6}$/.test(raw)) return null;
  var wins = (raw.match(/W/g) || []).length;
  var draws = (raw.match(/D/g) || []).length;
  return { matches: raw.length, points: wins * 3 + draws };
}

function parseEspnBoxscoreStats(teamBlock) {
  var list = (teamBlock && teamBlock.statistics) || [];
  var stats = {};
  list.forEach(function (s) { stats[s.name] = parseFloat(s.displayValue) || 0; });
  var shotsOn = stats.shotsOnTarget || 0;
  var totalShots = stats.totalShots || shotsOn;
  return {
    shotsOnGoal: shotsOn,
    shotsOffGoal: Math.max(0, totalShots - shotsOn),
    corners: stats.wonCorners || 0,
    possession: stats.possessionPct || 0,
    totalShots: totalShots,
    redCards: stats.redCards || 0
  };
}

async function fetchEspnLive() {
  var matches = [];
  var seen = new Set();
  var errors = 0;

  await Promise.all(ESPN_LIVE_LEAGUES.map(async function (entry) {
    var res = await httpGetJson(ESPN_BASE + '/' + entry.slug + '/scoreboard');
    if (!res || res.status !== 200 || !res.data || !Array.isArray(res.data.events)) {
      errors++;
      return;
    }
    res.data.events.forEach(function (ev) {
      var comp = (ev.competitions && ev.competitions[0]) || {};
      var status = comp.status || ev.status || {};
      if (!status.type || status.type.state !== 'in' || status.type.completed) return;
      var competitors = comp.competitors || [];
      var home = competitors.find(function (c) { return c.homeAway === 'home'; });
      var away = competitors.find(function (c) { return c.homeAway === 'away'; });
      if (!home || !away || !home.team || !away.team) return;
      var matchId = 'espn-' + String(ev.id || comp.id || '');
      if (!ev.id && !comp.id) return;
      if (seen.has(matchId)) return;
      seen.add(matchId);
      var homeName = home.team.displayName || home.team.name || '';
      var awayName = away.team.displayName || away.team.name || '';
      var homeForm = parseEspnForm(home.form);
      var awayForm = parseEspnForm(away.form);
      matches.push({
        matchId: matchId,
        home: homeName,
        away: awayName,
        homeId: home.team.id || null,
        awayId: away.team.id || null,
        homeNormal: normaliseTeam(homeName),
        awayNormal: normaliseTeam(awayName),
        league: entry.label,
        leagueId: entry.slug,
        minute: parseEspnMinute(status),
        score: { home: parseInt(home.score, 10) || 0, away: parseInt(away.score, 10) || 0 },
        htScore: null,
        source: 'espn',
        leagueSlug: entry.slug,
        recentForm: (homeForm && awayForm) ? { home: homeForm, away: awayForm } : null
      });
    });
  }));

  console.log('[espn-live] Fetched', matches.length, 'live matches from', ESPN_LIVE_LEAGUES.length, 'leagues (errors:', errors + ')');
  return matches;
}

async function enrichEspnLiveDetails(matches) {
  var targets = matches.slice().sort(function (a, b) { return detailPriority(b) - detailPriority(a); }).slice(0, ESPN_FALLBACK_DETAIL_LIMIT);
  for (var start = 0; start < targets.length; start += ESPN_DETAIL_CONCURRENCY) {
    await Promise.all(targets.slice(start, start + ESPN_DETAIL_CONCURRENCY).map(async function (match) {
      var eventId = String(match.matchId).replace(/^espn-/, '');
      var url = ESPN_BASE + '/' + match.leagueSlug + '/summary?event=' + encodeURIComponent(eventId);
      var res = await httpGetJson(url, 10000);
      var boxscore = res && res.data && res.data.boxscore && res.data.boxscore.teams;
      if (!Array.isArray(boxscore) || boxscore.length < 2) return;
      var homeBlock = boxscore.find(function (t) {
        return String(t.team && t.team.id) === String(match.homeId) || normaliseTeam(t.team && t.team.displayName) === match.homeNormal;
      });
      var awayBlock = boxscore.find(function (t) {
        return String(t.team && t.team.id) === String(match.awayId) || normaliseTeam(t.team && t.team.displayName) === match.awayNormal;
      });
      if (!homeBlock || !awayBlock) return;
      var homeStats = parseEspnBoxscoreStats(homeBlock);
      var awayStats = parseEspnBoxscoreStats(awayBlock);
      match.fotmobStats = {
        homeTeam: homeStats,
        awayTeam: awayStats,
        total: {
          shotsOnGoal: homeStats.shotsOnGoal + awayStats.shotsOnGoal,
          shotsOffGoal: homeStats.shotsOffGoal + awayStats.shotsOffGoal,
          corners: homeStats.corners + awayStats.corners,
          totalShots: homeStats.totalShots + awayStats.totalShots
        }
      };
      match.corners = match.fotmobStats.total.corners;
      match.redCards = { home: homeStats.redCards, away: awayStats.redCards };
    }));
    if (start + ESPN_DETAIL_CONCURRENCY < targets.length) {
      await new Promise(function (resolve) { setTimeout(resolve, FOTMOB_STATS_DELAY_MS); });
    }
  }
  var withStats = matches.filter(function (m) { return m.fotmobStats; }).length;
  console.log('[espn-live] Enriched', withStats, 'of', matches.length, 'live matches with boxscore stats');
}

function extractFotMobStats(matchDetails) {
  if (!matchDetails) return null;
  var allStats = matchDetails.content && matchDetails.content.stats && matchDetails.content.stats.Periods && matchDetails.content.stats.Periods.All && matchDetails.content.stats.Periods.All.stats;
  if (!allStats || !allStats.length) return null;

  var homeShotsOn = 0, awayShotsOn = 0, homeShotsTotal = 0, awayShotsTotal = 0, homeCorners = 0, awayCorners = 0, homePossession = 0, awayPossession = 0;

  allStats.forEach(function (group) {
    (group.stats || []).forEach(function (s) {
      var h = Array.isArray(s.stats) ? (parseFloat(s.stats[0]) || 0) : 0;
      var a = Array.isArray(s.stats) ? (parseFloat(s.stats[1]) || 0) : 0;
      if (s.key === 'ShotsOnTarget') { homeShotsOn = h; awayShotsOn = a; }
      if (s.key === 'total_shots') { homeShotsTotal = h; awayShotsTotal = a; }
      if (s.key === 'corners') { homeCorners = h; awayCorners = a; }
      if (s.key === 'BallPossesion') { homePossession = h; awayPossession = a; }
    });
  });

  if (homeShotsOn === 0 && awayShotsOn === 0 && homeShotsTotal === 0 && awayShotsTotal === 0) return null;

  return {
    homeTeam: { shotsOnGoal: homeShotsOn, shotsOffGoal: homeShotsTotal - homeShotsOn, corners: homeCorners, possession: homePossession },
    awayTeam: { shotsOnGoal: awayShotsOn, shotsOffGoal: awayShotsTotal - awayShotsOn, corners: awayCorners, possession: awayPossession },
    total: {
      shotsOnGoal: homeShotsOn + awayShotsOn,
      shotsOffGoal: (homeShotsTotal - homeShotsOn) + (awayShotsTotal - awayShotsOn),
      corners: homeCorners + awayCorners,
      totalShots: homeShotsTotal + awayShotsTotal
    }
  };
}

function extractH2H(matchDetails) {
  if (!matchDetails) return null;
  var h2h = matchDetails.content && matchDetails.content.h2h;
  if (!h2h || !h2h.summary) return null;
  var summary = h2h.summary;
  var pastMatches = (h2h.matches || []).filter(function (m) { return m.status && m.status.started && m.status.finished; });
  var homeWins = summary[0] || 0;
  var draws = summary[1] || 0;
  var awayWins = summary[2] || 0;
  var total = homeWins + draws + awayWins;
  if (total === 0) return null;
  return {
    homeWins: homeWins,
    draws: draws,
    awayWins: awayWins,
    total: total,
    homeWinPct: Math.round((homeWins / total) * 100),
    awayWinPct: Math.round((awayWins / total) * 100),
    drawPct: Math.round((draws / total) * 100),
    recentCount: pastMatches.length,
    fixtures: pastMatches.map(function(match) { return match.id || match.matchId || match.fixture && match.fixture.id; }).filter(Boolean)
  };
}

function extractRedCards(matchDetails) {
  if (!matchDetails) return null;
  var header = matchDetails.header && matchDetails.header.status;
  if (!header) return null;
  var home = header.numberOfHomeRedCards || 0;
  var away = header.numberOfAwayRedCards || 0;
  if (home === 0 && away === 0) return null;
  return { home: home, away: away };
}

// FotMob's aggregate stats describe the whole match. For a live-pressure
// signal, use its timestamped shots and corner events to confirm that the
// pressure is recent rather than something that happened an hour earlier.
function extractRecentPressure(matchDetails, currentMinute) {
  var minute = Number(currentMinute);
  if (!Number.isFinite(minute) || minute < RECENT_PRESSURE_WINDOW_MINUTES) return null;

  var general = matchDetails && matchDetails.general;
  var homeId = general && general.homeTeam && String(general.homeTeam.id);
  var awayId = general && general.awayTeam && String(general.awayTeam.id);
  if (!homeId || !awayId) return null;

  var startMinute = Math.max(0, minute - RECENT_PRESSURE_WINDOW_MINUTES);
  var pressure = {
    windowMinutes: RECENT_PRESSURE_WINDOW_MINUTES,
    home: { shots: 0, shotsOnTarget: 0, corners: 0 },
    away: { shots: 0, shotsOnTarget: 0, corners: 0 }
  };
  var sideFor = function(teamId, isHome) {
    if (teamId && String(teamId) === homeId) return pressure.home;
    if (teamId && String(teamId) === awayId) return pressure.away;
    if (typeof isHome === 'boolean') return isHome ? pressure.home : pressure.away;
    return null;
  };

  var shots = matchDetails && matchDetails.content && matchDetails.content.shotmap && matchDetails.content.shotmap.shots;
  (shots || []).forEach(function(shot) {
    var shotMinute = Number(shot.min);
    if (!Number.isFinite(shotMinute) || shotMinute <= startMinute || shotMinute > minute) return;
    var side = sideFor(shot.teamId);
    if (!side) return;
    side.shots++;
    if (shot.isOnTarget) side.shotsOnTarget++;
  });

  var events = matchDetails && matchDetails.content && matchDetails.content.matchFacts && matchDetails.content.matchFacts.events && matchDetails.content.matchFacts.events.events;
  (events || []).forEach(function(event) {
    var eventMinute = Number(event.time);
    if (String(event.type || '').toLowerCase() !== 'corner' || !Number.isFinite(eventMinute) || eventMinute <= startMinute || eventMinute > minute) return;
    var side = sideFor(event.teamId, event.isHome);
    if (side) side.corners++;
  });

  return pressure;
}

async function fetchFotMobMatchDetails(matchId, currentMinute) {
  var url = 'https://www.fotmob.com/api/data/matchDetails?matchId=' + matchId;
  var res = await httpGet(url);
  if (res.status !== 200 || !res.data) return null;
  return {
    stats: extractFotMobStats(res.data),
    h2h: extractH2H(res.data),
    redCards: extractRedCards(res.data),
    recentPressure: extractRecentPressure(res.data, currentMinute)
  };
}

async function fetchHistoricalCornerTotal(matchId) {
  if (!matchId) return null;
  var cached = cornerHistoryCache.get(String(matchId));
  if (cached && Date.now() - cached.createdAt < CORNER_HISTORY_CACHE_MS) return cached.total;
  var details = await fetchFotMobMatchDetails(matchId).catch(function() { return null; });
  var total = details && details.stats && details.stats.total ? Number(details.stats.total.corners) : null;
  total = Number.isFinite(total) ? total : null;
  cornerHistoryCache.set(String(matchId), { createdAt: Date.now(), total: total });
  evictOldest(cornerHistoryCache, MAX_CORNER_HISTORY_CACHE);
  return total;
}

async function enrichFinishedCornerResults() {
  var fixtureIds = getPendingCornerFixtureIds();
  await Promise.all(fixtureIds.map(async function(fixtureId) {
    var result = dailyMatchResults.get(fixtureId);
    if (!result || !result.finished) return;
    var corners = await fetchHistoricalCornerTotal(fixtureId);
    if (corners !== null) result.corners = corners;
  }));
}

async function averageHistoricalCorners(fixtureIds) {
  var ids = (fixtureIds || []).slice(0, MAX_CORNER_HISTORY_FIXTURES);
  if (!ids.length) return null;
  var totals = [];
  for (var i = 0; i < ids.length; i++) {
    var total = await fetchHistoricalCornerTotal(ids[i]);
    if (total !== null) totals.push(total);
  }
  if (!totals.length) return null;
  return { sample: totals.length, average: totals.reduce(function(sum, total) { return sum + total; }, 0) / totals.length };
}

async function attachCornerContext(match) {
  if (!match || !match.h2h || !match.h2h.fixtures || !match.recentForm) return;
  var results = await Promise.all([
    averageHistoricalCorners(match.h2h.fixtures),
    averageHistoricalCorners(match.recentForm.home && match.recentForm.home.fixtureIds),
    averageHistoricalCorners(match.recentForm.away && match.recentForm.away.fixtureIds)
  ]);
  var h2h = results[0], home = results[1], away = results[2];
  if (h2h && home && away) match.cornerContext = { h2h: h2h, recent: { home: home, away: away } };
}

function scoreFromFixture(fixture) {
  var score = fixture && fixture.status && fixture.status.scoreStr;
  var m = String(score || '').match(/(\d+)\s*-\s*(\d+)/);
  return m ? { home: Number(m[1]), away: Number(m[2]) } : null;
}

function fixtureTeamId(fixture, side) {
  var team = fixture && fixture[side];
  return team && (team.id || (team.team && team.team.id));
}

function fixtureArrays(value, found) {
  if (!value || typeof value !== 'object') return found;
  if (Array.isArray(value)) {
    if (value.some(function(item) { return item && item.status; })) found.push(value);
    return found;
  }
  Object.keys(value).forEach(function(key) { fixtureArrays(value[key], found); });
  return found;
}

function extractRecentForm(teamData, teamId) {
  var lists = fixtureArrays(teamData && teamData.fixtures, []);
  var fixtures = lists.sort(function(a, b) { return b.length - a.length; })[0] || [];
  var results = [], fixtureIds = [];

  fixtures.forEach(function(fixture) {
    if (results.length >= 5 || !fixture || !fixture.status || !fixture.status.finished) return;
    var score = scoreFromFixture(fixture);
    var homeId = fixtureTeamId(fixture, 'home');
    var awayId = fixtureTeamId(fixture, 'away');
    if (!score || (String(homeId) !== String(teamId) && String(awayId) !== String(teamId))) return;
    var isHome = String(homeId) === String(teamId);
    var goalsFor = isHome ? score.home : score.away;
    var goalsAgainst = isHome ? score.away : score.home;
    results.push(goalsFor > goalsAgainst ? 'W' : (goalsFor === goalsAgainst ? 'D' : 'L'));
    var fixtureId = fixture.id || fixture.matchId || fixture.fixture && fixture.fixture.id;
    if (fixtureId) fixtureIds.push(fixtureId);
  });

  if (results.length < 5) return null;
  var points = results.reduce(function(total, result) { return total + (result === 'W' ? 3 : (result === 'D' ? 1 : 0)); }, 0);
  return { matches: results.length, points: points, sequence: results.join(''), fixtureIds: fixtureIds };
}

async function fetchTeamRecentForm(teamId) {
  if (!teamId) return null;
  var cached = teamFormCache.get(teamId);
  if (cached && Date.now() - cached.createdAt < TEAM_FORM_CACHE_MS) return cached.form;
  var res = await httpGet('https://www.fotmob.com/api/data/teams?id=' + encodeURIComponent(teamId));
  if (res.status !== 200 || !res.data) return null;
  var form = extractRecentForm(res.data, teamId);
  // Cache an unavailable form too, so an upstream schema gap does not turn
  // into repeated calls on every five-minute live refresh.
  teamFormCache.set(teamId, { createdAt: Date.now(), form: form });
  evictOldest(teamFormCache, MAX_TEAM_FORM_CACHE);
  return form;
}

function detailPriority(match) {
  var minute = Number(match.minute || 0);
  var homeGoals = Number(match.score && match.score.home) || 0;
  var awayGoals = Number(match.score && match.score.away) || 0;
  var totalGoals = homeGoals + awayGoals;
  var scoreGap = Math.abs(homeGoals - awayGoals);
  var priority = 0;

  // Prioritise the actual publication windows: first-half BTTS/HT signals and
  // second-half goal signals. This prevents inactive late matches from using
  // the detail budget while eligible fixtures go unanalyzed.
  if (minute >= 45 && minute <= 75) priority += 120;
  else if (minute >= 10 && minute <= 30) priority += 100;
  else if (minute >= 31 && minute < 45) priority += 20;
  if (totalGoals === 0) priority += 20;
  if (scoreGap <= 1) priority += 10;
  return priority;
}

async function enrichLiveMatchDetails(matches) {
  for (var start = 0; start < matches.length; start += FOTMOB_DETAIL_CONCURRENCY) {
    var batch = matches.slice(start, start + FOTMOB_DETAIL_CONCURRENCY);
    await Promise.all(batch.map(async function(match) {
      var details = await fetchFotMobMatchDetails(match.matchId, match.minute).catch(function() { return null; });
      if (!details) return;
      if (details.stats) match.fotmobStats = details.stats;
      if (details.h2h) match.h2h = details.h2h;
      if (details.redCards) match.redCards = details.redCards;
      if (details.recentPressure) match.recentPressure = details.recentPressure;
    }));
    if (start + FOTMOB_DETAIL_CONCURRENCY < matches.length) {
      await new Promise(function(resolve) { setTimeout(resolve, FOTMOB_STATS_DELAY_MS); });
    }
  }
}

async function scrapeLive() {
  if (isScraping) return liveCache;
  if (isMemoryPressure()) return liveCache;
  isScraping = true;

  try {
    var matches = [];
    var usingEspnFallback = false;
    if (isFotMobBlocked()) {
      console.log('[fotmob-live] Skipping FotMob — upstream block cooldown active (' + Math.ceil((fotMobBlockedUntil - Date.now()) / 60000) + ' min left)');
    } else {
      matches = await fetchFotMobLive();
    }
    if (!matches.length) {
      var espnMatches = await fetchEspnLive();
      if (espnMatches.length) {
        matches = espnMatches;
        usingEspnFallback = true;
      }
    }
    await enrichFinishedCornerResults();
    if (!matches.length) {
      if (liveCache && liveCache.matches && liveCache.matches.length) {
        var age = Date.now() - new Date(liveCache.fetchedAt).getTime();
        console.log('[fotmob-live] Empty scrape, preserving', liveCache.matches.length, 'cached matches (age:', Math.round(age / 1000) + 's)');
      } else {
        console.log('[fotmob-live] Empty scrape, no cached matches available');
        liveCache = { fetchedAt: new Date().toISOString(), matchCount: 0, matches: [] };
      }
      settleTips([], dailyMatchResults);
      isScraping = false;
      return liveCache;
    }

    if (usingEspnFallback) {
      await enrichEspnLiveDetails(matches);
    } else {
      var detailMatches = matches.slice().sort(function(a, b) {
        return detailPriority(b) - detailPriority(a);
      });
      var detailLimit = Math.min(detailMatches.length, MAX_FOTMOB_DETAIL_MATCHES);
      await enrichLiveMatchDetails(detailMatches.slice(0, detailLimit));

      // Form is deliberately limited and cached: it is a pre-match tie-breaker,
      // not a reason to multiply live provider calls or override live pressure.
      var formMatches = detailMatches.filter(function(match) { return match.fotmobStats; }).slice(0, MAX_FORM_MATCHES_PER_CYCLE);
      await Promise.all(formMatches.map(async function(match) {
        var forms = await Promise.all([
          fetchTeamRecentForm(match.homeId).catch(function() { return null; }),
          fetchTeamRecentForm(match.awayId).catch(function() { return null; })
        ]);
        if (forms[0] || forms[1]) match.recentForm = { home: forms[0], away: forms[1] };
      }));
    }

    if (!usingEspnFallback) {
      // Corner history is deliberately narrow and cached. It supplements live
      // pressure only when two recent fixtures per side and direct meetings are
      // available, avoiding speculative corner recommendations.
      var cornerMatches = formMatches.filter(function(match) { return match.h2h && match.h2h.fixtures; }).slice(0, MAX_CORNER_CONTEXT_MATCHES);
      for (var cornerIndex = 0; cornerIndex < cornerMatches.length; cornerIndex++) {
        await attachCornerContext(cornerMatches[cornerIndex]).catch(function() {});
      }
    }

    var withStats = matches.filter(function (m) { return m.fotmobStats; }).length;
    var withH2h = matches.filter(function (m) { return m.h2h; }).length;
    var withForm = matches.filter(function (m) { return m.recentForm && m.recentForm.home && m.recentForm.away; }).length;

    // Attach h2hstats streak data to live matches.
    var streakData = await fetchTodayStreaks().catch(function () { return []; });
    var queuedCandidates = rebuildStreakCandidateQueue();
    var withStreak = 0;
    var withMatchStreak = 0;
    var withQueuedStreakCandidate = 0;
    matches.forEach(function (m) {
      var homeStreak = findStreakForTeam(m.home, true);
      var awayStreak = findStreakForTeam(m.away, false);
      if (homeStreak || awayStreak) {
        m.winningStreak = { home: homeStreak, away: awayStreak };
        withStreak++;
      }
      var htOver15 = findMatchStreak(m.home, m.away, 'ht-over-1.5');
      var htOver05 = findMatchStreak(m.home, m.away, 'ht-over-0.5');
      var htDraw = findMatchStreak(m.home, m.away, 'ht-draw');
      if (htOver15 || htOver05 || htDraw) {
        m.matchStreaks = { 'ht-over-1.5': htOver15, 'ht-over-0.5': htOver05, 'ht-draw': htDraw };
        withMatchStreak++;
      }
      var queuedCandidate = queuedCandidates.get(String(m.matchId));
      if (queuedCandidate) {
        // Every 8+ source streak is retained as live context. The rule layer
        // decides whether a particular market is compatible and safe to post.
        m.streakCandidates = queuedCandidate.streaks;
        withQueuedStreakCandidate++;
      }
    });

    matches.forEach(function(match) { match.corners = match.fotmobStats && match.fotmobStats.total ? match.fotmobStats.total.corners : null; });
    liveCache = { fetchedAt: new Date().toISOString(), matchCount: matches.length, detailedMatchCount: withStats, formMatchCount: withForm, streakMatchCount: withStreak, matchStreakCount: withMatchStreak, queuedStreakCandidateCount: queuedCandidates.size, liveStreakCandidateCount: withQueuedStreakCandidate, matches: matches };
    // Resolve previous entries before adding any tips from the latest scrape.
    settleTips(matches, dailyMatchResults);
    var currentTips = buildGoldenTips(liveCache);
    recordTips(currentTips, liveCache.fetchedAt);
    // Retain a pending tip only while its fixture is still genuinely live.
    // A pending record without a live fixture belongs to settlement/history,
    // never in the active in-play feed.
    var liveById = new Map((matches || []).map(function(m) { return [String(m.matchId), m]; }));
    var currentKeys = {};
    currentTips.forEach(function(t) { currentKeys[String(t.fixtureId) + '|' + String(t.market || '').toLowerCase()] = true; });
    // Once a tip is published, its gating class is fixed for the lifetime of
    // the match. The signal score used for the feed is the original one recorded
    // at publication time, so a tip issued at 70%+ never becomes visible to
    // free users even if the live signal later drops below the threshold.
    var pendingTips = getPendingTipsForDate();
    var publishedSignalById = {};
    pendingTips.forEach(function(pt) {
      publishedSignalById[String(pt.fixtureId) + '|' + String(pt.market || '').toLowerCase()] = pt.signalScore;
    });
    var activeTips = currentTips.map(function(t) {
      var key = String(t.fixtureId) + '|' + String(t.market || '').toLowerCase();
      if (Object.prototype.hasOwnProperty.call(publishedSignalById, key)) {
        return Object.assign({}, t, { signalScore: publishedSignalById[key] });
      }
      return t;
    });
    pendingTips.forEach(function(pt) {
      var key = String(pt.fixtureId) + '|' + String(pt.market || '').toLowerCase();
      if (currentKeys[key]) return;
      var live = liveById.get(String(pt.fixtureId));
      if (!live) return;
      activeTips.push({
        fixtureId: pt.fixtureId,
        home: pt.home,
        away: pt.away,
        league: pt.league,
        minute: live.minute || pt.minute,
        score: pt.scoreAtTip ? (pt.scoreAtTip.home + ' - ' + pt.scoreAtTip.away) : (pt.score || '0 - 0'),
        market: pt.market,
        rule: pt.rule,
        signalScore: pt.signalScore,
        category: pt.category || 'MARKET',
        reason: pt.reason || 'Tip active and pending settlement.'
      });
    });
    liveCache.publishedTips = activeTips;
    console.log('[fotmob-live] Scraped', matches.length, 'live matches (' + withStats + ' stats, ' + withH2h + ' h2h, ' + withForm + ' form, ' + withStreak + ' win-streaks, ' + withMatchStreak + ' match-streaks, ' + queuedCandidates.size + ' queued 8+ streak fixtures, ' + withQueuedStreakCandidate + ' live candidates)');
  } catch (e) {
    console.warn('[fotmob-live] Scrape failed:', e.message);
    if (!isFotMobBlocked() && (!liveCache || !liveCache.matches || !liveCache.matches.length)) {
      console.log('[fotmob-live] Retrying after failure...');
      try {
        var retryMatches = await fetchFotMobLive();
        if (retryMatches && retryMatches.length) {
          var retryDetail = retryMatches.slice().sort(function(a, b) { return detailPriority(b) - detailPriority(a); }).slice(0, MAX_FOTMOB_DETAIL_MATCHES);
          await enrichLiveMatchDetails(retryDetail);
          liveCache = { fetchedAt: new Date().toISOString(), matchCount: retryMatches.length, matches: retryMatches };
          settleTips(retryMatches, dailyMatchResults);
          liveCache.publishedTips = recordTips(buildGoldenTips(liveCache), liveCache.fetchedAt);
          console.log('[fotmob-live] Retry succeeded:', retryMatches.length, 'matches');
        }
      } catch (retryErr) {
        console.warn('[fotmob-live] Retry also failed:', retryErr.message);
      }
    }
  }

  isScraping = false;
  return liveCache;
}

function getCachedLive() {
  return liveCache;
}

const { forceRestartIfMemoryCritical } = require('./memoryGuard');

let lastLiveCount = 0;
let consecutiveEmptyCycles = 0;
let loopStarted = false;

function nextScrapeDelayMs() {
  if (lastLiveCount > 0) {
    consecutiveEmptyCycles = 0;
  } else {
    consecutiveEmptyCycles += 1;
  }
  let base = SCRAPE_INTERVAL_MS;
  if (lastLiveCount === 0) {
    // Cap the dormant tier: if the feed has been empty for a long stretch we
    // fall back to the 20 min tier so a match day that starts with an empty
    // feed is still picked up promptly instead of waiting a full hour.
    base = (consecutiveEmptyCycles >= 2 && consecutiveEmptyCycles <= DORMANT_MAX_EMPTY_CYCLES)
      ? DORMANT_SCRAPE_INTERVAL_MS
      : IDLE_SCRAPE_INTERVAL_MS;
  }
  const jitterMs = Math.round((Math.random() * 2 - 1) * SCRAPE_JITTER_MS);
  return Math.max(1000, base + jitterMs);
}

function runScrapeCycle() {
  forceRestartIfMemoryCritical();
  return scrapeLive()
    .then(function (result) {
      lastLiveCount = result && typeof result.matchCount === 'number' ? result.matchCount : 0;
      return result;
    })
    .catch(function (e) {
      // A failed cycle must not kill the loop; treat it as an empty cycle.
      console.warn('[fotmob-live] Scrape cycle failed:', e.message);
      lastLiveCount = 0;
    });
}

function scheduleNextScrape() {
  const delayMs = nextScrapeDelayMs();
  console.log('[fotmob-live] Next scrape in', Math.round(delayMs / 1000) + 's', '(last cycle live matches:', lastLiveCount + ', consecutive empty cycles:', consecutiveEmptyCycles + ')');
  scrapeTimer = setTimeout(function () {
    scrapeTimer = null;
    runScrapeCycle().then(scheduleNextScrape);
  }, delayMs);
}

function startLiveScrapeLoop() {
  if (loopStarted) return;
  loopStarted = true;
  console.log('[fotmob-live] Starting scrape loop (5 min live / 20 min idle / 60 min dormant, +/-' + Math.round(SCRAPE_JITTER_MS / 1000) + 's jitter)');
  // Schedule only after the first cycle resolves so the initial interval is
  // chosen from real data rather than assuming an empty feed. loopStarted (not
  // scrapeTimer) guards re-entry because the timer does not exist yet.
  runScrapeCycle().then(scheduleNextScrape);
}

module.exports = { scrapeLive, getCachedLive, startLiveScrapeLoop, parseEspnMinute, parseEspnForm, parseEspnBoxscoreStats };
