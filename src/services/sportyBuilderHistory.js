'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { normalizeTeamName } = require('../data/leagues');
const fotmobAuth = require('./fotmobAuth');

const TIME_ZONE = 'Africa/Lagos';
const RETENTION_DAYS = 120;
const SETTLE_AFTER_MS = 2 * 60 * 60 * 1000;
const UNRESOLVED_AFTER_MS = 30 * 60 * 60 * 1000;
const MAX_SETTLE_DETAILS = 16;
const WEIGHT_TTL_MS = 5 * 60 * 1000;
const MIN_SAMPLE_SIZE = 6;
const HISTORY_FILE = process.env.SPORTYBUILDER_HISTORY_FILE || path.join(
  process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.RENDER_DISK_PATH || process.cwd(),
  'sportybuilder-history.json'
);
const STORAGE_BUCKET = process.env.SPORTYBUILDER_STORAGE_BUCKET || 'sporty-learning';
const STORAGE_OBJECT = process.env.SPORTYBUILDER_STORAGE_OBJECT || 'sportybuilder-history.json';

const ticketsByDay = new Map();
let supabase = null;
let supabaseTableAvailable = false;
let storageReady = false;
let supabaseLoadPromise = null;
let storageLoadPromise = null;
let weightCache = null;
let weightFetchedAt = 0;
let fmobResultsCache = new Map();
let basketballResultsCache = new Map();
const detailCache = new Map();
let settleInFlight = null;
let lastSettleAt = 0;
const SETTLE_MIN_INTERVAL_MS = 15 * 60 * 1000;

(function initSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) return;
  try {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(url, key);
  } catch (err) {
    console.warn('[sporty-learning] Supabase init failed:', err.message);
  }
})();

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function round(value, digits) {
  const factor = Math.pow(10, digits || 0);
  return Math.round(Number(value) * factor) / factor;
}

function dayKey(value) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(value ? new Date(value) : new Date());
  const values = {};
  parts.forEach(function (part) { values[part.type] = part.value; });
  return values.year + '-' + values.month + '-' + values.day;
}

function isValidDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

function dayAge(days) {
  const now = new Date(dayKey() + 'T00:00:00Z').getTime();
  const then = new Date(days + 'T00:00:00Z').getTime();
  return Math.round((now - then) / 86400000);
}

function normalizeName(value) {
  return String(normalizeTeamName(value || '') || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function splitFixtureKey(key) {
  const parts = String(key || '').split(/\s+(?:-|vs)\s+/i);
  return parts.length >= 2 ? [parts[0], parts.slice(1).join(' ')] : null;
}

function parseLine(value) {
  const match = String(value || '').match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : null;
}

function normalizedSide(value) {
  const text = String(value || '').toLowerCase();
  if (text.indexOf('under') !== -1 || text === 'no') return 'under';
  return 'over';
}

function normalizeLeg(leg) {
  const source = leg || {};
  const sport = String(source.sport || 'football').toLowerCase();
  const category = String(source.category || '');
  const tip = String(source.tip || '');
  const label = String(source.marketLabel || '');
  const tipLower = tip.toLowerCase();
  const labelLower = label.toLowerCase();
  const item = {
    sport: sport,
    category: category,
    tip: tip,
    marketLabel: label,
    league: source.league || '',
    home: source.home || '',
    away: source.away || '',
    odds: Number(source.odds) || 0,
    probability: Number(source.probability) || (Number(source.odds) > 1 ? 1 / Number(source.odds) : 0),
    marketKey: '',
    selection: '',
    side: '',
    line: null,
    team: ''
  };

  if (sport === 'basketball') {
    if (category === 'basketball-total' || /points/i.test(label)) {
      item.marketKey = 'points-ou';
      item.side = normalizedSide(tip);
      item.line = parseLine(tip) || Number(source.total) || null;
      item.selection = item.side;
      return item;
    }
    item.marketKey = 'moneyline';
    item.selection = tip === '2' || /away/i.test(label) ? 'away' : 'home';
    return item;
  }

  if (category === 'dnb' || /draw no bet/i.test(label)) {
    item.marketKey = 'dnb';
    item.selection = /away/i.test(tip + ' ' + label) || tip === 'Away (2)' ? 'away' : 'home';
    return item;
  }

  if (category === 'highestscoringhalf' || /highest scoring half/i.test(label)) {
    item.marketKey = 'hsh';
    item.selection = /2nd|second/i.test(tip) ? 'second' : /1st|first/i.test(tip) ? 'first' : '';
    return item;
  }

  if (category === 'corners1x2' || /corners 1x2/i.test(label)) {
    item.marketKey = 'corners-1x2';
    const code = String(source.selection || '').toUpperCase();
    item.selection = code === '1' || /home/i.test(tip) ? 'home' : code === '2' || /away/i.test(tip) ? 'away' : code === 'X' || /draw/i.test(tip) ? 'draw' : '';
    return item;
  }

  if (category === 'teamcorners' || (/corner/i.test(tip) && /^(home|away)\s/i.test(tip))) {
    item.marketKey = 'team-corners';
    item.team = /^away/i.test(tip) ? 'away' : 'home';
    item.side = normalizedSide(tip);
    item.line = parseLine(tip);
    item.selection = item.team + '-' + item.side;
    return item;
  }

  if (category === 'corners' || /corners/i.test(tip) || /corners/i.test(label)) {
    item.marketKey = 'corners-ou';
    item.side = normalizedSide(tip);
    item.line = parseLine(tip);
    item.selection = item.side;
    return item;
  }

  if (category === 'cards' || /cards/i.test(tip) || /cards/i.test(label)) {
    item.marketKey = 'cards-ou';
    item.side = normalizedSide(tip);
    item.line = parseLine(tip);
    item.selection = item.side;
    return item;
  }

  if (category === 'btts' || category === 'bttsno' || /both teams/i.test(label)) {
    item.marketKey = 'btts';
    item.selection = /no|not/i.test(tip + ' ' + label) ? 'no' : 'yes';
    return item;
  }

  if (/^(over|under)\s+\d+(?:\.\d+)?$/.test(tipLower) || /goals/i.test(label)) {
    item.marketKey = 'goals-ou';
    item.side = normalizedSide(tip);
    item.line = parseLine(tip);
    item.selection = item.side;
    return item;
  }

  if (category === '1x2' || category === 'dc12') {
    item.marketKey = /^(1x|x2|12)$/i.test(tip) ? 'dc' : '1x2';
    item.selection = tip === '1' ? 'home' : tip === '2' ? 'away' : tip === 'X' ? 'draw' : String(tip || '').toUpperCase();
    return item;
  }

  item.marketKey = category || 'unknown';
  item.selection = tip;
  return item;
}

function evaluateLeg(leg, result) {
  const item = normalizeLeg(leg);
  if (!result || result.finished === false) return 'pending';
  const score = result.score || {};
  const home = Number(score.home);
  const away = Number(score.away);
  if (!Number.isFinite(home) || !Number.isFinite(away)) return 'pending';

  if (item.marketKey === '1x2' || item.marketKey === 'dc' || item.marketKey === 'moneyline') {
    if (item.selection === 'home') return home > away ? 'won' : 'lost';
    if (item.selection === 'away') return away > home ? 'won' : 'lost';
    if (item.selection === 'draw') return home === away ? 'won' : 'lost';
    if (item.selection === '1X') return home >= away ? 'won' : 'lost';
    if (item.selection === 'X2') return away >= home ? 'won' : 'lost';
    if (item.selection === '12') return home !== away ? 'won' : 'lost';
    return 'unresolved';
  }

  if (item.marketKey === 'dnb') {
    if (home === away) return 'push';
    if (item.selection === 'home') return home > away ? 'won' : 'lost';
    if (item.selection === 'away') return away > home ? 'won' : 'lost';
    return 'unresolved';
  }

  if (item.marketKey === 'goals-ou') {
    if (!Number.isFinite(item.line)) return 'unresolved';
    const total = home + away;
    return item.side === 'under' ? (total < item.line ? 'won' : 'lost') : (total > item.line ? 'won' : 'lost');
  }

  if (item.marketKey === 'btts') {
    const yes = home > 0 && away > 0;
    return item.selection === 'no' ? (!yes ? 'won' : 'lost') : (yes ? 'won' : 'lost');
  }

  if (item.marketKey === 'hsh') {
    const halves = result.halves;
    if (!halves || !halves.first || !halves.second) return 'pending';
    const first = Number(halves.first.home) + Number(halves.first.away);
    const second = Number(halves.second.home) + Number(halves.second.away);
    if (first === second) return 'push';
    if (item.selection === 'second') return second > first ? 'won' : 'lost';
    if (item.selection === 'first') return first > second ? 'won' : 'lost';
    return 'unresolved';
  }

  if (item.marketKey === 'corners-ou' || item.marketKey === 'cards-ou') {
    const value = item.marketKey === 'corners-ou'
      ? result.corners && Number(result.corners.total)
      : result.cards && Number(result.cards.total);
    if (!Number.isFinite(value) || !Number.isFinite(item.line)) return 'pending';
    return item.side === 'under' ? (value < item.line ? 'won' : 'lost') : (value > item.line ? 'won' : 'lost');
  }

  if (item.marketKey === 'corners-1x2') {
    if (!result.corners) return 'pending';
    const homeCorners = Number(result.corners.home);
    const awayCorners = Number(result.corners.away);
    if (!Number.isFinite(homeCorners) || !Number.isFinite(awayCorners)) return 'pending';
    if (item.selection === 'home') return homeCorners > awayCorners ? 'won' : 'lost';
    if (item.selection === 'away') return awayCorners > homeCorners ? 'won' : 'lost';
    if (item.selection === 'draw') return homeCorners === awayCorners ? 'won' : 'lost';
    return 'unresolved';
  }

  if (item.marketKey === 'team-corners') {
    if (!result.corners) return 'pending';
    const corners = Number(result.corners[item.team]);
    if (!Number.isFinite(corners) || !Number.isFinite(item.line)) return 'pending';
    return item.side === 'under' ? (corners < item.line ? 'won' : 'lost') : (corners > item.line ? 'won' : 'lost');
  }

  if (item.marketKey === 'points-ou') {
    const total = home + away;
    if (!Number.isFinite(item.line)) return 'unresolved';
    return item.side === 'under' ? (total < item.line ? 'won' : 'lost') : (total > item.line ? 'won' : 'lost');
  }

  return 'unresolved';
}

function ticketTimestamp(ticket) {
  const value = ticket && (ticket.settledAt || ticket.updatedAt || ticket.generatedAt);
  const time = value ? Date.parse(value) : 0;
  return Number.isFinite(time) ? time : 0;
}

function serializeHistory() {
  const saved = {};
  ticketsByDay.forEach(function (tickets, day) { saved[day] = Array.from(tickets.values()); });
  return saved;
}

function mergeHistory(saved) {
  Object.keys(saved || {}).forEach(function (day) {
    if (!isValidDay(day)) return;
    const existing = ticketsByDay.get(day) || new Map();
    (Array.isArray(saved[day]) ? saved[day] : []).forEach(function (ticket) {
      if (!ticket || !ticket.id) return;
      const current = existing.get(ticket.id);
      if (!current || ticketTimestamp(ticket) > ticketTimestamp(current)) existing.set(ticket.id, ticket);
    });
    ticketsByDay.set(day, existing);
  });
}

function loadHistory() {
  try {
    mergeHistory(JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[sporty-learning] Could not load history:', error.message);
  }
  supabaseLoadPromise = loadFromSupabase();
  storageLoadPromise = loadFromStorage();
}

async function loadFromSupabase() {
  if (!supabase) return false;
  try {
    const { data, error } = await supabase.from('sportybuilder_history').select('day, tickets');
    if (error) throw error;
    const saved = {};
    (data || []).forEach(function (row) { saved[row.day] = Array.isArray(row.tickets) ? row.tickets : []; });
    mergeHistory(saved);
    supabaseTableAvailable = true;
    return true;
  } catch (err) {
    supabaseTableAvailable = false;
    console.warn('[sporty-learning] Supabase table unavailable:', err.message);
    return false;
  }
}

async function ensureStorageBucket() {
  if (!supabase || storageReady) return storageReady;
  try {
    const { data, error } = await supabase.storage.listBuckets();
    if (error) throw error;
    if ((data || []).some(function (bucket) { return bucket.name === STORAGE_BUCKET; })) {
      storageReady = true;
      return true;
    }
    const created = await supabase.storage.createBucket(STORAGE_BUCKET, {
      public: false,
      fileSizeLimit: '10MB'
    });
    if (created.error) throw created.error;
    storageReady = true;
    return true;
  } catch (err) {
    if (!/already exists/i.test(err.message || '')) {
      console.warn('[sporty-learning] Supabase storage unavailable:', err.message);
    }
    storageReady = /already exists/i.test(err.message || '');
    return storageReady;
  }
}

async function loadFromStorage() {
  if (!supabase || !await ensureStorageBucket()) return false;
  try {
    const { data, error } = await supabase.storage.from(STORAGE_BUCKET).download(STORAGE_OBJECT);
    if (error) {
      if (error.statusCode === 404 || /not found/i.test(error.message || '')) return false;
      throw error;
    }
    const saved = JSON.parse(await data.text());
    mergeHistory(saved);
    return true;
  } catch (err) {
    console.warn('[sporty-learning] Supabase storage load failed:', err.message);
    return false;
  }
}

function saveHistory(days) {
  try {
    const tempFile = HISTORY_FILE + '.tmp';
    fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
    fs.writeFileSync(tempFile, JSON.stringify(serializeHistory()));
    fs.renameSync(tempFile, HISTORY_FILE);
  } catch (error) {
    if (error.code !== 'EACCES') console.warn('[sporty-learning] Could not save history:', error.message);
  }
  persistToSupabase(days);
}

async function saveToSupabase(days) {
  if (!supabase || !supabaseTableAvailable) return false;
  const targets = (days && days.length ? days : [dayKey()]).filter(isValidDay);
  for (const day of targets) {
    const tickets = ticketsByDay.get(day);
    if (!tickets || tickets.size === 0) continue;
    try {
      const { error } = await supabase.from('sportybuilder_history').upsert([{
        day: day,
        tickets: Array.from(tickets.values()),
        updated_at: new Date().toISOString()
      }], { onConflict: 'day' });
      if (error) throw error;
    } catch (err) {
      supabaseTableAvailable = false;
      console.warn('[sporty-learning] Supabase table save failed:', err.message);
      return false;
    }
  }
  return true;
}

async function saveToStorage() {
  if (!supabase || !await ensureStorageBucket()) return false;
  try {
    const body = new Blob([JSON.stringify(serializeHistory())], { type: 'application/json' });
    const { error } = await supabase.storage.from(STORAGE_BUCKET).upload(STORAGE_OBJECT, body, {
      upsert: true,
      contentType: 'application/json',
      cacheControl: '3600'
    });
    if (error) throw error;
    return true;
  } catch (err) {
    console.warn('[sporty-learning] Supabase storage save failed:', err.message);
    return false;
  }
}

async function persistToSupabase(days) {
  const saved = await saveToSupabase(days);
  if (!saved) await saveToStorage();
}

function prune() {
  let changed = false;
  ticketsByDay.forEach(function (_, day) {
    if (!isValidDay(day) || dayAge(day) > RETENTION_DAYS || dayAge(day) < 0) {
      ticketsByDay.delete(day);
      changed = true;
    }
  });
  if (changed) saveHistory();
}

function allTickets() {
  const tickets = [];
  ticketsByDay.forEach(function (dayTickets) {
    dayTickets.forEach(function (ticket) { tickets.push(ticket); });
  });
  return tickets;
}

function parseScoreText(value) {
  const match = String(value || '').match(/(\d+)\s*-\s*(\d+)/);
  return match ? { home: Number(match[1]), away: Number(match[2]) } : null;
}

function statValue(periods, key) {
  if (!periods) return null;
  const groups = periods.All && periods.All.stats ? [periods.All] : [];
  if (Array.isArray(periods)) groups.push.apply(groups, periods.filter(function (p) { return p && p.stats; }));
  Object.keys(periods).forEach(function (name) {
    const period = periods[name];
    if (period && period.stats && groups.indexOf(period) === -1) groups.push(period);
  });
  for (const group of groups) {
    for (const row of group.stats || []) {
      if (row.key === key && Array.isArray(row.stats)) return row;
    }
  }
  return null;
}

function halfScore(periods, name) {
  const explicit = periods && periods[name] ? statValue({ All: periods[name] }, 'goals') : null;
  const values = explicit;
  if (!values || !Array.isArray(values.stats)) return null;
  const home = Number(values.stats[0]);
  const away = Number(values.stats[1]);
  return Number.isFinite(home) && Number.isFinite(away) ? { home: home, away: away } : null;
}

function extractFinalDetails(details) {
  if (!details || !details.content) return null;
  const periods = details.content.stats && details.content.stats.Periods;
  const cornersRow = statValue(periods, 'corners');
  const corners = cornersRow ? {
    home: Number(cornersRow.stats[0]) || 0,
    away: Number(cornersRow.stats[1]) || 0
  } : null;
  if (corners) corners.total = corners.home + corners.away;

  const yellows = statValue(periods, 'yellow_cards');
  const yellowTotal = yellows ? (Number(yellows.stats[0]) || 0) + (Number(yellows.stats[1]) || 0) : 0;
  const status = details.header && details.header.status;
  const reds = status ? ((Number(status.numberOfHomeRedCards) || 0) + (Number(status.numberOfAwayRedCards) || 0)) : 0;

  const halves = {
    first: halfScore(periods, 'FirstHalf') || halfScore(periods, '1stHalf') || halfScore(periods, 'First'),
    second: halfScore(periods, 'SecondHalf') || halfScore(periods, '2ndHalf') || halfScore(periods, 'Second')
  };

  return {
    corners: corners,
    cards: yellowTotal + reds > 0 ? { total: yellowTotal + reds } : null,
    halves: halves.first && halves.second ? halves : null
  };
}

function nameSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length);
  return 0;
}

function lookupFixture(map, home, away) {
  const homeKey = normalizeName(home);
  const awayKey = normalizeName(away);
  if (!homeKey || !awayKey) return null;
  const entries = map instanceof Map ? Array.from(map.entries()) : Object.entries(map || {});
  let best = null;
  let bestScore = 0;
  for (const entry of entries) {
    const parts = splitFixtureKey(entry[0]);
    if (!parts) continue;
    const entryHome = normalizeName(parts[0]);
    const entryAway = normalizeName(parts[1]);
    const direct = Math.min(nameSimilarity(entryHome, homeKey), nameSimilarity(entryAway, awayKey));
    const reverse = Math.min(nameSimilarity(entryHome, awayKey), nameSimilarity(entryAway, homeKey));
    const score = Math.max(direct, reverse * 0.9);
    if (score > bestScore) {
      bestScore = score;
      best = entry[1];
    }
  }
  return bestScore >= 0.6 ? best : null;
}

async function fetchFotMobResults(day) {
  if (fmobResultsCache.has(day)) return fmobResultsCache.get(day);
  const map = new Map();
  const compact = day.replace(/-/g, '');
  const data = await fotmobAuth.fetchJson('https://www.fotmob.com/api/data/matches?date=' + compact, 12000);
  (data && data.leagues || []).forEach(function (league) {
    (league.matches || []).forEach(function (match) {
      if (!match || !match.id || !match.status || !match.status.finished) return;
      const score = parseScoreText(match.status.scoreStr);
      if (!score) return;
      const home = match.home && (match.home.name || match.home.shortName);
      const away = match.away && (match.away.name || match.away.shortName);
      if (!home || !away) return;
      map.set(home + ' - ' + away, { matchId: String(match.id), score: score, finished: true, details: null });
    });
  });
  fmobResultsCache.set(day, map);
  return map;
}

async function fetchBasketballResults(day) {
  if (basketballResultsCache.has(day)) return basketballResultsCache.get(day);
  const map = new Map();
  const compact = day.replace(/-/g, '');
  const endpoints = [
    'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=' + compact,
    'https://site.api.espn.com/apis/site/v2/sports/basketball/euroleague/scoreboard?dates=' + compact,
    'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?dates=' + compact
  ];
  await Promise.all(endpoints.map(function (url) {
    return axios.get(url, { timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0' } })
      .then(function (response) { return response && response.data; })
      .catch(function () { return null; });
  })).then(function (responses) {
    responses.forEach(function (data) {
      (data && data.events || []).forEach(function (event) {
        const competition = event && event.competitions && event.competitions[0];
        if (!competition || competition.status && competition.status.type && !competition.status.type.completed) return;
        const competitors = competition.competitors || [];
        const home = competitors.find(function (c) { return c.homeAway === 'home'; });
        const away = competitors.find(function (c) { return c.homeAway === 'away'; });
        if (!home || !away) return;
        const score = { home: Number(home.score), away: Number(away.score) };
        if (!Number.isFinite(score.home) || !Number.isFinite(score.away)) return;
        const homeName = home.team && (home.team.displayName || home.team.shortDisplayName || home.team.name);
        const awayName = away.team && (away.team.displayName || away.team.shortDisplayName || away.team.name);
        if (homeName && awayName) map.set(homeName + ' - ' + awayName, { score: score, finished: true });
      });
    });
  });
  basketballResultsCache.set(day, map);
  return map;
}

function loadResultsCacheMap(day) {
  const map = new Map();
  try {
    const cache = require('./scraper').getResultsCache();
    const entries = cache && cache[day] ? cache[day] : {};
    Object.keys(entries).forEach(function (key) {
      const score = entries[key];
      if (!score || !Number.isFinite(Number(score.home)) || !Number.isFinite(Number(score.away))) return;
      map.set(key, { score: { home: Number(score.home), away: Number(score.away) }, finished: true });
    });
  } catch (e) {}
  return map;
}

async function fetchMatchDetails(matchId) {
  if (detailCache.has(matchId)) return detailCache.get(matchId);
  const data = await fotmobAuth.fetchJson('https://www.fotmob.com/api/data/matchDetails?matchId=' + encodeURIComponent(matchId), 12000);
  const details = extractFinalDetails(data);
  detailCache.set(matchId, details);
  return details;
}

async function settleHistory(options) {
  const opts = options || {};
  const force = opts.force === true;
  const now = Date.now();
  if (!force && settleInFlight) return settleInFlight;
  if (!force && now - lastSettleAt < SETTLE_MIN_INTERVAL_MS) return { checked: 0, settled: 0, skipped: 'recent' };

  const run = (async function () {
    prune();
    const current = Date.now();
    const eligible = allTickets().filter(function (ticket) {
      if (ticket.outcome === 'won' || ticket.outcome === 'lost' || ticket.outcome === 'push') return false;
      const issued = new Date(ticket.generatedAt || ticket.day + 'T00:00:00Z').getTime();
      return Number.isFinite(issued) && current - issued >= SETTLE_AFTER_MS;
    });
    if (!eligible.length) {
      lastSettleAt = Date.now();
      return { checked: 0, settled: 0 };
    }

  const days = Array.from(new Set(eligible.map(function (ticket) { return ticket.kickoffDate || ticket.day; })))
    .filter(isValidDay).sort();
  const footballMaps = new Map();
  const basketballMaps = new Map();
  const cachedResults = new Map();
  for (const day of days) {
    const needsFootball = eligible.some(function (ticket) {
      return (ticket.kickoffDate || ticket.day) === day && (ticket.legs || []).some(function (leg) { return (leg.sport || 'football') !== 'basketball'; });
    });
    const needsBasketball = eligible.some(function (ticket) {
      return (ticket.kickoffDate || ticket.day) === day && (ticket.legs || []).some(function (leg) { return leg.sport === 'basketball'; });
    });
    if (needsFootball) {
      cachedResults.set(day, loadResultsCacheMap(day));
      try { footballMaps.set(day, await fetchFotMobResults(day)); }
      catch (e) { footballMaps.set(day, new Map()); }
    }
    if (needsBasketball) {
      try { basketballMaps.set(day, await fetchBasketballResults(day)); }
      catch (e) { basketballMaps.set(day, new Map()); }
    }
  }

  let detailFetches = 0;
  const changedDays = new Set();
  let settled = 0;

  for (const ticket of eligible) {
    const day = ticket.kickoffDate || ticket.day;
    let allFinal = true;
    for (const leg of ticket.legs || []) {
      if (leg.outcome === 'won' || leg.outcome === 'lost' || leg.outcome === 'push') continue;
      const isBasketball = leg.sport === 'basketball';
      const footballMap = footballMaps.get(day);
      const basketballMap = basketballMaps.get(day);
      let result = isBasketball
        ? lookupFixture(basketballMap || new Map(), leg.home, leg.away)
        : lookupFixture(footballMap || new Map(), leg.home, leg.away);
      if (!result && !isBasketball) result = lookupFixture(cachedResults.get(day) || new Map(), leg.home, leg.away);
      if (!result) {
        leg.outcome = 'pending';
        allFinal = false;
        continue;
      }
      const needsDetails = !isBasketball && /corners|cards|hsh|highestscoringhalf/i.test(normalizeLeg(leg).marketKey + ' ' + leg.category + ' ' + leg.marketLabel);
      if (needsDetails && result.matchId && detailFetches < MAX_SETTLE_DETAILS) {
        detailFetches++;
        const details = await fetchMatchDetails(result.matchId);
        if (details) {
          result.corners = details.corners;
          result.cards = details.cards;
          result.halves = details.halves;
        }
      }
      const outcome = evaluateLeg(leg, result);
      leg.outcome = outcome;
      if (outcome === 'pending') allFinal = false;
      if (outcome === 'unresolved') allFinal = true;
      if (outcome !== 'pending') leg.finalScore = Number(result.score.home) + ' - ' + Number(result.score.away);
    }

    const outcomes = (ticket.legs || []).map(function (leg) { return leg.outcome; });
    const age = now - new Date(ticket.generatedAt || ticket.day + 'T00:00:00Z').getTime();
    const hasLost = outcomes.indexOf('lost') !== -1;
    const hasPending = outcomes.indexOf('pending') !== -1;
    const hasUnresolved = outcomes.indexOf('unresolved') !== -1;
    const hasWon = outcomes.indexOf('won') !== -1;
    const allPush = outcomes.length > 0 && outcomes.every(function (outcome) { return outcome === 'push'; });
    if (hasLost) ticket.outcome = 'lost';
    else if (hasPending) ticket.outcome = 'pending';
    else if (hasUnresolved) ticket.outcome = 'unresolved';
    else if (allFinal || age >= UNRESOLVED_AFTER_MS) ticket.outcome = hasWon ? 'won' : allPush ? 'push' : 'unresolved';
    else ticket.outcome = 'pending';

    if (ticket.outcome !== 'pending') {
      ticket.settledAt = new Date().toISOString();
      settled++;
    }
    changedDays.add(ticket.day);
  }

    if (changedDays.size) {
      saveHistory(Array.from(changedDays));
      weightCache = null;
      weightFetchedAt = 0;
    }
    lastSettleAt = Date.now();
    return { checked: eligible.length, settled: settled };
  })();

  if (force) return run;
  settleInFlight = run.finally(function () { settleInFlight = null; });
  return settleInFlight;
}

function getPerformanceSummary(days) {
  prune();
  const windowDays = Number(days) > 0 ? Number(days) : 30;
  const cutoff = dayKey(Date.now() - windowDays * 86400000);
  const selected = allTickets().filter(function (ticket) {
    return (ticket.day || '') >= cutoff && ticket.outcome !== 'pending';
  });
  const settled = selected.filter(function (ticket) { return ['won', 'lost', 'push'].indexOf(ticket.outcome) !== -1; });
  const wins = settled.filter(function (ticket) { return ticket.outcome === 'won'; }).length;
  const losses = settled.filter(function (ticket) { return ticket.outcome === 'lost'; }).length;
  const pushes = settled.filter(function (ticket) { return ticket.outcome === 'push'; }).length;
  const byMarket = new Map();
  const byLeague = new Map();
  const byTeam = new Map();
  let expectedTotal = 0;
  let legDecided = 0;
  let ticketExpectedTotal = 0;
  let ticketDecided = 0;

  function addBucket(map, key, probability, won) {
    if (!key) return;
    const entry = map.get(key) || { key: key, samples: 0, won: 0, lost: 0, expected: 0 };
    entry.samples++;
    entry.expected += clamp(probability, 0.01, 0.99);
    if (won) entry.won++;
    else entry.lost++;
    map.set(key, entry);
  }

  selected.forEach(function (ticket) {
    if (ticket.outcome === 'won' || ticket.outcome === 'lost') {
      const expected = Number(ticket.codeQuality && ticket.codeQuality.estimatedWinProbability);
      if (Number.isFinite(expected)) {
        ticketExpectedTotal += clamp(expected, 0.001, 0.999);
        ticketDecided++;
      }
    }
    (ticket.legs || []).forEach(function (leg) {
      if (['won', 'lost'].indexOf(leg.outcome) === -1) return;
      const item = normalizeLeg(leg);
      const probability = clamp(item.probability, 0.01, 0.99);
      const won = leg.outcome === 'won';
      addBucket(byMarket, item.marketKey, probability, won);
      addBucket(byLeague, normalizeName(item.league), probability, won);
      addBucket(byTeam, normalizeName(item.home), probability, won);
      addBucket(byTeam, normalizeName(item.away), probability, won);
      expectedTotal += probability;
      legDecided++;
    });
  });

  function summarize(map) {
    return Array.from(map.values()).map(function (entry) {
      return {
        key: entry.key,
        samples: entry.samples,
        won: entry.won,
        lost: entry.lost,
        hitRate: round(entry.won / Math.max(1, entry.won + entry.lost), 3),
        expectedRate: round(entry.expected / Math.max(1, entry.samples), 3)
      };
    }).sort(function (a, b) { return b.samples - a.samples; }).slice(0, 40);
  }

  const markets = summarize(byMarket).map(function (entry) {
    return {
      marketKey: entry.key,
      samples: entry.samples,
      won: entry.won,
      lost: entry.lost,
      hitRate: entry.hitRate,
      expectedRate: entry.expectedRate
    };
  });

  return {
    days: windowDays,
    tickets: {
      tracked: selected.length,
      settled: settled.length,
      won: wins,
      lost: losses,
      push: pushes,
      unresolved: selected.filter(function (ticket) { return ticket.outcome === 'unresolved'; }).length,
      winRate: round(wins / Math.max(1, wins + losses), 3),
      expectedRate: round(ticketExpectedTotal / Math.max(1, ticketDecided), 3),
      samples: ticketDecided
    },
    legs: {
      decided: legDecided,
      expectedRate: round(expectedTotal / Math.max(1, legDecided), 3)
    },
    byMarket: markets,
    byLeague: summarize(byLeague),
    byTeam: summarize(byTeam),
    generatedAt: new Date().toISOString()
  };
}

function buildWeights(days) {
  const summary = getPerformanceSummary(days);
  const globalSample = summary.tickets.samples;
  const overallExpected = summary.tickets.expectedRate || summary.legs.expectedRate || 0;
  const globalDelta = globalSample >= MIN_SAMPLE_SIZE
    ? clamp((summary.tickets.winRate - overallExpected) * 0.35, -0.12, 0.12)
    : 0;
  const market = {};
  const league = {};
  const team = {};

  function addWeights(entries, target, minimum, cap, factor) {
    entries.forEach(function (entry) {
      if (entry.samples < minimum) return;
      const sampleFactor = Math.min(1, entry.samples / 20);
      const delta = clamp((entry.hitRate - entry.expectedRate) * factor * sampleFactor, -cap, cap);
      if (Math.abs(delta) > 0.001) target[entry.key] = round(delta, 4);
    });
  }

  summary.byMarket.forEach(function (entry) {
    if (entry.samples < MIN_SAMPLE_SIZE) return;
    addWeights([entry], market, MIN_SAMPLE_SIZE, 0.22, 0.65);
  });
  addWeights(summary.byLeague, league, 10, 0.08, 0.35);
  addWeights(summary.byTeam, team, 12, 0.05, 0.3);

  return {
    global: round(globalDelta, 4),
    market: market,
    league: league,
    team: team,
    sampleSize: summary.legs.decided,
    summary: summary
  };
}

function getLearningWeights(days) {
  const windowDays = Number(days) > 0 ? Number(days) : 30;
  if (weightCache && weightCache.days === windowDays && Date.now() - weightFetchedAt < WEIGHT_TTL_MS) return weightCache.weights;
  const weights = buildWeights(windowDays);
  weightCache = { days: windowDays, weights: weights };
  weightFetchedAt = Date.now();
  return weights;
}

function learningAdjustment(leg, weights) {
  const item = normalizeLeg(leg);
  const source = weights || getLearningWeights();
  let adjustment = Number(source.global) || 0;
  adjustment += Number(source.market && source.market[item.marketKey]) || 0;
  const league = normalizeName(item.league);
  if (league && source.league) adjustment += Number(source.league[league]) || 0;
  if (source.team) {
    adjustment += Number(source.team[normalizeName(item.home)]) || 0;
    adjustment += Number(source.team[normalizeName(item.away)]) || 0;
  }
  return round(clamp(adjustment, -0.35, 0.35), 4);
}

function scoreTicket(legs, weights) {
  const items = (legs || []).map(normalizeLeg);
  if (!items.length) {
    return { score: 1, rating: 'Risky', estimatedWinProbability: 0, expectedEdge: 0, learnedAdjustment: 0 };
  }
  const source = weights || getLearningWeights();
  let modelProbability = 1;
  let marketProbability = 1;
  let adjustmentTotal = 0;
  items.forEach(function (item) {
    modelProbability *= clamp(item.probability, 0.01, 0.99);
    marketProbability *= clamp(1 / Math.max(1.01, item.odds), 0.01, 0.99);
    adjustmentTotal += learningAdjustment(item, source);
  });
  const expectedEdge = modelProbability / Math.max(0.0001, marketProbability) - 1;
  const averageAdjustment = adjustmentTotal / items.length;
  const base = 10 * Math.pow(modelProbability, 0.25);
  const score = clamp(base + clamp(expectedEdge, -0.25, 0.25) * 6 + averageAdjustment * 4, 1, 9.9);
  return {
    score: round(score, 1),
    rating: score >= 9 ? 'Elite' : score >= 8 ? 'Strong' : score >= 6.5 ? 'Good' : score >= 5 ? 'Balanced' : 'Risky',
    estimatedWinProbability: round(modelProbability, 4),
    expectedEdge: round(expectedEdge, 3),
    learnedAdjustment: round(averageAdjustment, 3)
  };
}

function attachTicketQuality(result) {
  if (!result || !result.success) return result;
  const quality = scoreTicket(result.legs);
  result.codeQualityScore = quality.score;
  result.codeQualityRating = quality.rating;
  result.codeQuality = quality;
  result.learningSamples = getLearningWeights().sampleSize;
  return result;
}

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + crypto.randomBytes(6).toString('hex');
}

function kickoffDateFor(result) {
  const dates = (result.legs || []).map(function (leg) { return String(leg.date || ''); }).filter(isValidDay).sort();
  return dates[0] || dayKey(result.generatedAt);
}

function recordTicket(result) {
  if (!result || !result.success) return result;
  attachTicketQuality(result);
  const day = dayKey(result.generatedAt);
  const stored = {
    id: result.ticketId || newId(),
    day: day,
    kickoffDate: kickoffDateFor(result),
    generatedAt: result.generatedAt || new Date().toISOString(),
    targetOdds: Number(result.targetOdds) || 0,
    totalOdds: Number(result.totalOdds) || 0,
    legCount: Number(result.legCount) || (result.legs ? result.legs.length : 0),
    sport: result.sport || 'all',
    filters: result.filters || {},
    code: result.code || '',
    codeQualityScore: result.codeQualityScore,
    codeQualityRating: result.codeQualityRating,
    codeQuality: result.codeQuality,
    outcome: 'pending',
    legs: (result.legs || []).map(function (leg) {
      return Object.assign({}, normalizeLeg(leg), {
        match: leg.match,
        home: leg.home,
        away: leg.away,
        league: leg.league,
        odds: Number(leg.odds) || 0,
        probability: Number(leg.probability) || (Number(leg.odds) > 1 ? 1 / Number(leg.odds) : 0),
        outcome: 'pending',
        finalScore: null
      });
    })
  };
  const tickets = ticketsByDay.get(day) || new Map();
  tickets.set(stored.id, stored);
  ticketsByDay.set(day, tickets);
  result.ticketId = stored.id;
  saveHistory([day]);
  return result;
}

function getPublicHistory(days, limit) {
  prune();
  const windowDays = Number(days) > 0 ? Number(days) : 7;
  const size = Math.min(100, Math.max(1, Number(limit) || 20));
  const cutoff = dayKey(Date.now() - windowDays * 86400000);
  return allTickets()
    .filter(function (ticket) { return ticket.day >= cutoff && ticket.outcome !== 'pending'; })
    .sort(function (a, b) { return new Date(b.generatedAt) - new Date(a.generatedAt); })
    .slice(0, size)
    .map(function (ticket) {
      return {
        id: ticket.id,
        generatedAt: ticket.generatedAt,
        totalOdds: ticket.totalOdds,
        outcome: ticket.outcome,
        legCount: ticket.legCount,
        qualityScore: ticket.codeQualityScore,
        qualityRating: ticket.codeQualityRating,
        legs: (ticket.legs || []).map(function (leg) {
          return {
            match: leg.match,
            marketLabel: leg.marketLabel,
            odds: leg.odds,
            outcome: leg.outcome,
            finalScore: leg.finalScore
          };
        })
      };
    });
}

async function ensurePersistence() {
  if (supabaseLoadPromise) await supabaseLoadPromise;
  if (storageLoadPromise) await storageLoadPromise;
  return persistenceStatus();
}

function persistenceStatus() {
  return {
    supabase: !!supabase,
    table: supabaseTableAvailable,
    storage: storageReady,
    trackedTickets: allTickets().length,
    bucket: STORAGE_BUCKET,
    object: STORAGE_OBJECT
  };
}

loadHistory();

module.exports = {
  persistenceStatus,
  ensurePersistence,
  recordTicket,
  attachTicketQuality,
  settleHistory,
  getPerformanceSummary,
  getLearningWeights,
  learningAdjustment,
  scoreTicket,
  getPublicHistory,
  normalizeLeg,
  evaluateLeg
};
