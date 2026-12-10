'use strict';

// CLI for the daily "Over 4.5 Cards" pipeline.
//
// Pulls today's fixtures from ESPN's public scoreboard (keyless) and per-match
// card counts (HY/AY/HR/AR) from football-data.co.uk, scores each match, and
// writes cards-cache.json (plus data/cards-pipeline.json diagnostics) for the
// site/API to serve.
//
// Usage:
//   node scripts/scrape-cards-pipeline.js [options]
//
// Options:
//   --date YYYY-MM-DD     Target day in the pipeline timezone (default: today)
//   --limit N             Max picks to write (default: 10)
//   --source NAME         Fixtures source: espn (default) or odds
//   --fixtures FILE       Use a local fixtures JSON instead of ESPN/Odds
//   --timezone TZ         IANA timezone (default: Africa/Lagos)
//   --min-prob N          Minimum model P(over 4.5) 0-1 (default: 0.4)
//   --min-exp N           Minimum expected total cards (default: 4)
//   --dry-run             Score and log only; do not write caches
//   --help                Show this help

try { require('dotenv').config(); } catch (e) { /* dotenv optional */ }

const { runCardsPipeline } = require('../src/services/cardsPipeline');

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      i++;
      return value;
    };
    switch (arg) {
      case '--date': opts.targetDate = next(); break;
      case '--limit': opts.limit = Number(next()); break;
      case '--source': opts.fixturesSource = next(); break;
      case '--fixtures': opts.fixturesFile = next(); break;
      case '--timezone': opts.timeZone = next(); break;
      case '--min-prob': opts.minModelProb = Number(next()); break;
      case '--min-exp': opts.minExpectedCards = Number(next()); break;
      case '--dry-run': opts.write = false; break;
      case '--help':
      case '-h':
        console.log(require('fs').readFileSync(__filename, 'utf8').split('\n').slice(2, 27).join('\n'));
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

(async () => {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[cards-cli] ${error.message}`);
    process.exitCode = 2;
    return;
  }

  if (opts.fixturesSource && opts.fixturesSource !== 'espn' && opts.fixturesSource !== 'odds') {
    console.error('[cards-cli] --source must be espn or odds');
    process.exitCode = 2;
    return;
  }

  if (opts.fixturesSource === 'odds' && !opts.fixturesFile && !process.env.THE_ODDS_API_KEY) {
    console.error('[cards-cli] --source odds requires THE_ODDS_API_KEY. Otherwise omit --source to use ESPN (keyless).');
    process.exitCode = 2;
    return;
  }

  if (opts.limit != null && (!Number.isFinite(opts.limit) || opts.limit < 1)) {
    console.error('[cards-cli] --limit must be a positive number');
    process.exitCode = 2;
    return;
  }

  try {
    const { cache, diagnostics } = await runCardsPipeline(opts);
    const picks = cache.matches || [];
    console.log('');
    console.log(`[cards-cli] ${cache.date} | season ${cache.season} | fixtures ${diagnostics.fixturesCount} | matched ${diagnostics.matchedCount} | picks ${picks.length}`);
    picks.forEach((p, i) => {
      const ov = p.over35 || {};
      const season = ov.season ? `${ov.season.home}/${ov.season.away}%` : 'n/a';
      const last10 = ov.last10 ? `${ov.last10.home}/${ov.last10.away}%` : 'n/a';
      const ref = p.referee && p.referee.avgCards != null ? ` | ref ${p.referee.avgCards}/g` : '';
      console.log(`  ${i + 1}. ${p.match} | ${p.league} | ${p.time || '--:--'} | exp ${p.expectedCards} | P ${p.probability}% | season ${season} | L10 ${last10}${ref}`);
    });
    if (diagnostics.skippedWrite) {
      console.log('[cards-cli] cache not written (fewer picks than the minimum threshold)');
    } else if (opts.write === false) {
      console.log('[cards-cli] dry run: caches not written');
    } else {
      console.log(`[cards-cli] wrote ${picks.length} picks to cards-cache.json`);
    }
    process.exitCode = picks.length ? 0 : 1;
  } catch (error) {
    console.error(`[cards-cli] pipeline failed: ${error.message}`);
    process.exitCode = 1;
  }
})();
