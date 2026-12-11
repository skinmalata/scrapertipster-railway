'use strict';

const fs = require('fs');
const path = require('path');
const { lagosDate } = require('../src/utils/dates');
const {
  runHalfMarketsPipeline,
  mergeHshCache
} = require('../src/services/halfMarketsPipeline');

function parseArgs(argv) {
  const opts = { targetDates: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      i++;
      return value;
    };
    switch (arg) {
      case '--date': opts.targetDates.push(next()); break;
      case '--dates': opts.targetDates.push(...next().split(',').map((d) => d.trim()).filter(Boolean)); break;
      case '--limit': {
        const n = Number(next());
        opts.hshLimit = n;
        opts.htftLimit = n;
        opts.gg2Limit = n;
        break;
      }
      case '--hsh-limit': opts.hshLimit = Number(next()); break;
      case '--htft-limit': opts.htftLimit = Number(next()); break;
      case '--gg2-limit': opts.gg2Limit = Number(next()); break;
      case '--fixtures': opts.fixturesFile = next(); break;
      case '--timezone': opts.timeZone = next(); break;
      case '--hsh-min-prob': opts.minHshProb = Number(next()); break;
      case '--hsh-min-margin': opts.minHshMargin = Number(next()); break;
      case '--htft-min-prob': opts.minHtftProb = Number(next()); break;
      case '--gg2-min-prob': opts.minGg2Prob = Number(next()); break;
      case '--dry-run': opts.write = false; break;
      case '--help':
      case '-h':
        console.log('Usage: node scripts/scrape-half-markets-pipeline.js [--date YYYY-MM-DD] [--dates YYYY-MM-DD,YYYY-MM-DD] [--fixtures FILE] [--hsh-limit N] [--htft-limit N] [--gg2-limit N] [--dry-run]');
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
    console.error(`[half-markets-cli] ${error.message}`);
    process.exitCode = 2;
    return;
  }

  if (!opts.targetDates.length) {
    opts.targetDates = [lagosDate(-1), lagosDate(0), lagosDate(1)];
  }

  try {
    const result = await runHalfMarketsPipeline(Object.assign({}, opts, { write: false }));
    const hshFile = path.join(process.cwd(), 'highest-scoring-half-cache.json');
    let existing = null;
    try { existing = JSON.parse(fs.readFileSync(hshFile, 'utf8')); } catch (e) {}
    let forebetCache = null;
    try { forebetCache = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'forebet-vip-cache.json'), 'utf8')); } catch (e) {}
    const merged = mergeHshCache(existing, result.hshCache, opts.targetDates, 3, opts.timeZone || 'Africa/Lagos', forebetCache);
    if (opts.write !== false) {
      fs.writeFileSync(hshFile, JSON.stringify(merged, null, 2));
      fs.mkdirSync(path.dirname(opts.diagnosticsFile || path.join(process.cwd(), 'data', 'half-markets-pipeline.json')), { recursive: true });
      fs.writeFileSync(opts.diagnosticsFile || path.join(process.cwd(), 'data', 'half-markets-pipeline.json'), JSON.stringify(result, null, 2));
    }

    const hshCount = Object.values(result.hshCache.dates).reduce((n, a) => n + a.length, 0);
    console.log('');
    console.log(`[half-markets-cli] dates ${result.dates.join(', ')} | fixtures ${result.fixturesCount} | matched ${result.matchedCount} | HSH ${hshCount} | HT/FT ${result.htftMatches.length} | GG2+ ${result.gg2PlusMatches.length}`);
    for (const date of result.dates) {
      const picks = result.hshCache.dates[date] || [];
      console.log(`  HSH ${date}: ${picks.length}`);
      picks.forEach((p, i) => {
        console.log(`    ${i + 1}. ${p.home} vs ${p.away} | ${p.league} | ${p.time || '--:--'} | ${Math.round(p.hsh.prob * 100)}% | margin ${Math.round(p.hsh.margin * 100)}%`);
      });
    }
    result.htftMatches.slice(0, 10).forEach((p, i) => {
      console.log(`  HT/FT ${i + 1}. ${p.match} | ${p.tip} | ${p.probability}%`);
    });
    result.gg2PlusMatches.slice(0, 10).forEach((p, i) => {
      console.log(`  GG2+ ${i + 1}. ${p.match} | ${p.probability}%`);
    });
    console.log(opts.write === false ? '[half-markets-cli] dry run: caches not written' : `[half-markets-cli] wrote ${hshFile}`);
    process.exitCode = (hshCount || result.htftMatches.length || result.gg2PlusMatches.length) ? 0 : 1;
  } catch (error) {
    console.error(`[half-markets-cli] pipeline failed: ${error.message}`);
    process.exitCode = 1;
  }
})();
