'use strict';

// Daily "Over 8.5 Corners" pipeline.
//
// Builds a shortlist of matches whose two teams have *consistently* produced
// over 8.5 total corners, using:
//   - ESPN's public soccer scoreboard API  (today's fixtures, keyless, covers
//     domestic leagues and UEFA cups; no API key or credits required)
//   - football-data.co.uk  (actual per-match corner counts, columns HC/AC, for
//     the current domestic season)
//
// The Odds API /events remains available as an optional fixtures source
// (fixturesSource: 'odds') but is no longer required.
//
// Output is written in the same shape as the existing corners-cache.json so the
// running site (src/services/scraper.js -> loadCornersCache, /api/corners,
// best-picks) can serve it without any other changes.

const fs = require('fs');
const path = require('path');

const FD_BASE = 'https://www.football-data.co.uk/mmz4281';
const ODDS_BASE = 'https://api.the-odds-api.com/v4';
const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Domestic leagues whose per-match corner counts (HC/AC) football-data ships.
// These are the only files we download.
const LEAGUE_CODES = ['E0', 'E1', 'E2', 'E3', 'D1', 'D2', 'I1', 'I2', 'SP1', 'SP2', 'F1', 'F2', 'N1', 'B1', 'P1', 'T1', 'G1', 'SC0'];

const CODE_LABELS = {
  E0: 'Premier League', E1: 'Championship', E2: 'League One', E3: 'League Two',
  D1: 'Bundesliga', D2: '2. Bundesliga', I1: 'Serie A', I2: 'Serie B',
  SP1: 'La Liga', SP2: 'La Liga 2', F1: 'Ligue 1', F2: 'Ligue 2',
  N1: 'Eredivisie', B1: 'Belgian Pro League', P1: 'Primeira Liga',
  T1: 'Super Lig', G1: 'Super League Greece', SC0: 'Scottish Premiership'
};

// The Odds API sport keys we pull fixtures from. European cups are included
// even though they are not in football-data: their clubs are matched to their
// domestic-league corner profile.
const SPORTS = [
  { sport: 'soccer_uefa_champs_league', label: 'UEFA Champions League' },
  { sport: 'soccer_uefa_europa_league', label: 'UEFA Europa League' },
  { sport: 'soccer_uefa_europa_conference_league', label: 'UEFA Conference League' },
  { sport: 'soccer_epl', label: 'Premier League' },
  { sport: 'soccer_efl_champ', label: 'Championship' },
  { sport: 'soccer_england_league1', label: 'League One' },
  { sport: 'soccer_england_league2', label: 'League Two' },
  { sport: 'soccer_england_efl_cup', label: 'EFL Cup' },
  { sport: 'soccer_england_efl_trophy', label: 'EFL Trophy' },
  { sport: 'soccer_germany_bundesliga', label: 'Bundesliga' },
  { sport: 'soccer_germany_bundesliga2', label: '2. Bundesliga' },
  { sport: 'soccer_germany_liga3', label: '3. Liga' },
  { sport: 'soccer_italy_serie_a', label: 'Serie A' },
  { sport: 'soccer_italy_serie_b', label: 'Serie B' },
  { sport: 'soccer_italy_coppa_italia', label: 'Coppa Italia' },
  { sport: 'soccer_spain_la_liga', label: 'La Liga' },
  { sport: 'soccer_spain_segunda_division', label: 'La Liga 2' },
  { sport: 'soccer_france_ligue_one', label: 'Ligue 1' },
  { sport: 'soccer_france_ligue_two', label: 'Ligue 2' },
  { sport: 'soccer_france_coupe_de_france', label: 'Coupe de France' },
  { sport: 'soccer_netherlands_eredivisie', label: 'Eredivisie' },
  { sport: 'soccer_belgium_first_div', label: 'Belgian Pro League' },
  { sport: 'soccer_portugal_primeira_liga', label: 'Primeira Liga' },
  { sport: 'soccer_turkey_super_league', label: 'Super Lig' },
  { sport: 'soccer_greece_super_league', label: 'Super League Greece' },
  { sport: 'soccer_spl', label: 'Scottish Premiership' },
  { sport: 'soccer_austria_bundesliga', label: 'Austrian Bundesliga' },
  { sport: 'soccer_switzerland_superleague', label: 'Swiss Super League' },
  { sport: 'soccer_poland_ekstraklasa', label: 'Ekstraklasa' },
  { sport: 'soccer_norway_eliteserien', label: 'Eliteserien' }
];

// ESPN soccer league slugs for the public scoreboard endpoint. Keyless and
// covers the domestic leagues football-data ships plus the UEFA cups, so cup
// ties involving those clubs can still be matched to their domestic profiles.
const ESPN_LEAGUES = [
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
  { slug: 'uefa.champions', label: 'UEFA Champions League' },
  { slug: 'uefa.europa', label: 'UEFA Europa League' },
  { slug: 'uefa.europa.conf', label: 'UEFA Conference League' }
];

const DEFAULTS = {
  timeZone: 'Africa/Lagos',
  fixturesSource: 'espn',
  limit: 10,
  minExpectedCorners: 8.5,
  minModelProb: 0.5,
  minMatchScore: 0.55,
  minPicksToWrite: 3,
  fdMaxAgeMs: 12 * 60 * 60 * 1000,
  requestTimeoutMs: 30000,
  cacheDir: path.join(process.cwd(), 'data', 'football-data'),
  outputFile: path.join(process.cwd(), 'corners-cache.json'),
  diagnosticsFile: path.join(process.cwd(), 'data', 'corners-pipeline.json')
};

// Common club-name suffixes that must not create false fuzzy matches.
const STOP = new Set(['united', 'city', 'town', 'county', 'rovers', 'wanderers', 'albion', 'ath', 'north', 'south', 'east', 'west', 'and', 'de', 'the']);

// Explicit fixes for names whose normalised form differs from football-data.
const NAME_FIX = {
  'real betis': 'betis',
  'peterborough united': 'peterboro',
  'peterborough': 'peterboro'
};

function normalizeTeam(name) {
  let x = String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(fc|cf|sc|ac|as|ss|us|club|calcio|futbol|football|1929|balompie|ud|sd|rc|cd|ca|fk|bk|if|aif)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
  x = x.replace(/\batletico\b/g, 'ath').replace(/\bathletic\b/g, 'ath');
  return x;
}

function parseFootballDataDate(value) {
  const m = String(value || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return new Date(0);
  let year = parseInt(m[3], 10);
  if (year < 100) year += 2000;
  return new Date(year, parseInt(m[2], 10) - 1, parseInt(m[1], 10));
}

// "YYYY-MM-DD" for a Date in a target IANA timezone.
function dateInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function timeInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('hour')}:${get('minute')}`;
}

// football-data season folder, e.g. Aug 2026 -> '2627', Mar 2027 -> '2627'.
function seasonCode(date) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const start = month >= 7 ? year : year - 1;
  return `${String(start).slice(-2)}${String(start + 1).slice(-2)}`;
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

function poissonOver(k, lambda) {
  // P(X > k) for X ~ Poisson(lambda)
  let cdf = 0;
  let term = Math.exp(-lambda);
  for (let i = 0; i <= k; i++) {
    cdf += term;
    term = term * lambda / (i + 1);
  }
  return 1 - cdf;
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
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
    // Fall back to a stale cache if the network fails.
    if (fs.existsSync(file)) {
      return { code, text: fs.readFileSync(file, 'utf8'), cached: true, stale: true, error: error.message };
    }
    return { code, text: null, error: error.message };
  }
}

function buildTeamProfiles(csvFiles) {
  const teams = new Map();
  for (const { code, text } of csvFiles) {
    if (!text) continue;
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 2);
    if (!lines.length) continue;
    const header = splitCsvLine(lines[0]).map((h) => h.replace(/^\uFEFF/, '').trim());
    const idx = (name) => header.indexOf(name);
    const iHome = idx('HomeTeam');
    const iAway = idx('AwayTeam');
    const iHc = idx('HC');
    const iAc = idx('AC');
    const iDate = idx('Date');
    if (iHome < 0 || iAway < 0 || iHc < 0 || iAc < 0) continue;

    for (let i = 1; i < lines.length; i++) {
      const c = splitCsvLine(lines[i]);
      const home = (c[iHome] || '').trim();
      const away = (c[iAway] || '').trim();
      const hc = parseFloat(c[iHc]);
      const ac = parseFloat(c[iAc]);
      if (!home || !away || !Number.isFinite(hc) || !Number.isFinite(ac)) continue;
      const date = parseFootballDataDate(c[iDate]);
      const total = hc + ac;

      const hk = normalizeTeam(home);
      const ak = normalizeTeam(away);
      if (!teams.has(hk)) teams.set(hk, { name: home, league: code, matches: [] });
      if (!teams.has(ak)) teams.set(ak, { name: away, league: code, matches: [] });
      teams.get(hk).matches.push({ date, venue: 'H', for: hc, against: ac, total });
      teams.get(ak).matches.push({ date, venue: 'A', for: ac, against: hc, total });
    }
  }

  const profiles = new Map();
  for (const [key, team] of teams) {
    profiles.set(key, aggregateTeam(team));
  }
  return profiles;
}

function average(values) {
  if (!values.length) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function overRate(matches) {
  if (!matches.length) return null;
  return matches.filter((m) => m.total > 8.5).length / matches.length;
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
    overSeason: overRate(matches),
    overLast10: overRate(last10),
    last10Totals: last10.map((m) => m.total)
  };
}

function matchTeam(rawName, profiles, minScore) {
  let key = normalizeTeam(rawName);
  if (NAME_FIX[key]) key = NAME_FIX[key];
  if (profiles.has(key)) return { key, profile: profiles.get(key), score: 1 };

  const rawTokens = key.split(' ').filter(Boolean);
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

async function fetchFixtures(options) {
  if (options.fixturesFile) {
    const raw = JSON.parse(fs.readFileSync(options.fixturesFile, 'utf8'));
    return raw.map((f) => ({
      sport: f.sport || 'unknown',
      league: f.league || f.sport || 'Various',
      time: f.time,
      home: f.home,
      away: f.away
    }));
  }

  if (options.fixturesSource === 'odds') return fetchOddsFixtures(options);
  return fetchEspnFixtures(options);
}

// Keyless fixtures from ESPN's public scoreboard. One request per league slug;
// events are filtered to the target day on the Lagos clock so late kick-offs
// land on the correct site date.
async function fetchEspnFixtures(options) {
  const targetDate = options.targetDate;
  const compact = String(targetDate).replace(/-/g, '');
  const fixtures = [];
  const errors = [];
  const seen = new Set();

  await Promise.all(ESPN_LEAGUES.map(async (entry) => {
    try {
      const url = `${ESPN_BASE}/${entry.slug}/scoreboard?dates=${compact}`;
      const data = await fetchJson(url, options.requestTimeoutMs);
      const events = Array.isArray(data && data.events) ? data.events : [];
      for (const ev of events) {
        const comp = (ev.competitions && ev.competitions[0]) || {};
        const competitors = comp.competitors || [];
        const home = competitors.find((c) => c.homeAway === 'home');
        const away = competitors.find((c) => c.homeAway === 'away');
        if (!home || !away || !home.team || !away.team) continue;
        const status = comp.status || ev.status || {};
        if (status.type && status.type.completed) continue;
        const iso = ev.date || comp.date;
        if (!iso) continue;
        const kickoff = new Date(iso);
        if (isNaN(kickoff.getTime())) continue;
        if (dateInTimeZone(kickoff, options.timeZone) !== targetDate) continue;
        const key = `${home.team.displayName}|${away.team.displayName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        fixtures.push({
          sport: `soccer_${entry.slug}`,
          league: entry.label,
          time: timeInTimeZone(kickoff, options.timeZone),
          home: home.team.displayName,
          away: away.team.displayName,
          commenceTime: kickoff.toISOString()
        });
      }
    } catch (error) {
      errors.push({ sport: `soccer_${entry.slug}`, error: error.message });
    }
  }));

  fixtures.sort((a, b) => String(a.commenceTime).localeCompare(String(b.commenceTime)));
  return { fixtures, errors };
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

function scoreFixture(fixture, profiles, options) {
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
  const hHomeAgainst = h.homeAgainst != null ? h.homeAgainst : h.avgAgainst;

  const expHome = (hHomeFor + aAwayAgainst) / 2;
  const expAway = (aAwayFor + hHomeAgainst) / 2;
  const expTotal = expHome + expAway;
  const pOver = clampNumber(poissonOver(8, expTotal), 0, 1);

  const overSeasonAvg = ((h.overSeason || 0) + (a.overSeason || 0)) / 2;
  const overSeasonMin = Math.min(h.overSeason || 0, a.overSeason || 0);
  const overLast10Avg = ((h.overLast10 || 0) + (a.overLast10 || 0)) / 2;
  const overLast10Min = Math.min(h.overLast10 || 0, a.overLast10 || 0);

  // Composite: model probability + how consistently both teams clear 8.5.
  const score =
    0.32 * pOver +
    0.26 * overSeasonAvg +
    0.18 * overSeasonMin +
    0.14 * overLast10Avg +
    0.10 * overLast10Min;

  // Reported probability blends the model with observed over-8.5 frequency, to
  // avoid quoting a raw Poisson figure that ignores real match variance.
  const blendedProb = 0.5 * pOver + 0.3 * overSeasonAvg + 0.2 * overLast10Avg;
  const probability = Math.round(clampNumber(blendedProb, 0.4, 0.92) * 100);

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
  const insights = [
    `Expected ${scored.expTotal.toFixed(1)} corners`,
    `${scored.h.name}: ${Math.round((scored.h.overSeason || 0) * 100)}% over 8.5 season, ${Math.round((scored.h.overLast10 || 0) * 100)}% last 10`,
    `${scored.a.name}: ${Math.round((scored.a.overSeason || 0) * 100)}% over 8.5 season, ${Math.round((scored.a.overLast10 || 0) * 100)}% last 10`,
    f.league
  ];
  return {
    id: index,
    match: `${f.home} vs ${f.away}`,
    tip: 'Over 8.5 Corners',
    league: f.league,
    date: targetDate,
    time: f.time || null,
    odds: null,
    probability: scored.probability,
    expectedCorners: Number(scored.expTotal.toFixed(1)),
    over85: {
      season: {
        home: Math.round((scored.h.overSeason || 0) * 100),
        away: Math.round((scored.a.overSeason || 0) * 100)
      },
      last10: {
        home: Math.round((scored.h.overLast10 || 0) * 100),
        away: Math.round((scored.a.overLast10 || 0) * 100)
      }
    },
    modelScore: Number(scored.score.toFixed(3)),
    insights
  };
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function shouldPreserveExistingCornersCache(existing, targetDate) {
  if (!existing || existing.date !== targetDate || !Array.isArray(existing.matches)) return false;
  if (existing.matches.length < 3) return false;
  const source = String(existing.source || '');
  const hasSourceSignal = /tips44|corneredge|verified/i.test(source);
  const hasInsightSignal = existing.matches.some((match) =>
    Array.isArray(match.insights) && match.insights.some((insight) => /tips44|corneredge|verified/i.test(String(insight)))
  );
  return hasSourceSignal || hasInsightSignal;
}

async function runCornersPipeline(options = {}) {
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
    csv: []
  };

  console.log(`[corners-pipeline] ${opts.targetDate} (season ${opts.season}, tz ${opts.timeZone})`);

  const csvFiles = [];
  for (const code of LEAGUE_CODES) {
    const downloaded = await downloadLeagueCsv(code, opts.season, opts);
    csvFiles.push(downloaded);
    result.csv.push({ code, cached: !!downloaded.cached, stale: !!downloaded.stale, error: downloaded.error || null });
    if (downloaded.error) console.warn(`[corners-pipeline] CSV ${code}: ${downloaded.error}`);
  }
  const profiles = buildTeamProfiles(csvFiles);
  if (!profiles.size) throw new Error('No team corner profiles could be built from football-data CSVs');
  console.log(`[corners-pipeline] built profiles for ${profiles.size} teams`);

  const fixtureResult = await fetchFixtures(opts);
  const fixtures = Array.isArray(fixtureResult) ? fixtureResult : fixtureResult.fixtures;
  result.sportErrors = Array.isArray(fixtureResult) ? [] : (fixtureResult.errors || []);
  result.fixturesCount = fixtures.length;
  if (!fixtures.length) {
    throw new Error(`No fixtures found for ${opts.targetDate}${result.sportErrors.length ? ` (${result.sportErrors.length} sport errors)` : ''}`);
  }
  console.log(`[corners-pipeline] ${fixtures.length} fixtures today`);

  const scored = fixtures.map((fixture) => scoreFixture(fixture, profiles, opts));
  result.scored = scored.map((s) => ({
    match: `${s.fixture.home} vs ${s.fixture.away}`,
    league: s.fixture.league,
    time: s.fixture.time,
    matched: s.matched,
    homeTeam: s.matched ? s.h.name : (s.home ? s.home.key : null),
    awayTeam: s.matched ? s.a.name : (s.away ? s.away.key : null),
    expectedCorners: s.matched ? Number(s.expTotal.toFixed(2)) : null,
    modelProb: s.matched ? Math.round(s.pOver * 100) : null,
    over85Season: s.matched ? { home: Math.round((s.h.overSeason || 0) * 100), away: Math.round((s.a.overSeason || 0) * 100) } : null,
    over85Last10: s.matched ? { home: Math.round((s.h.overLast10 || 0) * 100), away: Math.round((s.a.overLast10 || 0) * 100) } : null,
    score: s.matched ? Number(s.score.toFixed(3)) : null
  }));

  const matched = scored.filter((s) => s.matched);
  result.matchedCount = matched.length;
  result.unmatched = scored.filter((s) => !s.matched).map((s) => `${s.fixture.home} vs ${s.fixture.away}`);

  const qualified = matched
    .filter((s) => s.expTotal >= opts.minExpectedCorners && s.pOver >= opts.minModelProb)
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

    const preserveExisting = shouldPreserveExistingCornersCache(existing, opts.targetDate);
    if (preserveExisting) {
      console.warn(`[corners-pipeline] preserving ${existing.matches.length} verified picks already cached for ${opts.targetDate}`);
      result.skippedWrite = true;
      result.skipReason = 'preserved-richer-verified-cache';
    } else if (picks.length >= opts.minPicksToWrite) {
      writeJsonAtomic(opts.outputFile, cache);
      console.log(`[corners-pipeline] wrote ${picks.length} picks to ${path.relative(process.cwd(), opts.outputFile)}`);
    } else {
      console.warn(`[corners-pipeline] only ${picks.length} picks qualified (min ${opts.minPicksToWrite}); keeping existing cache`);
      if (existing) console.warn(`[corners-pipeline] existing cache kept for ${existing.date}`);
      result.skippedWrite = true;
      result.skipReason = 'fewer-picks-than-minimum';
    }

    writeJsonAtomic(opts.diagnosticsFile, result);
    console.log(`[corners-pipeline] diagnostics -> ${path.relative(process.cwd(), opts.diagnosticsFile)}`);
  }

  const finalCache = result.skipReason === 'preserved-richer-verified-cache' && existing ? existing : cache;
  return { cache: finalCache, diagnostics: result };
}

module.exports = {
  runCornersPipeline,
  shouldPreserveExistingCornersCache,
  // exported for tests / reuse
  normalizeTeam,
  seasonCode,
  dateInTimeZone,
  poissonOver,
  parseFootballDataDate,
  buildTeamProfiles,
  scoreFixture,
  fetchEspnFixtures,
  LEAGUE_CODES,
  CODE_LABELS,
  ESPN_LEAGUES,
  SPORTS,
  DEFAULTS
};
