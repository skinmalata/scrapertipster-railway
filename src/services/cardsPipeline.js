'use strict';

const fs = require('fs');
const path = require('path');
const {
  normalizeTeam,
  seasonCode,
  dateInTimeZone,
  poissonOver,
  parseFootballDataDate,
  fetchEspnFixtures,
  LEAGUE_CODES,
  SPORTS
} = require('./cornersPipeline');

const FD_BASE = 'https://www.football-data.co.uk/mmz4281';
const ODDS_BASE = 'https://api.the-odds-api.com/v4';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const CARD_LINE = 4.5;
const CARD_LINE_K = 4;

const DEFAULTS = {
  timeZone: 'Africa/Lagos',
  fixturesSource: 'espn',
  limit: 10,
  minExpectedCards: 4,
  minModelProb: 0.4,
  minMatchScore: 0.55,
  minPicksToWrite: 3,
  useReferee: true,
  refereeMinMatches: 5,
  fdMaxAgeMs: 12 * 60 * 60 * 1000,
  requestTimeoutMs: 30000,
  cacheDir: path.join(process.cwd(), 'data', 'football-data'),
  outputFile: path.join(process.cwd(), 'cards-cache.json'),
  diagnosticsFile: path.join(process.cwd(), 'data', 'cards-pipeline.json')
};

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
  if (!values.length) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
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
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/csv,application/json,*/*' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function downloadLeagueCsv(code, season, options) {
  const dir = path.join(options.cacheDir, season);
  const file = path.join(dir, `${code}.csv`);
  try {
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs < options.fdMaxAgeMs) {
      return { code, text: fs.readFileSync(file, 'utf8'), cached: true };
    }
  } catch (e) { /* not cached yet */ }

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

function overRate(matches, line, key) {
  if (!matches.length) return null;
  return matches.filter((m) => m[key] > line).length / matches.length;
}

function aggregateTeam(team) {
  const matches = [...team.matches].sort((a, b) => a.date - b.date);
  if (!matches.length) return null;
  const homeMatches = matches.filter((m) => m.venue === 'H');
  const awayMatches = matches.filter((m) => m.venue === 'A');
  const last10 = matches.slice(-10);
  return {
    name: team.name,
    league: team.league,
    played: matches.length,
    homeFor: average(homeMatches.map((m) => m.for)),
    homeAgainst: average(homeMatches.map((m) => m.against)),
    awayFor: average(awayMatches.map((m) => m.for)),
    awayAgainst: average(awayMatches.map((m) => m.against)),
    avgFor: average(matches.map((m) => m.for)),
    avgAgainst: average(matches.map((m) => m.against)),
    avgTotal: average(matches.map((m) => m.total)),
    avgYellow: average(matches.map((m) => m.yellow)),
    overSeason: overRate(matches, CARD_LINE, 'total'),
    overLast10: overRate(last10, CARD_LINE, 'total'),
    overYellowSeason: overRate(matches, CARD_LINE, 'yellow'),
    last10Totals: last10.map((m) => m.total)
  };
}

function buildTeamProfiles(csvFiles) {
  const teams = new Map();
  const referees = new Map();
  let globalTotal = 0;
  let globalMatches = 0;

  for (const { code, text } of csvFiles) {
    if (!text) continue;
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 2);
    if (!lines.length) continue;
    const header = splitCsvLine(lines[0]).map((h) => h.replace(/^\uFEFF/, '').trim());
    const idx = (name) => header.indexOf(name);
    const iHome = idx('HomeTeam');
    const iAway = idx('AwayTeam');
    const iHy = idx('HY');
    const iAy = idx('AY');
    const iHr = idx('HR');
    const iAr = idx('AR');
    const iDate = idx('Date');
    const iRef = idx('Referee');
    if (iHome < 0 || iAway < 0 || iHy < 0 || iAy < 0 || iDate < 0) continue;

    for (let i = 1; i < lines.length; i++) {
      const c = splitCsvLine(lines[i]);
      const home = (c[iHome] || '').trim();
      const away = (c[iAway] || '').trim();
      const hy = parseFloat(c[iHy]);
      const ay = parseFloat(c[iAy]);
      const hr = iHr >= 0 ? parseFloat(c[iHr]) : 0;
      const ar = iAr >= 0 ? parseFloat(c[iAr]) : 0;
      if (!home || !away || !Number.isFinite(hy) || !Number.isFinite(ay)) continue;
      const date = parseFootballDataDate(c[iDate]);
      const homeRed = Number.isFinite(hr) ? hr : 0;
      const awayRed = Number.isFinite(ar) ? ar : 0;
      const total = hy + ay + homeRed + awayRed;
      const yellow = hy + ay;

      const hk = normalizeTeam(home);
      const ak = normalizeTeam(away);
      if (!teams.has(hk)) teams.set(hk, { name: home, league: code, matches: [] });
      if (!teams.has(ak)) teams.set(ak, { name: away, league: code, matches: [] });
      teams.get(hk).matches.push({ date, venue: 'H', for: hy, against: ay, total, yellow });
      teams.get(ak).matches.push({ date, venue: 'A', for: ay, against: hy, total, yellow });

      globalTotal += total;
      globalMatches++;

      const ref = iRef >= 0 ? String(c[iRef] || '').trim() : '';
      if (ref) {
        const rk = ref.toLowerCase().replace(/\s+/g, ' ');
        if (!referees.has(rk)) referees.set(rk, { name: ref, matches: [] });
        referees.get(rk).matches.push({ date, total });
      }
    }
  }

  const profiles = new Map();
  for (const [key, team] of teams) {
    profiles.set(key, aggregateTeam(team));
  }

  const refereeProfiles = new Map();
  for (const [key, ref] of referees) {
    const totals = ref.matches.map((m) => m.total);
    refereeProfiles.set(key, {
      name: ref.name,
      matches: ref.matches.length,
      avgTotal: average(totals),
      overRate: overRate(ref.matches, CARD_LINE, 'total')
    });
  }

  return {
    profiles,
    referees: refereeProfiles,
    globalAvgCards: globalMatches ? globalTotal / globalMatches : null
  };
}

function matchTeam(rawName, profiles, minScore) {
  let key = normalizeTeam(rawName);
  if (profiles.has(key)) return { key, profile: profiles.get(key), score: 1 };

  const rawTokens = key.split(' ').filter(Boolean);
  const STOP = new Set(['united', 'city', 'town', 'county', 'rovers', 'wanderers', 'albion', 'ath', 'north', 'south', 'east', 'west', 'and', 'de', 'the']);
  const rawDistinct = rawTokens.filter((t) => !STOP.has(t));
  let best = null;

  for (const [candidateKey, profile] of profiles) {
    const tokens = candidateKey.split(' ').filter(Boolean);
    const tokensDistinct = tokens.filter((t) => !STOP.has(t));
    const sharedAll = rawTokens.filter((t) => tokens.includes(t)).length;
    const sharedDistinct = rawDistinct.filter((t) => tokensDistinct.includes(t)).length;
    if (rawDistinct.length > 0 && sharedDistinct === 0) continue;
    if (!sharedDistinct && sharedAll === 0) continue;

    let score = sharedDistinct / Math.max(rawDistinct.length, tokensDistinct.length, 1);
    score += 0.25 * (sharedAll / Math.max(rawTokens.length, tokens.length, 1));
    if (rawDistinct.length && tokensDistinct.length && rawDistinct[0] === tokensDistinct[0]) score += 0.2;
    if (key === candidateKey || key.includes(candidateKey) || candidateKey.includes(key)) score += 0.15;

    if (!best || score > best.score) best = { key: candidateKey, profile, score };
  }

  if (best && best.score >= minScore) return best;
  return null;
}

async function fetchOddsFixtures(options) {
  if (!options.apiKey) throw new Error('THE_ODDS_API_KEY is not set (required only when fixturesSource=odds)');
  const targetDate = options.targetDate;
  const fixtures = [];
  const errors = [];
  for (const entry of SPORTS) {
    try {
      const url = `${ODDS_BASE}/sports/${entry.sport}/events?apiKey=${encodeURIComponent(options.apiKey)}&dateFormat=iso`;
      const events = await fetchJson(url, options.requestTimeoutMs);
      if (!Array.isArray(events)) continue;
      for (const ev of events) {
        if (!ev || !ev.commence_time) continue;
        const kickoff = new Date(ev.commence_time);
        if (dateInTimeZone(kickoff, options.timeZone) !== targetDate) continue;
        fixtures.push({
          sport: entry.sport,
          league: entry.label,
          time: timeInTimeZone(kickoff, options.timeZone),
          home: ev.home_team,
          away: ev.away_team,
          commenceTime: ev.commence_time
        });
      }
    } catch (error) {
      errors.push({ sport: entry.sport, error: error.message });
    }
  }
  fixtures.sort((a, b) => String(a.commenceTime).localeCompare(String(b.commenceTime)));
  return { fixtures, errors };
}

async function fetchFixtures(options) {
  if (options.fixturesFile) {
    const raw = JSON.parse(fs.readFileSync(options.fixturesFile, 'utf8'));
    return raw.map((f) => ({
      sport: f.sport || 'unknown',
      league: f.league || f.sport || 'Various',
      time: f.time,
      home: f.home,
      away: f.away,
      referee: f.referee || null,
      commenceTime: f.commenceTime
    }));
  }
  if (options.fixturesSource === 'odds') return fetchOddsFixtures(options);
  return fetchEspnFixtures(options);
}

function refereeFactor(refKey, refData, expTotal, options) {
  if (!options.useReferee || !refKey || !refData || !refData.avgTotal || !refData.matches) return 1;
  if (refData.matches < options.refereeMinMatches) return 1;
  const global = refData.globalAvgCards || null;
  if (!global || global <= 0) return 1;
  const raw = refData.avgTotal / global;
  const weight = refData.matches / (refData.matches + 8);
  return clampNumber(1 + (raw - 1) * weight, 0.75, 1.3);
}

function scoreFixture(fixture, profiles, options) {
  return scoreFixtureWithReferees(fixture, profiles, null, options);
}

function scoreFixtureWithReferees(fixture, profiles, referees, options) {
  const home = matchTeam(fixture.home, profiles, options.minMatchScore);
  const away = matchTeam(fixture.away, profiles, options.minMatchScore);
  if (!home || !away || !home.profile || !away.profile) {
    return { fixture, matched: false, home, away };
  }

  const h = home.profile;
  const a = away.profile;
  const hHomeFor = h.homeFor != null ? h.homeFor : h.avgFor;
  const aAwayAgainst = a.awayAgainst != null ? a.awayAgainst : a.avgAgainst;
  const aAwayFor = a.awayFor != null ? a.awayFor : a.avgFor;
  const hHomeAgainst = h.homeAgainst != null ? h.homeAgainst : a.avgAgainst;

  const expHome = (hHomeFor + aAwayAgainst) / 2;
  const expAway = (aAwayFor + hHomeAgainst) / 2;
  let expTotal = expHome + expAway;

  let factor = 1;
  let refData = null;
  if (referees && fixture.referee) {
    const rk = String(fixture.referee).toLowerCase().replace(/\s+/g, ' ');
    refData = referees.get(rk) || null;
    const global = options.globalAvgCards;
    if (refData && global) {
      const temp = { ...refData, globalAvgCards: global };
      factor = refereeFactor(rk, temp, expTotal, options);
      expTotal = expTotal * factor;
    }
  }

  const pOver = clampNumber(poissonOver(CARD_LINE_K, expTotal), 0, 1);

  const overSeasonAvg = ((h.overSeason || 0) + (a.overSeason || 0)) / 2;
  const overSeasonMin = Math.min(h.overSeason || 0, a.overSeason || 0);
  const overLast10Avg = ((h.overLast10 || 0) + (a.overLast10 || 0)) / 2;
  const overLast10Min = Math.min(h.overLast10 || 0, a.overLast10 || 0);

  const score =
    0.32 * pOver +
    0.26 * overSeasonAvg +
    0.18 * overSeasonMin +
    0.14 * overLast10Avg +
    0.10 * overLast10Min;

  const blendedProb = 0.5 * pOver + 0.3 * overSeasonAvg + 0.2 * overLast10Avg;
  const probability = Math.round(clampNumber(blendedProb, 0.35, 0.9) * 100);

  return {
    fixture,
    matched: true,
    home,
    away,
    h,
    a,
    expHome,
    expAway,
    expTotal,
    refereeFactor: factor,
    referee: refData,
    pOver,
    probability,
    overSeasonAvg,
    overSeasonMin,
    overLast10Avg,
    overLast10Min,
    score
  };
}

function toPick(scored, index, targetDate) {
  const f = scored.fixture;
  const seasonAvg = Math.round(scored.overSeasonAvg * 100);
  const insights = [
    `Expected ${scored.expTotal.toFixed(1)} cards`,
    `${scored.h.name}: ${Math.round((scored.h.overSeason || 0) * 100)}% over 4.5 season, ${Math.round((scored.h.overLast10 || 0) * 100)}% last 10`,
    `${scored.a.name}: ${Math.round((scored.a.overSeason || 0) * 100)}% over 4.5 season, ${Math.round((scored.a.overLast10 || 0) * 100)}% last 10`,
    f.league
  ];
  if (scored.referee && scored.referee.matches >= 5) {
    insights.push(`${scored.referee.name}: ${scored.referee.avgTotal.toFixed(1)} cards/match`);
  }

  return {
    id: index,
    match: `${f.home} vs ${f.away}`,
    tip: 'Over 4.5 Cards',
    league: f.league,
    date: targetDate,
    time: f.time || null,
    odds: null,
    probability: scored.probability,
    expectedCards: Number(scored.expTotal.toFixed(1)),
    threshold: String(CARD_LINE),
    over35: {
      season: {
        home: Math.round((scored.h.overSeason || 0) * 100),
        away: Math.round((scored.a.overSeason || 0) * 100)
      },
      last10: {
        home: Math.round((scored.h.overLast10 || 0) * 100),
        away: Math.round((scored.a.overLast10 || 0) * 100)
      }
    },
    referee: scored.referee ? {
      name: scored.referee.name,
      avgCards: scored.referee.avgTotal != null ? Number(scored.referee.avgTotal.toFixed(2)) : null,
      matches: scored.referee.matches
    } : null,
    modelScore: Number(scored.score.toFixed(3)),
    insights,
    description: `Expected ${scored.expTotal.toFixed(1)} cards; ${scored.h.name} and ${scored.a.name} clear 4.5 in ${seasonAvg}% of matches on average.`,
    teamPattern: scored.h.name
  };
}

async function runCardsPipeline(options = {}) {
  const opts = Object.assign({}, DEFAULTS, options);
  if (!opts.apiKey && !opts.fixturesFile) opts.apiKey = process.env.THE_ODDS_API_KEY;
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
    csv: [],
    refereeProfiles: 0,
    globalAvgCards: null
  };

  console.log(`[cards-pipeline] ${opts.targetDate} (season ${opts.season}, tz ${opts.timeZone})`);

  const csvFiles = [];
  for (const code of LEAGUE_CODES) {
    const downloaded = await downloadLeagueCsv(code, opts.season, opts);
    csvFiles.push(downloaded);
    result.csv.push({ code, cached: !!downloaded.cached, stale: !!downloaded.stale, error: downloaded.error || null });
    if (downloaded.error) console.warn(`[cards-pipeline] CSV ${code}: ${downloaded.error}`);
  }
  const built = buildTeamProfiles(csvFiles);
  const profiles = built.profiles;
  if (!profiles.size) throw new Error('No team card profiles could be built from football-data CSVs');
  result.refereeProfiles = built.referees.size;
  result.globalAvgCards = built.globalAvgCards != null ? Number(built.globalAvgCards.toFixed(2)) : null;
  opts.globalAvgCards = built.globalAvgCards;
  console.log(`[cards-pipeline] built profiles for ${profiles.size} teams, ${built.referees.size} referees`);

  const fixtureResult = await fetchFixtures(opts);
  const fixtures = Array.isArray(fixtureResult) ? fixtureResult : fixtureResult.fixtures;
  result.sportErrors = Array.isArray(fixtureResult) ? [] : (fixtureResult.errors || []);
  result.fixturesCount = fixtures.length;
  if (!fixtures.length) {
    throw new Error(`No fixtures found for ${opts.targetDate}${result.sportErrors.length ? ` (${result.sportErrors.length} sport errors)` : ''}`);
  }
  console.log(`[cards-pipeline] ${fixtures.length} fixtures today`);

  const scored = fixtures.map((fixture) => scoreFixtureWithReferees(fixture, profiles, built.referees, opts));
  result.scored = scored.map((s) => ({
    match: `${s.fixture.home} vs ${s.fixture.away}`,
    league: s.fixture.league,
    time: s.fixture.time,
    matched: s.matched,
    homeTeam: s.matched ? s.h.name : (s.home ? s.home.key : null),
    awayTeam: s.matched ? s.a.name : (s.away ? s.away.key : null),
    expectedCards: s.matched ? Number(s.expTotal.toFixed(2)) : null,
    modelProb: s.matched ? Math.round(s.pOver * 100) : null,
    over35Season: s.matched ? { home: Math.round((s.h.overSeason || 0) * 100), away: Math.round((s.a.overSeason || 0) * 100) } : null,
    over35Last10: s.matched ? { home: Math.round((s.h.overLast10 || 0) * 100), away: Math.round((s.a.overLast10 || 0) * 100) } : null,
    refereeFactor: s.matched ? Number((s.refereeFactor || 1).toFixed(3)) : null,
    referee: s.referee ? s.referee.name : null,
    score: s.matched ? Number(s.score.toFixed(3)) : null
  }));

  const matched = scored.filter((s) => s.matched);
  result.matchedCount = matched.length;
  result.unmatched = scored.filter((s) => !s.matched).map((s) => `${s.fixture.home} vs ${s.fixture.away}`);

  const qualified = matched
    .filter((s) => s.expTotal >= opts.minExpectedCards && s.pOver >= opts.minModelProb)
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit);

  const picks = qualified.map((s, i) => toPick(s, i, opts.targetDate));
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
      console.log(`[cards-pipeline] wrote ${picks.length} picks to ${path.relative(process.cwd(), opts.outputFile)}`);
    } else {
      console.warn(`[cards-pipeline] only ${picks.length} picks qualified (min ${opts.minPicksToWrite}); keeping existing cache`);
      if (existing) console.warn(`[cards-pipeline] existing cache kept for ${existing.date}`);
      result.skippedWrite = true;
    }

    writeJsonAtomic(opts.diagnosticsFile, result);
    console.log(`[cards-pipeline] diagnostics -> ${path.relative(process.cwd(), opts.diagnosticsFile)}`);
  }

  return { cache, diagnostics: result };
}

module.exports = {
  runCardsPipeline,
  normalizeTeam,
  seasonCode,
  dateInTimeZone,
  poissonOver,
  parseFootballDataDate,
  buildTeamProfiles,
  scoreFixture,
  scoreFixtureWithReferees,
  fetchFixtures,
  fetchOddsFixtures,
  LEAGUE_CODES,
  SPORTS,
  DEFAULTS
};
