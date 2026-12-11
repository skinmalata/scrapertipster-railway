'use strict';

const fs = require('fs');
const path = require('path');
const {
  normalizeTeam,
  seasonCode,
  dateInTimeZone,
  parseFootballDataDate,
  fetchEspnFixtures,
  LEAGUE_CODES
} = require('./cornersPipeline');

const FD_BASE = 'https://www.football-data.co.uk/mmz4281';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const DEFAULTS = {
  timeZone: 'Africa/Lagos',
  fixturesSource: 'espn',
  limit: 10,
  minSelectionProb: 0.4,
  minMatchScore: 0.55,
  minPicksToWrite: 3,
  fdMaxAgeMs: 12 * 60 * 60 * 1000,
  requestTimeoutMs: 30000,
  cacheDir: path.join(process.cwd(), 'data', 'football-data'),
  outputFile: path.join(process.cwd(), 'corners-1x2-cache.json'),
  diagnosticsFile: path.join(process.cwd(), 'data', 'corners-1x2-pipeline.json')
};

const SELECTIONS = ['home', 'draw', 'away'];
const SELECTION_LABEL = { home: 'Home', draw: 'Draw', away: 'Away' };
const SELECTION_CODE = { home: '1', draw: 'X', away: '2' };

function timeInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('hour')}:${get('minute')}`;
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      out.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function average(values) {
  const present = values.filter((value) => Number.isFinite(value));
  if (!present.length) return null;
  return present.reduce((sum, value) => sum + value, 0) / present.length;
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

async function fetchText(url, timeoutMs) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/csv,*/*' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function downloadLeagueCsv(code, season, options) {
  const dir = path.join(options.cacheDir, season);
  const file = path.join(dir, `${code}.csv`);
  try {
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs < options.fdMaxAgeMs) {
      return { code, text: fs.readFileSync(file, 'utf8'), cached: true };
    }
  } catch (e) {}

  try {
    const text = await fetchText(`${FD_BASE}/${season}/${code}.csv`, options.requestTimeoutMs);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, text);
    return { code, text, cached: false };
  } catch (error) {
    if (fs.existsSync(file)) {
      return { code, text: fs.readFileSync(file, 'utf8'), cached: true, stale: true, error: error.message };
    }
    return { code, text: null, error: error.message };
  }
}

function outcomeFor(record) {
  if (record.for > record.against) return 'win';
  if (record.for < record.against) return 'loss';
  return 'draw';
}

function outcomeRate(matches, outcome) {
  if (!matches.length) return null;
  return matches.filter((match) => outcomeFor(match) === outcome).length / matches.length;
}

function aggregateTeam(team) {
  const matches = [...team.matches].sort((a, b) => a.date - b.date);
  if (!matches.length) return null;
  const homeMatches = matches.filter((match) => match.venue === 'H');
  const awayMatches = matches.filter((match) => match.venue === 'A');
  const last10 = matches.slice(-10);
  const last10Home = last10.filter((match) => match.venue === 'H');
  const last10Away = last10.filter((match) => match.venue === 'A');
  const totalCorners = matches.map((match) => match.for + match.against);

  return {
    name: team.name,
    league: team.league,
    played: matches.length,
    homeFor: average(homeMatches.map((match) => match.for)),
    homeAgainst: average(homeMatches.map((match) => match.against)),
    awayFor: average(awayMatches.map((match) => match.for)),
    awayAgainst: average(awayMatches.map((match) => match.against)),
    avgFor: average(matches.map((match) => match.for)),
    avgAgainst: average(matches.map((match) => match.against)),
    avgTotal: average(totalCorners),
    winRate: outcomeRate(matches, 'win'),
    drawRate: outcomeRate(matches, 'draw'),
    lossRate: outcomeRate(matches, 'loss'),
    homeWinRate: outcomeRate(homeMatches, 'win'),
    homeDrawRate: outcomeRate(homeMatches, 'draw'),
    homeLossRate: outcomeRate(homeMatches, 'loss'),
    awayWinRate: outcomeRate(awayMatches, 'win'),
    awayDrawRate: outcomeRate(awayMatches, 'draw'),
    awayLossRate: outcomeRate(awayMatches, 'loss'),
    last10WinRate: outcomeRate(last10, 'win'),
    last10DrawRate: outcomeRate(last10, 'draw'),
    last10LossRate: outcomeRate(last10, 'loss'),
    last10HomeWinRate: outcomeRate(last10Home, 'win'),
    last10HomeDrawRate: outcomeRate(last10Home, 'draw'),
    last10HomeLossRate: outcomeRate(last10Home, 'loss'),
    last10AwayWinRate: outcomeRate(last10Away, 'win'),
    last10AwayDrawRate: outcomeRate(last10Away, 'draw'),
    last10AwayLossRate: outcomeRate(last10Away, 'loss')
  };
}

function buildTeamProfiles(csvFiles) {
  const teams = new Map();
  for (const { code, text } of csvFiles) {
    if (!text) continue;
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 2);
    if (!lines.length) continue;
    const header = splitCsvLine(lines[0]).map((value) => value.replace(/^\uFEFF/, '').trim());
    const idx = (name) => header.indexOf(name);
    const iHome = idx('HomeTeam');
    const iAway = idx('AwayTeam');
    const iHc = idx('HC');
    const iAc = idx('AC');
    const iDate = idx('Date');
    if (iHome < 0 || iAway < 0 || iHc < 0 || iAc < 0) continue;

    for (let i = 1; i < lines.length; i++) {
      const cells = splitCsvLine(lines[i]);
      const home = (cells[iHome] || '').trim();
      const away = (cells[iAway] || '').trim();
      const hc = parseFloat(cells[iHc]);
      const ac = parseFloat(cells[iAc]);
      if (!home || !away || !Number.isFinite(hc) || !Number.isFinite(ac)) continue;
      const date = parseFootballDataDate(cells[iDate]);

      const homeKey = normalizeTeam(home);
      const awayKey = normalizeTeam(away);
      if (!teams.has(homeKey)) teams.set(homeKey, { name: home, league: code, matches: [] });
      if (!teams.has(awayKey)) teams.set(awayKey, { name: away, league: code, matches: [] });
      teams.get(homeKey).matches.push({ date, venue: 'H', for: hc, against: ac });
      teams.get(awayKey).matches.push({ date, venue: 'A', for: ac, against: hc });
    }
  }

  const profiles = new Map();
  for (const [key, team] of teams) {
    const profile = aggregateTeam(team);
    if (profile) profiles.set(key, profile);
  }
  return profiles;
}

function poissonPmf(k, lambda) {
  if (!Number.isFinite(lambda) || lambda <= 0) return k === 0 ? 1 : 0;
  let probability = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) probability *= lambda / i;
  return probability;
}

function outcomeProbabilities(expectedHome, expectedAway) {
  const home = Math.max(0.2, Number(expectedHome) || 0);
  const away = Math.max(0.2, Number(expectedAway) || 0);
  const max = Math.max(16, Math.ceil(home + away + 8));
  const homePmf = [];
  const awayPmf = [];
  for (let i = 0; i <= max; i++) {
    homePmf.push(poissonPmf(i, home));
    awayPmf.push(poissonPmf(i, away));
  }

  let homeWin = 0;
  let draw = 0;
  let awayWin = 0;
  for (let h = 0; h <= max; h++) {
    for (let a = 0; a <= max; a++) {
      const probability = homePmf[h] * awayPmf[a];
      if (h > a) homeWin += probability;
      else if (h < a) awayWin += probability;
      else draw += probability;
    }
  }
  const total = homeWin + draw + awayWin;
  if (!Number.isFinite(total) || total <= 0) {
    return { home: 0.34, draw: 0.32, away: 0.34 };
  }
  return { home: homeWin / total, draw: draw / total, away: awayWin / total };
}

function profileRate(profile, scope, venue, outcome) {
  const prefix = scope === 'last10' ? 'last10' : '';
  const venuePrefix = venue === 'home' ? 'Home' : 'Away';
  const outcomeKey = outcome[0].toUpperCase() + outcome.slice(1);
  const key = `${prefix}${venuePrefix}${outcomeKey}Rate`;
  const value = profile[key];
  if (Number.isFinite(value)) return value;
  if (scope === 'last10') return profileRate(profile, 'season', venue, outcome);

  const overallKey = `${prefix}${outcomeKey}Rate`;
  const overall = profile[overallKey];
  return Number.isFinite(overall) ? overall : 0;
}

function pairRate(first, second) {
  return (first + second) / 2;
}

function historicalProbabilities(homeProfile, awayProfile) {
  const homeSeason = pairRate(
    profileRate(homeProfile, 'season', 'home', 'win'),
    profileRate(awayProfile, 'season', 'away', 'loss')
  );
  const homeRecent = pairRate(
    profileRate(homeProfile, 'last10', 'home', 'win'),
    profileRate(awayProfile, 'last10', 'away', 'loss')
  );
  const drawSeason = pairRate(
    profileRate(homeProfile, 'season', 'home', 'draw'),
    profileRate(awayProfile, 'season', 'away', 'draw')
  );
  const drawRecent = pairRate(
    profileRate(homeProfile, 'last10', 'home', 'draw'),
    profileRate(awayProfile, 'last10', 'away', 'draw')
  );
  const awaySeason = pairRate(
    profileRate(awayProfile, 'season', 'away', 'win'),
    profileRate(homeProfile, 'season', 'home', 'loss')
  );
  const awayRecent = pairRate(
    profileRate(awayProfile, 'last10', 'away', 'win'),
    profileRate(homeProfile, 'last10', 'home', 'loss')
  );

  const home = 0.65 * homeSeason + 0.35 * homeRecent;
  const draw = 0.65 * drawSeason + 0.35 * drawRecent;
  const away = 0.65 * awaySeason + 0.35 * awayRecent;
  const total = home + draw + away;
  if (!Number.isFinite(total) || total <= 0) return { home: 0.4, draw: 0.3, away: 0.3 };
  return { home: home / total, draw: draw / total, away: away / total };
}

function combineProbabilities(model, historical) {
  const raw = {};
  SELECTIONS.forEach((selection) => {
    raw[selection] = 0.55 * model[selection] + 0.45 * historical[selection];
  });
  const total = raw.home + raw.draw + raw.away;
  if (!Number.isFinite(total) || total <= 0) {
    return { home: 0.34, draw: 0.32, away: 0.34 };
  }
  return {
    home: raw.home / total,
    draw: raw.draw / total,
    away: raw.away / total
  };
}

function bestSelection(probabilities) {
  return SELECTIONS.reduce((best, selection) => (
    probabilities[selection] > probabilities[best] ? selection : best
  ), 'home');
}

function findTeam(rawName, profiles, minScore) {
  const key = normalizeTeam(rawName);
  if (profiles.has(key)) return { key, profile: profiles.get(key), score: 1 };

  let best = null;
  const rawTokens = key.split(' ').filter(Boolean);
  for (const [candidateKey, profile] of profiles) {
    const candidateTokens = candidateKey.split(' ').filter(Boolean);
    const shared = rawTokens.filter((token) => candidateTokens.includes(token));
    if (!shared.length) continue;
    let score = shared.length / Math.max(rawTokens.length, candidateTokens.length, 1);
    if (rawTokens[0] === candidateTokens[0]) score += 0.2;
    if (key === candidateKey) score += 0.5;
    if (!best || score > best.score) best = { key: candidateKey, profile, score };
  }
  return best && best.score >= minScore ? best : null;
}

function scoreFixture(fixture, profiles, options) {
  const home = findTeam(fixture.home, profiles, options.minMatchScore);
  const away = findTeam(fixture.away, profiles, options.minMatchScore);
  if (!home || !away || !home.profile || !away.profile) {
    return { fixture, matched: false, home, away };
  }

  const h = home.profile;
  const a = away.profile;
  const hHomeFor = h.homeFor != null ? h.homeFor : h.avgFor;
  const hHomeAgainst = h.homeAgainst != null ? h.homeAgainst : h.avgAgainst;
  const aAwayFor = a.awayFor != null ? a.awayFor : a.avgFor;
  const aAwayAgainst = a.awayAgainst != null ? a.awayAgainst : a.avgAgainst;

  const expectedHome = (hHomeFor + aAwayAgainst) / 2;
  const expectedAway = (aAwayFor + hHomeAgainst) / 2;
  const expectedTotal = expectedHome + expectedAway;
  const model = outcomeProbabilities(expectedHome, expectedAway);
  const historical = historicalProbabilities(h, a);
  const probabilities = combineProbabilities(model, historical);
  const selection = bestSelection(probabilities);
  const selectionProb = probabilities[selection];

  return {
    fixture,
    matched: true,
    home,
    away,
    h,
    a,
    expectedHome,
    expectedAway,
    expectedTotal,
    model,
    historical,
    probabilities,
    selection,
    selectionProb
  };
}

function toPick(scored, index, targetDate) {
  const fixture = scored.fixture;
  const selectionLabel = SELECTION_LABEL[scored.selection];
  const pickTeam = scored.selection === 'home'
    ? scored.h.name
    : scored.selection === 'away' ? scored.a.name : null;
  const probability = Math.round(clampNumber(scored.selectionProb, 0.25, 0.92) * 100);
  const homeProbability = Math.round(scored.probabilities.home * 100);
  const drawProbability = Math.round(scored.probabilities.draw * 100);
  const awayProbability = Math.round(scored.probabilities.away * 100);
  const description = `Projected ${scored.expectedHome.toFixed(1)}-${scored.expectedAway.toFixed(1)} corners. Home ${homeProbability}%, draw ${drawProbability}%, away ${awayProbability}%.`;

  return {
    id: index,
    match: `${fixture.home} vs ${fixture.away}`,
    tip: selectionLabel,
    selection: SELECTION_CODE[scored.selection],
    pickTeam,
    league: fixture.league,
    date: targetDate,
    time: fixture.time || null,
    odds: null,
    probability,
    description,
    expectedCorners: Number(scored.expectedTotal.toFixed(1)),
    corners1x2: {
      probabilities: {
        home: homeProbability,
        draw: drawProbability,
        away: awayProbability
      },
      expected: {
        home: Number(scored.expectedHome.toFixed(1)),
        away: Number(scored.expectedAway.toFixed(1)),
        total: Number(scored.expectedTotal.toFixed(1))
      },
      rates: {
        home: {
          homeWin: Math.round(profileRate(scored.h, 'season', 'home', 'win') * 100),
          homeDraw: Math.round(profileRate(scored.h, 'season', 'home', 'draw') * 100),
          awayLoss: Math.round(profileRate(scored.a, 'season', 'away', 'loss') * 100)
        },
        away: {
          awayWin: Math.round(profileRate(scored.a, 'season', 'away', 'win') * 100),
          awayDraw: Math.round(profileRate(scored.a, 'season', 'away', 'draw') * 100),
          homeLoss: Math.round(profileRate(scored.h, 'season', 'home', 'loss') * 100)
        }
      }
    },
    modelScore: Number(scored.selectionProb.toFixed(3)),
    insights: [
      `Projected ${scored.expectedHome.toFixed(1)} - ${scored.expectedAway.toFixed(1)} corners`,
      `${scored.h.name}: ${Math.round(profileRate(scored.h, 'season', 'home', 'win') * 100)}% home corner wins`,
      `${scored.a.name}: ${Math.round(profileRate(scored.a, 'season', 'away', 'win') * 100)}% away corner wins`,
      fixture.league
    ]
  };
}

async function fetchFixtures(options) {
  if (options.fixturesFile) {
    const raw = JSON.parse(fs.readFileSync(options.fixturesFile, 'utf8'));
    return raw.map((fixture) => ({
      league: fixture.league || fixture.sport || 'Various',
      time: fixture.time,
      home: fixture.home,
      away: fixture.away,
      commenceTime: fixture.commenceTime
    }));
  }
  return fetchEspnFixtures(options);
}

async function runCorners1x2Pipeline(options = {}) {
  const opts = Object.assign({}, DEFAULTS, options);
  if (!opts.targetDate) opts.targetDate = dateInTimeZone(new Date(), opts.timeZone);
  if (!opts.season) opts.season = seasonCode(new Date(`${opts.targetDate}T12:00:00Z`));
  const fixturesSourceLabel = opts.fixturesFile ? 'fixtures-file' : opts.fixturesSource;

  const result = {
    targetDate: opts.targetDate,
    season: opts.season,
    generatedAt: new Date().toISOString(),
    source: 'football-data+' + fixturesSourceLabel,
    fixturesCount: 0,
    matchedCount: 0,
    picks: [],
    scored: [],
    unmatched: [],
    sportErrors: [],
    csv: []
  };

  console.log(`[corners-1x2-pipeline] ${opts.targetDate} (season ${opts.season}, tz ${opts.timeZone})`);

  const csvFiles = [];
  for (const code of LEAGUE_CODES) {
    const downloaded = await downloadLeagueCsv(code, opts.season, opts);
    csvFiles.push(downloaded);
    result.csv.push({ code, cached: !!downloaded.cached, stale: !!downloaded.stale, error: downloaded.error || null });
    if (downloaded.error) console.warn(`[corners-1x2-pipeline] CSV ${code}: ${downloaded.error}`);
  }

  const profiles = buildTeamProfiles(csvFiles);
  if (!profiles.size) throw new Error('No team corner profiles could be built from football-data CSVs');
  console.log(`[corners-1x2-pipeline] built profiles for ${profiles.size} teams`);

  const fixtureResult = await fetchFixtures(opts);
  const fixtures = Array.isArray(fixtureResult) ? fixtureResult : fixtureResult.fixtures;
  result.sportErrors = Array.isArray(fixtureResult) ? [] : (fixtureResult.errors || []);
  result.fixturesCount = fixtures.length;
  if (!fixtures.length) {
    throw new Error(`No fixtures found for ${opts.targetDate}${result.sportErrors.length ? ` (${result.sportErrors.length} sport errors)` : ''}`);
  }
  console.log(`[corners-1x2-pipeline] ${fixtures.length} fixtures today`);

  const scored = fixtures.map((fixture) => scoreFixture(fixture, profiles, opts));
  result.scored = scored.map((item) => ({
    match: `${item.fixture.home} vs ${item.fixture.away}`,
    league: item.fixture.league,
    time: item.fixture.time,
    matched: item.matched,
    homeTeam: item.matched ? item.h.name : (item.home ? item.home.key : null),
    awayTeam: item.matched ? item.a.name : (item.away ? item.away.key : null),
    expectedHome: item.matched ? Number(item.expectedHome.toFixed(2)) : null,
    expectedAway: item.matched ? Number(item.expectedAway.toFixed(2)) : null,
    probabilities: item.matched ? {
      home: Math.round(item.probabilities.home * 100),
      draw: Math.round(item.probabilities.draw * 100),
      away: Math.round(item.probabilities.away * 100)
    } : null,
    selection: item.matched ? SELECTION_CODE[item.selection] : null,
    selectionProb: item.matched ? Number(item.selectionProb.toFixed(3)) : null
  }));

  const matched = scored.filter((item) => item.matched);
  result.matchedCount = matched.length;
  result.unmatched = scored.filter((item) => !item.matched).map((item) => `${item.fixture.home} vs ${item.fixture.away}`);

  const qualified = matched
    .filter((item) => item.selectionProb >= opts.minSelectionProb)
    .sort((a, b) => b.selectionProb - a.selectionProb || b.expectedTotal - a.expectedTotal)
    .slice(0, opts.limit);

  const picks = qualified.map((item, index) => toPick(item, index, opts.targetDate));
  result.picks = picks;

  const cache = {
    success: true,
    source: result.source,
    generatedAt: result.generatedAt,
    season: opts.season,
    date: opts.targetDate,
    totalMatches: picks.length,
    matches: picks
  };

  if (opts.write !== false) {
    const existing = (() => {
      try { return JSON.parse(fs.readFileSync(opts.outputFile, 'utf8')); } catch (e) { return null; }
    })();

    if (picks.length >= opts.minPicksToWrite) {
      writeJsonAtomic(opts.outputFile, cache);
      console.log(`[corners-1x2-pipeline] wrote ${picks.length} picks to ${path.relative(process.cwd(), opts.outputFile)}`);
    } else {
      console.warn(`[corners-1x2-pipeline] only ${picks.length} picks qualified (min ${opts.minPicksToWrite}); keeping existing cache`);
      if (existing) console.warn(`[corners-1x2-pipeline] existing cache kept for ${existing.date}`);
      result.skippedWrite = true;
    }

    writeJsonAtomic(opts.diagnosticsFile, result);
    console.log(`[corners-1x2-pipeline] diagnostics -> ${path.relative(process.cwd(), opts.diagnosticsFile)}`);
  }

  return { cache, diagnostics: result };
}

module.exports = {
  runCorners1x2Pipeline,
  normalizeTeam,
  seasonCode,
  dateInTimeZone,
  timeInTimeZone,
  parseFootballDataDate,
  buildTeamProfiles,
  aggregateTeam,
  outcomeProbabilities,
  poissonPmf,
  historicalProbabilities,
  combineProbabilities,
  scoreFixture,
  fetchFixtures,
  LEAGUE_CODES,
  DEFAULTS
};
