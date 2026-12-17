'use strict';

const fs = require('fs');
const path = require('path');
const { getAvailableMatches, getSportybetCornerMarketBundle, getSportybetBookingsMarkets, isMarketTemporarilyUnavailable } = require('./bookingCodes/resolver');
const { createCodeFromLegs } = require('./bookingCodes/converter');
const { fetchTodayStreaks } = require('./h2hWinningStreaks');
const { watDate } = require('./twoOddsOfDay');
const { poissonOver } = require('./cornersPipeline');
const { recordTicket, getLearningWeights, learningAdjustment } = require('./sportyBuilderHistory');

const SPORTYBUILDER_MARKETS = Object.freeze([
  '1x2', 'dc12', 'over15', 'over25', 'over35', 'under15', 'under25',
  'btts', 'bttsno', 'highestscoringhalf', 'dnb', 'corners', 'cards', 'basketball-total'
]);
const FOOTBALL_ONLY_MARKETS = Object.freeze([
  'dc12', 'over15', 'over25', 'over35', 'under15', 'under25',
  'btts', 'bttsno', 'highestscoringhalf', 'dnb', 'corners', 'cards'
]);
const HIGHER_ODDS_MARKETS = Object.freeze(['over35', 'bttsno', 'highestscoringhalf', 'corners', 'cards']);
const CORNER_VARIANT_CATEGORIES = Object.freeze(['corners1x2', 'teamcorners']);
const SAFE_MARKET_FACTORS = Object.freeze({
  over15: 1.04,
  over25: 1,
  dc12: 1.02,
  corners: 0.92,
  corners1x2: 0.9,
  teamcorners: 0.9,
  cards: 0.91,
  over35: 0.84,
  highestscoringhalf: 0.86
});
const SAFE_TOTAL_MAX_ODDS = 2.2;
const SAFE_HIGH_TARGET_TOTAL_MAX_ODDS = 3;
const HSH_LOOKAHEAD_HOURS = 7 * 24;
const MIN_LEG_ODDS = 1.06;
const MIN_FILTER_ODDS = 1.06;
const MAX_FILTER_ODDS = 20;
const MAX_FILTER_ITEMS = 8;
const MAX_LEAGUE_LENGTH = 60;
const SPORTYBUILDER_WINDOW_OPTIONS = Object.freeze([3, 6, 12, 24, 48]);
const DEFAULT_WINDOW_HOURS = 36;

function estimatedOdds(prob) {
  const p = Math.max(0.01, Math.min(0.95, prob));
  return Number((1 / p * 0.95).toFixed(2));
}

function getLiveTotalSelection(match, total, side) {
  const row = match && match.totals && match.totals[String(total)] && match.totals[String(total)][side];
  if (!row || !row.marketId || !row.outcomeId || !Number.isFinite(Number(row.odds)) || Number(row.odds) <= 1) return null;
  return {
    odds: Number(row.odds),
    selection: { marketId: String(row.marketId), outcomeId: String(row.outcomeId), specifier: row.specifier || 'total=' + total }
  };
}

function impliedProbability(odds) {
  const n = Number(odds);
  return Number.isFinite(n) && n > 1 ? 1 / n : 0;
}

function selectionAccuracyScore(candidate) {
  if (!candidate) return 0;
  // Use SportyBet's offered price as the baseline and blend in only explicit,
  // independent probability forecasts. Other heuristic confidence fields are
  // not calibrated and must not be treated as measured accuracy.
  const priceProbability = impliedProbability(candidate.odds);
  if (!priceProbability) return 1e-9;
  const forecasts = (candidate.sourceSignals || [])
    .map(function (signal) { return Number(signal && signal.probability); })
    .filter(function (probability) { return Number.isFinite(probability) && probability >= 0 && probability <= 1; });
  if (!forecasts.length) return priceProbability;
  const forecastProbability = forecasts.reduce(function (sum, probability) { return sum + probability; }, 0) / forecasts.length;
  // Bookmaker prices remain the strongest baseline; external forecasts can
  // adjust the ranking modestly when they independently support a selection.
  return priceProbability * 0.75 + forecastProbability * 0.25;
}

function selectionSafetyFactor(candidate) {
  if (!candidate) return 1;
  const category = String(candidate.category || '');
  const marketFactor = SAFE_MARKET_FACTORS[category];
  if (marketFactor === undefined) return 1;
  const quality = Math.max(55, Math.min(95, Number(candidate.qualityScore) || 72)) / 100;
  const implied = Math.round(impliedProbability(candidate.odds) * 100);
  const confidence = Math.max(40, Math.min(95, Number(candidate.confidence) || implied || 55)) / 100;
  return marketFactor * (0.94 + quality * 0.03 + confidence * 0.03);
}

// Calculate fair/vig-adjusted Double Chance odds from 1X2 prices
function calculateDoubleChanceOdds(odds, tip) {
  if (!odds) return null;
  const h = Number(odds['1']);
  const d = Number(odds['X']);
  const a = Number(odds['2']);

  if (tip === '1X') {
    if (h && d) {
      const prob = (1 / h) + (1 / d);
      return Number(Math.max(1.05, 1 / prob).toFixed(2));
    }
    if (h) {
      const prob = (1 / h) + (1 / 3.40);
      return Number(Math.max(1.05, 1 / prob).toFixed(2));
    }
  } else if (tip === 'X2') {
    if (a && d) {
      const prob = (1 / a) + (1 / d);
      return Number(Math.max(1.05, 1 / prob).toFixed(2));
    }
    if (a) {
      const prob = (1 / a) + (1 / 3.40);
      return Number(Math.max(1.05, 1 / prob).toFixed(2));
    }
  } else if (tip === '12') {
    if (h && a) {
      const prob = (1 / h) + (1 / a);
      return Number(Math.max(1.05, 1 / prob).toFixed(2));
    }
  }
  return null;
}

// Helper to get Lagos local time formatted as 'YYYY-MM-DD HH:MM'
function lagosNowString() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(new Date());
  function get(type) {
    const f = parts.find(p => p.type === type);
    return f ? f.value : '00';
  }
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}`;
}

function lagosDateTimeString(offsetHours) {
  const d = new Date(Date.now() + (offsetHours || 0) * 3600 * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(d);
  function get(type) {
    const f = parts.find(p => p.type === type);
    return f ? f.value : '00';
  }
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}`;
}

function kickoffString(dateStr, timeStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const t = String(timeStr || '').trim();
  if (!/^\d{1,2}:\d{2}$/.test(t)) return null;
  const bits = t.split(':');
  return `${dateStr} ${(bits[0].length === 1 ? '0' + bits[0] : bits[0])}:${bits[1]}`;
}

function hasKickedOff(dateStr, timeStr) {
  const k = kickoffString(dateStr, timeStr);
  if (!k) return false;
  return k < lagosNowString();
}

function withinTargetWindow(dateStr, timeStr, hours) {
  const k = kickoffString(dateStr, timeStr);
  if (!k) return true; // if time unknown, accept if date is today
  return k >= lagosNowString() && k <= lagosDateTimeString(hours || 36);
}

function normaliseTeam(value) {
  return String(value || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(fc|afc|cf|sc|ac|as|ss|cd|ud|sd|rc|rcd|fk|bk|if|ff|sv|vfl|vfb|tsg|spvgg|club|the|united|de|do|da|del)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^\d+\s+/, '')
    .replace(/\s+(18|19|20)\d{2}$/, '')
    .replace(/\s+/g, ' ').trim();
}

function normaliseSportFilter(value) {
  const sport = String(value || '').toLowerCase().trim();
  return sport === 'football' || sport === 'basketball' ? sport : 'all';
}

const MARKET_ALIASES = {
  '1x2': '1x2', 'match result': '1x2', 'match winner': '1x2', 'double chance': '1x2',
  dc: '1x2', '1x': '1x2', x2: '1x2', moneyline: '1x2',
  dc12: 'dc12', 'dc 12': 'dc12', 'double chance 12': 'dc12', 'home or away': 'dc12',
  over15: 'over15', 'over 1 5': 'over15', o15: 'over15',
  over25: 'over25', 'over 2 5': 'over25', o25: 'over25',
  over35: 'over35', 'over 3 5': 'over35', o35: 'over35',
  under15: 'under15', 'under 1 5': 'under15', u15: 'under15',
  under25: 'under25', 'under 2 5': 'under25', u25: 'under25',
  btts: 'btts', 'btts yes': 'btts', 'both teams to score': 'btts', gg: 'btts',
  bttsno: 'bttsno', 'btts no': 'bttsno', 'btts ng': 'bttsno', ng: 'bttsno',
  'both teams not to score': 'bttsno', 'both teams to fail to score': 'bttsno',
  highestscoringhalf: 'highestscoringhalf', hsh: 'highestscoringhalf', 'highest scoring half': 'highestscoringhalf',
  dnb: 'dnb', 'draw no bet': 'dnb',
  corners: 'corners', corner: 'corners', 'over 9 5 corners': 'corners',
  cards: 'cards', card: 'cards', bookings: 'cards', booking: 'cards', 'over 4 5 cards': 'cards',
  'basketball-total': 'basketball-total', 'basketball total': 'basketball-total', 'points total': 'basketball-total'
};

function normaliseFilterText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function normaliseFilterList(value, maxItems) {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const seen = new Set();
  const result = [];
  for (const entry of raw) {
    if (result.length >= maxItems) break;
    const normalised = normaliseFilterText(entry);
    if (!normalised || seen.has(normalised)) continue;
    seen.add(normalised);
    result.push(normalised);
  }
  return result;
}

function optionalOdds(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function validateSportyFilters(input) {
  const options = input || {};
  const errors = [];
  const sport = normaliseSportFilter(options.sport);

  const markets = [];
  for (const entry of normaliseFilterList(options.markets, MAX_FILTER_ITEMS)) {
    const key = entry.replace(/\s+/g, ' ');
    const canonical = MARKET_ALIASES[key] || (SPORTYBUILDER_MARKETS.includes(entry.replace(/\s+/g, '-')) ? entry.replace(/\s+/g, '-') : null);
    if (!canonical) errors.push(`Unsupported market: ${key}.`);
    else if (!markets.includes(canonical)) markets.push(canonical);
  }

  const leagues = normaliseFilterList(options.leagues, MAX_FILTER_ITEMS);
  for (const league of leagues) {
    if (league.length > MAX_LEAGUE_LENGTH) errors.push('League names must be 60 characters or fewer.');
  }

  const minOddsPerLeg = optionalOdds(options.minOddsPerLeg);
  const maxOddsPerLeg = optionalOdds(options.maxOddsPerLeg);
  if (minOddsPerLeg !== null && (minOddsPerLeg < MIN_FILTER_ODDS || minOddsPerLeg > MAX_FILTER_ODDS)) {
    errors.push(`Minimum odds per leg must be between ${MIN_FILTER_ODDS.toFixed(2)} and ${MAX_FILTER_ODDS}.`);
  }
  if (maxOddsPerLeg !== null && (maxOddsPerLeg < MIN_FILTER_ODDS || maxOddsPerLeg > MAX_FILTER_ODDS)) {
    errors.push(`Maximum odds per leg must be between ${MIN_FILTER_ODDS.toFixed(2)} and ${MAX_FILTER_ODDS}.`);
  }
  if (minOddsPerLeg !== null && Number.isFinite(minOddsPerLeg) &&
      maxOddsPerLeg !== null && Number.isFinite(maxOddsPerLeg) && maxOddsPerLeg <= minOddsPerLeg) {
    errors.push('Maximum odds per leg must be greater than minimum odds per leg.');
  }

  let numLegs = null;
  if (options.numLegs !== undefined && options.numLegs !== null && options.numLegs !== '') {
    numLegs = Number(options.numLegs);
    if (!Number.isInteger(numLegs) || numLegs < 2 || numLegs > 20) errors.push('Number of matches must be a whole number between 2 and 20.');
  }

  let windowHours = null;
  if (options.windowHours !== undefined && options.windowHours !== null && options.windowHours !== '') {
    const requestedWindow = Number(options.windowHours);
    if (!Number.isInteger(requestedWindow) || !SPORTYBUILDER_WINDOW_OPTIONS.includes(requestedWindow)) {
      errors.push(`Time window must be one of: ${SPORTYBUILDER_WINDOW_OPTIONS.join(', ')} hours.`);
    } else {
      windowHours = requestedWindow;
    }
  }

  const straightWinsOnly = options.straightWinsOnly === true;

  if (sport === 'football' && markets.includes('basketball-total')) {
    errors.push('Basketball points totals need basketball or all sports.');
  }
  if (sport === 'basketball') {
    const footballOnly = markets.filter(m => FOOTBALL_ONLY_MARKETS.includes(m));
    if (footballOnly.length) errors.push('Football markets need football or all sports.');
  }
  if (straightWinsOnly && markets.length && markets.every(m => m === 'basketball-total')) {
    errors.push('Straight wins are not available on basketball points totals.');
  }
  if (numLegs !== null && Number.isInteger(numLegs) && minOddsPerLeg !== null &&
      Number.isFinite(minOddsPerLeg) && Math.pow(minOddsPerLeg, numLegs) > 50) {
    errors.push(`${numLegs} legs at ${minOddsPerLeg.toFixed(2)} odds each would exceed the 50x ticket limit. Lower the leg count or the minimum odds.`);
  }

  return {
    ok: errors.length === 0,
    errors,
    filters: { sport, markets, leagues, minOddsPerLeg, maxOddsPerLeg, numLegs, straightWinsOnly, windowHours }
  };
}

function matchesSportyFilters(candidate, filters) {
  if (!filters) return true;
  if (filters.markets && filters.markets.length) {
    const category = CORNER_VARIANT_CATEGORIES.includes(candidate.category) ? 'corners' : candidate.category;
    if (!filters.markets.includes(candidate.category) && !filters.markets.includes(category)) return false;
  }
  if (filters.leagues && filters.leagues.length) {
    const league = normaliseFilterText(candidate.league);
    if (!filters.leagues.some(l => league === l || league.indexOf(l) !== -1)) return false;
  }
  const odds = Number(candidate.odds);
  if (filters.minOddsPerLeg !== null && Number.isFinite(filters.minOddsPerLeg) && odds < filters.minOddsPerLeg) return false;
  if (filters.maxOddsPerLeg !== null && Number.isFinite(filters.maxOddsPerLeg) && odds > filters.maxOddsPerLeg) return false;
  if (filters.straightWinsOnly) {
    if (candidate.category === 'basketball-total') return false;
    if (candidate.category === '1x2' && candidate.tip !== '1' && candidate.tip !== '2') return false;
  }
  return true;
}

const TEAM_ALIASES = {
  taiwan: 'chinese taipei',
  'south korea': 'korea republic',
  iran: 'ir iran',
  'north korea': 'korea dpr',
  usa: 'united states',
  czechia: 'czech republic',
  'ivory coast': 'cote divoire',
  'dr congo': 'congo dr',
  'democratic republic of congo': 'congo dr',
  'democratic republic of the congo': 'congo dr',
  'cape verde': 'cabo verde',
  'bosnia and herzegovina': 'bosnia herzegovina',
  macedonia: 'north macedonia',
  kyrgyzstan: 'kyrgyz republic',
  syria: 'syrian arab republic',
  burma: 'myanmar',
  'comoro islands': 'comoros',
  'republic of the gambia': 'gambia'
};

function tokenSetMatch(nameA, nameB) {
  if (!nameA || !nameB) return false;
  if (nameA === nameB) return true;
  const tA = nameA.split(' ').filter(Boolean).sort().join(' ');
  const tB = nameB.split(' ').filter(Boolean).sort().join(' ');
  return tA === tB;
}

function isInvalidFixture(home, away) {
  const h = String(home || '').toLowerCase().trim();
  const a = String(away || '').toLowerCase().trim();
  if (!h || !a || h === a) return true;
  if (h === 'home' || a === 'away' || h === 'away' || a === 'home') return true;
  if (/special|corner|cards|penalt|substitut|offside/i.test(h) || /special|corner|cards|penalt|substitut|offside/i.test(a)) return true;
  return false;
}

function aliasTeam(name) {
  const base = normaliseTeam(name);
  return TEAM_ALIASES[base] || base;
}

function matchKey(home, away) {
  return `${aliasTeam(home)}|${aliasTeam(away)}`;
}

// Load Unbeaten streak cache
function loadUnbeatenCache(today) {
  const cachePath = path.join(process.cwd(), 'h2h-unbeaten-cache.json');
  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (data && data.dates) {
        return data.dates[today] || [];
      }
    }
  } catch (e) {}
  return [];
}

// Load Predictions Cache
function loadPredictionsCache() {
  const cachePath = path.join(process.cwd(), 'predictions-cache.json');
  try {
    if (fs.existsSync(cachePath)) {
      return JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
    }
  } catch (e) {}
  return {};
}

// Load Highest Scoring Half Cache
function loadHshCache(today) {
  const cachePath = path.join(process.cwd(), 'highest-scoring-half-cache.json');
  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
      if (data && data.dates) {
        return Object.keys(data.dates)
          .filter(function (date) { return date >= today; })
          .sort()
          .reduce(function (all, date) {
            return all.concat((data.dates[date] || []).map(function (pick) {
              return Object.assign({ sourceDate: date }, pick);
            }));
          }, []);
      }
    }
  } catch (e) {}
  return [];
}

// Load Corners Cache
function loadCornersCache() {
  const cachePath = path.join(process.cwd(), 'corners-cache.json');
  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
      return Array.isArray(data.matches) ? data.matches : [];
    }
  } catch (e) {}
  return [];
}

// Load Corners 1X2 Cache
function loadCorners1x2Cache() {
  const cachePath = path.join(process.cwd(), 'corners-1x2-cache.json');
  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
      return Array.isArray(data.matches) ? data.matches : [];
    }
  } catch (e) {}
  return [];
}

// Load Cards Cache
function loadCardsCache() {
  const cachePath = path.join(process.cwd(), 'cards-cache.json');
  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
      return Array.isArray(data.matches) ? data.matches : [];
    }
  } catch (e) {}
  return [];
}

// Load the full scored fixture list from a pipeline diagnostics file. The
// daily pick caches only expose ~10 fixtures, which is too few once early
// kickoffs have started; the diagnostics hold every scored fixture for the day.
function loadPipelineScored(fileName, targetDate) {
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), 'data', fileName), 'utf8');
    const data = JSON.parse(raw);
    if (!data) return [];
    if (targetDate && data.targetDate && data.targetDate !== targetDate) return [];
    return Array.isArray(data.scored) ? data.scored : [];
  } catch (e) {
    return [];
  }
}

// Choose a live Over line for a corner/cards total model. Prefer the line the
// model was built around, then the closest live alternative, adjusting the
// probability down as the line moves above the model total.
function pickModelTotalLine(lines, baseLine, baseProbability, expected, maxOdds, minProbability = 0.6) {
  const options = [];
  const lambda = Number.isFinite(Number(expected)) && Number(expected) > 0 ? Number(expected) : baseLine;
  const baseProb = Number(baseProbability) / 100 || 0.55;
  for (const specifier of Object.keys(lines || {})) {
    const total = Number(String(specifier).replace('total=', ''));
    if (!Number.isFinite(total)) continue;
    const row = lines[specifier] && lines[specifier].over;
    if (!row || !row.marketId || !row.outcomeId) continue;
    const odds = Number(row.odds);
    if (!Number.isFinite(odds) || odds < 1.40 || odds > (Number.isFinite(maxOdds) ? maxOdds : 8)) continue;
    const probability = Math.max(0.35, Math.min(0.95, baseProb - (total - baseLine) * 0.11));
    if (probability < minProbability) continue;
    const distance = Math.abs(total - baseLine) + Math.abs(total - lambda) * 0.35;
    options.push({ side: 'over', total, specifier, row, odds, probability, distance });
  }
  options.sort((a, b) => b.probability - a.probability || a.distance - b.distance || a.odds - b.odds);
  return options[0] || null;
}

// Pick the team-corner line with the strongest model probability at a
// sensible price. Lines are half-goals, so P(over total) is P(X > total).
function pickTeamCornerLine(lines, expected, maxOdds = SAFE_TOTAL_MAX_ODDS, minProbability = 0.72, minMargin = 0.4) {
  const lambda = Number(expected);
  if (!Number.isFinite(lambda) || lambda <= 0) return null;
  const options = [];
  for (const specifier of Object.keys(lines || {})) {
    const total = Number(specifier.replace('total=', ''));
    const distance = Math.abs(total - lambda);
    if (!Number.isFinite(total) || distance > 2.6 || distance < minMargin) continue;
    for (const side of ['over', 'under']) {
      const row = lines[specifier] && lines[specifier][side];
      if (!row || !row.marketId || !row.outcomeId) continue;
      const odds = Number(row.odds);
      if (!Number.isFinite(odds) || odds < 1.30 || odds > maxOdds) continue;
      const overProbability = poissonOver(total, lambda);
      const probability = side === 'over' ? overProbability : 1 - overProbability;
      if (!Number.isFinite(probability) || probability < minProbability) continue;
      options.push({ specifier: specifier, side: side, row: row, odds: odds, probability: probability, total: total });
    }
  }
  options.sort(function (a, b) {
    return b.probability - a.probability || a.odds - b.odds;
  });
  const best = options[0];
  return best ? { side: best.side, total: best.total, odds: best.odds, probability: best.probability, row: best.row } : null;
}

// Helper to locate a SportyBet match corresponding to home & away teams
function findSportyMatch(sportyByKey, home, away) {
  const directKey = matchKey(home, away);
  if (sportyByKey.has(directKey)) return sportyByKey.get(directKey);

  const nh = aliasTeam(home);
  const na = aliasTeam(away);
  for (const [key, sm] of sportyByKey.entries()) {
    const smh = aliasTeam(sm.home);
    const sma = aliasTeam(sm.away);
    if ((smh === nh || tokenSetMatch(smh, nh)) && (sma === na || tokenSetMatch(sma, na))) {
      return sm;
    }
  }
  for (const [key, sm] of sportyByKey.entries()) {
    const smh = aliasTeam(sm.home);
    const sma = aliasTeam(sm.away);
    const hMatch = smh === nh || tokenSetMatch(smh, nh) || (nh.length > 4 && smh.includes(nh)) || (smh.length > 4 && nh.includes(smh));
    const aMatch = sma === na || tokenSetMatch(sma, na) || (na.length > 4 && sma.includes(na)) || (sma.length > 4 && na.includes(sma));
    if (hMatch && aMatch) {
      return sm;
    }
  }
  return null;
}

function parseRecentForm(value) {
  const form = String(value || '').toUpperCase().replace(/[^WDL]/g, '').slice(-5);
  if (!form) return null;

  let wins = 0;
  let draws = 0;
  let losses = 0;
  for (const result of form) {
    if (result === 'W') wins++;
    else if (result === 'D') draws++;
    else if (result === 'L') losses++;
  }

  return {
    form: form,
    games: form.length,
    wins: wins,
    draws: draws,
    losses: losses,
    perfect: form.length >= 4 && wins === form.length,
    nearPerfect: form.length >= 4 && wins >= 4,
    unbeaten: losses === 0
  };
}

function h2hRecordFor(h2h, side) {
  if (!h2h || !h2h.wins) return null;
  const wins = Number(h2h.wins[side]) || 0;
  const meets = Number(h2h.meets) || 0;
  if (meets < 3) return null;
  return { wins: wins, meets: meets, share: wins / meets };
}

function recordSignalFor(side, formValue, h2h) {
  const form = parseRecentForm(formValue);
  if (!form) return null;

  const dominance = h2hRecordFor(h2h, side);
  const dominant = !!(dominance && dominance.share >= 0.8);
  if (!(form.perfect || form.nearPerfect || (dominant && form.wins >= 3))) return null;

  const qualityScore = form.perfect && dominant ? 99
    : form.perfect ? 98
      : form.nearPerfect && dominant ? 97
        : form.nearPerfect ? 96
          : 94;

  return {
    side: side,
    form: form,
    dominance: dominance,
    dominant: dominant,
    qualityScore: qualityScore,
    confidence: Math.min(99, qualityScore)
  };
}

function chooseRecordSignal(form, h2h, preferredSide) {
  const homeForm = form && (form.home || form.homeForm);
  const awayForm = form && (form.away || form.awayForm);
  const home = recordSignalFor('home', homeForm, h2h);
  const away = recordSignalFor('away', awayForm, h2h);

  if (preferredSide === 'home' && home) return home;
  if (preferredSide === 'away' && away) return away;

  const homeScore = home ? home.qualityScore + home.form.wins * 2 + (home.dominant ? 10 : 0) : 0;
  const awayScore = away ? away.qualityScore + away.form.wins * 2 + (away.dominant ? 10 : 0) : 0;
  if (homeScore === 0 && awayScore === 0) return null;
  return homeScore >= awayScore ? home : away;
}

function loadForebetVipRows() {
  const cachePath = path.join(process.cwd(), 'forebet-vip-cache.json');
  try {
    if (!fs.existsSync(cachePath)) return [];
    const data = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
    const rows = [];
    for (const date of Object.keys(data.dates || {})) {
      const list = data.dates[date];
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        if (row && row.home && row.away) rows.push(Object.assign({ sourceDate: date }, row));
      }
    }
    return rows;
  } catch (e) {
    return [];
  }
}

/**
 * Builds a dated, bookmaker-verifiable pool from WinFulltime prediction caches,
 * Forebet forecasts, Football-Data/ESPN goal and corner models, H2H/form records,
 * and live SportyBet prices. Every candidate must match an upcoming SportyBet
 * fixture; markets with live prices are preferred and external probabilities
 * only adjust the market-based ranking modestly.
 */
async function buildSportyCandidatePool(options = {}) {
  const today = options.date || watDate();
  const filters = validateSportyFilters(options).filters;
  const explicitCornersOnly = (filters.markets || []).includes('corners');
  const explicitCardsOnly = (filters.markets || []).includes('cards');
  const defaultWindow = (filters.windowHours === null && (explicitCornersOnly || explicitCardsOnly))
    ? 72
    : DEFAULT_WINDOW_HOURS;
  const windowHours = filters.windowHours === null ? defaultWindow : filters.windowHours;
  const hshWindowHours = filters.windowHours === null
    ? HSH_LOOKAHEAD_HOURS
    : Math.min(HSH_LOOKAHEAD_HOURS, filters.windowHours);
  const sportFilter = filters.sport;
  const wantFootball = sportFilter === 'all' || sportFilter === 'football';
  const wantBasketball = sportFilter === 'all' || sportFilter === 'basketball';
  const matchRequests = [];
  if (wantFootball) matchRequests.push(getAvailableMatches('football'));
  if (wantBasketball) matchRequests.push(getAvailableMatches('basketball'));
  const matchResults = await Promise.allSettled(matchRequests);
  const matchLists = matchResults.map(function (result, index) {
    if (result.status === 'fulfilled' && Array.isArray(result.value)) return result.value;
    const requestedSport = wantFootball ? (index === 0 ? 'football' : 'basketball') : 'basketball';
    console.warn(`[sportybuilder] ${requestedSport} schedule unavailable; continuing with the other available sources`);
    return [];
  });
  const footballMatches = wantFootball && Array.isArray(matchLists[0]) ? matchLists[0] : [];
  const basketballMatches = wantBasketball && Array.isArray(matchLists[wantFootball ? 1 : 0]) ? matchLists[wantFootball ? 1 : 0] : [];
  const sportyMatches = footballMatches.concat(basketballMatches);

  if (!Array.isArray(sportyMatches) || !sportyMatches.length) {
    throw new Error('SportyBet schedule is currently unavailable. Please check back in a few moments.');
  }

  // Index SportyBet football matches by normalized match key. Basketball is
  // handled separately below (its teams and markets must not be cross-matched
  // with football predictions or website H2H/streak caches).
  const sportyByKey = new Map();
  const hshSportyByKey = new Map();
  const sportyEventByKey = new Map();
  for (const m of sportyMatches) {
    if (!m || !m.home || !m.away) continue;
    if (/simulated reality/i.test(m.league || '')) continue;
    sportyEventByKey.set(matchKey(m.home, m.away), m);
    if ((m.sport || 'football') !== 'football') continue;
    if (isInvalidFixture(m.home, m.away)) continue;
    if (hasKickedOff(m.date, m.time)) continue;

    const key = matchKey(m.home, m.away);
    if (withinTargetWindow(m.date, m.time, windowHours)) sportyByKey.set(key, m);
    if (withinTargetWindow(m.date, m.time, hshWindowHours)) hshSportyByKey.set(key, m);
  }

  const h2hStreaks = await fetchTodayStreaks().catch(() => []);
  const h2hMap = new Map();
  for (const h of h2hStreaks) {
    if (h && h.home && h.away) {
      h2hMap.set(matchKey(h.home, h.away), h);
    }
  }

  const unbeatenList = loadUnbeatenCache(today);
  const unbeatenMap = new Map();
  for (const u of unbeatenList) {
    if (u && u.match) {
      const parts = u.match.split(/\s+(?:-|vs)\s+/i);
      if (parts.length === 2) {
        unbeatenMap.set(matchKey(parts[0], parts[1]), u);
      }
    }
  }

  const predictions = loadPredictionsCache();
  const candidates = [];
  const seenPicks = new Map();

  const targetOddsNum = parseFloat(options.targetOdds) || 2.0;
  const isPro = options.isPro === true;
  const explicitMarkets = filters.markets || [];
  const hasExplicitMarkets = explicitMarkets.length > 0;
  const hasMinOdds = filters.minOddsPerLeg !== null;
  const minLegOdds = hasMinOdds ? Math.max(MIN_LEG_ODDS, filters.minOddsPerLeg) : MIN_LEG_ODDS;
  // Higher ticket targets need real higher priced selections so fewer
  // fixtures can reach the requested total.
  const defaultMaxLegOdds = targetOddsNum >= 20 ? 5.00 : targetOddsNum >= 10 ? 2.80 : targetOddsNum >= 5 ? 2.20 : 1.65;
  const maxLegOdds = filters.maxOddsPerLeg !== null
    ? Math.min(Math.max(defaultMaxLegOdds, minLegOdds), filters.maxOddsPerLeg)
    : Math.max(defaultMaxLegOdds, hasMinOdds ? Math.min(MAX_FILTER_ODDS, minLegOdds + 1.2) : defaultMaxLegOdds);
  const relaxedMaxLegOdds = filters.maxOddsPerLeg !== null
    ? maxLegOdds
    : Math.max(maxLegOdds, targetOddsNum >= 20 ? 5.00 : 2.60);
  // Corners and cards can be requested directly (the dedicated Corners & Cards
  // toggle), including on free tickets up to the free odds cap. The market
  // filter still keeps every other market out, so enabling this block only
  // exposes corners and cards.
  const explicitCorners = explicitMarkets.includes('corners');
  const explicitCards = explicitMarkets.includes('cards');
  // Empty market filters mean "all markets"; only skip the extra SportyBet
  // fetches when a caller explicitly asked for markets that exclude corners or
  // cards.
  const includeCornerMarkets = explicitMarkets.length === 0 || explicitCorners;
  const includeCardMarkets = explicitMarkets.length === 0 || explicitCards;
  const allowHigherOddsMarkets = explicitCorners || explicitCards || sportFilter === 'all' || targetOddsNum >= 20 ||
    (isPro && (targetOddsNum > 5.0 || explicitMarkets.some(m => HIGHER_ODDS_MARKETS.includes(m))));

  function addCandidate(c) {
    if (!c || !c.match || !c.tip || !c.odds) return;
    // Calculated Double Chance prices do not prove that SportyBet offers that
    // market on this event. Keep them out of auto-generated tickets.
    if (c.category === 'dc12' || (c.category === '1x2' && ['1X', 'X2', '12'].includes(String(c.tip).trim()))) return;
    const scheduledEvent = sportyEventByKey.get(matchKey(c.home, c.away));
    const eventId = c.eventId || (scheduledEvent && scheduledEvent.eventId);
    if (eventId && isMarketTemporarilyUnavailable(eventId, c.category, c.tip)) return;
    const relaxHigherMarket = allowHigherOddsMarkets &&
      (HIGHER_ODDS_MARKETS.includes(c.category) || CORNER_VARIANT_CATEGORIES.includes(c.category));
    const ceiling = relaxHigherMarket ? relaxedMaxLegOdds : maxLegOdds;
    if (c.odds < minLegOdds || c.odds > ceiling) return;
    const uid = `${matchKey(c.home, c.away)}|${c.category}|${c.tip}`;
    const incoming = Object.assign({}, c, {
      eventId: eventId,
      sources: Array.from(new Set([...(c.sources || []), c.source].filter(Boolean)))
    });
    if (!incoming.sources.length) incoming.sources = ['WinFulltime / SportyBet'];
    const existing = seenPicks.get(uid);
    if (existing !== undefined) {
      const previous = candidates[existing];
      const sources = Array.from(new Set([...(previous.sources || []), ...incoming.sources]));
      const sourceSignals = [...(previous.sourceSignals || []), ...(incoming.sourceSignals || [])];
      const best = incoming.selection || !previous.selection
        ? incoming
        : selectionAccuracyScore(incoming) > selectionAccuracyScore(previous) ? incoming : previous;
      candidates[existing] = Object.assign({}, best, { sources, sourceSignals, selection: incoming.selection || previous.selection });
      return;
    }
    seenPicks.set(uid, candidates.length);
    candidates.push(incoming);
  }

  function addRecordCandidate(sm, signal) {
    if (!sm || !signal || !sm.odds) return;

    const straightTip = signal.side === 'home' ? '1' : '2';
    const dcTip = signal.side === 'home' ? '1X' : 'X2';
    const straightOdds = Number(sm.odds[straightTip]);
    const dcOdds = Number(calculateDoubleChanceOdds(sm.odds, dcTip));
    const useStraight = Number.isFinite(straightOdds) && straightOdds >= minLegOdds &&
      (filters.straightWinsOnly || straightOdds <= 1.45 || !Number.isFinite(dcOdds) || dcOdds < minLegOdds);
    const tip = useStraight ? straightTip : dcTip;
    const odds = useStraight ? straightOdds : dcOdds;
    if (!Number.isFinite(odds)) return;

    const team = signal.side === 'home' ? sm.home : sm.away;
    const recordLabel = signal.form.perfect ? 'Perfect record'
      : signal.form.nearPerfect ? 'Near-perfect record'
        : 'Dominant record';
    const h2hLabel = signal.dominance
      ? `, H2H ${signal.dominance.wins}/${signal.dominance.meets}`
      : '';

    addCandidate({
      match: `${sm.home} - ${sm.away}`,
      home: sm.home,
      away: sm.away,
      league: sm.league,
      date: sm.date,
      time: sm.time,
      category: '1x2',
      tip: tip,
      odds: odds,
      confidence: signal.confidence,
      qualityScore: signal.qualityScore,
      source: 'Form and H2H records',
      reason: `${recordLabel}: ${team} ${signal.form.wins}/${signal.form.games} recent wins (${signal.form.form})${h2hLabel}`,
      marketLabel: useStraight
        ? (signal.side === 'home' ? 'Home Win (1)' : 'Away Win (2)')
        : `Double Chance (${dcTip})`
    });
  }

  const vipRows = loadForebetVipRows();
  for (const row of vipRows) {
    const sm = findSportyMatch(sportyByKey, row.home, row.away);
    if (!sm) continue;
    const forebetDate = row.sourceDate || row.date;
    if (forebetDate && sm.date && forebetDate !== sm.date) continue;

    // Forebet is an independent prediction source. Convert its full-time
    // probabilities into a conservative double-chance candidate, but only
    // when SportyBet currently offers the matching priced market.
    const forebet = row.probs || {};
    const rawForebet = [Number(forebet.home), Number(forebet.draw), Number(forebet.away)];
    const forebetTotal = rawForebet.reduce(function (sum, value) { return sum + (Number.isFinite(value) && value > 0 ? value : 0); }, 0);
    if (forebetTotal > 0) {
      const pHome = Math.max(0, rawForebet[0] || 0) / forebetTotal;
      const pDraw = Math.max(0, rawForebet[1] || 0) / forebetTotal;
      const pAway = Math.max(0, rawForebet[2] || 0) / forebetTotal;
      const side = pHome >= pAway ? 'home' : 'away';
      const tip = side === 'home' ? '1X' : 'X2';
      const probability = side === 'home' ? pHome + pDraw : pAway + pDraw;
      const odds = calculateDoubleChanceOdds(sm.odds, tip);
      if (probability >= 0.78 && Number.isFinite(odds) && odds >= minLegOdds && odds <= maxLegOdds) {
        addCandidate({
          match: `${sm.home} - ${sm.away}`, home: sm.home, away: sm.away,
          league: sm.league || row.leagueName || row.league, date: sm.date, time: sm.time,
          category: '1x2', tip, odds, confidence: Math.round(probability * 100),
          source: 'Forebet', sourceSignals: [{ source: 'Forebet', probability }],
          reason: `Forebet independently favours ${side === 'home' ? sm.home : sm.away}; ${tip} covers the draw (${Math.round(probability * 100)}% forecast probability)`,
          marketLabel: `Double Chance (${tip})`
        });
      }
    }

    const form = row.form || (row.detail && row.detail.form) || null;
    const h2h = row.h2h || (row.detail && row.detail.h2h) || null;
    const preferred = row.market === 'match-winner'
      ? (row.pick === 'home' || row.pick === '1' ? 'home' : row.pick === 'away' || row.pick === '2' ? 'away' : null)
      : null;
    const signal = preferred
      ? recordSignalFor(preferred, form && (preferred === 'home' ? (form.home || form.homeForm) : (form.away || form.awayForm)), h2h)
      : chooseRecordSignal(form, h2h, null);
    addRecordCandidate(sm, signal);
  }

  const perfectRecords = Array.isArray(predictions.perfectRecordMatches) ? predictions.perfectRecordMatches : [];
  for (const row of perfectRecords) {
    if (!row || !row.match) continue;
    const sides = String(row.match).split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const entries = [];
    if (row.perfectTeam) entries.push({ team: row.perfectTeam, form: row.perfectForm });
    if (Array.isArray(row.perfectTeams)) {
      for (const item of row.perfectTeams) {
        if (item && item.team) entries.push({ team: item.team, form: item.form || row.perfectForm });
      }
    }

    for (const entry of entries) {
      const side = normaliseTeam(entry.team) === normaliseTeam(sm.home) ? 'home'
        : normaliseTeam(entry.team) === normaliseTeam(sm.away) ? 'away' : null;
      if (!side) continue;
      addRecordCandidate(sm, recordSignalFor(side, entry.form, null));
    }
  }

  // 1 & 2: Process SportyBet live fixtures for Unbeaten streaks, H2H records & live market odds
  for (const [key, sm] of sportyByKey.entries()) {
    const matchName = `${sm.home} - ${sm.away}`;
    const unbeaten = unbeatenMap.get(key);

    // Build H2H signal from both live h2hMap and embedded sm.h2h summary
    const summary = sm.h2h || {};
    const hRecord = h2hMap.get(key);
    let h2hHomeWins = summary.homeWin || 0;
    let h2hAwayWins = summary.awayWin || 0;
    let h2hHomeUnbeaten = summary.homeUnbeaten || 0;
    let h2hAwayUnbeaten = summary.awayUnbeaten || 0;

    if (hRecord && hRecord.streaks && Array.isArray(hRecord.streaks.all)) {
      for (const rec of hRecord.streaks.all) {
        const side = rec.normal === normaliseTeam(sm.home) ? 'home'
          : rec.normal === normaliseTeam(sm.away) ? 'away' : null;
        if (!side) continue;
        if (rec.type === 'win')     { if (side === 'home') h2hHomeWins    = Math.max(h2hHomeWins,    rec.count || 0);
                                      else                  h2hAwayWins    = Math.max(h2hAwayWins,    rec.count || 0); }
        if (rec.type === 'unbeaten'){ if (side === 'home') h2hHomeUnbeaten= Math.max(h2hHomeUnbeaten,rec.count || 0);
                                      else                  h2hAwayUnbeaten= Math.max(h2hAwayUnbeaten,rec.count || 0); }
      }
    }

    // 1. Unbeaten streaks → Double Chance (covers draw, maximally safe)
    if (unbeaten && Array.isArray(unbeaten.streaks) && unbeaten.streaks.length) {
      const best = unbeaten.streaks[0];
      const count = Number(best.count) || 5;
      const isHome = best.team && normaliseTeam(best.team) === normaliseTeam(sm.home);
      const isAway = best.team && normaliseTeam(best.team) === normaliseTeam(sm.away);

      if (isHome || isAway) {
        const tip = isHome ? '1X' : 'X2';
        const dcOdds = calculateDoubleChanceOdds(sm.odds, tip);
        if (dcOdds && dcOdds >= 1.08 && dcOdds <= 1.60) {
          addCandidate({
            match: matchName,
            home: sm.home, away: sm.away, league: sm.league,
            date: sm.date, time: sm.time,
            category: '1x2', tip,
            odds: dcOdds,
            confidence: Math.min(95, 80 + count * 2),
            qualityScore: 94 + Math.min(6, count),
            reason: `${best.team} unbeaten in ${count} matches — ${tip}`,
            marketLabel: `Double Chance (${tip})`
          });
        }
      }
    }

    // 2. Convincing H2H dominance → safe DC or straight win for ultra-heavy favorites
    if (h2hHomeWins >= 2 || h2hHomeUnbeaten >= 3) {
      const hOdds = sm.odds ? Number(sm.odds['1']) : null;
      if (hOdds && hOdds >= 1.10 && hOdds <= 1.35) {
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league,
          date: sm.date, time: sm.time,
          category: '1x2', tip: '1', odds: hOdds,
          confidence: 88, qualityScore: 94,
          reason: `${sm.home} dominates H2H (${h2hHomeWins} wins / ${h2hHomeUnbeaten} unbeaten)`,
          marketLabel: 'Home Win (1)'
        });
      } else {
        const dcOdds = calculateDoubleChanceOdds(sm.odds, '1X');
        if (dcOdds && dcOdds >= 1.08 && dcOdds <= 1.60) {
          addCandidate({
            match: matchName, home: sm.home, away: sm.away, league: sm.league,
            date: sm.date, time: sm.time,
            category: '1x2', tip: '1X', odds: dcOdds,
            confidence: 92, qualityScore: 97,
            reason: `${sm.home} H2H dominance — 1X cover`,
            marketLabel: 'Double Chance (1X)'
          });
        }
      }
    } else if (h2hAwayWins >= 2 || h2hAwayUnbeaten >= 3) {
      const dcOdds = calculateDoubleChanceOdds(sm.odds, 'X2');
      if (dcOdds && dcOdds >= 1.08 && dcOdds <= 1.60) {
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league,
          date: sm.date, time: sm.time,
          category: '1x2', tip: 'X2', odds: dcOdds,
          confidence: 90, qualityScore: 95,
          reason: `${sm.away} dominates H2H (away) — X2 cover`,
          marketLabel: 'Double Chance (X2)'
        });
      }
    }

    // 3a. Live 1X2 odds directly from SportyBet schedule — favourites as straight wins & DC
    if (sm.odds) {
      const hOdds = Number(sm.odds['1']);
      const aOdds = Number(sm.odds['2']);

      // Solid home favourites: straight win
      if (hOdds && hOdds >= 1.12 && hOdds <= 1.48) {
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league,
          date: sm.date, time: sm.time,
          category: '1x2', tip: '1', odds: hOdds,
          confidence: Math.round(Math.min(94, (1 / hOdds) * 100 + 8)),
          qualityScore: 90 + (hOdds <= 1.35 ? 4 : 0),
          reason: `Strong home favourite (${hOdds.toFixed(2)})`,
          marketLabel: 'Home Win (1)'
        });
      }

      // Solid away favourites: straight win
      if (aOdds && aOdds >= 1.15 && aOdds <= 1.52) {
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league,
          date: sm.date, time: sm.time,
          category: '1x2', tip: '2', odds: aOdds,
          confidence: Math.round(Math.min(92, (1 / aOdds) * 100 + 8)),
          qualityScore: 88 + (aOdds <= 1.35 ? 4 : 0),
          reason: `Strong away favourite (${aOdds.toFixed(2)})`,
          marketLabel: 'Away Win (2)'
        });
      }

      // Home favourites: DC 1X (covers win + draw)
      if (hOdds && hOdds >= 1.20 && hOdds <= 1.80) {
        const dcOdds = calculateDoubleChanceOdds(sm.odds, '1X');
        if (dcOdds && dcOdds >= 1.08 && dcOdds <= 1.58) {
          addCandidate({
            match: matchName, home: sm.home, away: sm.away, league: sm.league,
            date: sm.date, time: sm.time,
            category: '1x2', tip: '1X', odds: dcOdds,
            confidence: Math.round(Math.min(93, (1 / hOdds) * 100 + 15)),
            qualityScore: 86 + (hOdds <= 1.40 ? 5 : 0),
            reason: `Strong home favourite (${hOdds.toFixed(2)}) — 1X cover`,
            marketLabel: 'Double Chance (1X)'
          });
        }
      }

      // Away favourites: DC X2 (covers win + draw)
      if (aOdds && aOdds >= 1.25 && aOdds <= 1.80) {
        const dcOdds = calculateDoubleChanceOdds(sm.odds, 'X2');
        if (dcOdds && dcOdds >= 1.08 && dcOdds <= 1.58) {
          addCandidate({
            match: matchName, home: sm.home, away: sm.away, league: sm.league,
            date: sm.date, time: sm.time,
            category: '1x2', tip: 'X2', odds: dcOdds,
            confidence: Math.round(Math.min(91, (1 / aOdds) * 100 + 15)),
            qualityScore: 84 + (aOdds <= 1.40 ? 5 : 0),
            reason: `Strong away favourite (${aOdds.toFixed(2)}) — X2 cover`,
            marketLabel: 'Double Chance (X2)'
          });
        }
      }
    }

    // 3b. Live schedule Over 1.5 Goals
    if (sm.goals && sm.goals.over15) {
      const liveOver15 = getLiveTotalSelection(sm, '1.5', 'over');
      const o15 = liveOver15 && liveOver15.odds;
      if (liveOver15 && o15 >= 1.10 && o15 <= 1.35) {
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league,
          date: sm.date, time: sm.time,
          category: 'over15', tip: 'Over 1.5', odds: o15,
          selection: liveOver15 && liveOver15.selection,
          confidence: 80, qualityScore: 88,
          reason: `High goal expectation (Over 1.5 @ ${o15.toFixed(2)})`,
          marketLabel: 'Over 1.5 Goals'
        });
      }
    }

    // 3c. Live schedule Over 2.5 Goals
    if (sm.goals && sm.goals.over25) {
      const liveOver25 = getLiveTotalSelection(sm, '2.5', 'over');
      const o25 = liveOver25 && liveOver25.odds;
      if (liveOver25 && o25 >= 1.30 && o25 <= 1.50) {
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league,
          date: sm.date, time: sm.time,
          category: 'over25', tip: 'Over 2.5', odds: o25,
          selection: liveOver25 && liveOver25.selection,
          confidence: 76, qualityScore: 84,
          reason: `Strong goal expectation (Over 2.5 @ ${o25.toFixed(2)})`,
          marketLabel: 'Over 2.5 Goals'
        });
      }
    }
  }

  // 3. Website 1X2 Predictions with Double Chance
  const predMatches = predictions.matches || [];
  for (const p of predMatches) {
    if (!p || !p.match) continue;
    const sides = p.match.split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const prob = Number(p.probability) || 70;
    const highTarget = targetOddsNum >= 20;
    if (prob < (highTarget ? 38 : 65)) continue;

    const matchName = `${sm.home} - ${sm.away}`;
    if (highTarget) {
      const outcomes = [
        { tip: '1', odds: Number(sm.odds && sm.odds['1']), probability: Number(p.probabilities && p.probabilities.homeWin) },
        { tip: '2', odds: Number(sm.odds && sm.odds['2']), probability: Number(p.probabilities && p.probabilities.awayWin) }
      ];
      for (const outcome of outcomes) {
        if (!Number.isFinite(outcome.odds) || outcome.odds < 2.00 || outcome.odds > 5.00 ||
            !Number.isFinite(outcome.probability) || outcome.probability < Math.max(32, 75 / outcome.odds)) continue;
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league || p.league,
          date: sm.date, time: sm.time, category: '1x2', tip: outcome.tip, odds: outcome.odds,
          confidence: outcome.probability, source: 'WinFulltime match prediction',
          sourceSignals: [{ source: 'WinFulltime', probability: outcome.probability / 100 }],
          reason: `Match prediction supports the ${outcome.tip === '1' ? 'home' : 'away'} win (${outcome.probability}% model probability; SportyBet price ${outcome.odds.toFixed(2)})`,
          marketLabel: outcome.tip === '1' ? 'Home Win (1)' : 'Away Win (2)'
        });
      }
    }
    if (p.tip === '1') {
      const hOdds = sm.odds ? Number(sm.odds['1']) : null;
      if (highTarget && Number.isFinite(hOdds) && hOdds >= 2.00 && hOdds <= 5.00 && prob >= Math.max(38, 85 / hOdds)) {
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league || p.league,
          date: sm.date, time: sm.time, category: '1x2', tip: '1', odds: hOdds,
          confidence: prob, source: 'WinFulltime match prediction',
          sourceSignals: [{ source: 'WinFulltime', probability: prob / 100 }],
          reason: `Match prediction supports the home win (${prob}% model probability; SportyBet price ${hOdds.toFixed(2)})`,
          marketLabel: 'Home Win (1)'
        });
      }
      if (hOdds && hOdds >= 1.12 && hOdds <= 1.30 && prob >= 75) {
        // Heavy home favorite: safe straight win
        addCandidate({
          match: matchName,
          home: sm.home,
          away: sm.away,
          league: sm.league || p.league,
          date: sm.date,
          time: sm.time,
          category: '1x2',
          tip: '1',
          odds: hOdds,
          confidence: prob,
          qualityScore: 90,
          reason: `Dominant home favorite (${prob}% site model win probability)`,
          marketLabel: 'Home Win (1)'
        });
      } else {
        // Use Double Chance 1X to cover draw and make it almost certain to win
        const dcOdds = calculateDoubleChanceOdds(sm.odds, '1X') || estimatedOdds(Math.min(0.92, (prob + 18) / 100));
        if (dcOdds >= 1.08 && dcOdds <= 1.60) {
          addCandidate({
            match: matchName,
            home: sm.home,
            away: sm.away,
            league: sm.league || p.league,
            date: sm.date,
            time: sm.time,
            category: '1x2',
            tip: '1X',
            odds: dcOdds,
            confidence: Math.min(94, prob + 16),
            qualityScore: 93,
            reason: `Site predicted home advantage (${prob}% win rate + Draw cover)`,
            marketLabel: 'Double Chance (1X)'
          });
        }
      }
    } else if (p.tip === '2') {
      const aOdds = sm.odds ? Number(sm.odds['2']) : null;
      if (highTarget && Number.isFinite(aOdds) && aOdds >= 2.00 && aOdds <= 5.00 && prob >= Math.max(38, 85 / aOdds)) {
        addCandidate({
          match: matchName, home: sm.home, away: sm.away, league: sm.league || p.league,
          date: sm.date, time: sm.time, category: '1x2', tip: '2', odds: aOdds,
          confidence: prob, source: 'WinFulltime match prediction',
          sourceSignals: [{ source: 'WinFulltime', probability: prob / 100 }],
          reason: `Match prediction supports the away win (${prob}% model probability; SportyBet price ${aOdds.toFixed(2)})`,
          marketLabel: 'Away Win (2)'
        });
      }
      // Away favorite: always use Double Chance X2 for safety
      const dcOdds = calculateDoubleChanceOdds(sm.odds, 'X2') || estimatedOdds(Math.min(0.90, (prob + 18) / 100));
      if (dcOdds >= 1.08 && dcOdds <= 1.60) {
        addCandidate({
          match: matchName,
          home: sm.home,
          away: sm.away,
          league: sm.league || p.league,
          date: sm.date,
          time: sm.time,
          category: '1x2',
          tip: 'X2',
          odds: dcOdds,
          confidence: Math.min(92, prob + 16),
          qualityScore: 91,
          reason: `Site predicted away advantage (${prob}% win rate + Draw cover)`,
          marketLabel: 'Double Chance (X2)'
        });
      }
    } else if (p.tip === '1X' || p.tip === 'X2') {
      const dcOdds = calculateDoubleChanceOdds(sm.odds, p.tip) || estimatedOdds(Math.min(0.92, (prob + 10) / 100));
      if (dcOdds >= 1.08 && dcOdds <= 1.60) {
        addCandidate({
          match: matchName,
          home: sm.home,
          away: sm.away,
          league: sm.league || p.league,
          date: sm.date,
          time: sm.time,
          category: '1x2',
          tip: p.tip,
          odds: dcOdds,
          confidence: Math.min(94, prob + 12),
          qualityScore: 92,
          reason: `Site Double Chance prediction (${prob}% model probability)`,
          marketLabel: `Double Chance (${p.tip})`
        });
      }
    }
  }

  // 4. Over 1.5 Goals — STRICTLY FROM THE WEBSITE'S OVER 1.5 TAB/PAGE
  const predO15 = predictions.over15Matches || [];
  for (const p of predO15) {
    if (!p || !p.match) continue;
    const sides = p.match.split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const prob = Number(p.probability) || (p.probabilities && p.probabilities.over15) || 75;
    if (prob < 78) continue;
    const liveTotal = getLiveTotalSelection(sm, '1.5', 'over');
    if (!liveTotal) continue;
    const odds = liveTotal.odds;
    // Safe odds window for Over 1.5 (1.10 to 1.35)
    if (odds >= 1.10 && odds <= 1.35) {
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || p.league,
        date: sm.date,
        time: sm.time,
        category: 'over15',
        tip: 'Over 1.5',
        odds: Number(odds.toFixed(2)),
        selection: liveTotal.selection,
        confidence: prob,
        qualityScore: 92,
        reason: `Site Over 1.5 tab prediction (${prob}% model probability)`,
        marketLabel: 'Over 1.5 Goals'
      });
    }
  }

  // 5. Over 2.5 Goals — STRICTLY FROM THE WEBSITE'S OVER 2.5 TAB/PAGE
  const predO25 = predictions.over25Matches || [];
  for (const p of predO25) {
    if (!p || !p.match) continue;
    const sides = p.match.split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const prob = Number(p.probability) || (p.probabilities && p.probabilities.over25) || 75;
    // Over 2.5 is inherently more volatile, so only accept with very strong site backing (>= 80%)
    if (prob < 80) continue;
    const liveTotal = getLiveTotalSelection(sm, '2.5', 'over');
    if (!liveTotal) continue;
    const odds = liveTotal.odds;
    // Must be in safe range, not wild 1.80-2.20 coin tosses
    if (odds >= 1.30 && odds <= 1.50) {
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || p.league,
        date: sm.date,
        time: sm.time,
        category: 'over25',
        tip: 'Over 2.5',
        odds: Number(odds.toFixed(2)),
        selection: liveTotal.selection,
        confidence: prob,
        qualityScore: 84, // Lower score than Double Chance and Over 1.5 to prioritize the safest bets
        reason: `Site Over 2.5 tab prediction (${prob}% model probability)`,
        marketLabel: 'Over 2.5 Goals'
      });
    }
  }

  // 6. Recent Form — Teams with outstanding winning streaks
  const winstreaks = predictions.winstreakMatches || [];
  for (const w of winstreaks) {
    if (!w || !w.streak || w.streak < 3) continue;
    const nextMatch = w.nextMatch || w.match;
    if (!nextMatch) continue;
    const sides = nextMatch.split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const isHome = normaliseTeam(w.match) === normaliseTeam(sm.home) || w.isHome === true;
    const tip = isHome ? '1X' : 'X2';
    const dcOdds = calculateDoubleChanceOdds(sm.odds, tip) || (isHome ? 1.18 : 1.22);
    if (dcOdds >= 1.08 && dcOdds <= 1.60) {
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || w.league,
        date: sm.date,
        time: sm.time,
        category: '1x2',
        tip: tip,
        odds: dcOdds,
        confidence: Math.min(94, 82 + w.streak),
        qualityScore: 93 + Math.min(5, w.streak),
        reason: `Convincing form (${w.match} on a ${w.streak}-match winning streak)`,
        marketLabel: `Double Chance (${tip})`
      });
    }
  }

  // 7. Extra football markets that already have a SportyBet selection id.
  // BTTS Yes/No, DNB, Under totals and Double Chance 12 are always available;
  // Over 3.5 and Highest Scoring Half stay behind the higher-odds gate.
  const bttsYesList = predictions.bttsMatches || [];
  for (const b of bttsYesList) {
    if (!b || !b.match) continue;
    const prob = Number(b.probability) || (b.probabilities && b.probabilities.bttsYes) || 0;
    if (prob < 68) continue;

    const sides = b.match.split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const odds = estimatedOdds(prob / 100);
    if (odds >= 1.55 && odds <= 1.85) {
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || b.league,
        date: sm.date,
        time: sm.time,
        category: 'btts',
        tip: 'BTTS YES',
        odds: odds,
        confidence: prob,
        qualityScore: 82,
        reason: `Site BTTS prediction (${prob}% model probability)`,
        marketLabel: 'Both Teams to Score (Yes)'
      });
    }
  }

  const bttsNoList = predictions.bttsNoMatches || [];
  for (const b of bttsNoList) {
    if (!b || !b.match) continue;
    const prob = Number(b.probability) || (b.probabilities && b.probabilities.bttsNo) || 0;
    if (prob < 65) continue;

    const sides = b.match.split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const odds = Number(b.odds) || estimatedOdds(prob / 100);
    if (odds >= 1.20 && odds <= 1.75) {
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || b.league,
        date: sm.date,
        time: sm.time,
        category: 'bttsno',
        tip: 'BTTS NO',
        odds: odds,
        confidence: prob,
        qualityScore: 82,
        reason: `Site BTTS No prediction (${prob}% model probability)`,
        marketLabel: 'Both Teams Not to Score (No)'
      });
    }
  }

  const under25List = predictions.under25Matches || [];
  for (const p of under25List) {
    if (!p || !p.match) continue;
    const prob = Number(p.probability) || (p.probabilities && p.probabilities.under25) || 0;
    if (prob < 70) continue;

    const sides = p.match.split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const liveTotal = getLiveTotalSelection(sm, '2.5', 'under');
    if (!liveTotal) continue;
    const odds = liveTotal.odds;
    if (odds >= 1.10 && odds <= 1.60) {
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || p.league,
        date: sm.date,
        time: sm.time,
        category: 'under25',
        tip: 'Under 2.5',
        odds: odds,
        selection: liveTotal.selection,
        confidence: prob,
        qualityScore: 86,
        reason: `Site Under 2.5 prediction (${prob}% model probability)`,
        marketLabel: 'Under 2.5 Goals'
      });
    }
  }

  const under15List = predictions.over15Matches || [];
  for (const p of under15List) {
    if (!p || !p.match) continue;
    const prob = Number(p.probabilities && p.probabilities.under15) || (100 - Number(p.probability)) || 0;
    if (prob < 72) continue;

    const sides = p.match.split(/\s+(?:-|vs)\s+/i);
    if (sides.length !== 2) continue;
    const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
    if (!sm) continue;

    const liveTotal = getLiveTotalSelection(sm, '1.5', 'under');
    if (!liveTotal) continue;
    const odds = liveTotal.odds;
    if (odds >= 1.10 && odds <= 1.45) {
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || p.league,
        date: sm.date,
        time: sm.time,
        category: 'under15',
        tip: 'Under 1.5',
        odds: odds,
        selection: liveTotal.selection,
        confidence: prob,
        qualityScore: 90,
        reason: `Site Under 1.5 prediction (${prob}% model probability)`,
        marketLabel: 'Under 1.5 Goals'
      });
    }
  }

  for (const [key, sm] of sportyByKey.entries()) {
    if (!sm || !sm.odds) continue;
    const hOdds = Number(sm.odds['1']);
    const aOdds = Number(sm.odds['2']);
    if (!hOdds || !aOdds || hOdds > 2.10 || aOdds > 2.10) continue;
    const dc12Odds = calculateDoubleChanceOdds(sm.odds, '12');
    if (dc12Odds && dc12Odds >= 1.20 && dc12Odds <= 1.60) {
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league,
        date: sm.date,
        time: sm.time,
        category: 'dc12',
        tip: '12',
        odds: dc12Odds,
        confidence: Math.round(Math.min(92, (1 / dc12Odds) * 100 + 12)),
        qualityScore: 88,
        reason: `Both sides priced strong — Double Chance 12 (${dc12Odds.toFixed(2)})`,
        marketLabel: 'Double Chance (12)'
      });
    }
  }

  for (const [key, sm] of sportyByKey.entries()) {
    if (!sm || !sm.odds) continue;
    const hOdds = Number(sm.odds['1']);
    const aOdds = Number(sm.odds['2']);
    const dOdds = Number(sm.odds['X']);

    if (hOdds && dOdds && hOdds >= 1.40 && hOdds <= 1.95) {
      const dnbHome = Number((hOdds * (1 - 1 / dOdds)).toFixed(2));
      if (dnbHome >= 1.20 && dnbHome <= 1.70) {
        addCandidate({
          match: `${sm.home} - ${sm.away}`,
          home: sm.home,
          away: sm.away,
          league: sm.league,
          date: sm.date,
          time: sm.time,
          category: 'dnb',
          tip: 'Home (1)',
          odds: dnbHome,
          confidence: Math.round(Math.min(90, (1 / hOdds) * 100 + 8)),
          qualityScore: 84,
          reason: `Home DNB (Draw Refund) — 1X2 favorite (${hOdds.toFixed(2)}) with push protection`,
          marketLabel: 'Draw No Bet (Home)'
        });
      }
    } else if (aOdds && dOdds && aOdds >= 1.45 && aOdds <= 2.05) {
      const dnbAway = Number((aOdds * (1 - 1 / dOdds)).toFixed(2));
      if (dnbAway >= 1.20 && dnbAway <= 1.72) {
        addCandidate({
          match: `${sm.home} - ${sm.away}`,
          home: sm.home,
          away: sm.away,
          league: sm.league,
          date: sm.date,
          time: sm.time,
          category: 'dnb',
          tip: 'Away (2)',
          odds: dnbAway,
          confidence: Math.round(Math.min(88, (1 / aOdds) * 100 + 8)),
          qualityScore: 82,
          reason: `Away DNB (Draw Refund) — 1X2 favorite (${aOdds.toFixed(2)}) with push protection`,
          marketLabel: 'Draw No Bet (Away)'
        });
      }
    }
  }

  // Higher-odds-only additions: Over 3.5, Highest Scoring Half and Corners.
  if (allowHigherOddsMarkets) {
    const over35List = predictions.gg2PlusMatches || [];
    for (const p of over35List) {
      if (!p || !p.match) continue;
      const prob = Number(p.probabilities && p.probabilities.over35) || 0;
      if (prob < 68) continue;

      const sides = p.match.split(/\s+(?:-|vs)\s+/i);
      if (sides.length !== 2) continue;
      const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
      if (!sm) continue;

      const liveTotal = getLiveTotalSelection(sm, '3.5', 'over');
      if (!liveTotal) continue;
      const odds = liveTotal.odds;
      const over35Max = targetOddsNum >= 20 ? SAFE_HIGH_TARGET_TOTAL_MAX_ODDS : SAFE_TOTAL_MAX_ODDS;
      if (odds >= 1.55 && odds <= over35Max && prob >= 68) {
        addCandidate({
          match: `${sm.home} - ${sm.away}`,
          home: sm.home,
          away: sm.away,
          league: sm.league || p.league,
          date: sm.date,
          time: sm.time,
          category: 'over35',
          tip: 'Over 3.5',
          odds: odds,
          selection: liveTotal.selection,
          confidence: prob,
          qualityScore: 80,
          reason: `Site Over 3.5 prediction (${prob}% model probability)`,
          marketLabel: 'Over 3.5 Goals'
        });
      }
    }

    const hshList = loadHshCache(today);
    for (const h of hshList) {
      if (!h || !h.home || !h.away || !h.hsh) continue;
      const prob = Math.round((h.hsh.prob || 0) * 100);
      if (prob < 68) continue;

      const sm = findSportyMatch(hshSportyByKey, h.home, h.away);
      if (!sm) continue;
      if (h.sourceDate && sm.date && h.sourceDate !== sm.date) continue;

      const tip = h.hsh.pick === '2H' ? '2nd Half' : '1st Half';
      const odds = estimatedOdds(h.hsh.prob);
      if (odds >= 1.30 && odds <= 2.00) {
        addCandidate({
          match: `${sm.home} - ${sm.away}`,
          home: sm.home,
          away: sm.away,
          league: sm.league || h.leagueName || h.league,
          date: sm.date,
          time: sm.time,
          category: 'highestscoringhalf',
          tip: tip,
          odds: odds,
          confidence: prob,
          qualityScore: 80,
          source: h.source || 'Football-Data / Forebet half-goals model',
          reason: h.hsh.reason || `Highest Scoring Half: ${tip} (${prob}% model probability)`,
          marketLabel: `Highest Scoring Half (${tip})`
        });
      }
    }

    if (includeCornerMarkets) {
    const cornerMaxOdds = Math.min(relaxedMaxLegOdds, targetOddsNum >= 20 ? SAFE_HIGH_TARGET_TOTAL_MAX_ODDS : SAFE_TOTAL_MAX_ODDS);
    const cornersList = loadCornersCache();
    const corners1x2List = loadCorners1x2Cache();
    const cornerRows = [];
    const corners1x2Rows = [];
    const seenCornerFixtures = new Set();
    const seenCorners1x2Fixtures = new Set();
    for (const c of cornersList) {
      if (!c || !c.match) continue;
      const prob = Number(c.probability);
      if (!Number.isFinite(prob) || prob < 72) continue;
      const sides = c.match.split(/\s+(?:vs|-)\s+/i);
      if (sides.length !== 2) continue;
      const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
      if (!sm || !sm.eventId || (c.date && sm.date && c.date !== sm.date)) continue;
      const key = matchKey(sm.home, sm.away);
      if (seenCornerFixtures.has(key)) continue;
      seenCornerFixtures.add(key);
      cornerRows.push({ prediction: c, probability: prob, match: sm });
    }
    for (const s of loadPipelineScored('corners-pipeline.json', today)) {
      if (!s || !s.matched || !s.match) continue;
      const prob = Number(s.modelProb);
      const expected = Number(s.expectedCorners);
      if (!Number.isFinite(prob) || prob < 62) continue;
      if (!Number.isFinite(expected) || expected < 7.8) continue;
      const sides = s.match.split(/\s+(?:vs|-)\s+/i);
      if (sides.length !== 2) continue;
      const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
      if (!sm || !sm.eventId) continue;
      const key = matchKey(sm.home, sm.away);
      if (seenCornerFixtures.has(key)) continue;
      seenCornerFixtures.add(key);
      cornerRows.push({
        prediction: {
          match: s.match, tip: null, expectedCorners: expected, probability: prob,
          league: s.league, source: 'Football-Data corner model'
        },
        probability: prob, match: sm
      });
    }
    for (const c of corners1x2List) {
      if (!c || !c.match || !c.selection) continue;
      const prob = Number(c.probability);
      if (!Number.isFinite(prob) || prob < 68) continue;
      const sides = c.match.split(/\s+(?:vs|-)\s+/i);
      if (sides.length !== 2) continue;
      const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
      if (!sm || !sm.eventId || (c.date && sm.date && c.date !== sm.date)) continue;
      const key = matchKey(sm.home, sm.away);
      if (seenCorners1x2Fixtures.has(key)) continue;
      seenCorners1x2Fixtures.add(key);
      corners1x2Rows.push({ prediction: c, probability: prob, match: sm });
    }
    for (const s of loadPipelineScored('corners-1x2-pipeline.json', today)) {
      if (!s || !s.matched || !s.match || !s.selection) continue;
      const prob = Math.round(Number(s.selectionProb) * 100);
      if (!Number.isFinite(prob) || prob < 65) continue;
      const home = Number(s.expectedHome);
      const away = Number(s.expectedAway);
      if (!Number.isFinite(home) || !Number.isFinite(away)) continue;
      const sides = s.match.split(/\s+(?:vs|-)\s+/i);
      if (sides.length !== 2) continue;
      const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
      if (!sm || !sm.eventId) continue;
      const key = matchKey(sm.home, sm.away);
      if (seenCorners1x2Fixtures.has(key)) continue;
      seenCorners1x2Fixtures.add(key);
      const code = String(s.selection).toUpperCase();
      corners1x2Rows.push({
        prediction: {
          match: s.match, selection: code,
          tip: code === '1' ? 'Home' : code === '2' ? 'Away' : 'Draw',
          probability: prob, expectedCorners: home + away,
          corners1x2: { expected: { home, away }, probabilities: s.probabilities || {} },
          league: s.league, source: 'Football-Data corners 1X2 model'
        },
        probability: prob, match: sm
      });
    }

    // Only add corners backed by a live SportyBet line. The site cache is a
    // forecast source and often has no bookmaker price of its own.
    cornerRows.sort((a, b) => b.probability - a.probability);
    corners1x2Rows.sort((a, b) => b.probability - a.probability);
    const selectedCornerRows = cornerRows.slice(0, 16);
    const selectedCorners1x2Rows = corners1x2Rows.slice(0, 16);
    const cornerEventRank = new Map();
    for (const row of selectedCornerRows.concat(selectedCorners1x2Rows)) {
      const eventId = row.match.eventId;
      const previous = cornerEventRank.get(eventId);
      if (!previous || row.probability > previous.probability) cornerEventRank.set(eventId, row);
    }
    const cornerEventIds = Array.from(cornerEventRank.values())
      .sort((a, b) => b.probability - a.probability)
      .slice(0, 16)
      .map(row => row.match.eventId);
    const cornerMarketsByEvent = new Map();
    for (let i = 0; i < cornerEventIds.length; i += 8) {
      await Promise.all(cornerEventIds.slice(i, i + 8).map(async eventId => {
        try {
          cornerMarketsByEvent.set(eventId, await getSportybetCornerMarketBundle(eventId, { fast: true }));
        } catch (e) {
          cornerMarketsByEvent.set(eventId, { corners: {}, corners1x2: {}, teamCorners: { home: {}, away: {} } });
        }
      }));
    }

    for (const row of selectedCornerRows) {
      const c = row.prediction;
      const sm = row.match;
      const bundle = cornerMarketsByEvent.get(sm.eventId) || {};
      const lines = bundle.corners || {};
      const tipMatch = c.tip ? /\b(over|under)\s+(\d+(?:\.\d+)?)\s+corners?\b/i.exec(c.tip) : null;
      const baseLine = tipMatch ? Number(tipMatch[2]) : 8.5;
      let pick = null;
      if (tipMatch) {
        const side = tipMatch[1].toLowerCase();
        const specifier = 'total=' + tipMatch[2];
        const selection = lines[specifier] && lines[specifier][side];
        const odds = Number(selection && selection.odds);
        const probability = row.probability / 100;
        if (selection && selection.marketId && selection.outcomeId && Number.isFinite(odds) && odds >= 1.40 && odds <= cornerMaxOdds && probability >= 0.62) {
          pick = { side, total: baseLine, specifier: selection.specifier || specifier, row: selection, odds, probability };
        }
      }
      if (!pick) pick = pickModelTotalLine(lines, baseLine, row.probability, c.expectedCorners, cornerMaxOdds, 0.62);
      if (!pick) continue;
      const direction = pick.side === 'over' ? 'Over' : 'Under';
      const tip = `${direction} ${pick.total} Corners`;
      const expectedCorners = Number(c.expectedCorners);
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || c.league,
        date: sm.date,
        time: sm.time,
        category: 'corners',
        tip: tip,
        odds: pick.odds,
        selection: { marketId: pick.row.marketId, outcomeId: pick.row.outcomeId, specifier: pick.specifier },
        confidence: Math.round(pick.probability * 100),
        qualityScore: 78,
        source: c.source || 'Football-Data / ESPN corners model',
        reason: Number.isFinite(expectedCorners)
          ? `Corner forecast: ${tip}; ${expectedCorners.toFixed(1)} expected total corners`
          : `Corner forecast: ${tip}`,
        marketLabel: tip
      });
    }

    for (const row of selectedCorners1x2Rows) {
      const c = row.prediction;
      const sm = row.match;
      const code = String(c.selection || '').toUpperCase();
      if (code !== '1' && code !== 'X' && code !== '2') continue;
      const bundle = cornerMarketsByEvent.get(sm.eventId) || {};
      const selection = bundle.corners1x2 && bundle.corners1x2[code];
      const odds = Number(selection && selection.odds);
      if (!selection || !selection.marketId || !selection.outcomeId || !Number.isFinite(odds) || odds < 1.30 || odds > cornerMaxOdds) continue;
      const tip = c.tip || (code === '1' ? 'Home' : code === '2' ? 'Away' : 'Draw');
      const expectedCorners = Number(c.expectedCorners);
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || c.league,
        date: sm.date,
        time: sm.time,
        category: 'corners1x2',
        tip: tip,
        odds: odds,
        selection: { marketId: selection.marketId, outcomeId: selection.outcomeId, specifier: null },
        confidence: row.probability,
        qualityScore: 79,
        source: c.source || 'Football-Data / ESPN corners 1X2 model',
        reason: Number.isFinite(expectedCorners)
          ? `Corners 1X2: ${tip} (${row.probability}% model probability); ${expectedCorners.toFixed(1)} expected total corners`
          : `Corners 1X2: ${tip} (${row.probability}% model probability)`,
        marketLabel: `Corners 1X2 (${tip})`
      });
    }

    let teamCornerCandidates = 0;
    for (const row of selectedCorners1x2Rows) {
      if (teamCornerCandidates >= 10) break;
      const c = row.prediction;
      const sm = row.match;
      const expected = c.corners1x2 && c.corners1x2.expected;
      if (!expected) continue;
      const bundle = cornerMarketsByEvent.get(sm.eventId) || {};
      const sides = [
        { side: 'home', label: 'Home', teamName: sm.home, lambda: Number(expected.home) },
        { side: 'away', label: 'Away', teamName: sm.away, lambda: Number(expected.away) }
      ];
      for (const entry of sides) {
        if (teamCornerCandidates >= 10) break;
        if (!Number.isFinite(entry.lambda) || entry.lambda <= 0) continue;
        const lines = bundle.teamCorners && bundle.teamCorners[entry.side];
        const pick = pickTeamCornerLine(lines, entry.lambda);
        if (!pick) continue;
        const direction = pick.side === 'over' ? 'Over' : 'Under';
        const tip = `${entry.label} ${direction} ${pick.total} Corners`;
        addCandidate({
          match: `${sm.home} - ${sm.away}`,
          home: sm.home,
          away: sm.away,
          league: sm.league || c.league,
          date: sm.date,
          time: sm.time,
          category: 'teamcorners',
          tip: tip,
          odds: pick.odds,
          selection: { marketId: pick.row.marketId, outcomeId: pick.row.outcomeId, specifier: pick.row.specifier || 'total=' + pick.total },
          confidence: Math.round(pick.probability * 100),
          qualityScore: 77,
          source: c.source || 'Football-Data / ESPN team corners model',
          reason: `Team corner forecast: ${entry.teamName} projected ${entry.lambda.toFixed(1)} corners; ${tip} at ${Math.round(pick.probability * 100)}% model probability`,
          marketLabel: tip
        });
        teamCornerCandidates++;
      }
    }
    }

    if (includeCardMarkets) {
    const cardMaxOdds = Math.min(relaxedMaxLegOdds, targetOddsNum >= 20 ? SAFE_HIGH_TARGET_TOTAL_MAX_ODDS : SAFE_TOTAL_MAX_ODDS);
    const cardsList = loadCardsCache();
    const cardRows = [];
    const seenCardFixtures = new Set();
    let cardCandidateCount = 0;
    const cardCandidateIds = new Set();
    for (const c of cardsList) {
      if (!c || !c.match) continue;
      const prob = Number(c.probability);
      if (!Number.isFinite(prob) || prob < 58) continue;
      const sides = c.match.split(/\s+(?:vs|-)\s+/i);
      if (sides.length !== 2) continue;
      const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
      if (!sm || !sm.eventId || (c.date && sm.date && c.date !== sm.date)) continue;
      const key = matchKey(sm.home, sm.away);
      if (seenCardFixtures.has(key)) continue;
      seenCardFixtures.add(key);
      cardRows.push({ prediction: c, probability: prob, match: sm });
    }
    for (const s of loadPipelineScored('cards-pipeline.json', today)) {
      if (!s || !s.matched || !s.match) continue;
      const prob = Number(s.modelProb);
      const expected = Number(s.expectedCards);
      if (!Number.isFinite(prob) || prob < 55) continue;
      if (!Number.isFinite(expected) || expected < 4.8) continue;
      const sides = s.match.split(/\s+(?:vs|-)\s+/i);
      if (sides.length !== 2) continue;
      const sm = findSportyMatch(sportyByKey, sides[0], sides[1]);
      if (!sm || !sm.eventId) continue;
      const key = matchKey(sm.home, sm.away);
      if (seenCardFixtures.has(key)) continue;
      seenCardFixtures.add(key);
      cardRows.push({
        prediction: {
          match: s.match, tip: null, expectedCards: expected, probability: prob,
          league: s.league, source: 'Football-Data referee cards model'
        },
        probability: prob, match: sm
      });
    }
    cardRows.sort((a, b) => b.probability - a.probability);
    const selectedCardRows = cardRows.slice(0, 16);
    const cardEventIds = Array.from(new Set(selectedCardRows.map(row => row.match.eventId)));
    const cardMarketsByEvent = new Map();
    for (let i = 0; i < cardEventIds.length; i += 8) {
      await Promise.all(cardEventIds.slice(i, i + 8).map(async eventId => {
        try {
          cardMarketsByEvent.set(eventId, await getSportybetBookingsMarkets(eventId, { fast: true }));
        } catch (e) {
          cardMarketsByEvent.set(eventId, {});
        }
      }));
    }

    for (const row of selectedCardRows) {
      const c = row.prediction;
      const sm = row.match;
      const lines = cardMarketsByEvent.get(sm.eventId) || {};
      const tipMatch = c.tip ? /\b(over|under)\s+(\d+(?:\.\d+)?)\s+cards?\b/i.exec(c.tip) : null;
      const baseLine = tipMatch ? Number(tipMatch[2]) : 4.5;
      let pick = null;
      if (tipMatch) {
        const side = tipMatch[1].toLowerCase();
        const specifier = 'total=' + tipMatch[2];
        const selection = lines[specifier] && lines[specifier][side];
        const odds = Number(selection && selection.odds);
        const probability = row.probability / 100;
        if (selection && selection.marketId && selection.outcomeId && Number.isFinite(odds) && odds >= 1.40 && odds <= cardMaxOdds && probability >= 0.6) {
          pick = { side, total: baseLine, specifier: selection.specifier || specifier, row: selection, odds, probability };
        }
      }
      if (!pick) pick = pickModelTotalLine(lines, baseLine, row.probability, c.expectedCards, cardMaxOdds, 0.6);
      if (!pick) continue;
      const direction = pick.side === 'over' ? 'Over' : 'Under';
      const tip = `${direction} ${pick.total} Cards`;
      const expectedCards = Number(c.expectedCards);
      addCandidate({
        match: `${sm.home} - ${sm.away}`,
        home: sm.home,
        away: sm.away,
        league: sm.league || c.league,
        date: sm.date,
        time: sm.time,
        category: 'cards',
        tip: tip,
        odds: pick.odds,
        selection: { marketId: pick.row.marketId, outcomeId: pick.row.outcomeId, specifier: pick.specifier },
        confidence: Math.round(pick.probability * 100),
        qualityScore: 78,
        source: c.source || 'Football-Data / referee cards model',
        reason: Number.isFinite(expectedCards)
          ? `Card forecast: ${tip}; ${expectedCards.toFixed(1)} expected cards`
          : `Card forecast: ${tip}`,
        marketLabel: tip
      });
      cardCandidateCount += 1;
      cardCandidateIds.add(sm.eventId);
    }

    // The cards model only covers a small slice of fixtures, and several of
    // those do not carry a SportyBet bookings market. Fall back to live
    // bookings lines on upcoming major-league fixtures so the cards section
    // still produces legs when the model pool is thin.
    if (cardCandidateCount < 3) {
      const preferredLeague = /premier league|la ?liga|serie a|bundesliga|ligue 1|eredivisie|primeira liga|champions league|europa league|super lig|liga mx|saudi pro league/i;
      const upcoming = Array.from(sportyByKey.values()).filter(sm => sm && sm.eventId);
      upcoming.sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
      const ordered = upcoming.filter(sm => preferredLeague.test(sm.league || ''))
        .concat(upcoming.filter(sm => !preferredLeague.test(sm.league || '')));
      const scan = [];
      for (const sm of ordered) {
        if (cardCandidateIds.has(sm.eventId)) continue;
        scan.push(sm);
        if (scan.length >= 16) break;
      }
      const fallbackMarkets = new Map();
      for (let i = 0; i < scan.length; i += 8) {
        await Promise.all(scan.slice(i, i + 8).map(async sm => {
          try {
            fallbackMarkets.set(sm.eventId, await getSportybetBookingsMarkets(sm.eventId, { fast: true }));
          } catch (e) {
            fallbackMarkets.set(sm.eventId, {});
          }
        }));
      }
      for (const sm of scan) {
        if (cardCandidateCount >= 4) break;
        const lines = fallbackMarkets.get(sm.eventId) || {};
        let best = null;
        for (const specifier of Object.keys(lines)) {
          const total = Number(String(specifier).replace('total=', ''));
          if (!Number.isFinite(total) || total < 3.5 || total > 5.5) continue;
          const selection = lines[specifier] && lines[specifier].over;
          const odds = Number(selection && selection.odds);
          if (!selection || !selection.marketId || !selection.outcomeId || !Number.isFinite(odds) || odds < 1.55 || odds > 1.75) continue;
          const distance = Math.abs(odds - 1.65) + Math.abs(total - 4.5) * 0.05;
          if (!best || distance < best.distance) best = { total, specifier, row: selection, odds, distance };
        }
        if (!best) continue;
        const implied = Math.round((1 / best.odds) * 100 * 0.95);
        if (implied < 58) continue;
        addCandidate({
          match: `${sm.home} - ${sm.away}`,
          home: sm.home,
          away: sm.away,
          league: sm.league,
          date: sm.date,
          time: sm.time,
          category: 'cards',
          tip: `Over ${best.total} Cards`,
          odds: best.odds,
          selection: { marketId: best.row.marketId, outcomeId: best.row.outcomeId, specifier: best.row.specifier || best.specifier },
          confidence: implied,
          qualityScore: 72,
          source: 'SportyBet bookings market',
          reason: `Live bookings line: Over ${best.total} cards at ${best.odds.toFixed(2)}`,
          marketLabel: `Over ${best.total} Cards`
        });
        cardCandidateCount += 1;
        cardCandidateIds.add(sm.eventId);
      }
    }
    }
  }

  // 8. Basketball — moneyline (1X2) and points Over/Under. Basketball has no
  // draw, so only the two moneyline sides are offered. By default only short
  // prices are admitted; when the chat asks for higher minimum odds the price
  // band widens and pick'em favouritism is no longer required. The exact
  // Sportradar selection ids are carried through so the booking code is minted
  // on the very same line the tip was scored against.
  const BASKETBALL_MIN_ODDS = Math.max(1.20, minLegOdds);
  const allowHigherBasketballOdds = minLegOdds > 1.30;
  const BASKETBALL_MAX_ODDS = Math.min(MAX_FILTER_ODDS, Math.max(1.30, allowHigherBasketballOdds ? Math.min(2.20, maxLegOdds) : Math.min(1.65, maxLegOdds)));
  const basketballPool = basketballMatches.filter(function (m) {
    return m && m.home && m.away && !isInvalidFixture(m.home, m.away) &&
      !hasKickedOff(m.date, m.time) && withinTargetWindow(m.date, m.time, windowHours);
  });
  for (const sm of basketballPool) {
    const matchName = `${sm.home} - ${sm.away}`;
    const ml = sm.moneyline || {};
    const sides = [
      { key: 'home', tip: '1', label: 'Home', price: ml.home },
      { key: 'away', tip: '2', label: 'Away', price: ml.away }
    ];

    // Only back a clear favourite: a short price on both sides would mean a
    // pick'em game with no clear market favourite.
    for (const side of sides) {
      const price = side.price && Number(side.price.odds);
      if (!price || price < BASKETBALL_MIN_ODDS || price > BASKETBALL_MAX_ODDS) continue;
      const rival = sides.find(function (s) { return s !== side; });
      const rivalOdds = rival && rival.price && Number(rival.price.odds);
      if (!allowHigherBasketballOdds && rivalOdds && rivalOdds < 2.40) continue;
      addCandidate({
        match: matchName, home: sm.home, away: sm.away, league: sm.league || 'Basketball',
        date: sm.date, time: sm.time,
        sport: 'basketball',
        category: '1x2', tip: side.tip,
        odds: price,
        selection: {
          marketId: side.price.marketId || ml.marketId || '219',
          outcomeId: side.price.outcomeId,
          specifier: null
        },
        confidence: Math.min(88, Math.round(100 / price)),
        qualityScore: price > 1.50 ? 78 : 97,
        reason: `Basketball moneyline ${price > 1.50 ? 'selection' : 'favourite'} (${price.toFixed(2)} — ${Math.round(100 / price)}% implied probability)`,
        marketLabel: `Basketball Moneyline (${side.label})`
      });
    }

    // Points totals: deliberately extreme lines carry a very high hit rate
    // (e.g. Over 190.5 at 1.20). Keep only the three strongest per fixture.
    const qualifyingLines = [];
    for (const [total, line] of Object.entries(sm.totals || {})) {
      for (const side of ['over', 'under']) {
        const row = line && line[side];
        const price = row && Number(row.odds);
        if (!price || price < BASKETBALL_MIN_ODDS || price > BASKETBALL_MAX_ODDS) continue;
        qualifyingLines.push({ total: total, side: side, price: price, row: row });
      }
    }
    qualifyingLines.sort(function (a, b) { return a.price - b.price; });
    for (const line of qualifyingLines.slice(0, 3)) {
      const label = line.side === 'over' ? 'Over' : 'Under';
      addCandidate({
        match: matchName, home: sm.home, away: sm.away, league: sm.league || 'Basketball',
        date: sm.date, time: sm.time,
        sport: 'basketball',
        category: 'basketball-total', tip: `${label} ${line.total}`, total: line.total,
        odds: line.price,
        selection: {
          marketId: line.row.marketId,
          outcomeId: line.row.outcomeId,
          specifier: line.row.specifier || `total=${line.total}`
        },
        confidence: Math.min(90, Math.round(100 / line.price)),
        qualityScore: 96,
        reason: `Basketball ${label.toLowerCase()} ${line.total} points (${line.price.toFixed(2)} — ${Math.round(100 / line.price)}% implied probability)`,
        marketLabel: `${label} ${line.total} Points`
      });
    }
  }

  return candidates.filter(c => matchesSportyFilters(c, filters));
}

/**
 * Finds a deterministic combination of candidates close to targetOdds.
 * strictTarget prevents SportyBuilder from silently returning a ticket outside
 * its requested odds range when no qualifying combination exists.
 */
function findOptimalCombination(candidates, targetOdds, options = {}) {
  const excludeList = (options.excludeMatches || []).map(normaliseTeam).filter(Boolean);
  const isExcluded = function (candidate) {
    const names = [candidate.match, candidate.home, candidate.away].map(normaliseTeam).filter(Boolean);
    return excludeList.some(function (blocked) {
      return names.some(function (name) { return name === blocked || name.includes(blocked); });
    });
  };
  const availableCandidates = candidates.filter(function (candidate) { return !isExcluded(candidate); });
  // Callers can require basketball when the user explicitly asks for it; mixed
  // sport pools otherwise remain free to use the strongest available fixtures.
  const requireBasketball = options.requireBasketball === true && availableCandidates.some(function (c) { return c.sport === 'basketball'; });
  const avoidList = (options.avoidMatches || []).map(normaliseTeam).filter(Boolean);
  const isAvoided = (c) => {
    if (!avoidList.length) return false;
    const nh = normaliseTeam(c.home);
    const na = normaliseTeam(c.away);
    const nm = normaliseTeam(c.match);
    return avoidList.some(a => a === nm || a === nh || a === na || nm.includes(a) || (a.length > 3 && nh.includes(a)));
  };

  // Balance market-implied probability against prices that can reach the
  // requested total in fewer legs. Stable tie breaking keeps results reproducible.
  const learningWeights = getLearningWeights();
  const scored = availableCandidates.map(c => {
    const targetLegOdds = targetOdds >= 20
      ? Math.min(5.00, Math.max(1.50, Math.pow(targetOdds, 1 / 3)))
      : Math.min(3.00, Math.max(1.35, Math.pow(targetOdds, 0.25)));
    const oddsFit = Math.exp(-Math.abs(Math.log(Number(c.odds) / targetLegOdds)));
    const oddsFocus = targetOdds >= 20 ? 0.75 : targetOdds >= 10 ? 0.45 : targetOdds >= 5 ? 0.30 : 0.15;
    const learned = learningAdjustment(c, learningWeights);
    const safety = selectionSafetyFactor(c);
    let score = Math.max(1e-6, Math.min(1.5, (selectionAccuracyScore(c) * (1 - oddsFocus) + oddsFit * oddsFocus) * (1 + learned) * safety));

    // If this match was in the previous generation, penalize it heavily so completely fresh matches are picked
    if (isAvoided(c)) {
      score -= 200;
    }

    return {
      candidate: c,
      sortKey: score,
      fixtureKey: matchKey(c.home, c.away)
    };
  });

  scored.sort((a, b) => b.sortKey - a.sortKey ||
    String(a.candidate.match || '').localeCompare(String(b.candidate.match || '')) ||
    String(a.candidate.tip || '').localeCompare(String(b.candidate.tip || '')));

  // Deduplicate by fixture so we only ever have ONE bet per match
  const uniquePerFixture = [];
  const fixtureMap = new Set();
  for (const item of scored) {
    if (!fixtureMap.has(item.fixtureKey)) {
      fixtureMap.add(item.fixtureKey);
      uniquePerFixture.push(item.candidate);
    }
  }

  const minAcceptable = Math.max(1.80, targetOdds * 0.90);
  const maxAcceptable = Math.min(60.00, targetOdds * 1.10);
  const requestedLegs = Number.isInteger(options.numLegs) && options.numLegs >= 2 && options.numLegs <= 20 ? options.numLegs : null;
  const minLegs = requestedLegs || (options.allowSingleLeg === true ? 1 : 2);
  const maxLegs = requestedLegs || (targetOdds <= 3.0 ? 5 : targetOdds <= 5.0 ? 7 : targetOdds <= 10.0 ? 10 : targetOdds <= 25.0 ? 15 : 20);

  let bestCombo = null;
  let minDiff = Infinity;
  let closestAnywhere = null;
  let minDiffAnywhere = Infinity;
  let iterations = 0;
  const MAX_ITER = 40000;

  function backtrack(startIdx, currentLegs, currentOdds, hasBasketball) {
    if (iterations++ > MAX_ITER) return;

    if (currentLegs.length >= minLegs) {
      const diff = Math.abs(currentOdds - targetOdds);
      const sportOk = !requireBasketball || hasBasketball;
      if (sportOk && diff < minDiffAnywhere) {
        minDiffAnywhere = diff;
        closestAnywhere = currentLegs.slice();
      }
      if (sportOk && currentOdds >= minAcceptable && currentOdds <= maxAcceptable) {
        if (!bestCombo || currentLegs.length < bestCombo.length ||
            (currentLegs.length === bestCombo.length && diff < minDiff)) {
          minDiff = diff;
          bestCombo = currentLegs.slice();
        }
      }
    }

    if (currentLegs.length >= maxLegs) return;

    for (let i = startIdx; i < uniquePerFixture.length; i++) {
      if (iterations > MAX_ITER) return;
      const pick = uniquePerFixture[i];
      const nextOdds = currentOdds * pick.odds;
      if (nextOdds > Math.max(maxAcceptable * 1.25, targetOdds * 1.35)) continue;

      currentLegs.push(pick);
      backtrack(i + 1, currentLegs, nextOdds, hasBasketball || pick.sport === 'basketball');
      currentLegs.pop();
    }
  }

  backtrack(0, [], 1.0, false);

  // If backtracking didn't find within tight tolerance, greedy approach geared towards selection
  if ((!bestCombo || bestCombo.length < minLegs) && !options.strictTarget) {
    let accum = 1.0;
    const greedy = [];
    if (requireBasketball) {
      const firstBasketball = uniquePerFixture.find(function (c) { return c.sport === 'basketball'; });
      if (firstBasketball) {
        greedy.push(firstBasketball);
        accum *= firstBasketball.odds;
      }
    }
    for (const c of uniquePerFixture) {
      if (greedy.length >= maxLegs) break;
      if (greedy.indexOf(c) !== -1) continue;
      if (!requestedLegs && accum * c.odds > targetOdds * 1.18) continue;
      greedy.push(c);
      accum *= c.odds;
      if (greedy.length >= maxLegs) {
        bestCombo = greedy.slice();
        break;
      }
      if (!requestedLegs && accum >= targetOdds * 0.85 &&
          (!requireBasketball || greedy.some(function (l) { return l.sport === 'basketball'; }))) {
        bestCombo = greedy.slice();
        break;
      }
    }
    const greedyComplete = greedy.length >= minLegs && (!requestedLegs || greedy.length === requestedLegs) &&
      (!requireBasketball || greedy.some(function (l) { return l.sport === 'basketball'; }));
    if (greedyComplete && (!bestCombo || bestCombo.length < minLegs)) bestCombo = greedy;
  }

  // Whatever is available: if still null, return the closest valid candidate set
  if (!options.strictTarget && (!bestCombo || bestCombo.length < minLegs) && closestAnywhere && closestAnywhere.length >= minLegs &&
      (!requestedLegs || closestAnywhere.length === requestedLegs)) {
    bestCombo = closestAnywhere;
  }

  // Fallback: take the leading fixtures, honouring an exact leg count when requested
  if (!options.strictTarget && (!bestCombo || bestCombo.length < minLegs)) {
    if (uniquePerFixture.length >= minLegs) {
      let pool = uniquePerFixture;
      if (requireBasketball) {
        const firstBasketball = pool.find(function (c) { return c.sport === 'basketball'; });
        if (firstBasketball) pool = [firstBasketball].concat(pool.filter(function (c) { return c !== firstBasketball; }));
      }
      const fallbackSize = requestedLegs ? requestedLegs : Math.min(pool.length, targetOdds > 5 ? 4 : minLegs);
      if (pool.length >= fallbackSize) bestCombo = pool.slice(0, fallbackSize);
    }
  }

  return bestCombo;
}

/**
 * Main Sporty Code Generator entry point:
 * Builds the ticket, auto-generates the SportyBet booking code, and auto-heals if any leg is rejected.
 */
async function generateSportyTicket(options = {}) {
  let targetOdds = parseFloat(options.targetOdds);
  if (!Number.isFinite(targetOdds) || targetOdds < 2.0) targetOdds = 2.0;
  if (targetOdds > 50.0) targetOdds = 50.0;

  const validation = validateSportyFilters(options);
  if (!validation.ok) throw new Error(validation.errors.join(' '));
  const filters = validation.filters;
  const sport = filters.sport;
  const avoidMatches = Array.isArray(options.avoidMatches) ? options.avoidMatches : [];
  const allCandidates = await buildSportyCandidatePool({
    date: options.date, targetOdds: targetOdds, sport: sport,
    isPro: options.isPro === true,
    markets: filters.markets, leagues: filters.leagues,
    minOddsPerLeg: filters.minOddsPerLeg, maxOddsPerLeg: filters.maxOddsPerLeg,
    straightWinsOnly: filters.straightWinsOnly, windowHours: filters.windowHours
  });

  const requestedLegs = filters.numLegs;
  const scopeLabel = filters.markets.length ? filters.markets.join(', ') : sport;
  const explicitCornersOnly = (filters.markets || []).includes('corners');
  const explicitCardsOnly = (filters.markets || []).includes('cards');
  const defaultWindow = (filters.windowHours === null && (explicitCornersOnly || explicitCardsOnly))
    ? 72
    : DEFAULT_WINDOW_HOURS;
  const windowLabel = (filters.windowHours === null ? defaultWindow : filters.windowHours) + '-hour window';
  const poolError = requestedLegs
    ? `Not enough upcoming ${scopeLabel} matches to build ${requestedLegs} legs. Try fewer matches or wider filters.`
    : (filters.markets && filters.markets.length)
      ? `Not enough upcoming ${scopeLabel} matches found in the ${windowLabel}. Please try again shortly as more matches are priced.`
    : sport === 'all'
      ? `Not enough upcoming matches found in the ${windowLabel}. Please try again shortly as more matches are priced.`
      : `Not enough upcoming ${sport} matches found in the ${windowLabel}. Please try again shortly as more matches are priced.`;
  if (allCandidates.length < (requestedLegs ? requestedLegs : 1)) {
    throw new Error(poolError);
  }
  if (requestedLegs) {
    const uniqueFixtures = new Set(allCandidates.map(c => matchKey(c.home, c.away)));
    if (uniqueFixtures.size < requestedLegs) {
      throw new Error(`Only ${uniqueFixtures.size} distinct ${scopeLabel} matches are available for ${requestedLegs} legs. Try fewer matches or wider filters.`);
    }
  }
  // For shuffle: build a "fresh" pool that excludes previously selected matches.
  // Only fall back to full pool if the fresh pool is too small to build a ticket.
  let candidates = allCandidates;
  if (avoidMatches.length > 0) {
    const avoidSet = avoidMatches.map(normaliseTeam).filter(Boolean);
    const isAvoided = (c) => {
      const nm = normaliseTeam(c.match);
      const nh = normaliseTeam(c.home);
      const na = normaliseTeam(c.away);
      return avoidSet.some(a =>
        a === nh || a === na || nm.includes(a) ||
        (a.length > 4 && (nh.includes(a) || na.includes(a)))
      );
    };
    const fresh = allCandidates.filter(c => !isAvoided(c));
    const freshFixtureCount = new Set(fresh.map(c => matchKey(c.home, c.away))).size;
    const minimumFreshFixtures = requestedLegs || 2;
    // Use fresh pool only when it can still satisfy the requested ticket size.
    candidates = freshFixtureCount >= minimumFreshFixtures ? fresh : allCandidates;
  }

  if (candidates.length < (requestedLegs ? requestedLegs : 1)) {
    throw new Error(poolError);
  }

  // Try the exact target first, then allow the optimizer to return the best
  // available ticket. Never invent a code: every result still has to be minted
  // successfully by SportyBet.
  const startedAt = Date.now();
  const generationBudgetMs = targetOdds >= 20 ? 45000 : 70000;
  const maxAttempts = targetOdds >= 20 ? 3 : 5;
  let attempts = 0;
  let chosenLegs = null;
  let codeResult = null;
  let lastError = null;
  const rejectedLegs = [];
  let transientRetryUsed = false;

  while (attempts < maxAttempts && !codeResult) {
    if (Date.now() - startedAt > generationBudgetMs) {
      break;
    }
    attempts++;
    const allowSingleLeg = attempts === maxAttempts && !requestedLegs;
    chosenLegs = findOptimalCombination(candidates, targetOdds, {
      excludeMatches: rejectedLegs,
      numLegs: requestedLegs,
      strictTarget: attempts === 1,
      allowSingleLeg
    });

    if (!chosenLegs || chosenLegs.length < (allowSingleLeg ? 1 : 2)) {
      // If the fresh pool failed, retry with full pool as last resort
      if (candidates !== allCandidates) {
        chosenLegs = findOptimalCombination(allCandidates, targetOdds, {
          excludeMatches: rejectedLegs,
          numLegs: requestedLegs,
          strictTarget: attempts === 1,
          allowSingleLeg
        });
      }
    }

    if (!chosenLegs || chosenLegs.length < (allowSingleLeg ? 1 : 2)) continue;

    const requestLegs = chosenLegs.map(l => ({
      match: l.match,
      tip: l.tip,
      category: l.category,
      odds: l.odds,
      sport: l.sport || 'football',
      total: l.total || null,
      selection: l.selection || null
    }));

    try {
      const remainingMs = generationBudgetMs - (Date.now() - startedAt);
      if (remainingMs < 5000) break;
      codeResult = await createCodeFromLegs({
        bookmaker: 'sportybet',
        fastResolve: true,
        trustScheduleSelection: true,
        verifyOdds: requestLegs.length <= 12,
        legs: requestLegs
      });
    } catch (err) {
      lastError = err;
      if (!transientRetryUsed && ['NETWORK_ERROR', 'UPSTREAM_ERROR', 'NO_CODE'].includes(err.code)) {
        transientRetryUsed = true;
        if (Date.now() - startedAt > generationBudgetMs - 1500) break;
        await new Promise(resolve => setTimeout(resolve, 700));
        continue;
      }
      transientRetryUsed = false;
      const rejectedMatch = /(?:for|match)\s+"([^"]+)"/i.exec(err.message);
      if (rejectedMatch && rejectedMatch[1]) {
        rejectedLegs.push(rejectedMatch[1]);
      } else if (chosenLegs.length > 0) {
        rejectedLegs.push(chosenLegs[0].match);
      }
    }
  }

  if ((!chosenLegs || chosenLegs.length < (requestedLegs || 1)) && !lastError) {
    throw new Error(`No available combination currently meets the ${targetOdds.toFixed(2)} odds target within 10%. Try a nearby target or change the filters.`);
  }

  if (!codeResult || !codeResult.code) {
    if (lastError && lastError.message) throw new Error(lastError.message);
    if (Date.now() - startedAt > generationBudgetMs) {
      throw new Error('SportyBet code generation took too long for this odds target. Please try a lower target, fewer matches, or narrower filters.');
    }
    throw new Error('Could not generate a SportyBet booking code for the selected odds. Please try another odds range (e.g. 2 to 5 odds).');
  }

  if (codeResult.oddsVerified && Array.isArray(codeResult.legOdds) && codeResult.legOdds.length === chosenLegs.length) {
    chosenLegs = chosenLegs.map((leg, index) => Object.assign({}, leg, { odds: codeResult.legOdds[index] }));
  }
  const finalTotalOdds = codeResult.oddsVerified && Number.isFinite(Number(codeResult.totalOdds))
    ? Number(codeResult.totalOdds)
    : Number(chosenLegs.reduce((acc, l) => acc * l.odds, 1.0).toFixed(2));
  const oddsTargetMet = finalTotalOdds >= targetOdds * 0.90 && finalTotalOdds <= targetOdds * 1.10;

  const result = {
    success: true,
    code: codeResult.code,
    bookmaker: 'sportybet',
    bookmakerName: 'SportyBet',
    totalOdds: finalTotalOdds,
    targetOdds: targetOdds,
    oddsTargetMet: oddsTargetMet,
    oddsVerified: codeResult.oddsVerified === true,
    fallbackNote: oddsTargetMet ? null : `The closest valid SportyBet ticket was ${finalTotalOdds.toFixed(2)} odds; the requested target was ${targetOdds.toFixed(2)}.`,
    sport: sport,
    filters: {
      sport: sport,
      markets: filters.markets,
      leagues: filters.leagues,
      minOddsPerLeg: filters.minOddsPerLeg,
      maxOddsPerLeg: filters.maxOddsPerLeg,
      numLegs: requestedLegs,
      straightWinsOnly: filters.straightWinsOnly,
      windowHours: filters.windowHours
    },
    legCount: chosenLegs.length,
    legs: chosenLegs.map(l => ({
      match: l.match,
      home: l.home,
      away: l.away,
      league: l.league || (l.sport === 'basketball' ? 'Basketball' : 'Football'),
      sport: l.sport || 'football',
      date: l.date,
      time: l.time || 'Today',
      category: l.category,
      tip: l.tip,
      marketLabel: l.marketLabel,
      odds: l.odds,
      probability: selectionAccuracyScore(l),
      reason: l.reason,
      sources: l.sources || ['WinFulltime / SportyBet']
    })),
    generatedAt: new Date().toISOString()
  };
  return recordTicket(result);
}

module.exports = {
  generateSportyTicket,
  buildSportyCandidatePool,
  findOptimalCombination,
  selectionAccuracyScore,
  selectionSafetyFactor,
  pickModelTotalLine,
  pickTeamCornerLine,
  validateSportyFilters,
  matchesSportyFilters,
  withinTargetWindow,
  parseRecentForm,
  recordSignalFor,
  chooseRecordSignal,
  HSH_LOOKAHEAD_HOURS,
  SPORTYBUILDER_MARKETS,
  SPORTYBUILDER_WINDOW_OPTIONS
};
