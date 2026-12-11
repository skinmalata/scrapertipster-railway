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
  CODE_LABELS
} = require('./cornersPipeline');

const FD_BASE = 'https://www.football-data.co.uk/mmz4281';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const STOP = new Set(['united', 'city', 'town', 'county', 'rovers', 'wanderers', 'albion', 'ath', 'north', 'south', 'east', 'west', 'and', 'de', 'the']);
const NAME_FIX = {
  'real betis': 'betis',
  'peterborough united': 'peterboro',
  'peterborough': 'peterboro'
};

const DEFAULTS = {
  timeZone: 'Africa/Lagos',
  fixturesSource: 'espn',
  hshLimit: 10,
  htftLimit: 20,
  gg2Limit: 20,
  minHshProb: 0.55,
  minHshMargin: 0.05,
  minHshGoals: 2.2,
  minHtftProb: 0.33,
  minGg2Prob: 0.15,
  minMatchScore: 0.55,
  sharePrior: 0.44,
  shareWeight: 8,
  fdMaxAgeMs: 12 * 60 * 60 * 1000,
  requestTimeoutMs: 30000,
  cacheDir: path.join(process.cwd(), 'data', 'football-data'),
  hshOutputFile: path.join(process.cwd(), 'highest-scoring-half-cache.json'),
  diagnosticsFile: path.join(process.cwd(), 'data', 'half-markets-pipeline.json')
};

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

function aggregateTeam(team) {
  const matches = [...team.matches].sort((a, b) => a.date - b.date);
  if (!matches.length) return null;
  const homeMatches = matches.filter((m) => m.venue === 'H');
  const awayMatches = matches.filter((m) => m.venue === 'A');
  const last10 = matches.slice(-10);
  const totalFor = matches.reduce((sum, m) => sum + m.ftFor, 0);
  const totalAgainst = matches.reduce((sum, m) => sum + m.ftAgainst, 0);
  const htFor = matches.reduce((sum, m) => sum + m.htFor, 0);
  const htAgainst = matches.reduce((sum, m) => sum + m.htAgainst, 0);

  return {
    name: team.name,
    league: team.league,
    played: matches.length,
    homeFor: average(homeMatches.map((m) => m.ftFor)),
    homeAgainst: average(homeMatches.map((m) => m.ftAgainst)),
    awayFor: average(awayMatches.map((m) => m.ftFor)),
    awayAgainst: average(awayMatches.map((m) => m.ftAgainst)),
    avgFor: average(matches.map((m) => m.ftFor)),
    avgAgainst: average(matches.map((m) => m.ftAgainst)),
    avgTotal: average(matches.map((m) => m.ftTotal)),
    firstHalfShareFor: totalFor > 0 ? htFor / totalFor : null,
    firstHalfShareAgainst: totalAgainst > 0 ? htAgainst / totalAgainst : null,
    last10Totals: last10.map((m) => m.ftTotal)
  };
}

function buildGoalProfiles(csvFiles, beforeDate) {
  const teams = new Map();
  let leagueMatches = 0;
  let leagueGoals = 0;
  let leagueFirstHalfGoals = 0;
  const before = beforeDate ? new Date(`${beforeDate}T00:00:00`).getTime() : null;

  for (const { code, text } of csvFiles) {
    if (!text) continue;
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 2);
    if (!lines.length) continue;
    const header = splitCsvLine(lines[0]).map((h) => h.replace(/^\uFEFF/, '').trim());
    const idx = (name) => header.indexOf(name);
    const iHome = idx('HomeTeam');
    const iAway = idx('AwayTeam');
    const iDate = idx('Date');
    const iFthg = idx('FTHG');
    const iFtag = idx('FTAG');
    const iHthg = idx('HTHG');
    const iHtag = idx('HTAG');
    if (iHome < 0 || iAway < 0 || iDate < 0 || iFthg < 0 || iFtag < 0 || iHthg < 0 || iHtag < 0) continue;

    for (let i = 1; i < lines.length; i++) {
      const c = splitCsvLine(lines[i]);
      const home = (c[iHome] || '').trim();
      const away = (c[iAway] || '').trim();
      const fthg = parseFloat(c[iFthg]);
      const ftag = parseFloat(c[iFtag]);
      const hthg = parseFloat(c[iHthg]);
      const htag = parseFloat(c[iHtag]);
      if (!home || !away) continue;
      if (![fthg, ftag, hthg, htag].every(Number.isFinite)) continue;
      const date = parseFootballDataDate(c[iDate]);
      if (before != null && date.getTime() >= before) continue;

      const ftTotal = fthg + ftag;
      const htTotal = hthg + htag;
      if (ftTotal < 0 || htTotal < 0 || htTotal > ftTotal + 0.01) continue;
      const shForHome = fthg - hthg;
      const shForAway = ftag - htag;
      if (shForHome < -0.01 || shForAway < -0.01) continue;

      const hk = normalizeTeam(home);
      const ak = normalizeTeam(away);
      if (!teams.has(hk)) teams.set(hk, { name: home, league: code, matches: [] });
      if (!teams.has(ak)) teams.set(ak, { name: away, league: code, matches: [] });

      teams.get(hk).matches.push({
        date, venue: 'H', ftFor: fthg, ftAgainst: ftag,
        htFor: hthg, htAgainst: htag,
        ftTotal, htTotal, shFor: shForHome, shAgainst: shForAway
      });
      teams.get(ak).matches.push({
        date, venue: 'A', ftFor: ftag, ftAgainst: fthg,
        htFor: htag, htAgainst: hthg,
        ftTotal, htTotal, shFor: shForAway, shAgainst: shForHome
      });

      leagueMatches++;
      leagueGoals += ftTotal;
      leagueFirstHalfGoals += htTotal;
    }
  }

  const profiles = new Map();
  for (const [key, team] of teams) {
    const profile = aggregateTeam(team);
    if (profile) profiles.set(key, profile);
  }

  return {
    profiles,
    leagueMatches,
    leagueShare: leagueGoals > 0 ? leagueFirstHalfGoals / leagueGoals : 0.44
  };
}

function poissonPmf(k, lambda) {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let term = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) term = term * lambda / i;
  return term;
}

function poissonPmfArray(lambda, max) {
  const out = [];
  for (let i = 0; i <= max; i++) out.push(poissonPmf(i, lambda));
  return out;
}

function resultCode(home, away) {
  if (home > away) return '1';
  if (home < away) return '2';
  return 'X';
}

function halfRaceProbs(lambda1, lambda2, max) {
  const pmf1 = poissonPmfArray(lambda1, max);
  const pmf2 = poissonPmfArray(lambda2, max);
  let p1 = 0;
  let p2 = 0;
  let tie = 0;
  for (let i = 0; i <= max; i++) {
    for (let j = 0; j <= max; j++) {
      const p = pmf1[i] * pmf2[j];
      if (i > j) p1 += p;
      else if (i < j) p2 += p;
      else tie += p;
    }
  }
  return { p1, p2, tie };
}

function buildHtftMatrix(lambdaHome1, lambdaAway1, lambdaHome2, lambdaAway2, max) {
  const pmfH1 = poissonPmfArray(lambdaHome1, max);
  const pmfA1 = poissonPmfArray(lambdaAway1, max);
  const pmfH2 = poissonPmfArray(lambdaHome2, max);
  const pmfA2 = poissonPmfArray(lambdaAway2, max);
  const ht = { '1': 0, X: 0, '2': 0 };
  const ft = { '1': 0, X: 0, '2': 0 };
  const combos = {};
  const pairs = ['1/1', '1/X', '1/2', 'X/1', 'X/X', 'X/2', '2/1', '2/X', '2/2'];
  pairs.forEach((key) => { combos[key] = 0; });

  for (let h1 = 0; h1 <= max; h1++) {
    for (let a1 = 0; a1 <= max; a1++) {
      const p1 = pmfH1[h1] * pmfA1[a1];
      const htResult = resultCode(h1, a1);
      ht[htResult] += p1;
      for (let h2 = 0; h2 <= max; h2++) {
        for (let a2 = 0; a2 <= max; a2++) {
          const p = p1 * pmfH2[h2] * pmfA2[a2];
          const ftResult = resultCode(h1 + h2, a1 + a2);
          ft[ftResult] += p;
          combos[`${htResult}/${ftResult}`] += p;
        }
      }
    }
  }

  return { ht, ft, combos };
}

function blendShare(teamShare, leagueShare, played, options) {
  const prior = Number.isFinite(leagueShare) ? leagueShare : options.sharePrior;
  const weight = played / (played + options.shareWeight);
  const base = teamShare == null ? prior : teamShare;
  return clampNumber(base * weight + prior * (1 - weight), 0.2, 0.8);
}

function scoreFixture(fixture, profiles, leagueShare, options) {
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

  const expHomeFT = Math.max(0.05, (hHomeFor + aAwayAgainst) / 2);
  const expAwayFT = Math.max(0.05, (aAwayFor + hHomeAgainst) / 2);
  const homeShare = blendShare(h.firstHalfShareFor, leagueShare, h.played, options);
  const awayShare = blendShare(a.firstHalfShareFor, leagueShare, a.played, options);

  const expHome1H = expHomeFT * homeShare;
  const expAway1H = expAwayFT * awayShare;
  const expHome2H = expHomeFT - expHome1H;
  const expAway2H = expAwayFT - expAway1H;
  const exp1H = expHome1H + expAway1H;
  const exp2H = expHome2H + expAway2H;
  const expTotalFT = expHomeFT + expAwayFT;

  const max = 10;
  const htft = buildHtftMatrix(expHome1H, expAway1H, expHome2H, expAway2H, max);
  const half = halfRaceProbs(exp1H, exp2H, max);
  const topCombo = Object.entries(htft.combos).sort((x, y) => y[1] - x[1])[0] || ['1/1', 0];
  const hshMargin = half.p2 - Math.max(half.p1, half.tie);
  const hshQualified = half.p2 >= options.minHshProb && hshMargin >= options.minHshMargin && expTotalFT >= options.minHshGoals;
  const bttsYes = (1 - Math.exp(-expHomeFT)) * (1 - Math.exp(-expAwayFT));
  const gg2Prob = poissonOver(1, expHomeFT) * poissonOver(1, expAwayFT);

  return {
    fixture,
    matched: true,
    home,
    away,
    h,
    a,
    expHomeFT,
    expAwayFT,
    expHome1H,
    expAway1H,
    expHome2H,
    expAway2H,
    exp1H,
    exp2H,
    expTotalFT,
    firstHalfShare: expTotalFT > 0 ? exp1H / expTotalFT : leagueShare,
    htft,
    topCombo: { tip: topCombo[0], probability: topCombo[1] },
    hsh: {
      p1: half.p1,
      p2: half.p2,
      tie: half.tie,
      margin: hshMargin,
      qualified: hshQualified
    },
    gg2: {
      probability: gg2Prob,
      over15: poissonOver(1, expTotalFT),
      over25: poissonOver(2, expTotalFT),
      over35: poissonOver(3, expTotalFT),
      bttsYes,
      bttsNo: 1 - bttsYes
    }
  };
}

function hashString(value) {
  let hash = 0;
  const str = String(value || '');
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function toHshPick(scored, targetDate, options) {
  const f = scored.fixture;
  const pct = (v) => Math.round(clampNumber(v, 0, 1) * 100);
  const hsh = scored.hsh;
  return {
    matchId: hashString(`${targetDate}|${f.home}|${f.away}`),
    home: f.home,
    away: f.away,
    league: f.league,
    leagueName: f.league,
    country: f.country || '',
    time: f.time || '',
    probs: {
      home: pct(scored.htft.ft['1']),
      draw: pct(scored.htft.ft.X),
      away: pct(scored.htft.ft['2'])
    },
    avgGoals: Number(scored.expTotalFT.toFixed(2)),
    hsh: {
      pick: '2H',
      label: '2nd Half',
      prob: Number(hsh.p2.toFixed(4)),
      margin: Number(hsh.margin.toFixed(4)),
      firstHalfShare: Number(scored.firstHalfShare.toFixed(4)),
      firstHalfExp: Number(scored.exp1H.toFixed(2)),
      secondHalfExp: Number(scored.exp2H.toFixed(2)),
      p1: Number(hsh.p1.toFixed(4)),
      p2: Number(hsh.p2.toFixed(4)),
      tie: Number(hsh.tie.toFixed(4)),
      fitErr: 0,
      totalExp: Number(scored.expTotalFT.toFixed(2)),
      referenceFirstHalfProb: Number(hsh.p1.toFixed(3)),
      referenceDrawProb: Number(hsh.tie.toFixed(3)),
      referenceSecondHalfProb: Number(hsh.p2.toFixed(3)),
      reason: `Expected ${scored.expTotalFT.toFixed(1)} goals, split ${scored.exp1H.toFixed(1)} in the 1st half vs ${scored.exp2H.toFixed(1)} in the 2nd. The 2nd half wins the half race ${Math.round(hsh.p2 * 100)}% of the time, ${Math.round(hsh.margin * 100)}% clear of the other half.`
    },
    modelScore: Number((hsh.p2).toFixed(4)),
    source: 'football-data.co.uk',
    meta: { minProb: options.minHshProb, maxPicks: options.hshLimit, marginMin: options.minHshMargin, minGoals: options.minHshGoals }
  };
}

function toHtftPick(scored, id, targetDate) {
  const f = scored.fixture;
  const pct = (v) => Math.round(clampNumber(v, 0, 1) * 100);
  return {
    id,
    league: f.league,
    country: f.country || '',
    time: f.time || '',
    match: `${f.home} - ${f.away}`,
    probabilities: {
      htHome: pct(scored.htft.ht['1']),
      htDraw: pct(scored.htft.ht.X),
      htAway: pct(scored.htft.ht['2']),
      homeWin: pct(scored.htft.ft['1']),
      draw: pct(scored.htft.ft.X),
      awayWin: pct(scored.htft.ft['2']),
      comboProb: pct(scored.topCombo.probability)
    },
    tip: scored.topCombo.tip,
    probability: pct(scored.topCombo.probability),
    date: targetDate,
    score: null,
    source: 'football-data.co.uk'
  };
}

function toGg2Pick(scored, id, targetDate) {
  const f = scored.fixture;
  const pct = (v) => Math.round(clampNumber(v, 0, 1) * 100);
  return {
    id,
    league: f.league,
    country: f.country || '',
    time: f.time || '',
    match: `${f.home} - ${f.away}`,
    probabilities: {
      over15: pct(scored.gg2.over15),
      over25: pct(scored.gg2.over25),
      over35: pct(scored.gg2.over35),
      bttsYes: pct(scored.gg2.bttsYes),
      bttsNo: pct(scored.gg2.bttsNo)
    },
    tip: 'GG2+',
    probability: pct(scored.gg2.probability),
    date: targetDate,
    score: null,
    source: 'football-data.co.uk'
  };
}

async function fetchFixtures(options) {
  if (options.fixturesFile) {
    const raw = JSON.parse(fs.readFileSync(options.fixturesFile, 'utf8'));
    return raw.map((f) => ({
      sport: f.sport || 'unknown',
      league: f.league || f.sport || 'Various',
      country: f.country || '',
      time: f.time || '',
      home: f.home,
      away: f.away,
      commenceTime: f.commenceTime || null
    }));
  }
  const result = await fetchEspnFixtures(options);
  return result.fixtures;
}

function hshFixtureKey(pick) {
  return [normalizeTeam(pick && pick.home), normalizeTeam(pick && pick.away)].join('|');
}

function mergeHshPicks(primary, secondary) {
  const byFixture = new Map();
  for (const pick of [...(Array.isArray(primary) ? primary : []), ...(Array.isArray(secondary) ? secondary : [])]) {
    if (!pick || !pick.home || !pick.away || !pick.hsh || pick.hsh.pick !== '2H') continue;
    const key = hshFixtureKey(pick);
    const current = byFixture.get(key);
    // Keep the more decisive estimate when both models cover the same fixture.
    if (!current || Number(pick.hsh.margin || 0) > Number(current.hsh.margin || 0) ||
      (Number(pick.hsh.margin || 0) === Number(current.hsh.margin || 0) && Number(pick.hsh.prob || 0) > Number(current.hsh.prob || 0))) {
      byFixture.set(key, pick);
    }
  }
  return Array.from(byFixture.values()).sort((a, b) =>
    Number(b.hsh.margin || 0) - Number(a.hsh.margin || 0) || Number(b.hsh.prob || 0) - Number(a.hsh.prob || 0));
}

function mergeHshCache(existing, next, targetDates, keepDays, timeZone, forebetCache) {
  const dates = Object.assign({}, (existing && existing.dates) || {});
  for (const date of targetDates) {
    const footballDataPicks = (next && next.dates && next.dates[date]) || [];
    const forebetPicks = ((forebetCache && forebetCache.dates && forebetCache.dates[date]) || [])
      .filter((pick) => pick && pick.hsh && pick.hsh.pick === '2H')
      .map((pick) => Object.assign({}, pick, { source: 'forebet.com' }));
    dates[date] = mergeHshPicks(footballDataPicks, forebetPicks);
  }
  const cutoff = dateInTimeZone(new Date(Date.now() - Math.max(0, (keepDays || 3) - 1) * 86400000), timeZone || 'Africa/Lagos');
  for (const date of Object.keys(dates)) {
    if (date < cutoff) delete dates[date];
  }
  const merged = Object.assign({}, next, { dates, lastFetch: new Date().toISOString() });
  merged.meta = Object.assign({}, merged.meta, { source: 'football-data.co.uk+forebet.com', sources: ['football-data.co.uk', 'forebet.com'] });
  return merged;
}

async function runHalfMarketsPipeline(options = {}) {
  const opts = Object.assign({}, DEFAULTS, options);
  const targetDates = Array.isArray(opts.targetDates) && opts.targetDates.length
    ? [...opts.targetDates].sort()
    : [dateInTimeZone(new Date(), opts.timeZone)];
  if (!opts.season) opts.season = seasonCode(new Date(`${targetDates[0]}T12:00:00Z`));

  const result = {
    generatedAt: new Date().toISOString(),
    source: 'football-data.co.uk',
    season: opts.season,
    dates: targetDates,
    csv: [],
    fixturesCount: 0,
    matchedCount: 0,
    hshCache: { dates: {}, lastFetch: null, meta: {} },
    htftMatches: [],
    gg2PlusMatches: [],
    scored: [],
    unmatched: []
  };

  const csvFiles = opts.csvFiles || [];
  if (!opts.csvFiles) {
    for (const code of LEAGUE_CODES) {
      const downloaded = await downloadLeagueCsv(code, opts.season, opts);
      csvFiles.push(downloaded);
      result.csv.push({ code, cached: !!downloaded.cached, stale: !!downloaded.stale, error: downloaded.error || null });
      if (downloaded.error) console.warn(`[half-markets] CSV ${code}: ${downloaded.error}`);
    }
  } else {
    result.csv = csvFiles.map((f) => ({ code: f.code, cached: true, stale: false, error: null }));
  }

  const hshDates = {};
  for (const date of targetDates) {
    const built = buildGoalProfiles(csvFiles, date);
    if (!built.profiles.size) throw new Error('No team goal profiles could be built from football-data CSVs');
    const fixtures = await fetchFixtures(Object.assign({}, opts, { targetDate: date }));
    result.fixturesCount += fixtures.length;
    const scored = fixtures.map((fixture) => scoreFixture(fixture, built.profiles, built.leagueShare, opts));
    const matched = scored.filter((s) => s.matched);
    result.matchedCount += matched.length;
    result.unmatched.push(...scored.filter((s) => !s.matched).map((s) => `${date} ${s.fixture.home} vs ${s.fixture.away}`));
    result.scored.push(...scored.map((s) => ({
      date,
      match: `${s.fixture.home} vs ${s.fixture.away}`,
      league: s.fixture.league,
      matched: s.matched,
      expectedGoals: s.matched ? Number(s.expTotalFT.toFixed(2)) : null,
      hsh2H: s.matched ? Number(s.hsh.p2.toFixed(4)) : null,
      hshMargin: s.matched ? Number(s.hsh.margin.toFixed(4)) : null,
      htftTip: s.matched ? s.topCombo.tip : null,
      htftProb: s.matched ? Number(s.topCombo.probability.toFixed(4)) : null,
      gg2Prob: s.matched ? Number(s.gg2.probability.toFixed(4)) : null
    })));

    const hshPicks = matched
      .filter((s) => s.hsh.qualified)
      .sort((a, b) => b.hsh.p2 - a.hsh.p2)
      .slice(0, opts.hshLimit)
      .map((s) => toHshPick(s, date, opts));
    hshDates[date] = hshPicks;

    const htftPicks = matched
      .filter((s) => s.topCombo.probability >= opts.minHtftProb)
      .sort((a, b) => b.topCombo.probability - a.topCombo.probability)
      .slice(0, opts.htftLimit)
      .map((s) => toHtftPick(s, 0, date));
    result.htftMatches.push(...htftPicks);

    const gg2Picks = matched
      .filter((s) => s.gg2.probability >= opts.minGg2Prob)
      .sort((a, b) => b.gg2.probability - a.gg2.probability)
      .slice(0, opts.gg2Limit)
      .map((s) => toGg2Pick(s, 0, date));
    result.gg2PlusMatches.push(...gg2Picks);
  }

  result.htftMatches.forEach((pick, index) => { pick.id = index; });
  result.gg2PlusMatches.forEach((pick, index) => { pick.id = index; });
  result.hshCache = {
    dates: hshDates,
    lastFetch: new Date().toISOString(),
    meta: {
      source: 'football-data.co.uk',
      minProb: opts.minHshProb,
      maxPicks: opts.hshLimit,
      marginMin: opts.minHshMargin,
      minGoals: opts.minHshGoals,
      sharePrior: opts.sharePrior,
      shareReg: 0,
      free: true,
      secondHalfOnly: true
    }
  };

  if (opts.write !== false) {
    writeJsonAtomic(opts.hshOutputFile, result.hshCache);
    writeJsonAtomic(opts.diagnosticsFile, result);
    console.log(`[half-markets] wrote HSH cache (${Object.keys(result.hshCache.dates).length} dates), ${result.htftMatches.length} HT/FT picks, ${result.gg2PlusMatches.length} GG2+ picks`);
  }

  return result;
}

module.exports = {
  runHalfMarketsPipeline,
  buildGoalProfiles,
  scoreFixture,
  halfRaceProbs,
  buildHtftMatrix,
  mergeHshCache,
  mergeHshPicks,
  fetchFixtures,
  normalizeTeam,
  seasonCode,
  dateInTimeZone,
  parseFootballDataDate,
  LEAGUE_CODES,
  CODE_LABELS,
  DEFAULTS
};
