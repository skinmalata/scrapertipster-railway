const scraper = require('../src/services/scraper');
const { scrapeUnbeatenStreaks } = require('./scrape-h2h-unbeaten');
const { scrapeBttsNo } = require('./scrape-btts-no');
const { generateAllPages } = require('./generate-category-pages');
const buildAnalysis = require('./build-analysis');
const corners1x2Pipeline = require('../src/services/corners1x2Pipeline');
const { applyLimits } = require('../src/utils/limits');
const { lagosDate } = require('../src/utils/dates');
const fs = require('fs');
const path = require('path');

function getDateStr(offset) {
  return lagosDate(offset);
}

function normalizeTeam(name) {
  const normalized = name.toLowerCase()
    .replace(/\(w\)/g, '')
    .replace(/\(u23\)/g, '')
    .replace(/\(u21\)/g, '')
    .replace(/\(u20\)/g, '')
    .replace(/\(u19\)/g, '')
    .replace(/\(u17\)/g, '')
    .replace(/\b(u\.?td|united|fc|afc|cf|sc|ac)\b/g, '')
    .replace(/[.'’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const aliases = { 'milton keynes dons': 'mk dons', ucd: 'uc dublin', 'uanl tigres': 'tigres uanl' };
  return aliases[normalized] || normalized;
}

function splitMatch(match) {
  const separator = String(match || '').search(/\s+-\s+|\s+vs\s+/i);
  if (separator < 0) return [];
  const token = String(match).slice(separator).match(/^\s+(?:-|vs)\s+/i);
  if (!token) return [];
  return [String(match).slice(0, separator), String(match).slice(separator + token[0].length)];
}

function formLastFive(value) {
  return String(value || '').replace(/[^WDL]/gi, '').toUpperCase().slice(-5);
}

function formWins(value) {
  return (formLastFive(value).match(/W/g) || []).length;
}

function isPerfectForm(value) {
  return formLastFive(value) === 'WWWWW';
}

function isNearPerfectForm(value) {
  return formWins(value) >= 4;
}

function trailingFormCount(value, letter) {
  const form = String(value || '').replace(/[^WDL]/gi, '').toUpperCase();
  let count = 0;
  for (let i = form.length - 1; i >= 0 && form[i] === letter; i--) count++;
  return count;
}

function perfectRowKey(row) {
  return String((row && row.date) || '') + '|' + String((row && row.match) || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function fixtureKeyFromMatch(match) {
  const parts = splitMatch(match);
  if (parts.length !== 2) return '';
  return normalizeTeam(parts[0]) + '|' + normalizeTeam(parts[1]);
}

function loadCuratedPerfectRows() {
  const curatedFile = path.join(__dirname, 'perfect-record-curated.json');
  if (!fs.existsSync(curatedFile)) return [];

  let curated;
  try {
    curated = JSON.parse(fs.readFileSync(curatedFile, 'utf8'));
  } catch (e) {
    console.warn('[perfect-record] Could not load curated matches:', e.message);
    return [];
  }

  return (curated.matches || []).map(function (entry) {
    const home = String(entry.home || '').trim();
    const away = String(entry.away || '').trim();
    if (!entry.date || !home || !away) return null;

    const declaredTeams = Array.isArray(entry.perfectTeams) && entry.perfectTeams.length
      ? entry.perfectTeams
      : [{ team: entry.perfectTeam, form: entry.form }];
    const perfectTeams = declaredTeams.map(function (declared) {
      const team = String((declared && declared.team) || '').trim();
      const form = formLastFive((declared && declared.form) || entry.form || 'WWWWW');
      const homeMatch = normalizeTeam(home) === normalizeTeam(team);
      const awayMatch = normalizeTeam(away) === normalizeTeam(team);
      if (!team || !isNearPerfectForm(form) || (!homeMatch && !awayMatch)) return null;
      return {
        side: (declared && declared.side) || (homeMatch ? 'home' : 'away'),
        team: team,
        form: form
      };
    }).filter(Boolean);
    if (!perfectTeams.length) return null;

    const best = perfectTeams.slice().sort(function (a, b) { return formWins(b.form) - formWins(a.form); })[0];
    const perfectTeam = best.team;
    const form = best.form;
    const perfectLevel = isPerfectForm(form) ? 'perfect' : 'near';
    const names = perfectTeams.map(function (team) { return team.team; });
    const description = entry.description || perfectTeams.map(function (team) {
      return team.team + (isPerfectForm(team.form)
        ? ' won all 5 of its last 5 matches (' + team.form + ').'
        : ' won 4 of its last 5 matches (' + team.form + ').');
    }).join(' ');

    return {
      id: entry.id || 'perfect-' + String(entry.date + '-' + home + '-' + away).replace(/[^a-z0-9]+/gi, '-').toLowerCase(),
      date: entry.date,
      time: entry.time || '',
      league: entry.league || '',
      country: entry.country || '',
      match: home + ' - ' + away,
      tip: names.join(' & '),
      probability: perfectLevel === 'perfect' ? 100 : 80,
      description: description,
      perfectTeam: perfectTeam,
      perfectForm: form,
      perfectTeams: perfectTeams,
      perfectLevel: perfectLevel,
      sources: entry.sources || [],
      market: 'perfect-record'
    };
  }).filter(Boolean);
}

function vipPerfectRowsForDate(date, picks) {
  const rows = [];
  (picks || []).forEach(function (pick) {
    if (!pick) return;
    const form = pick.form || ((pick.detail && pick.detail.form) || {});
    const home = String(pick.home || '').trim();
    const away = String(pick.away || '').trim();
    const candidates = [
      { side: 'home', team: home, form: form.homeForm || form.home },
      { side: 'away', team: away, form: form.awayForm || form.away }
    ].filter(function (c) { return c.team && isPerfectForm(c.form); });
    if (!candidates.length || !home || !away) return;

    const best = candidates[0];
    const lastFive = formLastFive(best.form);
    rows.push({
      id: 'perfect-' + String(pick.matchId || (date + '|' + home + '|' + away).replace(/[^a-z0-9]+/gi, '-')),
      date: date,
      time: pick.time || '',
      league: pick.leagueName || pick.league || '',
      country: pick.country || '',
      match: home + ' - ' + away,
      tip: 'Perfect Record: ' + best.team,
      probability: 100,
      description: best.team + ' won all 5 of its last 5 matches (' + lastFive + ').',
      perfectTeam: best.team,
      perfectForm: lastFive,
      perfectTeams: candidates.map(function (c) {
        return { side: c.side, team: c.team, form: formLastFive(c.form) };
      }),
      sources: ['Forebet VIP'],
      market: 'perfect-record'
    });
  });
  return rows;
}

function buildPerfectRecordMatches(dataDir) {
  const vipFile = path.join(process.cwd(), 'forebet-vip-cache.json');
  const predFile = path.join(dataDir, 'predictions.json');
  if (!fs.existsSync(predFile)) return 0;

  const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
  const curatedRows = loadCuratedPerfectRows();
  if (!curatedRows.length) {
    console.warn('[perfect-record] Curated source has no valid matches; keeping existing rows');
    return 0;
  }

  const curatedDates = new Set(curatedRows.map(function (row) { return row.date; }));
  // A fixture can only be played once across the date window. If the curated
  // source already pins a fixture to a Lagos date, never re-add it from the VIP
  // cache under another date (Forebet can file a late kickoff under the
  // previous day in its own timezone).
  const curatedFixtureKeys = new Set(curatedRows.map(function (row) { return fixtureKeyFromMatch(row.match); }));
  const rowsByKey = new Map();
  curatedRows.forEach(function (row) {
    rowsByKey.set(perfectRowKey(row), row);
  });

  let vip = null;
  if (fs.existsSync(vipFile)) {
    try {
      vip = JSON.parse(fs.readFileSync(vipFile, 'utf8'));
    } catch (e) {
      console.warn('[perfect-record] Could not load Forebet VIP cache:', e.message);
    }
  }

  [lagosDate(0), lagosDate(1)].forEach(function (date) {
    if (curatedDates.has(date)) return;
    if (vip && vip.perfectDates && Object.prototype.hasOwnProperty.call(vip.perfectDates, date)) {
      vipPerfectRowsForDate(date, vip.perfectDates[date]).forEach(function (row) {
        if (curatedFixtureKeys.has(fixtureKeyFromMatch(row.match))) return;
        rowsByKey.set(perfectRowKey(row), row);
      });
      return;
    }
    (predictions.perfectRecordMatches || []).forEach(function (row) {
      if (!row || row.date !== date) return;
      if (curatedFixtureKeys.has(fixtureKeyFromMatch(row.match))) return;
      rowsByKey.set(perfectRowKey(row), row);
    });
  });

  [lagosDate(0), lagosDate(1)].forEach(function (date) {
    const hasDate = Array.from(rowsByKey.values()).some(function (r) { return r && r.date === date; });
    if (hasDate) return;
    (predictions.winstreakMatches || []).forEach(function (m) {
      if (!m || m.date !== date || Number(m.streak) < 5) return;
      const parts = String(m.match || '').split(' - ');
      const team = parts[m.isHome ? 0 : 1] || m.match || '';
      const row = {
        id: 'perfect-' + String(m.id || (date + '|' + team)).replace(/[^a-z0-9]+/gi, '-').toLowerCase(),
        date: date,
        time: m.time || '',
        league: m.league || '',
        country: m.country || '',
        match: m.match || '',
        tip: 'Perfect Record: ' + team,
        probability: 100,
        description: team + ' has ' + m.streak + ' consecutive wins (last 5+ all wins).',
        perfectTeam: team,
        perfectForm: 'WWWWW',
        perfectTeams: [{ side: m.isHome ? 'home' : 'away', team: team, form: 'WWWWW' }],
        sources: ['Streaks'],
        market: 'perfect-record'
      };
      rowsByKey.set(perfectRowKey(row), row);
    });
  });

  const rows = Array.from(rowsByKey.values());

  rows.sort(function (a, b) {
    const dateCompare = String(a.date).localeCompare(String(b.date));
    return dateCompare || String(a.time).localeCompare(String(b.time));
  });

  predictions.perfectRecordMatches = rows;
  predictions.totalPerfectRecord = rows.length;
  fs.writeFileSync(predFile, JSON.stringify(predictions));

  const cacheFile = path.join(process.cwd(), 'predictions-cache.json');
  if (fs.existsSync(cacheFile)) {
    try {
      const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      cache.perfectRecordMatches = rows;
      cache.totalPerfectRecord = rows.length;
      fs.writeFileSync(cacheFile, JSON.stringify(cache));
    } catch (e) {
      console.warn('[perfect-record] Could not update predictions cache:', e.message);
    }
  }

  return rows.length;
}

function buildStreakMatches(dataDir) {
  const vipFile = path.join(process.cwd(), 'forebet-vip-cache.json');
  const predFile = path.join(dataDir, 'predictions.json');
  const types = [
    { key: 'winstreakMatches', totalKey: 'totalWinstreak', market: 'win-streak', letter: 'W', outcome: 'win', label: 'Back To Back Wins', noun: 'wins', min: 2 },
    { key: 'losestreakMatches', totalKey: 'totalLosestreak', market: 'loss-streak', letter: 'L', outcome: 'loss', label: 'Back To Back Losses', noun: 'losses', min: 2 },
    { key: 'drawstreakMatches', totalKey: 'totalDrawstreak', market: 'draw-streak', letter: 'D', outcome: 'draw', label: 'Back To Back Draws', noun: 'draws', min: 2 }
  ];
  const emptyCounts = function () {
    const counts = {};
    types.forEach(function (type) { counts[type.key] = 0; });
    return counts;
  };
  if (!fs.existsSync(vipFile) || !fs.existsSync(predFile)) return emptyCounts();

  const vip = JSON.parse(fs.readFileSync(vipFile, 'utf8'));
  const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
  const fullFile = path.join(process.cwd(), 'data', 'full-predictions.json');
  let fullSnapshot = null;
  try { fullSnapshot = JSON.parse(fs.readFileSync(fullFile, 'utf8')); } catch (e) {}
  const wantedDates = new Set(predictions.dates || []);
  if (predictions.date) wantedDates.add(predictions.date);
  const inWantedDates = function (m) {
    if (!m) return false;
    return (!m.date && !m.nextMatchDate) || wantedDates.has(m.date) || wantedDates.has(m.nextMatchDate);
  };
  const built = {};
  const seen = new Set();
  types.forEach(function (type) { built[type.key] = []; });

  if (vip.dates && typeof vip.dates === 'object') {
    Object.keys(vip.dates).forEach(function (date) {
      const picks = Array.isArray(vip.dates[date]) ? vip.dates[date] : [];
      picks.forEach(function (pick) {
        if (!pick) return;
        const home = String(pick.home || '').trim();
        const away = String(pick.away || '').trim();
        if (!home || !away) return;
        const form = (pick.detail && pick.detail.form) || pick.form || {};
        const probs = pick.probs || {};
        const candidates = [
          { side: 'home', team: home, form: form.homeForm || form.home },
          { side: 'away', team: away, form: form.awayForm || form.away }
        ];

        types.forEach(function (type) {
          candidates.forEach(function (candidate) {
            const streak = trailingFormCount(candidate.form, type.letter);
            if (streak < type.min) return;
            const seenKey = type.key + '|' + date + '|' + home + '|' + away + '|' + candidate.side;
            if (seen.has(seenKey)) return;
            seen.add(seenKey);

            let probability = 0;
            if (type.outcome === 'draw') {
              probability = Number(probs.draw) || 0;
            } else if (candidate.side === 'home') {
              probability = Number(type.outcome === 'win' ? probs.home : probs.away) || 0;
            } else {
              probability = Number(type.outcome === 'win' ? probs.away : probs.home) || 0;
            }
            probability = Math.max(1, Math.min(Math.round(probability || Math.min(streak * 10, 95)), 95));

            const rawForm = String(candidate.form || '').replace(/[^WDL]/gi, '').toUpperCase();
            const idSource = String(pick.matchId || (date + '-' + home + '-' + away + '-' + candidate.side));
            built[type.key].push({
              id: type.market + '-' + idSource.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, ''),
              date: date,
              time: pick.time || '',
              league: pick.leagueName || pick.league || '',
              country: pick.country || '',
              match: candidate.team,
              nextMatch: home + ' - ' + away,
              nextMatchDate: date,
              tip: type.label + ': ' + streak,
              probability: probability,
              streak: streak,
              form: rawForm,
              description: candidate.team + ' has ' + streak + ' consecutive ' + type.noun + ' in its recent form (' + rawForm.slice(-6) + ').',
              market: type.market
            });
          });
        });
      });
    });
  }

  const finalRows = {};
  types.forEach(function (type) {
    built[type.key].sort(function (a, b) {
      return b.probability - a.probability || b.streak - a.streak || (a.date < b.date ? 1 : -1);
    });
    const existing = (Array.isArray(predictions[type.key]) ? predictions[type.key] : []).filter(inWantedDates);
    const snapshot = (fullSnapshot && Array.isArray(fullSnapshot[type.key]) ? fullSnapshot[type.key] : []).filter(inWantedDates);
    // Prefer BetExplorer-scraped streak rows (populated by scraper service) for daily updates.
    finalRows[type.key] = [existing, built[type.key], snapshot].sort(function (a, b) { return b.length - a.length; })[0];
  });

  const applyRows = function (target) {
    types.forEach(function (type) {
      target[type.key] = finalRows[type.key];
      target[type.totalKey] = finalRows[type.key].length;
    });
  };

  applyRows(predictions);
  fs.writeFileSync(predFile, JSON.stringify(predictions));

  const cacheFile = path.join(process.cwd(), 'predictions-cache.json');
  if (fs.existsSync(cacheFile)) {
    try {
      const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      applyRows(cache);
      fs.writeFileSync(cacheFile, JSON.stringify(cache));
    } catch (e) {
      console.warn('[streaks] Could not update predictions cache:', e.message);
    }
  }

  return {
    winstreakMatches: finalRows.winstreakMatches.length,
    losestreakMatches: finalRows.losestreakMatches.length,
    drawstreakMatches: finalRows.drawstreakMatches.length
  };
}

function getSignificantTokens(name) {
  const commonWords = new Set(['fc', 'sc', 'ac', 'rc', 'us', 'ud', 'utd', 'as', 'ss', 'cf', 'cd', 'de', 'da', 'do', 'el', 'la', 'le', 'il', 'al', 'united', 'city', 'club', 'team', 'sporting', 'athletic', 'association', 'real', 'inter', 'san', 'saint', 'st']);
  return normalizeTeam(name).split(/\s+/).filter(t => t.length > 2 && !commonWords.has(t));
}

function teamSimilarity(name1, name2) {
  const norm1 = normalizeTeam(name1);
  const norm2 = normalizeTeam(name2);
  if (norm1 === norm2) return 1.0;
  if (norm1.includes(norm2) || norm2.includes(norm1)) return 0.9;
  if (norm1.length >= 7 && norm2.length >= 7 && editSimilarity(norm1, norm2) >= 0.85) return 0.85;
  const tokens1 = getSignificantTokens(name1);
  const tokens2 = getSignificantTokens(name2);
  if (tokens1.length === 0 || tokens2.length === 0) return 0;
  let matches = 0;
  for (const t1 of tokens1) {
    for (const t2 of tokens2) {
      if (t1.includes(t2) || t2.includes(t1)) {
        matches++;
        break;
      }
    }
  }
  return matches / Math.max(tokens1.length, tokens2.length);
}

function editSimilarity(first, second) {
  const previous = Array.from({ length: second.length + 1 }, (_, index) => index);
  for (let row = 1; row <= first.length; row++) {
    const current = [row];
    for (let column = 1; column <= second.length; column++) {
      current[column] = Math.min(current[column - 1] + 1, previous[column] + 1, previous[column - 1] + (first[row - 1] === second[column - 1] ? 0 : 1));
    }
    previous.splice(0, previous.length, ...current);
  }
  return 1 - previous[second.length] / Math.max(first.length, second.length);
}

function enrichWithResults(predictions, resultsCache) {
  const resultsByDate = {};
  for (const dateKey of Object.keys(resultsCache)) {
    const arr = [];
    const dateResults = resultsCache[dateKey];
    for (const [resultKey, score] of Object.entries(dateResults)) {
      arr.push({ key: resultKey, score });
    }
    resultsByDate[dateKey] = arr;
  }

  const today = predictions.date || new Date().toISOString().split('T')[0];

  function findResult(predMatch, predDate) {
    const predTeams = splitMatch(predMatch);
    if (predTeams.length !== 2) return null;
    const [predHome, predAway] = predTeams;
    let bestMatch = null;
    let bestScore = 0;

    const candidates = resultsByDate[predDate] || [];
    for (const result of candidates) {
      const resultTeams = splitMatch(result.key);
      if (resultTeams.length !== 2) continue;
      const [resHome, resAway] = resultTeams;
      const comparisons = [
        { home: teamSimilarity(predHome, resHome), away: teamSimilarity(predAway, resAway), score: result.score },
        { home: teamSimilarity(predHome, resAway), away: teamSimilarity(predAway, resHome), score: { ...result.score, home: result.score.away, away: result.score.home } }
      ];
      for (const comparison of comparisons) {
        const combined = (comparison.home + comparison.away) / 2;
        // Both teams must match; averaging accepts harmless name variants when
        // the other team is an exact match, unlike the previous multiplication.
        if (comparison.home >= 0.5 && comparison.away >= 0.5 && combined > bestScore && combined >= 0.7) {
          bestScore = combined;
          bestMatch = comparison.score;
        }
      }
    }
    return bestMatch;
  }

  const enrich = (matches) => {
    if (!matches) return [];
    return matches.map(match => {
      const matchDate = (match.date || '').trim();
      if (matchDate > today) {
        return { ...match, result: null };
      }
      return { ...match, result: findResult(match.match, matchDate) };
    });
  };

  predictions.matches = enrich(predictions.matches);
  predictions.over25Matches = enrich(predictions.over25Matches);
  predictions.over15Matches = enrich(predictions.over15Matches);
  predictions.under25Matches = enrich(predictions.under25Matches);
  predictions.bttsMatches = enrich(predictions.bttsMatches);
  predictions.bttsNoMatches = enrich(predictions.bttsNoMatches);
  predictions.cornersMatches = enrich(predictions.cornersMatches);
  predictions.corners1x2Matches = enrich(predictions.corners1x2Matches);
  predictions.cardsMatches = enrich(predictions.cardsMatches);
  predictions.teamToScore2PlusMatches = enrich(predictions.teamToScore2PlusMatches);
  predictions.htftMatches = enrich(predictions.htftMatches);
  predictions.gg2PlusMatches = enrich(predictions.gg2PlusMatches);

  return predictions;
}

// Some markets are fetched after the core predictions. Run this once at the
// end of a build so their completed fixtures receive results as well.
function enrichPublishedPredictions(dataDir) {
  const predictionFile = path.join(dataDir, 'predictions.json');
  const resultsFile = path.join(process.cwd(), 'results-cache.json');
  if (!fs.existsSync(predictionFile) || !fs.existsSync(resultsFile)) return false;

  const predictions = JSON.parse(fs.readFileSync(predictionFile, 'utf8'));
  const resultsCache = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  enrichWithResults(predictions, resultsCache);
  fs.writeFileSync(predictionFile, JSON.stringify(predictions));
  console.log('Enriched all published markets with results');
  return true;
}

// Free users get a preview of the gated markets; Pro/VIP get everything.
// Enforce the caps at generation time: the full enriched snapshot is written to
// data/full-predictions.json (outside public/, so GitHub Pages never serves it)
// for the API to hand to authenticated Pro/VIP clients via /api/predictions,
// while public/data/predictions.json only ever receives the capped copy.
function limitStaticForFree(dataDir) {
  const predFile = path.join(dataDir, 'predictions.json');
  if (!fs.existsSync(predFile)) return false;

  const full = JSON.parse(fs.readFileSync(predFile, 'utf8'));
  const snapshotDir = path.join(process.cwd(), 'data');
  if (!fs.existsSync(snapshotDir)) {
    fs.mkdirSync(snapshotDir, { recursive: true });
  }
  const fullFile = path.join(snapshotDir, 'full-predictions.json');
  if (fs.existsSync(fullFile)) {
    try {
      const previous = JSON.parse(fs.readFileSync(fullFile, 'utf8'));
      const currentDates = new Set(full.dates || []);
      if (full.date) currentDates.add(full.date);
      const streakTotals = {
        winstreakMatches: 'totalWinstreak',
        losestreakMatches: 'totalLosestreak',
        drawstreakMatches: 'totalDrawstreak'
      };
      Object.keys(streakTotals).forEach(function (key) {
        const currentRows = Array.isArray(full[key]) ? full[key] : [];
        const previousRows = (Array.isArray(previous[key]) ? previous[key] : []).filter(function (m) {
          if (!m) return false;
          return (!m.date && !m.nextMatchDate) || currentDates.has(m.date) || currentDates.has(m.nextMatchDate);
        });
        if (previousRows.length <= currentRows.length) return;
        full[key] = previousRows;
        const totalKey = streakTotals[key];
        if ((Number(previous[totalKey]) || 0) > (Number(full[totalKey]) || 0)) {
          full[totalKey] = previous[totalKey];
        }
      });
    } catch (e) {}
  }
  fs.writeFileSync(fullFile, JSON.stringify(full));
  console.log('Saved data/full-predictions.json (VIP/API snapshot)');

  fs.writeFileSync(predFile, JSON.stringify(applyLimits(full, false)));
  console.log('Limited public predictions.json to free tier limits');

  return true;
}

function limitHshForFree(hshFile, dataDir) {
  if (!fs.existsSync(hshFile)) return false;
  const cache = JSON.parse(fs.readFileSync(hshFile, 'utf8'));
  const dates = cache.dates || {};
  const counts = {};
  const publicDates = {};
  Object.keys(dates).forEach(function (d) {
    const arr = (Array.isArray(dates[d]) ? dates[d] : [])
      .filter(function (p) { return p && p.hsh && p.hsh.pick === '2H'; });
    counts[d] = arr.length;
    publicDates[d] = arr;
  });
  fs.writeFileSync(path.join(dataDir, 'highest-scoring-half.json'), JSON.stringify({
    ...cache,
    dates: publicDates,
    counts,
    freeVisible: null,
    isFreeLimited: false
  }));
  console.log('Saved highest-scoring-half.json (' + Object.keys(publicDates).length + ' dates, full public lists)');
  return true;
}

function isSameFixture(a, b) {
  if ((a.date || '') !== (b.date || '')) return false;
  const ta = splitMatch(a.match);
  const tb = splitMatch(b.match);
  if (ta.length !== 2 || tb.length !== 2) return a.match === b.match;
  const s1 = (teamSimilarity(ta[0], tb[0]) + teamSimilarity(ta[1], tb[1])) / 2;
  const s2 = (teamSimilarity(ta[0], tb[1]) + teamSimilarity(ta[1], tb[0])) / 2;
  return Math.max(s1, s2) >= 0.7;
}

// If the upstream sources drop fixtures that were present in the last
// committed snapshot (fixture churn / flaky source), recover them so
// previously generated pages don't silently lose content on redeploy. Only
// fixtures inside the current scrape window are recovered, so genuinely
// cancelled or expired matches are not kept alive forever. Mirrors the
// findMissedMatches/mergeMissedMatches recovery the runtime server performs
// via fetchPredictions, which the static build bypasses.
const RECOVERED_MARKETS = [
  { key: 'matches', total: 'totalMatches', label: '1X2' },
  { key: 'over25Matches', total: 'totalOver25', label: 'Over 2.5' },
  { key: 'over15Matches', total: 'totalOver15', label: 'Over 1.5' },
  { key: 'under25Matches', total: 'totalUnder25', label: 'Under 2.5' },
  { key: 'bttsMatches', total: 'totalBtts', label: 'BTTS' }
];

// Market pages filter by the selected date and render an empty state when a
// market has no rows for it. Log that explicitly so an empty page is
// diagnosable from the build log instead of only from the live site.
function reportEmptyMarkets(predictions) {
  const primary = predictions.date;
  const empty = RECOVERED_MARKETS.filter(function (m) {
    const rows = Array.isArray(predictions[m.key]) ? predictions[m.key] : [];
    return !rows.some(function (r) { return r && r.date === primary; });
  });
  if (empty.length === 0) return;

  console.warn(`[markets] No rows for ${primary} in: ${empty.map(function (m) { return m.label; }).join(', ')}`);
  empty.forEach(function (m) {
    const rows = Array.isArray(predictions[m.key]) ? predictions[m.key] : [];
    const dates = [...new Set(rows.map(function (r) { return r && r.date; }).filter(Boolean))].sort();
    console.warn(`  ${m.label}: ${rows.length} row(s) total, dates ${dates.length ? dates.join(', ') : 'none'}`);
  });
  const prosoccerOnly = (predictions.matches || []).filter(function (m) {
    return m && m.source === 'prosoccer';
  }).length;
  if (prosoccerOnly > 0) {
    console.warn(`  ${prosoccerOnly}/${(predictions.matches || []).length} 1X2 rows came from prosoccer, which supplies no Over/Under/BTTS data`);
  }
}

function recoverMissedFixtures(freshData, committed) {
  if (!committed) return freshData;

  const hasWindow = Array.isArray(freshData.dates) && freshData.dates.length > 0;
  const window = hasWindow ? new Set(freshData.dates) : null;
  const merged = { ...freshData };
  const report = [];

  // Each market is recovered from its own previously committed array. This
  // previously derived the Over/Under and BTTS picks from committed.matches,
  // whose rows are 1X2 (tip "1"/"X"/"2") and carry no over/under fields, so
  // those filters could never match and the markets silently recovered nothing
  // exactly when they needed it most.
  RECOVERED_MARKETS.forEach(function (market) {
    const freshRows = Array.isArray(freshData[market.key]) ? freshData[market.key] : [];
    const committedRows = Array.isArray(committed[market.key]) ? committed[market.key] : [];

    const missed = committedRows.filter(function (m) {
      if (!m || !m.match) return false;
      if (market.key === 'matches' && m.source === 'prosoccer') return false;
      if (window && !window.has(m.date)) return false;
      return !freshRows.some(function (f) { return f && f.match && isSameFixture(m, f); });
    });

    if (missed.length > 0) {
      merged[market.key] = [...missed, ...freshRows].sort(function (a, b) {
        if (a.date === b.date) return 0;
        return new Date(a.date) - new Date(b.date);
      });
      report.push({ label: market.label, rows: missed });
    }

    // Normalise to an array so the total can never describe a different
    // snapshot than the array it claims to count.
    if (!Array.isArray(merged[market.key])) merged[market.key] = freshRows;
    merged[market.total] = merged[market.key].length;
  });

  // Return the normalised copy rather than freshData even with nothing
  // recovered: the loop above has already repaired the totals, and discarding
  // that would reintroduce the mismatch this function exists to prevent.
  if (report.length === 0) return merged;

  merged.recoveredMatches = report.reduce(function (n, r) { return n + r.rows.length; }, 0);
  console.log(`Recovered ${merged.recoveredMatches} fixture(s) missing from fresh scrape:`);
  report.forEach(function (r) {
    console.log(`  ${r.label}: ${r.rows.length}`);
    r.rows.forEach(function (m) { console.log(`    - ${m.match} (${m.date})`); });
  });

  // No file write here. This used to persist the merged snapshot to
  // predictions-cache.json as a side effect, so any caller -- including a test
  // run -- could blank the committed fallback that every market depends on when
  // a scrape drops fixtures. The caller owns persistence.
  return merged;
}

async function main() {
  console.log('=== GitHub Pages Scraper ===');

  const dataDir = path.join(process.cwd(), 'public', 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const cacheFile = path.join(process.cwd(), 'predictions-cache.json');
  let committedCache = null;
  try {
    if (fs.existsSync(cacheFile)) {
      committedCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    }
  } catch (e) {
    console.warn('Could not read committed predictions cache for recovery:', e.message);
  }

  console.log('Fetching predictions...');
  try {
    const data = await scraper.fetchAndCachePredictions();
    console.log(`Got ${data.totalMatches} matches`);

    if (Array.isArray(data.hshMatches)) {
      const hshFile = path.join(process.cwd(), 'highest-scoring-half-cache.json');
      const hshDates = {};
      const targetDates = Array.isArray(data.dates) && data.dates.length
        ? data.dates
        : [lagosDate(-1), lagosDate(0), lagosDate(1)];
      targetDates.forEach(function (date) { hshDates[date] = []; });
      data.hshMatches.forEach(function (match) {
        const teams = String(match.match || '').split(' - ');
        const row = {
          matchId: `statarea-${match.date}-${match.id}`,
          id: match.id,
          home: teams[0] || '',
          away: teams[1] || '',
          league: match.league || '',
          leagueName: match.league || '',
          country: match.country || '',
          time: match.time || '',
          probs: match.probabilities || {},
          avgGoals: match.avgGoals,
          hsh: match.hsh,
          source: 'statarea.com'
        };
        if (!hshDates[match.date]) hshDates[match.date] = [];
        hshDates[match.date].push(row);
      });
      fs.writeFileSync(hshFile, JSON.stringify({
        generatedAt: new Date().toISOString(),
        meta: {
          source: 'statarea.com',
          sources: ['statarea.com'],
          secondHalfOnly: true
        },
        dates: hshDates
      }, null, 2));
      console.log(`[hsh] mirrored ${data.hshMatches.length} statarea picks`);
    }

    // Persist the recovered snapshot here, where the caller owns the file.
    // The previous side-effecting write inside recoverMissedFixtures could blank
    // the committed cache if the caller's own write below did not happen.
    const recovered = recoverMissedFixtures(data, committedCache);
    if (recovered !== data) {
      fs.writeFileSync(cacheFile, JSON.stringify(recovered));
    }

    if (fs.existsSync(cacheFile)) {
      const predictions = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      predictions.generatedAt = new Date().toISOString();

      // Report markets with no rows for the primary date. When a market page
      // renders empty this is usually the only clue available, because the
      // build succeeds and the page shows an empty state rather than an error.
      reportEmptyMarkets(predictions);

      const resultsFile = path.join(process.cwd(), 'results-cache.json');
      if (fs.existsSync(resultsFile)) {
        const resultsCache = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
        enrichWithResults(predictions, resultsCache);
        console.log('Enriched predictions with results');
      }

      fs.writeFileSync(path.join(dataDir, 'predictions.json'), JSON.stringify(predictions));
      console.log('Saved predictions.json');
    }

    const resultsFile = path.join(process.cwd(), 'results-cache.json');
    if (fs.existsSync(resultsFile)) {
      // Cap results cache to last 30 days before writing static copy
      try {
        const raw = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
        const pruned = scraper.pruneResultsCache
          ? scraper.pruneResultsCache(raw, 30)
          : raw;
        fs.writeFileSync(resultsFile, JSON.stringify(pruned, null, 2));
        fs.writeFileSync(path.join(dataDir, 'results.json'), JSON.stringify(pruned));
        console.log(`Saved results.json (${Object.keys(pruned).length} day(s), max 30)`);
      } catch (e) {
        fs.copyFileSync(resultsFile, path.join(dataDir, 'results.json'));
        console.log('Saved results.json (unpruned fallback)');
      }
    }
  } catch (err) {
    console.error('Predictions fetch failed:', err.message);
    if (fs.existsSync(cacheFile)) {
      const predictions = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      predictions.generatedAt = new Date().toISOString();
      predictions.fromCache = true;

      const resultsFile = path.join(process.cwd(), 'results-cache.json');
      if (fs.existsSync(resultsFile)) {
        const resultsCache = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
        enrichWithResults(predictions, resultsCache);
        console.log('Enriched cached predictions with results');
      }

      fs.writeFileSync(path.join(dataDir, 'predictions.json'), JSON.stringify(predictions));
      console.log('Used cached predictions.json');
      limitStaticForFree(dataDir);
    }
  }

  // H2H Unbeaten streaks
  console.log('Fetching H2H unbeaten streaks...');
  try {
    const today = getDateStr(0);
    const tomorrow = getDateStr(1);
    const h2hCache = await scrapeUnbeatenStreaks([today, tomorrow]);
    fs.writeFileSync(path.join(dataDir, 'h2h-unbeaten.json'), JSON.stringify(h2hCache, null, 2));
    console.log('Saved h2h-unbeaten.json');
  } catch (err) {
    console.error('H2H unbeaten fetch failed:', err.message);
    const h2hFile = path.join(process.cwd(), 'h2h-unbeaten-cache.json');
    if (fs.existsSync(h2hFile)) {
      const h2hData = JSON.parse(fs.readFileSync(h2hFile, 'utf8'));
      fs.writeFileSync(path.join(dataDir, 'h2h-unbeaten.json'), JSON.stringify(h2hData, null, 2));
      console.log('Used cached h2h-unbeaten.json');
    }
  }

  // Highest scoring half (gated market): mirror the committed football-data
  // cache into the static data dir as a limited preview so the tab works on
  // GitHub Pages without a live API.
  const hshFile = path.join(process.cwd(), 'highest-scoring-half-cache.json');
  if (fs.existsSync(hshFile)) {
    limitHshForFree(hshFile, dataDir);
  }

  // BTTS No from h2hstats
  console.log('Fetching BTTS No from h2hstats...');
  try {
    const today = getDateStr(0);
    const tomorrow = getDateStr(1);
    const bttsNoData = await scrapeBttsNo([today, tomorrow]);
    if (bttsNoData && bttsNoData.matches && bttsNoData.matches.length > 0) {
      const predFile = path.join(dataDir, 'predictions.json');
      const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
      predictions.bttsNoMatches = bttsNoData.matches;
      fs.writeFileSync(predFile, JSON.stringify(predictions));
      console.log(`Merged bttsNoMatches: ${bttsNoData.matches.length} matches`);
    }
  } catch (err) {
    console.error('BTTS No fetch failed:', err.message);
    const bttsNoFile = path.join(process.cwd(), 'btts-no-cache.json');
    if (fs.existsSync(bttsNoFile)) {
      try {
        const bttsNoCache = JSON.parse(fs.readFileSync(bttsNoFile, 'utf8'));
        if (bttsNoCache.matches && bttsNoCache.matches.length > 0) {
          const predFile = path.join(dataDir, 'predictions.json');
          const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
          predictions.bttsNoMatches = bttsNoCache.matches;
          fs.writeFileSync(predFile, JSON.stringify(predictions));
          console.log(`Used cached bttsNoMatches: ${bttsNoCache.matches.length} matches`);
        }
      } catch (e) {}
    }
  }

  // Merge corners, cards, both-halves data from their separate caches/scrapers
  const mergeCacheFile = (cacheFile, key) => {
    if (fs.existsSync(cacheFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (data.matches && data.matches.length > 0) {
          const predFile = path.join(dataDir, 'predictions.json');
          const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
          predictions[key] = data.matches;
          fs.writeFileSync(predFile, JSON.stringify(predictions));
          console.log(`Merged ${key}: ${data.matches.length} matches`);
        }
      } catch (e) {
        console.error(`Failed to merge ${key}:`, e.message);
      }
    }
  };

  const cornersCacheFile = path.join(process.cwd(), 'corners-cache.json');
  const verifiedCorners = (() => {
    try {
      const cached = JSON.parse(fs.readFileSync(cornersCacheFile, 'utf8'));
      if (!cached || cached.date !== getDateStr(0)) return null;
      if (!Array.isArray(cached.matches) || cached.matches.length < 3) return null;
      if (!/verified/i.test(String(cached.source || ''))) return null;
      return cached;
    } catch (e) {
      return null;
    }
  })();

  if (verifiedCorners) {
    const predFile = path.join(dataDir, 'predictions.json');
    const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
    predictions.cornersMatches = verifiedCorners.matches;
    fs.writeFileSync(predFile, JSON.stringify(predictions));
    console.log(`Using verified corners cache: ${verifiedCorners.matches.length} matches for ${verifiedCorners.date}`);
  } else {
    try {
      console.log('Scraping corners...');
      const cornersData = await scraper.scrapeCorners();
      if (cornersData && cornersData.matches && cornersData.matches.length > 0) {
        const predFile = path.join(dataDir, 'predictions.json');
        const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
        predictions.cornersMatches = cornersData.matches;
        fs.writeFileSync(predFile, JSON.stringify(predictions));
        console.log(`Merged cornersMatches: ${cornersData.matches.length} matches`);
      }
    } catch (err) {
      console.error('Corners scrape failed:', err.message);
      mergeCacheFile(cornersCacheFile, 'cornersMatches');
    }
  }

  try {
    console.log('Building corners 1X2...');
    const { cache: corners1x2Data } = await corners1x2Pipeline.runCorners1x2Pipeline();
    if (corners1x2Data && corners1x2Data.matches && corners1x2Data.matches.length > 0) {
      const predFile = path.join(dataDir, 'predictions.json');
      const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
      predictions.corners1x2Matches = corners1x2Data.matches;
      fs.writeFileSync(predFile, JSON.stringify(predictions));
      console.log(`Merged corners1x2Matches: ${corners1x2Data.matches.length} matches`);
    } else {
      mergeCacheFile(path.join(process.cwd(), 'corners-1x2-cache.json'), 'corners1x2Matches');
    }
  } catch (err) {
    console.error('Corners 1X2 build failed:', err.message);
    mergeCacheFile(path.join(process.cwd(), 'corners-1x2-cache.json'), 'corners1x2Matches');
  }

  try {
    console.log('Scraping cards...');
    const cardsData = await scraper.scrapeCards();
    if (cardsData && cardsData.matches && cardsData.matches.length > 0) {
      const predFile = path.join(dataDir, 'predictions.json');
      const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
      predictions.cardsMatches = cardsData.matches;
      fs.writeFileSync(predFile, JSON.stringify(predictions));
      console.log(`Merged cardsMatches: ${cardsData.matches.length} matches`);
    }
  } catch (err) {
    console.error('Cards scrape failed:', err.message);
    mergeCacheFile(path.join(process.cwd(), 'cards-cache.json'), 'cardsMatches');
  }

  try {
    console.log('Scraping both halves...');
    const bothHalvesData = await scraper.scrapeBothHalves();
    if (bothHalvesData && bothHalvesData.matches && bothHalvesData.matches.length > 0) {
      const predFile = path.join(dataDir, 'predictions.json');
      const predictions = JSON.parse(fs.readFileSync(predFile, 'utf8'));
      predictions.teamToScore2PlusMatches = bothHalvesData.matches;
      fs.writeFileSync(predFile, JSON.stringify(predictions));
      console.log(`Merged teamToScore2PlusMatches: ${bothHalvesData.matches.length} matches`);
    }
  } catch (err) {
    console.error('Both halves scrape failed:', err.message);
    mergeCacheFile(path.join(process.cwd(), 'both-halves-cache.json'), 'teamToScore2PlusMatches');
  }

  enrichPublishedPredictions(dataDir);

  // Match analysis (statarea first, FotMob fallback). Reads the freshly
  // written predictions.json, so it must run after every market is merged.
  console.log('Building match analysis...');
  try {
    await buildAnalysis.main();
  } catch (err) {
    console.error('Analysis build failed:', err.message);
  }

  // Team statistics (standings position, form, recent results) from FotMob.
  // Runs before the linker regenerators so /teams/<slug>/ pages render live
  // stats instead of the committed snapshot. Refreshes each nightly CI run.
  console.log('Scraping team statistics...');
  try {
    await require('./scrape-team-stats').main();
  } catch (err) {
    console.error('Team stats scrape failed:', err.message);
  }

  // Regenerate cross-link pages (teams, h2h, league, matrix, date archives)
  // AFTER buildAnalysis so they reference the freshly written analysis pages
  // and analysis-links.json instead of the committed stale snapshot.
  try {
    const perfectCount = buildPerfectRecordMatches(dataDir);
    console.log(`Merged perfectRecordMatches: ${perfectCount} matches`);
  } catch (err) {
    console.error('Perfect record build failed:', err.message);
  }

  try {
    const streakCounts = buildStreakMatches(dataDir);
    console.log(`Merged streak matches: ${JSON.stringify(streakCounts)}`);
  } catch (err) {
    console.error('Streak build failed:', err.message);
  }

  console.log('Regenerating linker pages...');
  limitStaticForFree(dataDir);
  // The linker regenerators read predictions-cache.json rather than the public
  // file, so cap it too or those baked pages would leak the full secondary
  // market picks. The committed cache is only ever touched transiently here and
  // restored afterwards so fixture recovery and the API fallback keep the full
  // snapshot (the API re-applies the caps regardless).
  let preRegenCache = null;
  if (fs.existsSync(cacheFile)) {
    try {
      preRegenCache = fs.readFileSync(cacheFile, 'utf8');
      fs.writeFileSync(cacheFile, JSON.stringify(applyLimits(JSON.parse(preRegenCache), false)));
      console.log('Limited predictions-cache.json for linker page regeneration');
    } catch (e) {
      console.error('Failed to limit predictions-cache.json:', e.message);
    }
  }
  const regenerators = [
    require('./generate-h2h-pages').main,
    require('./generate-team-pages').main,
    require('./generate-league-pages').main,
    require('./generate-matrix-pages').main,
    require('./generate-converter-pages').main
  ];
  for (const regen of regenerators) {
    try {
      regen();
    } catch (e) {
      console.error('Linker page regeneration failed:', e.message);
    }
  }
  if (fs.existsSync(path.join(process.cwd(), 'results-cache.json'))) {
    try {
      require('./generate-date-archive-pages').main();
    } catch (e) {
      console.error('Date archive regeneration failed:', e.message);
    }
  }
  if (preRegenCache) {
    try {
      fs.writeFileSync(cacheFile, preRegenCache);
      console.log('Restored predictions-cache.json after linker regeneration');
    } catch (e) {
      console.error('Failed to restore predictions-cache.json:', e.message);
    }
  }

  console.log('All data written to public/data/');

  // Generate static category pages
  console.log('Generating category pages...');
  const categoryPagesDir = path.join(process.cwd(), 'public', 'predictions');
  generateAllPages(categoryPagesDir);

  // Refresh sitemap core URLs (blog entries preserved from existing file when present)
  try {
    updateSitemapCore();
  } catch (e) {
    console.error('Sitemap update failed:', e.message);
  }
}

/** Refresh sitemap + RSS from on-disk state, then submit programmatic URLs to Google (D8) */
function updateSitemapCore() {
  require('./update-sitemap').main();

  try {
    require('./submit-google-indexing').main();
  } catch (e) {
    console.warn('Google indexing submission note:', e.message);
  }
}

function rebuildStatic() {
  const dataDir = path.join(process.cwd(), 'public', 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const cacheFile = path.join(process.cwd(), 'predictions-cache.json');
  const resultsFile = path.join(process.cwd(), 'results-cache.json');

  if (!fs.existsSync(cacheFile)) {
    console.log('No cache file found, cannot rebuild static predictions');
    return;
  }

  const predictions = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  predictions.generatedAt = new Date().toISOString();
  delete predictions.fromCache;

  if (fs.existsSync(resultsFile)) {
    const resultsCache = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
    enrichWithResults(predictions, resultsCache);
    console.log('Enriched predictions with results');
  }

  const cornersCacheFile = path.join(process.cwd(), 'corners-cache.json');
  if (fs.existsSync(cornersCacheFile)) {
    try {
      const cornersData = JSON.parse(fs.readFileSync(cornersCacheFile, 'utf8'));
      predictions.cornersMatches = cornersData.matches || [];
      console.log('Merged corners matches:', predictions.cornersMatches.length);
    } catch (e) {
      console.error('Failed to load corners cache:', e.message);
    }
  }

  const cardsCacheFile = path.join(process.cwd(), 'cards-cache.json');
  if (fs.existsSync(cardsCacheFile)) {
    try {
      const cardsData = JSON.parse(fs.readFileSync(cardsCacheFile, 'utf8'));
      predictions.cardsMatches = cardsData.matches || [];
      console.log('Merged cards matches:', predictions.cardsMatches.length);
    } catch (e) {
      console.error('Failed to load cards cache:', e.message);
    }
  }

  const bothHalvesCacheFile = path.join(process.cwd(), 'both-halves-cache.json');
  if (fs.existsSync(bothHalvesCacheFile)) {
    try {
      const bothHalvesData = JSON.parse(fs.readFileSync(bothHalvesCacheFile, 'utf8'));
      predictions.teamToScore2PlusMatches = bothHalvesData.matches || [];
      console.log('Merged both-halves matches:', predictions.teamToScore2PlusMatches.length);
    } catch (e) {
      console.error('Failed to load both-halves cache:', e.message);
    }
  }

  const bttsNoCacheFile = path.join(process.cwd(), 'btts-no-cache.json');
  if (fs.existsSync(bttsNoCacheFile)) {
    try {
      const bttsNoData = JSON.parse(fs.readFileSync(bttsNoCacheFile, 'utf8'));
      if (bttsNoData.matches && bttsNoData.matches.length > 0) {
        predictions.bttsNoMatches = bttsNoData.matches;
        console.log('Merged btts-no matches:', predictions.bttsNoMatches.length);
      }
    } catch (e) {
      console.error('Failed to load btts-no cache:', e.message);
    }
  }

  fs.writeFileSync(path.join(dataDir, 'predictions.json'), JSON.stringify(predictions));
  console.log('Saved predictions.json');
  enrichPublishedPredictions(dataDir);
  limitStaticForFree(dataDir);

  if (fs.existsSync(resultsFile)) {
    fs.copyFileSync(resultsFile, path.join(dataDir, 'results.json'));
    console.log('Saved results.json');
  }

  const h2hFile = path.join(process.cwd(), 'h2h-unbeaten-cache.json');
  if (fs.existsSync(h2hFile)) {
    fs.copyFileSync(h2hFile, path.join(dataDir, 'h2h-unbeaten.json'));
    console.log('Saved h2h-unbeaten.json');
  }

  // Highest-scoring-half is a gated market: the statarea-backed cache is
  // mirrored as a limited preview; the static page reads this file so the market
  // works on GitHub Pages without any live API (Pro fetches the full list from
  // /api/highest-scoring-half).
  const hshFile = path.join(process.cwd(), 'highest-scoring-half-cache.json');
  if (fs.existsSync(hshFile)) {
    limitHshForFree(hshFile, dataDir);
  }

  // Generate static category pages
  console.log('Generating category pages...');
  const categoryPagesDir = path.join(process.cwd(), 'public', 'predictions');
  generateAllPages(categoryPagesDir);
}

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal:', err);
    process.exit(1);
  });
} else {
  module.exports = { enrichWithResults, enrichPublishedPredictions, rebuildStatic, updateSitemapCore, recoverMissedFixtures, buildPerfectRecordMatches, buildStreakMatches, main };
}
