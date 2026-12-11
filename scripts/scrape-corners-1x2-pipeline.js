'use strict';

try { require('dotenv').config(); } catch (e) {}

const { runCorners1x2Pipeline } = require('../src/services/corners1x2Pipeline');

const HELP = [
  'Usage: node scripts/scrape-corners-1x2-pipeline.js [options]',
  '',
  'Options:',
  '  --date YYYY-MM-DD     Target day in the pipeline timezone (default: today)',
  '  --limit N             Max picks to write (default: 10)',
  '  --fixtures FILE       Use a local fixtures JSON instead of ESPN',
  '  --timezone TZ         IANA timezone (default: Africa/Lagos)',
  '  --min-prob N          Minimum selection probability 0-1 (default: 0.4)',
  '  --dry-run             Score and log only; do not write caches',
  '  --help                Show this help'
].join('\n');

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
      case '--fixtures': opts.fixturesFile = next(); break;
      case '--timezone': opts.timeZone = next(); break;
      case '--min-prob': opts.minSelectionProb = Number(next()); break;
      case '--dry-run': opts.write = false; break;
      case '--help':
      case '-h':
        console.log(HELP);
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
    console.error(`[corners-1x2-cli] ${error.message}`);
    process.exitCode = 2;
    return;
  }

  if (opts.limit != null && (!Number.isFinite(opts.limit) || opts.limit < 1)) {
    console.error('[corners-1x2-cli] --limit must be a positive number');
    process.exitCode = 2;
    return;
  }

  if (opts.minSelectionProb != null && (!Number.isFinite(opts.minSelectionProb) || opts.minSelectionProb < 0 || opts.minSelectionProb > 1)) {
    console.error('[corners-1x2-cli] --min-prob must be between 0 and 1');
    process.exitCode = 2;
    return;
  }

  try {
    const { cache, diagnostics } = await runCorners1x2Pipeline(opts);
    const picks = cache.matches || [];
    console.log('');
    console.log(`[corners-1x2-cli] ${cache.date} | season ${cache.season} | fixtures ${diagnostics.fixturesCount} | matched ${diagnostics.matchedCount} | picks ${picks.length}`);
    picks.forEach((pick, i) => {
      const corners = pick.corners1x2 || {};
      const expected = corners.expected || {};
      const probabilities = corners.probabilities || {};
      const team = pick.pickTeam ? ` (${pick.pickTeam})` : '';
      console.log(`  ${i + 1}. ${pick.match} | ${pick.league} | ${pick.time || '--:--'} | ${pick.tip}${team} | exp ${expected.home}-${expected.away} | H/D/A ${probabilities.home}/${probabilities.draw}/${probabilities.away}% | P ${pick.probability}%`);
    });
    if (diagnostics.skippedWrite) {
      console.log('[corners-1x2-cli] cache not written (fewer picks than the minimum threshold)');
    } else if (opts.write === false) {
      console.log('[corners-1x2-cli] dry run: caches not written');
    } else {
      console.log(`[corners-1x2-cli] wrote ${picks.length} picks to corners-1x2-cache.json`);
    }
    process.exitCode = picks.length ? 0 : 1;
  } catch (error) {
    console.error(`[corners-1x2-cli] pipeline failed: ${error.message}`);
    process.exitCode = 1;
  }
})();
