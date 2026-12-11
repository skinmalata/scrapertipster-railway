const fs = require('fs');
const path = require('path');
const { scrapeVip, closeVipBrowser, selectWithEuropeanReserve, TTS_MIN_PROB, MUST_SCORE_MIN, TTS_WIN_CERT_MIN_PROB, VIP_MAX_TIPS, VIP_EUROPEAN_SHARE, TTS_PERFECT_FORM_PCT, TTS_PERFECT_H2H_PCT } = require('../src/services/forebetVip');
const { lagosDate } = require('../src/utils/dates');

const CACHE_FILE = path.join(process.cwd(), 'forebet-vip-cache.json');

function formLastFive(value) {
  return String(value || '').replace(/[^WDL]/gi, '').toUpperCase().slice(-5);
}

function isPerfectForm(value) {
  return formLastFive(value) === 'WWWWW';
}

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    }
  } catch (e) {}
  return { dates: {}, lastFetch: null };
}

async function main() {
  const args = process.argv.slice(2);
  let dates;
  if (args.length > 0) {
    dates = args;
  } else {
    dates = [lagosDate(0), lagosDate(1), lagosDate(2)];
  }
  console.log('Scraping Forebet VIP for dates: ' + dates.join(', '));

  const byDate = await scrapeVip(dates);
  const cache = loadCache();
  const perfectDates = cache.perfectDates || {};
  cache.dates = cache.dates || {};

  for (const date of dates) {
    const matches = byDate[date] || [];
    const perfectMatches = matches.filter(function (match) {
      if (!match) return false;
      const form = match.form || ((match.detail && match.detail.form) || {});
      return isPerfectForm(form.home || form.homeForm) || isPerfectForm(form.away || form.awayForm);
    }).map(function (match) {
      const form = match.form || ((match.detail && match.detail.form) || {});
      return {
        matchId: match.matchId,
        home: match.home,
        away: match.away,
        league: match.leagueName || match.league || '',
        country: match.country || '',
        time: (match.sportybet && match.sportybet.time) || match.time || '',
        matchUrl: match.matchUrl || '',
        form: {
          homeForm: form.home || form.homeForm || '',
          awayForm: form.away || form.awayForm || ''
        },
        sportybetAvailable: match.sportybetAvailable
      };
    });
    if (matches.length === 0) {
      const existingVip = cache.dates[date];
      console.log('Empty scrape for ' + date + ', keeping existing ' +
        ((existingVip && existingVip.length) || 0) + ' VIP picks and ' +
        ((perfectDates[date] && perfectDates[date].length) || 0) + ' perfect-form fixtures');
      continue;
    }
    perfectDates[date] = perfectMatches;
    // Strongest calls first so the API/page show the best value at the top:
    // match-winner record certs lead, then confidence, then must-score. Quality
    // over quantity - store at most VIP_MAX_TIPS per day.
    //
    // Market rank is the leading key rather than `locked`, because `locked`
    // only means "this row is locked in" and team-to-score rows can be locked
    // too. A near-perfect form/H2H record on a match-winner pick is the
    // product we want at the top, so it is ranked explicitly.
    const MARKET_RANK = { 'match-winner': 0, 'team-to-score': 1 };
    const marketRank = m => (MARKET_RANK[m.market] === undefined ? 2 : MARKET_RANK[m.market]);
    const qualified = matches
      .filter(m => m.passesGate && m.sportybetAvailable !== false)
      .sort((a, b) =>
        (marketRank(a) - marketRank(b)) ||
        ((b.locked ? 1 : 0) - (a.locked ? 1 : 0)) ||
        (b.confidence - a.confidence) ||
        (b.mustScore - a.mustScore));
    const gated = selectWithEuropeanReserve(qualified, VIP_MAX_TIPS, VIP_EUROPEAN_SHARE);
    const bettable = matches.filter(m => m.sportybetAvailable !== false).length;
    console.log(date + ': ' + matches.length + ' fixtures, ' + bettable + ' on SportyBet, ' + qualified.length + ' pass the confidence gate' +
      (qualified.length > VIP_MAX_TIPS ? ' (capped to top ' + VIP_MAX_TIPS + ')' : '') +
      ', ' + perfectMatches.length + ' perfect-form fixtures');
    // On a successful (non-empty) scrape the result is authoritative: an empty
    // selection legitimately means "no picks today".
    cache.dates[date] = gated;
  }
  // Prune stale days so the cache cannot grow forever. Keep the just-scraped
  // dates plus yesterday as grace for timezone/scheduler edges.
  const keep = new Set(dates.concat([lagosDate(-1)]));
  for (const key of Object.keys(cache.dates)) {
    if (!keep.has(key)) delete cache.dates[key];
  }
  for (const key of Object.keys(perfectDates)) {
    if (!keep.has(key)) delete perfectDates[key];
  }
  cache.perfectDates = perfectDates;
  cache.lastFetch = new Date().toISOString();
  cache.meta = {
    markets: ['match-winner', 'team-to-score'],
    winCertMinProb: TTS_WIN_CERT_MIN_PROB,
    minTeamScoreProb: TTS_MIN_PROB,
    mustScoreMin: MUST_SCORE_MIN,
    maxTips: VIP_MAX_TIPS,
    perfectFormPct: TTS_PERFECT_FORM_PCT,
    perfectH2hPct: TTS_PERFECT_H2H_PCT
  };
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  console.log('Saved ' + CACHE_FILE);

  const total = Object.values(cache.dates || {}).reduce((s, m) => s + m.length, 0);
  const totalPerfect = Object.values(cache.perfectDates || {}).reduce((s, m) => s + m.length, 0);
  console.log('\n=== VIP PICKS (match-winner record certs + team-to-score, score prob >= ' + TTS_MIN_PROB + ', must-score >= ' + MUST_SCORE_MIN + '/100, max ' + VIP_MAX_TIPS + '/day) ===');
  console.log('Total VIP tips cached: ' + total);
  console.log('Total perfect-form fixtures cached: ' + totalPerfect);
  for (const [date, matches] of Object.entries(cache.dates || {})) {
    console.log('\n--- ' + date + ' (' + matches.length + ') ---');
    matches.forEach(m => {
      const tag = m.market === 'match-winner' ? 'WIN' : 'TTS';
      console.log('[' + tag + '] ' + m.home + ' v ' + m.away + ' | team=' + m.team + ' p=' + (m.market === 'match-winner' ? m.winProb + '% win' : m.teamScoreProb + '% score') + ' conf=' + m.confidence + ' mustScore=' + m.mustScore);
    });
  }
}

main()
  .catch(err => {
    console.error('Fatal:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closeVipBrowser().catch(() => {}));