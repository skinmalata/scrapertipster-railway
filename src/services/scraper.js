const axios = require('axios');
const fs = require('fs');

let _cheerio;
function getCheerio() {
  if (!_cheerio) _cheerio = require('cheerio');
  return _cheerio;
}
const path = require('path');
const { detectLeague } = require('../data/leagues');
const { getDateRange, getLocalDateStr, findMatchingResult } = require('../utils/helpers');
const { executablePath, args } = require('../config/puppeteer');
const { debugLog } = require('../utils/logger');

const STATAREA_URL = 'https://www.statarea.com/predictions';
const CACHE_FILE = path.join(process.cwd(), 'predictions-cache.json');
const ANALYSIS_CACHE_FILE = path.join(process.cwd(), 'analysis-cache.json');
const RESULTS_CACHE_FILE = process.env.RESULTS_CACHE_FILE || path.join(process.cwd(), 'results-cache.json');

const CACHE_VERSION = '3';

const SCRAPER_LOCK_FILE = path.join(process.cwd(), '.scraper-lock');

let isScraping = false;
let browserLaunchQueue = [];
let isBrowserLaunchInProgress = false;
const MAX_QUEUE_SIZE = 10;

async function launchBrowserWithQueue(browserOptions) {
  if (browserLaunchQueue.length >= MAX_QUEUE_SIZE) {
    throw new Error('Browser queue full, please try again later');
  }
  
  return new Promise((resolve, reject) => {
    browserLaunchQueue.push({ resolve, reject, browserOptions });
    processBrowserQueue();
  });
}

async function processBrowserQueue() {
  if (isBrowserLaunchInProgress || browserLaunchQueue.length === 0) {
    return;
  }
  
  isBrowserLaunchInProgress = true;
  const { resolve, reject, browserOptions } = browserLaunchQueue.shift();
  
  try {
    throw new Error('Puppeteer is not available');
    resolve(browser);
  } catch (err) {
    reject(err);
  } finally {
    isBrowserLaunchInProgress = false;
    processBrowserQueue();
  }
}

async function acquireScraperLock() {
  let attempts = 0;
  while (isScraping && attempts < 60) {
    console.log('Waiting for scraper to finish...');
    await sleep(5000);
    attempts++;
  }
  if (isScraping && attempts >= 60) {
    throw new Error('Scraper lock timeout - another process is running');
  }
  isScraping = true;
  try {
    fs.writeFileSync(SCRAPER_LOCK_FILE, new Date().toISOString());
  } catch (e) {}
}

function releaseScraperLock() {
  isScraping = false;
  try {
    if (fs.existsSync(SCRAPER_LOCK_FILE)) {
      fs.unlinkSync(SCRAPER_LOCK_FILE);
    }
  } catch (e) {}
}

async function withScraperLock(fn) {
  await acquireScraperLock();
  try {
    return await fn();
  } finally {
    releaseScraperLock();
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function safeRequestWithBackoff(fn, maxRetries = 3, baseDelay = 5000) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const isRateLimit = err.message.includes('429') || err.message.includes('rate limit');
      // Only a transient rate-limit failure is worth retrying. Previously any
      // other error matched neither branch and fell through to the next
      // iteration with no delay, so a permanent failure (such as the disabled
      // Puppeteer path) burned every attempt instantly before throwing.
      if (!isRateLimit || attempt >= maxRetries - 1) {
        throw err;
      }
      const delay = baseDelay * Math.pow(2, attempt);
      console.log(`Rate limited. Retrying in ${delay/1000}s... (attempt ${attempt + 1}/${maxRetries})`);
      await sleep(delay);
    }
  }
}

function loadCachedPredictions() {
  const refreshReasons = [];
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      
      if (data.matches && data.matches.length > 0) {
        const cacheDate = new Date(data.fetchTime || data.date);
        const now = new Date();
        const hoursOld = (now - cacheDate) / (1000 * 60 * 60);
        
        if (data.cacheVersion !== CACHE_VERSION) {
          refreshReasons.push('cache version ' + data.cacheVersion + ' != ' + CACHE_VERSION);
          data.isStale = true;
        }
        
        const MAX_CACHE_AGE_HOURS = 12;
        if (!data.isStale && hoursOld > MAX_CACHE_AGE_HOURS) {
          refreshReasons.push('cache is ' + hoursOld.toFixed(1) + 'h old (max ' + MAX_CACHE_AGE_HOURS + 'h)');
          data.isStale = true;
        }

        const todayStr = getLocalDateStr();
        if (!data.isStale && data.date && data.date !== todayStr && !(data.dates || []).includes(todayStr)) {
          refreshReasons.push('cache date ' + data.date + ' is not today (' + todayStr + ')');
          data.isStale = true;
        }
        
        if (refreshReasons.length) {
          console.log('[predictions-cache] Marking cache stale:', refreshReasons.join('; '));
        }

        return data;
      }
    }
  } catch (err) {
    console.error('Cache load error:', err);
  }
  return null;
}

function saveCachedPredictions(data) {
  try {
    data.fetchTime = new Date().toISOString();
    data.cacheVersion = CACHE_VERSION;
    fs.writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Cache save error:', err);
  }
}

function getAnalysisCache() {
  try {
    if (fs.existsSync(ANALYSIS_CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(ANALYSIS_CACHE_FILE, 'utf8'));
    }
  } catch (e) {}
  return {};
}

const RESULTS_CACHE_MAX_DAYS = 30;

function pruneResultsCache(results, maxDays = RESULTS_CACHE_MAX_DAYS) {
  if (!results || typeof results !== 'object') return {};
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - maxDays);
  const cutoffStr = cutoff.toISOString().split('T')[0];
  const pruned = {};
  for (const dateKey of Object.keys(results)) {
    // Keep only YYYY-MM-DD keys within the retention window
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey) && dateKey >= cutoffStr) {
      pruned[dateKey] = results[dateKey];
    }
  }
  return pruned;
}

function getResultsCache() {
  try {
    if (fs.existsSync(RESULTS_CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(RESULTS_CACHE_FILE, 'utf8'));
      return pruneResultsCache(data);
    }
  } catch (e) {}
  return {};
}

function saveResultsCache(results) {
  try {
    const existing = getResultsCache();
    const merged = pruneResultsCache({ ...existing, ...results });
    fs.writeFileSync(RESULTS_CACHE_FILE, JSON.stringify(merged, null, 2));
    const days = Object.keys(merged).length;
    console.log(`Results cache updated (${days} day(s), max ${RESULTS_CACHE_MAX_DAYS})`);
  } catch (err) {
    console.error('Results cache save error:', err);
  }
}

async function scrapeResultsForDate(dateStr) {
  console.log(`Scraping results for ${dateStr}...`);
  
  const url = `https://www.betexplorer.com/results/soccer/?date=${dateStr}`;
  let html;
  
  const tryAxios = async () => {
    const res = await axios.get(url, {
      timeout: 30000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    html = res.data;
    console.log(`Axios loaded results, length: ${html.length}`);
  };

  const tryPuppeteer = async () => {
    const browser = await launchBrowserWithQueue({
      headless: true, executablePath, args
    });
    try {
      const page = await browser.newPage();
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
      await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
      html = await page.content();
    } finally {
      await browser.close();
    }
  };

  await tryAxios().catch(async () => {
    console.log('Axios failed for results, trying Puppeteer...');
    await safeRequestWithBackoff(tryPuppeteer, 2, 5000).catch(err => {
      console.error('Puppeteer also failed for results:', err.message);
    });
  });

  if (!html) return {};
  
  const $ = getCheerio().load(html);
  const dateResults = {};
  let currentLeague = '';
  
  // Parse betexplorer results - track league headers
  $('.table-main tbody tr').each((i, el) => {
    const $row = $(el);
    
    // Check for league header row (th.h-text-left contains a.table-main__tournament)
    const leagueLink = $row.find('th.h-text-left a.table-main__tournament');
    if (leagueLink.length > 0) {
      currentLeague = leagueLink.text().trim();
      return;
    }
    
    const teamsEl = $row.find('td.table-main__tt a');
    const scoreEl = $row.find('td.table-main__result');
    
    if (teamsEl.length > 0) {
      const matchText = teamsEl.text().trim();
      const teamsMatch = matchText.replace(/<[^>]*>/g, '').match(/^(.+?)\s*[-–]\s*(.+)$/);
      
      if (teamsMatch) {
        const homeTeam = teamsMatch[1].trim();
        const awayTeam = teamsMatch[2].trim();
        const scoreText = scoreEl.text().trim();
        const scoreMatch = scoreText.match(/(\d+)\s*[-–:]\s*(\d+)/);
        
        if (scoreMatch && homeTeam && awayTeam) {
          const homeScore = parseInt(scoreMatch[1]);
          const awayScore = parseInt(scoreMatch[2]);
          // Skip postponed/cancelled matches
          if (!scoreText.includes('POSTP') && !scoreText.includes('CANCL') && !scoreText.includes('AWA')) {
            dateResults[`${homeTeam} - ${awayTeam}`] = { 
              home: homeScore, 
              away: awayScore,
              league: currentLeague
            };
          }
        }
      }
    }
  });
  
  console.log(`Found ${Object.keys(dateResults).length} results for ${dateStr}`);
  
  return dateResults;
}

function getCompletedResultDates(days = 3) {
  // Use a midday local date to avoid UTC/Lagos boundary errors around midnight.
  const today = new Date(getLocalDateStr() + 'T12:00:00');
  const dates = [];
  for (let offset = 1; offset <= days; offset++) {
    const date = new Date(today);
    date.setDate(date.getDate() - offset);
    dates.push(date.toISOString().slice(0, 10));
  }
  return dates;
}

async function scrapeRecentResults(days = 3) {
  const dates = getCompletedResultDates(days);
  const collected = {};

  // Fetch sequentially so the provider is not hit with parallel requests.
  for (const dateStr of dates) {
    const dateResults = await scrapeResultsForDate(dateStr);
    if (Object.keys(dateResults).length > 0) collected[dateStr] = dateResults;
  }

  if (Object.keys(collected).length > 0) {
    saveResultsCache(collected);
  } else {
    console.warn(`No completed results were collected for ${dates.join(', ')}`);
  }
  return collected;
}

// Retained for callers that explicitly request only yesterday's results.
async function scrapeYesterdayResults() {
  const [dateStr] = getCompletedResultDates(1);
  const dateResults = await scrapeResultsForDate(dateStr);
  if (Object.keys(dateResults).length > 0) saveResultsCache({ [dateStr]: dateResults });
  return dateResults;
}

function factorial(n) {
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

function poissonPmf(k, lambda) {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  return Math.exp(-lambda) * Math.pow(lambda, k) / factorial(k);
}

// P(X >= k) for X ~ Poisson(lambda)
function poissonTail(k, lambda) {
  if (lambda <= 0) return k <= 0 ? 1 : 0;
  let s = 0;
  for (let i = 0; i <= k - 1; i++) s += poissonPmf(i, lambda);
  return 1 - s;
}

// Fit lambda for total goals from over-lines (P(X>=2), P(X>=3), P(X>=4)).
function fitTotalLambda(tailTargets) {
  let best = 2.5;
  let bestErr = Infinity;
  for (let lam = 0.5; lam <= 6.001; lam += 0.01) {
    let err = 0;
    for (const t of tailTargets) err += Math.pow(poissonTail(t.k, lam) - t.p, 2);
    if (err < bestErr) { bestErr = err; best = lam; }
  }
  return best;
}

// GG2+ = both teams score 2+ goals each (e.g. 2-2, 2-3, 3-2).
// Statarea exposes only total-goal over-lines plus BTTS, so we fit a Poisson
// total lambda, split it between home/away from the 1X2 spread, and compute
// P(home>=2) * P(away>=2).
function estimateGg2Plus(over15, over25, over35, prob1, prob2) {
  if (over15 <= 0 || over25 <= 0) return 0;
  const targets = [{ k: 2, p: over15 / 100 }, { k: 3, p: over25 / 100 }];
  if (over35 > 0) targets.push({ k: 4, p: over35 / 100 });
  const lam = fitTotalLambda(targets);
  let share = 0.5 + (prob1 - prob2) / 400;
  share = Math.max(0.35, Math.min(0.65, share));
  const lamh = lam * share;
  const lama = lam * (1 - share);
  const pBoth2 = poissonTail(2, lamh) * poissonTail(2, lama);
  return Math.round(pBoth2 * 100);
}

function halfDrawProbability(lambda, share) {
  const perTeam = lambda * share / 2;
  let probability = 0;
  for (let goals = 0; goals <= 15; goals++) {
    const pmf = poissonPmf(goals, perTeam);
    probability += pmf * pmf;
  }
  return probability;
}

function halfRaceProbabilities(lambda, share) {
  const firstLambda = lambda * share;
  const secondLambda = lambda * (1 - share);
  let first = 0;
  let second = 0;
  let tie = 0;
  for (let firstGoals = 0; firstGoals <= 15; firstGoals++) {
    const firstPmf = poissonPmf(firstGoals, firstLambda);
    for (let secondGoals = 0; secondGoals <= 15; secondGoals++) {
      const combined = firstPmf * poissonPmf(secondGoals, secondLambda);
      if (firstGoals > secondGoals) first += combined;
      else if (secondGoals > firstGoals) second += combined;
      else tie += combined;
    }
  }
  return { first: first, second: second, tie: tie };
}

function estimateHighestScoringHalf(over15, over25, over35, htDraw) {
  if (over25 <= 0 || htDraw <= 0) return null;
  const targets = [{ k: 2, p: over15 / 100 }, { k: 3, p: over25 / 100 }];
  if (over35 > 0) targets.push({ k: 4, p: over35 / 100 });
  const lambda = fitTotalLambda(targets);
  const targetDraw = htDraw / 100;
  let bestShare = 0.4;
  let bestError = Infinity;
  for (let share = 0.15; share <= 0.55001; share += 0.01) {
    const error = Math.abs(halfDrawProbability(lambda, share) - targetDraw);
    if (error < bestError) {
      bestError = error;
      bestShare = Number(share.toFixed(2));
    }
  }
  const race = halfRaceProbabilities(lambda, bestShare);
  if (race.second < 0.55 || race.second - race.first < 0.05) return null;
  return {
    pick: '2H',
    label: '2nd Half',
    prob: Number(race.second.toFixed(3)),
    margin: Number((race.second - race.first).toFixed(3)),
    firstHalfShare: bestShare,
    firstHalfExp: Number((lambda * bestShare).toFixed(2)),
    secondHalfExp: Number((lambda * (1 - bestShare)).toFixed(2)),
    p1: Number(race.first.toFixed(3)),
    p2: Number(race.second.toFixed(3)),
    tie: Number(race.tie.toFixed(3)),
    fitErr: Number(bestError.toFixed(5)),
    totalExp: Number(lambda.toFixed(2)),
    referenceFirstHalfProb: targetDraw,
    reason: `Expected ${lambda.toFixed(1)} goals, split ${(lambda * bestShare).toFixed(1)} in the 1st half vs ${(lambda * (1 - bestShare)).toFixed(1)} in the 2nd. The 2nd half wins the half race ${(race.second * 100).toFixed(0)}% of the time.`
  };
}

// HT/FT (half-time/full-time): combine the HT 1X2 and FT 1X2 into the single
// most likely diagonal or swing combo. Diagonal combos (HT = FT) are far more
// likely, so they get a probability boost over swings like 1/X.
function bestHtftCombo(ht1, htX, ht2, prob1, probX, prob2) {
  const ht = { '1': ht1, 'X': htX, '2': ht2 };
  const ft = { '1': prob1, 'X': probX, '2': prob2 };
  const candidates = [];
  const pairs = [
    ['1', '1'], ['X', 'X'], ['2', '2'],
    ['1', 'X'], ['X', '1'], ['2', 'X'], ['X', '2'],
    ['1', '2'], ['2', '1']
  ];
  for (const [h, f] of pairs) {
    const hp = ht[h];
    const fp = ft[f];
    if (hp < 1 || fp < 1) continue;
    const diagonal = h === f;
    const swing = (h === '1' && f === '2') || (h === '2' && f === '1');
    if (swing && (hp < 70 || fp < 70)) continue;
    const minLeg = Math.min(hp, fp);
    const prob = diagonal ? Math.round(minLeg) : Math.round(minLeg * 0.8);
    if (prob < 40) continue;
    candidates.push({ tip: `${h}/${f}`, probability: prob, score: prob + (diagonal ? 8 : 0) });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return { tip: candidates[0].tip, probability: candidates[0].probability };
}

async function scrapeDate(dateStr, retryCount = 0) {
  const url = `${STATAREA_URL}/date/${dateStr}`;
  let html;
  
  console.log(`Scraping predictions for ${dateStr}...`);

  const tryAxios = async () => {
    const res = await axios.get(url, {
      timeout: 30000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    });
    html = res.data;
    console.log(`Axios loaded page for ${dateStr}, length: ${html.length}`);
  };

  const tryPuppeteer = async () => {
    const browser = await launchBrowserWithQueue({
      headless: true, executablePath, args
    });
    try {
      const page = await browser.newPage();
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
      await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector('.match', { timeout: 15000 }).catch(() => {});
      html = await page.content();
      console.log(`Puppeteer loaded page for ${dateStr}`);
    } finally {
      await browser.close();
    }
  };

  await tryAxios().catch(async () => {
    console.log(`Axios failed for ${dateStr}, trying Puppeteer...`);
    try {
      await safeRequestWithBackoff(tryPuppeteer, 2, 5000);
    } catch (err) {
      console.error(`Puppeteer also failed for ${dateStr}:`, err.message);
      html = '';
    }
  });

  const $ = getCheerio().load(html);
  let matches = [];
  const fallbackMatches = [];
  let over25Matches = [];
  let over15Matches = [];
  let under25Matches = [];
  let bttsMatches = [];
  let bttsNoMatches = [];
  let htftMatches = [];
  let gg2PlusMatches = [];
  let hshMatches = [];
  
  const matchElements = $('.match');
  console.log(`Found ${matchElements.length} match elements for ${dateStr}`);

  let matchId = 0, over25Id = 0, over15Id = 0, under25Id = 0, bttsId = 0, bttsNoId = 0, htftId = 0, gg2Id = 0, hshId = 0;
  
  matchElements.each((i, el) => {
    const $match = $(el);
    const time = $match.find('.date').text().trim();
    const homeTeam = $match.find('.hostteam .name').text().trim();
    const awayTeam = $match.find('.guestteam .name').text().trim();
    
    // Simple score parsing
    const scoreEl = $match.find('.score');
    let score = null;
    if (scoreEl.length > 0) {
      const scoreText = scoreEl.text().trim();
      const scoreMatch = scoreText.match(/(\d+)\s*[-–]\s*(\d+)/);
      if (scoreMatch) {
        score = {
          home: parseInt(scoreMatch[1]),
          away: parseInt(scoreMatch[2])
        };
      }
    }
    
    const allValues = $match.find('.value');
    let prob1 = 0, probX = 0, prob2 = 0, over25 = 0, under25 = 0, over15 = 0, under15 = 0, gg = 0, ng = 0, over35 = 0, ht1 = 0, htX = 0, ht2 = 0;
    
    const valueData = [];
    allValues.each((vi, vel) => {
      const cls = $(vel).attr('class') || '';
      const txt = $(vel).text().trim();
      valueData.push({ cls, txt });
    });
    
    // Logic from original file (simplified for brevity but preserving core logic)
    const rValues = valueData.filter(v => v.cls.includes('r') && !v.cls.includes('b') && !v.cls.includes('o') && !v.cls.includes('g'));
    if (rValues.length >= 3) {
      prob1 = parseInt(rValues[0].txt) || 0;
      probX = parseInt(rValues[1].txt) || 0;
      prob2 = parseInt(rValues[2].txt) || 0;
    }
    
    const oValues = valueData.filter(v => v.cls.includes('o'));
    const bValues = valueData.filter(v => v.cls.includes('b'));
    
    if (oValues.length >= 3) {
      over15 = parseInt(oValues[0].txt) || 0;
      over25 = parseInt(oValues[1].txt) || 0;
      over35 = parseInt(oValues[2].txt) || 0;
    } else if (oValues.length >= 2) {
      over15 = parseInt(oValues[0].txt) || 0;
      over25 = parseInt(oValues[1].txt) || 0;
    } else if (oValues.length === 1) {
      over15 = parseInt(oValues[0].txt) || 0;
      over25 = Math.max(0, over15 - 20);
    }

    // Under cells: Statarea marks them with a bare 'u' class token followed by
    // the value (e.g. 'u44'). A substring match is unreliable because every
    // cell class contains 'u' (e.g. 'value b37'). Prefer the explicit value
    // (quality); fall back to complement of the over line so the under market
    // still works if the markup only exposes over cells.
    const uValues = valueData.filter(v => (v.cls.match(/\S+/g) || []).some(t => /^u\d{1,2}$/.test(t)));
    if (uValues.length >= 2) {
      under15 = parseInt(uValues[0].txt) || 0;
      under25 = parseInt(uValues[1].txt) || 0;
    } else if (uValues.length === 1) {
      under15 = parseInt(uValues[0].txt) || 0;
      under25 = Math.max(0, under15 - 20);
    } else {
      if (over15 > 0) under15 = Math.max(0, 100 - over15);
      if (over25 > 0) under25 = Math.max(0, 100 - over25);
    }
    
    if (bValues.length >= 3) {
      ht1 = parseInt(bValues[0].txt) || 0;
      htX = parseInt(bValues[1].txt) || 0;
      ht2 = parseInt(bValues[2].txt) || 0;
    } else if (bValues.length === 2) {
      ht1 = parseInt(bValues[0].txt) || 0;
      htX = parseInt(bValues[1].txt) || 0;
    }

    const gValues = valueData.filter(v => v.cls.includes('g'));
    if (gValues.length >= 2) {
      gg = parseInt(gValues[0].txt) || 0;
      ng = parseInt(gValues[1].txt) || 0;
    } else if (gValues.length === 1) {
      gg = parseInt(gValues[0].txt) || 0;
      ng = 0;
    }

    // OTS column is immediately after BTS column
    // Based on statarea format: values 12,13 = BTS (gg, ng), values 14,15,16 = OTS
    // OTS = "One Team Scores" = probability that NOT both teams score = BTTS NO
    // The second BTS value (ng) represents OTS
    let ots = ng; // OTS is the second value in BTS column (ng probability)

    const bestProb = Math.max(prob1, probX, prob2);
    let bestPick = '';
    let finalProb = bestProb;
    if (prob1 >= probX && prob1 >= prob2) bestPick = '1';
    else if (probX >= prob1 && probX >= prob2) bestPick = 'X';
    else bestPick = '2';

    if (bestPick === '1' && bestProb < 70) {
      bestPick = '1X';
    } else if (bestPick === '2' && bestProb < 70) {
      bestPick = 'X2';
    }

    const leagueInfo = detectLeague(homeTeam);

     if (homeTeam && awayTeam && finalProb >= 65) {
      matches.push({
        id: matchId++,
        league: leagueInfo.league,
        country: leagueInfo.country,
        time: time,
        match: `${homeTeam} - ${awayTeam}`,
        probabilities: { homeWin: prob1, draw: probX, awayWin: prob2 },
        tip: bestPick,
        probability: finalProb,
        date: dateStr,
        score: score
      });
    } else if (homeTeam && awayTeam && finalProb >= 60) {
      fallbackMatches.push({
        id: matchId++,
        league: leagueInfo.league,
        country: leagueInfo.country,
        time: time,
        match: `${homeTeam} - ${awayTeam}`,
        probabilities: { homeWin: prob1, draw: probX, awayWin: prob2 },
        tip: bestPick,
        probability: finalProb,
        date: dateStr,
        score: score
      });
    }

    if (homeTeam && awayTeam && over25 >= 70) {
      over25Matches.push({
        id: over25Id++,
        league: leagueInfo.league,
        country: leagueInfo.country,
        time: time,
        match: `${homeTeam} - ${awayTeam}`,
        probabilities: { over25: over25, under25: under25 },
        tip: 'Over 2.5',
        probability: over25,
        date: dateStr,
        score: score
      });
    }

    if (homeTeam && awayTeam && over15 >= 80) {
      over15Matches.push({
        id: over15Id++,
        league: leagueInfo.league,
        country: leagueInfo.country,
        time: time,
        match: `${homeTeam} - ${awayTeam}`,
        probabilities: { over15: over15, under15: under15 },
        tip: 'Over 1.5',
        probability: over15,
        date: dateStr,
        score: score
      });
    }

    if (homeTeam && awayTeam && under25 >= 65) {
      under25Matches.push({
        id: under25Id++,
        league: leagueInfo.league,
        country: leagueInfo.country,
        time: time,
        match: `${homeTeam} - ${awayTeam}`,
        probabilities: { under25: under25, over25: over25 },
        tip: 'Under 2.5',
        probability: under25,
        date: dateStr,
        score: score
      });
    }
     
      // BTTS YES - use the raw BTS probability (gg value)
      if (homeTeam && awayTeam && gg >= 55) {
       bttsMatches.push({
         id: bttsId++,
         league: leagueInfo.league,
         country: leagueInfo.country,
         time: time,
         match: `${homeTeam} - ${awayTeam}`,
         probabilities: { bttsYes: gg, bttsNo: ng, ots: ots },
         tip: 'BTTS YES',
         probability: gg,
         date: dateStr,
         score: score
       });
     }

      // BTTS NO - based on OTS (One Team Scores / No Both Teams To Score)
      // OTS is immediately after BTS column (h class)
      if (homeTeam && awayTeam && ots >= 60) {
        bttsNoMatches.push({
          id: bttsNoId++,
          league: leagueInfo.league,
          country: leagueInfo.country,
          time: time,
          match: `${homeTeam} - ${awayTeam}`,
          probabilities: { bttsYes: gg, bttsNo: ng, ots: ots },
          tip: 'BTTS NO',
          probability: ots,
          date: dateStr,
          score: score
        });
      }

      if (homeTeam && awayTeam && ht1 + htX + ht2 > 0 && prob1 + probX + prob2 > 0) {
        const combo = bestHtftCombo(ht1, htX, ht2, prob1, probX, prob2);
        if (combo) {
          htftMatches.push({
            id: htftId++,
            league: leagueInfo.league,
            country: leagueInfo.country,
            time: time,
            match: `${homeTeam} - ${awayTeam}`,
            probabilities: { htHome: ht1, htDraw: htX, htAway: ht2, homeWin: prob1, draw: probX, awayWin: prob2, comboProb: combo.probability },
            tip: combo.tip,
            probability: combo.probability,
            date: dateStr,
            score: score,
            source: 'statarea.com'
          });
        }
      }

      if (homeTeam && awayTeam && gg >= 50 && over35 >= 40) {
        const gg2Prob = estimateGg2Plus(over15, over25, over35, prob1, prob2);
        if (gg2Prob >= 15) {
          gg2PlusMatches.push({
            id: gg2Id++,
            league: leagueInfo.league,
            country: leagueInfo.country,
            time: time,
            match: `${homeTeam} - ${awayTeam}`,
            probabilities: { over15: over15, over25: over25, over35: over35, bttsYes: gg, bttsNo: ng },
            tip: 'GG2+',
            probability: gg2Prob,
            date: dateStr,
            score: score,
            source: 'statarea.com'
          });
        }
      }

      if (homeTeam && awayTeam && htX > 0 && over15 >= 60 && over25 >= 40) {
        const hsh = estimateHighestScoringHalf(over15, over25, over35, htX);
        if (hsh) {
          hshMatches.push({
            id: hshId++,
            league: leagueInfo.league,
            country: leagueInfo.country,
            time: time,
            match: `${homeTeam} - ${awayTeam}`,
            probabilities: { over15: over15, over25: over25, over35: over35, htDraw: htX },
            tip: '2nd Half',
            probability: Math.round(hsh.prob * 100),
            avgGoals: hsh.totalExp,
            date: dateStr,
            score: score,
            hsh: hsh,
            source: 'statarea.com'
          });
        }
      }
    });

  if (matches.length < 6 && fallbackMatches.length > 0) {
    console.log(`Only ${matches.length} matches with 65%+, adding ${fallbackMatches.length} matches with 60-64%`);
    matches.push(...fallbackMatches);
  }
  
  // Deduplicate within each Statarea section (same match may appear in multiple
  // sections). Each category uses its own key set so a fixture can legitimately
  // appear in several markets (1X2 + Over 2.5 + BTTS + HT/FT + GG2+).
  const makeDeduper = () => {
    const seenKeys = new Set();
    return (arr) => arr.filter(m => {
      const key = normalizeMatchKey(m.match, m.date);
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    });
  };
  matches = makeDeduper()(matches);
  over25Matches = makeDeduper()(over25Matches);
  over15Matches = makeDeduper()(over15Matches);
  under25Matches = makeDeduper()(under25Matches);
  bttsMatches = makeDeduper()(bttsMatches);
  bttsNoMatches = makeDeduper()(bttsNoMatches);
  htftMatches = makeDeduper()(htftMatches);
  gg2PlusMatches = makeDeduper()(gg2PlusMatches);
  hshMatches = makeDeduper()(hshMatches);
  
  return { matches, over25Matches, over15Matches, under25Matches, bttsMatches, bttsNoMatches, htftMatches, gg2PlusMatches, hshMatches };
}

const PROSOCCER_BASE_URL = 'https://www.prosoccer.gr/en/football/predictions';
const PROSOCCER_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function getProSoccerUrl(dateStr) {
  const dateObj = new Date(dateStr + 'T12:00:00');
  return PROSOCCER_BASE_URL + '/' + PROSOCCER_WEEKDAYS[dateObj.getDay()] + '.html';
}

function getProSoccerCandidateUrls(dateStr) {
  const primary = getProSoccerUrl(dateStr);
  return [primary, ...PROSOCCER_WEEKDAYS
    .map(day => PROSOCCER_BASE_URL + '/' + day + '.html')
    .filter(url => url !== primary)];
}

const MONTH_NAMES = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12
};

function parseProSoccerDateFromTitle(title) {
  const text = String(title || '');
  const named = text.match(/(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/i);
  if (named) {
    const day = named[1].padStart(2, '0');
    const month = String(MONTH_NAMES[named[2].toLowerCase()]).padStart(2, '0');
    return `${named[3]}-${month}-${day}`;
  }
  const iso = text.match(/(\d{4}-\d{2}-\d{2})/);
  return iso ? iso[1] : null;
}

function extractProSoccerDate($) {
  const headings = $('h1, h2, title').map((i, el) => $(el).text()).get().join(' ');
  const fromHeading = parseProSoccerDateFromTitle(headings);
  if (fromHeading) return fromHeading;
  const scriptSources = $('script[src*="more_info_"]').map((i, el) => $(el).attr('src') || '').get().join(' ');
  return parseProSoccerDateFromTitle(scriptSources);
}

function parseProSoccerPage(html, expectedDate) {
  const $ = getCheerio().load(html);
  const actualDate = extractProSoccerDate($);
  if (!actualDate) {
    console.warn('ProSoccer: could not determine page date; skipping');
    return { actualDate: null, matches: [] };
  }
  if (expectedDate && actualDate !== expectedDate) {
    console.log(`ProSoccer page date mismatch: expected ${expectedDate}, page shows ${actualDate}. Skipping`);
    return { actualDate, matches: [] };
  }

  const matches = [];
  let matchId = 0;

  $('#tblPredictions tbody tr').each((i, row) => {
    const $row = $(row);
    const tds = $row.find('td');
    if (tds.length < 7) return;

    const time = $(tds[1]).text().trim();
    const matchText = $(tds[2]).text().trim();
    const parts = matchText.replace(/\u00a0/g, ' ').split(' - ');
    if (parts.length < 2) return;
    const homeTeam = parts[0].trim();
    const awayTeam = parts[1].trim();
    if (!homeTeam || !awayTeam) return;

    const prob1 = parseInt($(tds[3]).text().trim()) || 0;
    const probX = parseInt($(tds[4]).text().trim()) || 0;
    const prob2 = parseInt($(tds[5]).text().trim()) || 0;

    const tipEl = $(tds[6]).find('.sctip');
    let tip = '';
    if (tipEl.hasClass('tip_p1')) tip = '1';
    else if (tipEl.hasClass('tip_pX')) tip = 'X';
    else if (tipEl.hasClass('tip_p2')) tip = '2';
    if (!tip) return;

    const tipProb = tip === '1' ? prob1 : tip === 'X' ? probX : prob2;
    if (tipProb <= 60) return;

    const leagueInfo = detectLeague(homeTeam);
    const matchLabel = `${homeTeam} - ${awayTeam}`;

    let finalTip = tip;
    let finalProb = tipProb;
    if (tipProb < 70) {
      if (tip === '1') { finalTip = '1X'; }
      else if (tip === '2') { finalTip = 'X2'; }
    }

    matches.push({
      id: matchId++,
      source: 'prosoccer',
      league: leagueInfo.league,
      country: leagueInfo.country,
      time: time,
      match: matchLabel,
      probabilities: { homeWin: prob1, draw: probX, awayWin: prob2 },
      tip: finalTip,
      probability: finalProb,
      date: actualDate,
      score: null
    });
  });

  console.log(`ProSoccer: ${matches.length} matches with >60% confidence for ${actualDate}`);
  return { actualDate, matches };
}

async function scrapeProSoccerDate(dateStr) {
  console.log(`Scraping ProSoccer predictions for ${dateStr}...`);

  for (const url of getProSoccerCandidateUrls(dateStr)) {
    let html;
    try {
      const res = await axios.get(url, {
        timeout: 30000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });
      html = res.data;
    } catch (err) {
      console.error(`ProSoccer fetch failed for ${url}:`, err.message);
      continue;
    }

    const { actualDate, matches } = parseProSoccerPage(html, dateStr);
    if (actualDate === dateStr) return matches;
  }

  console.warn(`ProSoccer: no page matched ${dateStr}; skipping`);
  return [];
}

function parseBetexplorerStreaks(html, streakType = 'win') {
  const matches = [];
  const $ = getCheerio().load(html);
  
  let streakLabel;
  if (streakType === 'loss') streakLabel = 'Back To Back Losses';
  else if (streakType === 'draw') streakLabel = 'Back To Back Draws';
  else streakLabel = 'Back To Back Wins';

  const today = getLocalDateStr();
  
  const tableRows = $('.table-main tbody tr');
  
  console.log(`Found ${tableRows.length} table rows for ${streakType} streaks`);
  
  tableRows.each((i, row) => {
    const $row = $(row);
    const cells = $row.find('td');
    if (cells.length < 4) return;
    
    const teamCell = $(cells[1]);
    const streakCell = $(cells[2]);
    const nextMatchCell = $(cells[3]);
    
    let team = teamCell.text().trim();
    const streakText = streakCell.text().trim();
    const streak = parseInt(streakText) || 0;
    const nextMatch = nextMatchCell.text().trim();
    
    let nextMatchDate = today;
    const nextMatchDateMatch = nextMatch.match(/(\d{2})\.(\d{2})\.(\d{4})/);
    if (nextMatchDateMatch) {
      const day = nextMatchDateMatch[1];
      const month = nextMatchDateMatch[2];
      const year = nextMatchDateMatch[3];
      nextMatchDate = `${year}-${month}-${day}`;
    }
    
    if (team && streak >= 2) {
       let prob = Math.min(streak * 10, 95);
       let probs = { homeWin: 0, draw: 0, awayWin: 0 };
       
       if (streakType === 'draw') probs.draw = prob;
       else if (streakType === 'loss') probs.awayWin = prob;
       else probs.homeWin = prob;

       const isHomeTeam = nextMatch.toLowerCase().includes(team.toLowerCase().split(' ')[0].toLowerCase());
       
       matches.push({
         id: matches.length,
         league: 'Various',
         country: '',
         time: '',
         match: team,
         nextMatch: nextMatch,
         nextMatchDate: nextMatchDate,
         probabilities: probs,
         tip: `${streakLabel}: ${streak}`,
         probability: prob,
         date: nextMatchDate,
         streak: streak,
         isHome: isHomeTeam
       });
    }
  });
  
  console.log(`Parsed ${matches.length} ${streakType} streak matches`);
  return matches;
}

async function scrapeTeamToScore(type, retryCount = 0) {
  const urlMap = {
    score: 'https://www.betexplorer.com/football/streaks/teams-to-score-both-halves/',
    score2: 'https://www.betexplorer.com/football/streaks/teams-to-score-2-plus/'
  };
  const url = urlMap[type];
  if (!url) return [];

  const label = type === 'score' ? 'Team to Score' : 'Team to Score 2+';
  console.log(`Scraping ${label}...`);
  
  const scrape = async () => {
    const browser = await launchBrowserWithQueue({
      executablePath: executablePath,
      headless: true,
      args: args
    });
    try {
      const page = await browser.newPage();
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
      await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
      
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('.table-main', { timeout: 15000 }).catch(() => {});
      await sleep(3000);
      
      const html = await page.content();
      fs.writeFileSync(`debug_teamtoscore_${type}.html`, html);
      return parseTeamToScore(html, type);
    } finally {
      await browser.close();
    }
  };

  try {
    return await safeRequestWithBackoff(scrape, 3, 5000);
  } catch (err) {
    console.error(`Error scraping ${label}:`, err.message);
    return [];
  }
}

function parseTeamToScore(html, type) {
  const matches = [];
  const $ = getCheerio().load(html);
  const tableRows = $('.table-main tbody tr');
  
  console.log(`Found ${tableRows.length} table rows for team to score ${type}`);
  
  const today = getLocalDateStr();
  
  tableRows.each((i, row) => {
    const $row = $(row);
    const cells = $row.find('td');
    if (cells.length < 3) return;
    
    const teamCell = $(cells[1]);
    const streakCell = $(cells[2]);
    const nextMatchCell = $(cells[3]);
    
    const team = teamCell.text().trim();
    const streak = parseInt(streakCell.text().trim()) || 0;
    const nextMatch = nextMatchCell.text().trim();
    
    let nextMatchDate = today;
    const nextMatchDateMatch = nextMatch.match(/(\d{2})\.(\d{2})\.(\d{4})/);
    if (nextMatchDateMatch) {
      const day = nextMatchDateMatch[1];
      const month = nextMatchDateMatch[2];
      const year = nextMatchDateMatch[3];
      nextMatchDate = `${year}-${month}-${day}`;
    }
    
    const minStreak = type === 'score' ? 3 : 2;
    if (team && streak >= minStreak) {
      const prob = Math.min(streak * 12, 90);
      matches.push({
        id: matches.length,
        league: 'Various',
        country: '',
        time: '',
        match: team,
        nextMatch: nextMatch,
        nextMatchDate: nextMatchDate,
        probabilities: { homeWin: 0, draw: 0, awayWin: 0 },
        tip: type === 'score' ? `Scored in last ${streak} matches` : `Scored 2+ in last ${streak} matches`,
        probability: prob,
        date: nextMatchDate,
        streak: streak,
        isHome: true
      });
    }
  });
  
  console.log(`Parsed ${matches.length} team to score ${type} matches`);
  return matches;
}

function calculateTeamToScore(matches, winstreakMatches) {
  const teamToScore = [];
  const teamToScore2Plus = [];
  const teamMap = new Map();
  
  for (const match of matches) {
    if (!match.date || !match.match) continue;
    
    const parts = match.match.split(' - ');
    if (parts.length !== 2) continue;
    
    const homeTeam = parts[0].trim();
    const awayTeam = parts[1].trim();
    
    // For BTTS matches, we don't have homeWin/awayWin/draw probabilities in the same way.
    // Instead, we can use the BTTS probability as a base for both teams scoring.
    // However, note that the BTTS matches are those where both teams are expected to score.
    // We'll set a base probability for each team to score based on the BTTS probability.
    const bttsProb = match.probabilities?.bttsYes || 0;
    // We'll assume that if BTTS is likely, each team has at least a reasonable chance to score.
    // We can set the base scoring probability for each team to be the BTTS probability (since both need to score for BTTS to hit).
    // But note: we want the probability that the team scores (not necessarily that both score).
    // However, without separate home/away scoring probabilities, we'll use BTTS as a proxy for both.
    // Alternatively, we could use the BTTS probability to adjust a base 50/50.
    // Let's set base score probability for each team to be: 50 + (bttsProb - 50) * 0.5, so that if BTTS is 100, each team gets 75.
    // But note: the BTTS probability is the probability that both teams score.
    // We don't have the individual team scoring probabilities from the BTTS data.
    // Since we are only using BTTS matches, we'll assume that the BTTS probability is a good indicator that both teams will score.
    // We'll set the scoring probability for each team to be at least the BTTS probability (but capped) and adjust by streaks.
    // However, the existing logic uses homeTotalProb and awayTotalProb which are derived from homeWin, draw, awayWin.
    // We don't have those for BTTS matches. So we need to change the approach.
    
    // Let's change: for BTTS matches, we'll set the base scoring probability for each team to be the BTTS probability (since BTTS means both score).
    // But note: the BTTS probability is for both scoring, so the chance that a particular team scores is actually higher than the BTTS probability.
    // However, without more data, we'll use the BTTS probability as the base for each team's scoring probability.
    // We'll then adjust by win streaks.
    
    const baseScoreProb = bttsProb; // This is the probability that both teams score, so for each team, the chance they score is at least this.
    
    const homeStreak = winstreakMatches.find(m => 
      m.nextMatch && (m.nextMatch.includes(homeTeam) || m.match === homeTeam)
    );
    const awayStreak = winstreakMatches.find(m => 
      m.nextMatch && (m.nextMatch.includes(awayTeam) || m.match === awayTeam)
    );
    
    let homeScoreProb = baseScoreProb;
    let awayScoreProb = baseScoreProb;
    
    // Adjust by win streaks: if a team is on a winning streak, they are more likely to score.
    if (homeStreak?.streak) {
      homeScoreProb = Math.min(homeScoreProb + homeStreak.streak * 3, 90);
    }
    if (awayStreak?.streak) {
      awayScoreProb = Math.min(awayScoreProb + awayStreak.streak * 3, 90);
    }
    
    const key1 = `${homeTeam}|${match.date}`;
    if (!teamMap.has(key1) || teamMap.get(key1).prob < homeScoreProb) {
      teamMap.set(key1, {
        team: homeTeam,
        match: match.match,
        nextMatch: match.match,
        nextMatchDate: match.date,
        time: match.time,
        league: match.league,
        country: match.country,
        probability: Math.round(homeScoreProb),
        streak: homeStreak?.streak ? `Scored in last ${homeStreak.streak} matches` : 'Good scoring form',
        isHome: true
      });
    }
    
    const key2 = `${awayTeam}|${match.date}`;
    if (!teamMap.has(key2) || teamMap.get(key2).prob < awayScoreProb) {
      teamMap.set(key2, {
        team: awayTeam,
        match: match.match,
        nextMatch: match.match,
        nextMatchDate: match.date,
        time: match.time,
        league: match.league,
        country: match.country,
        probability: Math.round(awayScoreProb),
        streak: awayStreak?.streak ? `Scored in last ${awayStreak.streak} matches` : 'Good scoring form',
        isHome: false
      });
    }
  }
  
  const allTeams = Array.from(teamMap.values());
  
  const teamToScoreResult = allTeams
    .filter(t => t.probability >= 55)
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 50)
    .map((t, i) => ({ ...t, id: i }));
  
  // Team to Score 2+: teams from Team to Score with winning streak > 4
  const teamToScore2PlusResult = teamToScoreResult
    .filter(t => {
      // Extract streak number from streak string like "Scored in last X matches"
      const streakMatch = t.streak.match(/Scored in last (\d+) matches/);
      if (streakMatch) {
        const streakNum = parseInt(streakMatch[1]);
        return streakNum > 4;
      }
      return false; // "Good scoring form" or other non-streak descriptions don't qualify
    })
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 30)
    .map((t, i) => ({ 
      ...t, 
      id: i,
      streak: t.probability >= 80 ? `Scored 2+ in recent matches` : 'High scoring potential'
    }));
  
  const uniqueTeamToScore = [...new Map(teamToScoreResult.map(m => [m.match, m])).values()];
  const uniqueTeamToScore2Plus = [...new Map(teamToScore2PlusResult.map(m => [m.match, m])).values()];
  
  console.log(`Calculated ${uniqueTeamToScore.length} Team to Score matches`);
  console.log(`Calculated ${uniqueTeamToScore2Plus.length} Team to Score 2+ matches`);
  
  return { teamToScore: uniqueTeamToScore, teamToScore2Plus: uniqueTeamToScore2Plus };
}

async function scrapeStreak(type, retryCount = 0) {
  const urlMap = {
    win: 'https://www.betexplorer.com/football/streaks/wins/',
    loss: 'https://www.betexplorer.com/football/streaks/losses/',
    draw: 'https://www.betexplorer.com/football/streaks/draws/'
  };
  const url = urlMap[type];
  if (!url) return [];

  console.log(`Scraping ${type} streaks...`);
  let html;
  
  const tryAxios = async () => {
    const res = await axios.get(url, {
      timeout: 30000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    html = res.data;
    console.log(`Axios loaded streaks ${type}, length: ${html.length}`);
  };

  const tryPuppeteer = async () => {
    const browser = await launchBrowserWithQueue({
      executablePath, headless: true, args
    });
    try {
      const page = await browser.newPage();
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
      await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('.table-main', { timeout: 15000 }).catch(() => {});
      await sleep(3000);
      html = await page.content();
    } finally {
      await browser.close();
    }
  };

  await tryAxios().catch(async () => {
    console.log(`Axios failed for streaks ${type}, trying Puppeteer...`);
    await safeRequestWithBackoff(tryPuppeteer, 2, 5000).catch(err => {
      console.error(`Puppeteer failed for streaks ${type}:`, err.message);
    });
  });

  if (!html) return [];
  return parseBetexplorerStreaks(html, type);
}

async function fetchAndCachePredictions() {
  return withScraperLock(async () => {
    const dateRange = getDateRange();
    console.log('Fetching predictions for dates:', dateRange);
    
    console.log('Scraping recent completed results (three-day recovery window)...');
    await scrapeRecentResults();
    
    const allMatches = [];
    const allOver25 = [];
    const allOver15 = [];
    const allUnder25 = [];
    const allBtts = [];
    const allBttsNo = [];
    const allHtft = [];
    const allGg2 = [];
    const allHsh = [];
    
    for (const dateStr of dateRange) {
      const data = await scrapeDate(dateStr);
      allMatches.push(...data.matches);
      allOver25.push(...data.over25Matches);
      allOver15.push(...data.over15Matches);
      allUnder25.push(...(data.under25Matches || []));
      allBtts.push(...data.bttsMatches);
      allBttsNo.push(...data.bttsNoMatches);
      allHtft.push(...(data.htftMatches || []));
      allGg2.push(...(data.gg2PlusMatches || []));
      allHsh.push(...(data.hshMatches || []));
      await sleep(3000);
    }
    
    // Scrape ProSoccer for additional 1X2 predictions with >70% confidence
    console.log('Scraping ProSoccer predictions...');
    const statareaKeys = new Set(allMatches.map(m => normalizeMatchKey(m.match, m.date)));
    const proSoccerAll = [];
    const dateRangeSet = new Set(dateRange);
    for (const dateStr of dateRange) {
      const proMatches = await scrapeProSoccerDate(dateStr);
      for (const pm of proMatches) {
        // Only include matches whose date is within our expected range
        if (!dateRangeSet.has(pm.date)) continue;
        const key = normalizeMatchKey(pm.match, pm.date);
        if (!statareaKeys.has(key)) {
          proSoccerAll.push(pm);
          statareaKeys.add(key);
        }
      }
      await sleep(2000);
    }
    if (proSoccerAll.length > 0) {
      console.log(`Adding ${proSoccerAll.length} unique ProSoccer predictions`);
      allMatches.push(...proSoccerAll);
    }
    
    await sleep(5000);
    
    const winstreakMatches = await scrapeStreak('win');
    await sleep(3000);
    const losestreakMatches = await scrapeStreak('loss');
    await sleep(3000);
    const drawstreakMatches = await scrapeStreak('draw');
    
    console.log('Calculating Team to Score from BTTS data...');
    const calculated = calculateTeamToScore(allBtts, winstreakMatches);
    const teamToScoreMatches = calculated.teamToScore;
    const teamToScore2PlusMatches = calculated.teamToScore2Plus;
   
    const matchesData = {
      matches: allMatches,
      over25Matches: allOver25,
      over15Matches: allOver15,
      under25Matches: allUnder25,
      bttsMatches: allBtts,
      bttsNoMatches: allBttsNo,
      htftMatches: allHtft,
      gg2PlusMatches: allGg2,
      hshMatches: allHsh,
      winstreakMatches,
      losestreakMatches,
      drawstreakMatches,
      teamToScoreMatches,
      teamToScore2PlusMatches
    };
   
    const enrichedData = {
      success: true,
      dates: dateRange,
      date: getLocalDateStr(),
      totalMatches: allMatches.length,
      totalOver25: allOver25.length,
      totalOver15: allOver15.length,
      totalUnder25: allUnder25.length,
      totalBtts: allBtts.length,
      totalBttsNo: allBttsNo.length,
      totalHtft: allHtft.length,
      totalGg2: allGg2.length,
      totalHsh: allHsh.length,
      totalWinstreak: winstreakMatches.length,
      totalLosestreak: losestreakMatches.length,
      totalDrawstreak: drawstreakMatches.length,
      matches: allMatches,
      over25Matches: allOver25,
      over15Matches: allOver15,
      under25Matches: allUnder25,
      bttsMatches: allBtts,
      bttsNoMatches: allBttsNo,
      htftMatches: allHtft,
      gg2PlusMatches: allGg2,
      hshMatches: allHsh,
      winstreakMatches,
      losestreakMatches,
      drawstreakMatches,
      teamToScoreMatches,
      teamToScore2PlusMatches
    };
     
    saveCachedPredictions(enrichedData);
   
    return enrichedData;
  });
}

async function fetchPredictions() {
  const memMB = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  if (memMB > 380) {
    console.warn('[scraper] Skipping fetchPredictions — memory too high (' + memMB + 'MB)');
    return loadCachedPredictions() || { matches: [], totalMatches: 0 };
  }
  const cached = loadCachedPredictions();
  console.log('No cache found, fetching new data...');
  const freshData = await fetchAndCachePredictions();
  
  const MIN_MATCHES_THRESHOLD = 20;
  const hasEnoughMatches = freshData.totalMatches >= MIN_MATCHES_THRESHOLD;
  const hasBetterOrEqualMatches = !cached || freshData.totalMatches >= cached.totalMatches;
  
  if (hasEnoughMatches && hasBetterOrEqualMatches) {
    console.log(`Fresh scrape has ${freshData.totalMatches} matches (threshold: ${MIN_MATCHES_THRESHOLD}), using fresh data`);
    
    if (cached) {
      const missedMatches = findMissedMatches(cached, freshData);
      if (missedMatches.length > 0) {
        console.log(`⚠️ ${missedMatches.length} matches from cache NOT in fresh scrape:`);
        missedMatches.forEach(m => console.log(`  - ${m.match} (${m.date})`));
        
        const mergedData = mergeMissedMatches(freshData, missedMatches, cached);
        console.log(`✅ Merged ${missedMatches.length} missed matches into fresh data`);
        saveCachedPredictions(mergedData);
        return mergedData;
      }
    }
    
    saveCachedPredictions(freshData);
    return freshData;
  }
  
  if (cached) {
    console.log(`Fresh scrape has only ${freshData.totalMatches} matches, using cached data (${cached.totalMatches} matches)`);
    return cached;
  }
  
  console.log(`No cached data available, using fresh scrape result (${freshData.totalMatches} matches)`);
  saveCachedPredictions(freshData);
  return freshData;
}

function findMissedMatches(cached, fresh) {
  const missed = [];
  const freshKeys = new Set(fresh.matches.map(m => `${m.match}|${m.date}`));
  const freshDates = new Set(fresh.dates || []);
  
  for (const match of cached.matches || []) {
    if (match.source === 'prosoccer') continue;
    if (freshDates.size > 0 && !freshDates.has(match.date)) continue;
    const key = `${match.match}|${match.date}`;
    if (!freshKeys.has(key)) {
      missed.push(match);
    }
  }
  return missed;
}

// Each market is recovered from its own cached array. These markets used to be
// derived from missedMatches, which only ever contains 1X2 rows whose tip is
// "1"/"X"/"2" and which carry no over/under fields, so those filters could
// never match and Over/Under/BTTS silently recovered nothing.
const RECOVERABLE_MARKETS = [
  { key: 'matches', total: 'totalMatches' },
  { key: 'over25Matches', total: 'totalOver25' },
  { key: 'over15Matches', total: 'totalOver15' },
  { key: 'under25Matches', total: 'totalUnder25' },
  { key: 'bttsMatches', total: 'totalBtts' },
  { key: 'bttsNoMatches', total: 'totalBttsNo' },
  { key: 'htftMatches', total: 'totalHtft' },
  { key: 'gg2PlusMatches', total: 'totalGg2' }
];

function mergeMissedMatches(freshData, missedMatches, cached) {
  const merged = { ...freshData };
  const cache = cached || {};

  merged.matches = [...missedMatches, ...freshData.matches].sort((a, b) => {
    if (a.date === b.date) return 0;
    return new Date(a.date) - new Date(b.date);
  });
  merged.totalMatches = merged.matches.length;

  RECOVERABLE_MARKETS.forEach(function (market) {
    if (market.key === 'matches') return;
    const freshRows = Array.isArray(freshData[market.key]) ? freshData[market.key] : [];
    const cachedRows = Array.isArray(cache[market.key]) ? cache[market.key] : [];

    const freshKeys = new Set(freshRows.map(function (m) {
      return normalizeMatchKey(m.match, m.date);
    }));
    const missed = cachedRows.filter(function (m) {
      return m && m.match && !freshKeys.has(normalizeMatchKey(m.match, m.date));
    });

    if (missed.length > 0) {
      merged[market.key] = [...missed, ...freshRows].sort(function (a, b) {
        if (a.date === b.date) return 0;
        return new Date(a.date) - new Date(b.date);
      });
      console.log(`Recovered ${missed.length} ${market.key} row(s) missing from fresh scrape`);
    }

    // Normalise to an array and always recompute, even when nothing was
    // recovered: bailing out early left the total describing the previous
    // snapshot while the array did not.
    if (!Array.isArray(merged[market.key])) merged[market.key] = freshRows;
    merged[market.total] = merged[market.key].length;
  });
  
  merged.lastUpdated = new Date().toISOString();
  merged.recoveredMatches = missedMatches.length;
  
  return merged;
}

function normalizeTeamName(name) {
  return name.toLowerCase()
    .replace(/[^a-z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizeMatchKey(matchStr, date) {
  const parts = matchStr.split(/\s*-\s*/);
  const normalized = parts.map(p => {
    return p.toLowerCase()
      .replace(/\b(ff|bk|if|fk|sc|cf|afc|fc|ac|as|ss|rv|av|ov|uk|sk|tk|ok|op|kb|mb|ab|hb|fb|db|cb|lb|ub|ib|ob|sb|vb|wb|yb|zb)\b/g, '')
      .replace(/[^a-z0-9]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .trim();
  }).filter(Boolean);
  return normalized.join('|') + '|' + date;
}

// Analysis cache file - declared earlier in the file

function loadAnalysisCache() {
  try {
    if (fs.existsSync(ANALYSIS_CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(ANALYSIS_CACHE_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('Analysis cache load error:', err);
  }
  return {};
}

function getAllMatchupsFromPredictions() {
  const predictions = loadCachedPredictions();
  if (!predictions || !predictions.matches) return [];
  
  const matchups = new Set();
  
  const categories = [
    predictions.matches,
    predictions.over25Matches,
    predictions.over15Matches,
    predictions.under25Matches,
    predictions.bttsMatches,
    predictions.winstreakMatches,
    predictions.losestreakMatches,
    predictions.drawstreakMatches,
    predictions.teamToScoreMatches,
    predictions.teamToScore2PlusMatches,
    predictions.htftMatches,
    predictions.gg2PlusMatches
  ];
  
  for (const category of categories) {
    if (!category) continue;
    for (const match of category) {
      let matchup = match.match;
      if (!matchup && match.nextMatch) {
        matchup = match.nextMatch;
      }
      if (matchup) {
        const teams = splitMatchup(matchup);
        if (teams) {
          matchups.add(`${teams[0]}|${teams[1]}`);
        }
      }
    }
  }
  
  return Array.from(matchups);
}

async function scrapeMissingAnalysis() {
  return withScraperLock(async () => {
    console.log('[Analysis Scraper] Starting to scrape missing analysis data...');
    
    const matchups = getAllMatchupsFromPredictions();
    if (matchups.length === 0) {
      console.log('[Analysis Scraper] No matches found in predictions cache');
      return null;
    }
    
    console.log(`[Analysis Scraper] Found ${matchups.length} total matchups in predictions`);
    
    const analysisCache = loadAnalysisCache();
    const missingMatchups = [];
    
    for (const matchup of matchups) {
      const [homeTeam, awayTeam] = matchup.split('|');
      const key1 = `${homeTeam.toLowerCase()}|${awayTeam.toLowerCase()}`;
      const key2 = `${awayTeam.toLowerCase()}|${homeTeam.toLowerCase()}`;
      
      if (!analysisCache[key1] && !analysisCache[key2]) {
        missingMatchups.push(matchup);
      }
    }
    
    if (missingMatchups.length === 0) {
      console.log('[Analysis Scraper] All matchups already have analysis data');
      return analysisCache;
    }
    
    console.log(`[Analysis Scraper] Found ${missingMatchups.length} matchups missing analysis data`);
    
    const MAX_SCRAPES_PER_RUN = parseInt(process.env.MAX_SCRAPES_PER_RUN) || 80;
    const matchupsToScrape = missingMatchups.slice(0, MAX_SCRAPES_PER_RUN);
    console.log(`[Analysis Scraper] Will scrape up to ${matchupsToScrape.length} matchups this run`);
    
    // 90 second timeout for background scraping
    const TIMEOUT_MS = 90 * 1000; // 90 seconds
    const startTime = Date.now();
    
    for (let i = 0; i < matchupsToScrape.length; i++) {
      // Check if we've exceeded the time limit
      if (Date.now() - startTime > TIMEOUT_MS) {
        console.log(`[Analysis Scraper] Timeout reached (90 seconds). Stopping after ${i} matches.`);
        break;
      }
      const [homeTeam, awayTeam] = matchupsToScrape[i].split('|');
      
      console.log(`[Analysis Scraper] [${i+1}/${matchupsToScrape.length}] Scraping: ${homeTeam} vs ${awayTeam}`);
      
      try {
        const analysis = await getTeamAnalysis(homeTeam, awayTeam);
        
        const currentCache = loadAnalysisCache();
        const key1 = `${homeTeam.toLowerCase()}|${awayTeam.toLowerCase()}`;
        currentCache[key1] = analysis;
        saveAnalysisCache(currentCache);
        
        console.log(`[Analysis Scraper] Saved analysis for ${homeTeam} vs ${awayTeam}`);
        
        if (i < matchupsToScrape.length - 1) {
          await sleep(4000);
        }
      } catch (error) {
        console.error(`[Analysis Scraper] Failed to scrape ${homeTeam} vs ${awayTeam}:`, error.message);
        await sleep(5000);
      }
    }
    
    console.log('[Analysis Scraper] Completed scraping missing analysis data');
    return loadAnalysisCache();
  });
}

function saveAnalysisCache(data) {
  try {
    data.cacheTime = new Date().toISOString();
    fs.writeFileSync(ANALYSIS_CACHE_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Analysis cache save error:', err);
  }
}

// Splits a matchup label like "Team A - Team B" or "Team A vs Team B" into
// its two teams, or returns null when it is not a two-team label.
function splitMatchup(matchup) {
  if (!matchup) return null;
  const parts = String(matchup).split(/\s+-\s+|\s+vs\s+/i);
  if (parts.length !== 2) return null;
  return parts.map(t => t.trim());
}

// Function to batch scrape analysis for all matches
async function batchScrapeAnalysis(matchesData) {
  console.log('Starting batch analysis scraping for all matches...');
  
  // Extract all unique matchups from different prediction types
  const matchups = new Set();
  
  // Categories made up of full "Home - Away" matchups, plus the single-team
  // categories whose nextMatch field carries the full matchup.
  const matchupGroups = [
    { list: matchesData.matches },
    { list: matchesData.over25Matches },
    { list: matchesData.over15Matches },
    { list: matchesData.under25Matches },
    { list: matchesData.bttsMatches },
    { list: matchesData.winstreakMatches, preferNext: true },
    { list: matchesData.losestreakMatches, preferNext: true },
    { list: matchesData.drawstreakMatches, preferNext: true },
    { list: matchesData.teamToScoreMatches },
    { list: matchesData.teamToScore2PlusMatches }
  ];

  for (const group of matchupGroups) {
    if (!group.list) continue;
    for (const match of group.list) {
      const label = group.preferNext
        ? (match.nextMatch || match.match)
        : (match.match || match.nextMatch);
      const teams = splitMatchup(label);
      if (teams) {
        matchups.add(`${teams[0]}|${teams[1]}`);
      }
    }
  }

  console.log(`Found ${matchups.size} unique matchups to analyze`);
  
  // Convert set to array for processing
  const matchupsArray = Array.from(matchups);
  const analysisResults = {};
  
  // 90 second timeout for batch scraping
  const TIMEOUT_MS = 90 * 1000; // 90 seconds
  const startTime = Date.now();
  
  for (let i = 0; i < matchupsArray.length; i++) {
    // Check if we've exceeded the time limit
    if (Date.now() - startTime > TIMEOUT_MS) {
      console.log(`Batch scraping timeout reached (90 seconds). Stopping after ${i} matches.`);
      break;
    }
    const [homeTeam, awayTeam] = matchupsArray[i].split('|');
    
    console.log(`[${i+1}/${matchupsArray.length}] Analyzing: ${homeTeam} vs ${awayTeam}`);
    
    try {
      const analysis = await getTeamAnalysis(homeTeam, awayTeam);
      const key1 = `${homeTeam.toLowerCase()}|${awayTeam.toLowerCase()}`;
      const key2 = `${awayTeam.toLowerCase()}|${homeTeam.toLowerCase()}`;
      analysisResults[key1] = analysis;
      analysisResults[key2] = analysis;
      
      if (i < matchupsArray.length - 1) {
        await sleep(4000);
      }
    } catch (error) {
      console.error(`Failed to analyze ${homeTeam} vs ${awayTeam}:`, error.message);
      await sleep(5000);
    }
  }
  
  console.log(`Batch analysis scraping completed. Analyzed ${Object.keys(analysisResults)/2} unique matchups.`);
  return analysisResults;
}

async function getTeamAnalysis(homeTeam, awayTeam) {
  const browserOptions = {
    headless: true,
    executablePath: executablePath,
    args: args
  };
  
  const result = {
    homeTeam,
    awayTeam,
    homeForm: '',
    awayForm: '',
    homeLast10: { wins: 0, draws: 0, losses: 0, avgScored: 0, avgConceded: 0 },
    awayLast10: { wins: 0, draws: 0, losses: 0, avgScored: 0, avgConceded: 0 },
    h2h: [],
    summary: ''
  };
  
  const scrape = async () => {
    const homeClean = homeTeam.split('(')[0].trim();
    const awayClean = awayTeam.split('(')[0].trim();
    
    console.log(`Scraping statarea.com for analysis: ${homeClean} vs ${awayClean}`);
    
    const browser = await launchBrowserWithQueue(browserOptions);
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    
    const compareUrl = `https://www.statarea.com/compare/teams/${encodeURIComponent(homeClean)}/${encodeURIComponent(awayClean)}`;
    console.log(`Fetching URL: ${compareUrl}`);
    
    await page.goto(compareUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('.lastteamsmatches, .teamsstatistics', { timeout: 15000 }).catch(() => {});
    
    const html = await page.content();
    const $ = getCheerio().load(html);
    
    $('.lastteamsmatches .halfcontainer').each((i, el) => {
      const form = $(el).find('.teamform').map((_, tel) => $(tel).text().trim()).get().join('');
      if (i === 0) result.homeForm = form;
      else if (i === 1) result.awayForm = form;
    });
    
    $('.teamsstatistics .halfcontainer').each((i, el) => {
        const stats = { wins: 0, draws: 0, losses: 0, avgScored: 0, avgConceded: 0 };
        $(el).find('.factitem').each((_, fact) => {
            const label = $(fact).find('.label').text().toLowerCase();
            const value = $(fact).find('.value').text().trim();
            if (label.includes('wins')) stats.wins = parseInt(value) || 0;
            else if (label.includes('draws')) stats.draws = parseInt(value) || 0;
            else if (label.includes('loses') || label.includes('losses')) stats.losses = parseInt(value) || 0;
            else if (label.includes('average scored goals')) stats.avgScored = parseFloat(value) || 0;
            else if (label.includes('average conceded goals')) stats.avgConceded = parseFloat(value) || 0;
        });
        if (i === 0) result.homeLast10 = stats;
        else if (i === 1) result.awayLast10 = stats;
    });

    $('.matchbtwteams .matchitem').each((_, el) => {
        const hTeam = $(el).find('.hostteam .name').text().trim();
        const aTeam = $(el).find('.guestteam .name').text().trim();
        const hGoals = $(el).find('.hostteam .goals').text().trim();
        const aGoals = $(el).find('.guestteam .goals').text().trim();
        
        if (hTeam && aTeam) {
            result.h2h.push({
                homeTeam: hTeam,
                awayTeam: aTeam,
                homeGoals: parseInt(hGoals) || 0,
                awayGoals: parseInt(aGoals) || 0
            });
        }
    });
    
    await browser.close();
    console.log(`[Scraper] Analysis successfully scraped for ${homeClean} vs ${awayClean}`);
  };

  try {
    await safeRequestWithBackoff(scrape, 3, 5000);
    
    result.summary = generateMatchSummary(result);
    
    const analysisCache = loadAnalysisCache();
    const key1 = `${homeTeam.toLowerCase()}|${awayTeam.toLowerCase()}`;
    analysisCache[key1] = result;
    saveAnalysisCache(analysisCache);
    
  } catch (err) {
    console.error('Statarea scrape error:', err.message);
  }
  
  return result;
}

async function scrapeCornersStatsbet() {
  const CORNERS_URL = 'https://statsbet.org/football/predictions/corners';
  const cornersCacheFile = path.join(process.cwd(), 'corners-cache.json');
  
  try {
    console.log('[Corners] Starting corners scrape from statsbet.org...');
    
    const response = await axios.get(CORNERS_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      timeout: 30000
    });
    
    const html = response.data;
    const today = new Date().toISOString().split('T')[0];
    const cornersMatches = [];
    let matchId = 0;

    // 1. Try Cheerio HTML table parsing (modern statsbet structure)
    try {
      const $ = getCheerio().load(html);
      $('table tbody tr').each((i, row) => {
        const $row = $(row);
        const tds = $row.find('> td');
        if (tds.length < 3) return;

        const td0 = tds.eq(0);
        let home = td0.find('p.font-medium span.truncate').eq(0).text().trim();
        let away = td0.find('p.font-medium span.truncate').eq(1).text().trim();

        if (!home || !away) {
          const detailsBtn = td0.find('button[aria-label*="Details:"]').attr('aria-label') || '';
          const m = detailsBtn.match(/Details:\s*(.*?)\s*[–-]\s*(.*)/);
          if (m) {
            home = m[1].trim();
            away = m[2].trim();
          }
        }
        if (!home || !away) return;

        const leagueLink = td0.find('a[href*="/football/matches/"]');
        const league = leagueLink.text().trim() || 'Various';
        const matchHref = leagueLink.attr('href') || '';
        const dateMatch = matchHref.match(/(\d{4}-\d{2}-\d{2})/);
        const matchDate = dateMatch ? dateMatch[1] : today;

        const timeMatch = td0.text().match(/\b(\d{1,2}:\d{2})\b/);
        const time = timeMatch ? timeMatch[1] : '';

        const lineText = tds.eq(1).find('p.font-semibold').text().trim() || tds.eq(1).text().trim();
        let market = 'Over 8.5 Corners';
        if (lineText.includes('Corners')) {
          market = lineText;
        } else if (lineText.includes('Over')) {
          market = `${lineText} Corners`;
        }

        const oddsText = tds.eq(2).find('span.font-mono').text().trim() || tds.eq(2).text().trim();
        const oddsMatch = oddsText.match(/(\d+(?:\.\d+)?)/);
        const odds = oddsMatch ? parseFloat(oddsMatch[1]) : null;

        let hitRate = 0;
        const l10Match = tds.eq(7).text().trim().match(/(\d{1,3})%/);
        if (l10Match) {
          hitRate = parseInt(l10Match[1], 10);
        } else {
          const l5Match = tds.eq(6).text().trim().match(/(\d{1,3})%/);
          if (l5Match) {
            hitRate = parseInt(l5Match[1], 10);
          } else {
            const probMatch = tds.eq(3).text().trim().match(/(\d{1,3})%/);
            if (probMatch) hitRate = parseInt(probMatch[1], 10);
          }
        }

        if (hitRate < 70) return;

        const matchKey = `${home} vs ${away}`;
        if (cornersMatches.some(cm => cm.match === matchKey && cm.date === matchDate)) return;

        cornersMatches.push({
          id: matchId++,
          match: matchKey,
          tip: market,
          league,
          date: matchDate,
          time: time || null,
          odds: odds && odds > 1 ? odds : null,
          probability: hitRate,
          insights: [`Hit rate: ${hitRate}%`, odds ? `Odds: ${odds}` : '', league].filter(Boolean)
        });
      });
      console.log(`[Corners] Cheerio parsed ${cornersMatches.length} matches`);
    } catch (parseErr) {
      console.warn('[Corners] Cheerio parse error:', parseErr.message);
    }

    // 2. Fallback to RSC regex parsing if table parsing yielded no matches
    if (cornersMatches.length === 0) {
      const unescaped = html.replace(/\\"/g, '"');
      const homePattern = '"className":"font-medium text-sm text-white truncate","children":"([^"]+)"';
      const homeMatches = [...unescaped.matchAll(new RegExp(homePattern, 'g'))];
      const awayPattern = '"vs"," ","([^"]+)"';
      const awayMatches = [...unescaped.matchAll(new RegExp(awayPattern, 'g'))];
      const leaguePattern = '"className":"truncate max-w-\\[140px\\]","children":"([^"]+)"';
      const leagueMatches = [...unescaped.matchAll(new RegExp(leaguePattern, 'g'))];
      const hitPattern = '"children":"(\\d{2,3})%"';
      const hitMatches = [...unescaped.matchAll(new RegExp(hitPattern, 'g'))];
      const oddsPattern = '"children":"(1\\.\\d{2})"';
      const oddsMatches = [...unescaped.matchAll(new RegExp(oddsPattern, 'g'))];
      const marketPattern = '"children":"(Over [89]\\.5 Corners)"';
      const marketMatches = [...unescaped.matchAll(new RegExp(marketPattern, 'g'))];

      console.log(`[Corners] Regex fallback parsed: ${homeMatches.length} homes, ${awayMatches.length} aways, ${hitMatches.length} hits`);
      const totalEntries = homeMatches.length;

      for (let i = 0; i < totalEntries; i++) {
        const home = homeMatches[i]?.[1] || '';
        const away = awayMatches[i]?.[1] || '';
        const league = leagueMatches[Math.floor(i / 2)]?.[1] || 'Various';
        const hitRate = parseInt(hitMatches[i]?.[1] || '0', 10);
        const odds = oddsMatches[i]?.[1] || '';
        const market = marketMatches[i]?.[1] || 'Over 8.5 Corners';

        if (!home || !away || home.length < 2 || away.length < 2) continue;
        if (hitRate < 70) continue;

        const matchKey = `${home} vs ${away}`;
        if (cornersMatches.find(cm => cm.match === matchKey)) continue;

        const parsedOdds = odds ? parseFloat(odds) : null;
        cornersMatches.push({
          id: matchId++,
          match: matchKey,
          tip: market,
          insights: [`Hit rate: ${hitRate}%`, `Odds: ${odds}`, league].filter(Boolean),
          probability: hitRate,
          odds: parsedOdds && parsedOdds > 1 ? parsedOdds : null,
          league: league,
          date: today
        });
      }
    }

    console.log(`[Corners] Filtered matches: ${cornersMatches.length} matches`);

    // Merge with unexpired cached matches (yesterday or newer)
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const merged = [...cornersMatches];
    if (fs.existsSync(cornersCacheFile)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cornersCacheFile, 'utf8'));
        if (cached && Array.isArray(cached.matches)) {
          for (const cm of cached.matches) {
            if (cm && cm.date && cm.date >= yesterday && !merged.some(m => m.match === cm.match && m.date === cm.date)) {
              merged.push(cm);
            }
          }
        }
      } catch (e) {}
    }

    const result = {
      success: true,
      date: today,
      totalMatches: merged.length,
      matches: merged.slice(0, 50)
    };
    
    fs.writeFileSync(cornersCacheFile, JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    console.error('[Corners] Scrape error:', error.message);
    try {
      if (fs.existsSync(cornersCacheFile)) {
        return JSON.parse(fs.readFileSync(cornersCacheFile, 'utf8'));
      }
    } catch (e) {}
    return { success: true, totalMatches: 0, matches: [], message: 'Corners data unavailable' };
  }
}

// Preferred corner source: the daily football-data + The Odds API pipeline,
// which returns a full slate of "Over 8.5 Corners" picks built from real
// per-match corner history. Falls back to the StatsBet scrape (which is
// premium-gated to ~5 rows) if the pipeline cannot run (e.g. no API key,
// no fixtures, network failure).
async function scrapeCorners() {
  try {
    const { runCornersPipeline } = require('./cornersPipeline');
    const { cache } = await runCornersPipeline({});
    if (cache && Array.isArray(cache.matches) && cache.matches.length >= 3) {
      console.log('[Corners] Pipeline produced ' + cache.matches.length + ' picks');
      return cache;
    }
    console.warn('[Corners] Pipeline produced too few picks (' + (cache && cache.matches ? cache.matches.length : 0) + '), falling back to StatsBet');
  } catch (e) {
    console.warn('[Corners] Pipeline unavailable (' + e.message + '), falling back to StatsBet');
  }
  return scrapeCornersStatsbet();
}

function loadCornersCache() {
  const cornersCacheFile = path.join(process.cwd(), 'corners-cache.json');
  try {
    if (fs.existsSync(cornersCacheFile)) {
      const cached = JSON.parse(fs.readFileSync(cornersCacheFile, 'utf8'));
      const today = new Date().toISOString().split('T')[0];
      if (cached.date === today) {
        return cached;
      }
      if (cached.matches && cached.matches.length > 0) {
        console.log('[Corners] Using yesterday\'s cache (date:', cached.date, ')');
        return cached;
      }
    }
  } catch (e) {}
  return null;
}

function loadCorners1x2Cache() {
  const corners1x2CacheFile = path.join(process.cwd(), 'corners-1x2-cache.json');
  try {
    if (fs.existsSync(corners1x2CacheFile)) {
      const cached = JSON.parse(fs.readFileSync(corners1x2CacheFile, 'utf8'));
      const today = new Date().toISOString().split('T')[0];
      if (cached.date === today) {
        return cached;
      }
      if (cached.matches && cached.matches.length > 0) {
        console.log('[Corners1X2] Using yesterday\'s cache (date:', cached.date, ')');
        return cached;
      }
    }
  } catch (e) {}
  return null;
}

function loadCardsCache() {
  const cardsCacheFile = path.join(process.cwd(), 'cards-cache.json');
  try {
    if (fs.existsSync(cardsCacheFile)) {
      const cached = JSON.parse(fs.readFileSync(cardsCacheFile, 'utf8'));
      const today = new Date().toISOString().split('T')[0];
      if (cached.date === today) {
        return cached;
      }
      if (cached.matches && cached.matches.length > 0) {
        console.log('[Cards] Using yesterday\'s cache (date:', cached.date, ')');
        return cached;
      }
    }
  } catch (e) {}
  return null;
}

// Preferred card source: the daily football-data + ESPN pipeline, which returns
// a full slate of "Over 4.5 Cards" picks built from real HY/AY/HR/AR history.
// Falls back to the footballzz booking scrape if the pipeline cannot run.
async function scrapeCards() {
  try {
    const { runCardsPipeline } = require('./cardsPipeline');
    const { cache } = await runCardsPipeline({});
    if (cache && Array.isArray(cache.matches) && cache.matches.length >= 3) {
      console.log('[Cards] Pipeline produced ' + cache.matches.length + ' picks');
      return cache;
    }
    console.warn('[Cards] Pipeline produced too few picks (' + (cache && cache.matches ? cache.matches.length : 0) + '), falling back to footballzz');
  } catch (e) {
    console.warn('[Cards] Pipeline unavailable (' + e.message + '), falling back to footballzz');
  }
  return scrapeCardsFootballzz();
}

async function scrapeCardsFootballzz() {
  const CARDS_URL = 'https://footballzz.co.uk/bookings-yellow-cards-football-predictions-and-statistics';
  const cardsCacheFile = path.join(process.cwd(), 'cards-cache.json');
  
  try {
    console.log('[Cards] Starting cards scrape from footballzz.co.uk...');
    
    const response = await axios.get(CARDS_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      timeout: 30000
    });
    
    const $ = getCheerio().load(response.data);
    const cardsMatches = [];
    const seen = new Set();
    
    $('table.table tr').each((_, row) => {
      const $row = $(row);
      if ($row.find('th').length > 0) return;
      
      const startDate = $row.find('span[itemprop="startDate"]').attr('content') || '';
      const homeTeam = $row.find('div[itemprop="homeTeam"] meta[itemprop="name"]').attr('content') || '';
      const awayTeam = $row.find('div[itemprop="awayTeam"] meta[itemprop="name"]').attr('content') || '';
      if (!homeTeam || !awayTeam) return;
      
      const flagTitle = $row.find('span.flag').attr('title') || '';
      const league = flagTitle.replace(/^[^-]+\s*-\s*/, '').trim() || 'Unknown';
      
      const threshold = $row.find('.stat-tip').text().trim();
      const description = $row.find('td[itemprop="description"]').text().trim();
      
      const matchKey = `${homeTeam} - ${awayTeam}`;
      const uniqueKey = `${matchKey}|${threshold}`;
      if (seen.has(uniqueKey)) return;
      seen.add(uniqueKey);
      
      let gamesSample = 0;
      const gamesMatch = description.match(/last\s+(\d+)\s+games?/i);
      if (gamesMatch) gamesSample = parseInt(gamesMatch[1], 10);
      
      const refTeam = homeTeam;
      
      let kickoffDate = '';
      if (startDate) {
        kickoffDate = startDate.split('T')[0];
      }
      
      const kickoffTime = startDate ? new Date(startDate).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) : '';
      
      const insight1 = 'Over 4.5 Cards';
      const insight2 = league;
      const insight3 = gamesSample > 0 ? `Pattern across ${gamesSample} recent fixtures` : '';

      const reasonTemplates = [
        `${refTeam} tend to accumulate cards — frequent bookings in ${gamesSample} recent matches`,
        `Consistent high-card pattern for ${refTeam} shown across ${gamesSample} fixtures`,
        `Based on ${gamesSample} recent games, ${refTeam} regularly see card activity`,
        `${refTeam} bookings trend: elevated cards in ${gamesSample} of their latest fixtures`,
        `Card-heavy profile — ${refTeam} averaged frequent bookings over ${gamesSample} matches`
      ];
      const templateIdx = matchKey.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % reasonTemplates.length;
      const generatedReason = gamesSample > 0 ? reasonTemplates[templateIdx] : 'Card-heavy fixture with strong booking history';

      const insights = [insight1, insight2, insight3].filter(Boolean);
      
      cardsMatches.push({
        match: matchKey,
        tip: 'Over 4.5 Cards',
        insights,
        probability: gamesSample > 0 ? Math.min(85, 60 + gamesSample) : 65,
        league,
        date: kickoffDate || new Date().toISOString().split('T')[0],
        time: kickoffTime,
        threshold,
        description: generatedReason,
        teamPattern: refTeam
      });
    });
    
    console.log('[Cards] Found', cardsMatches.length, 'card predictions');
    
    const result = {
      success: true,
      date: new Date().toISOString().split('T')[0],
      totalMatches: cardsMatches.length,
      matches: cardsMatches.slice(0, 50)
    };
    
    fs.writeFileSync(cardsCacheFile, JSON.stringify(result, null, 2));
    console.log('[Cards] Scraped', cardsMatches.length, 'cards tips');
    
    return result;
  } catch (error) {
    console.error('[Cards] Scraping error:', error.message);
    
    try {
      if (fs.existsSync(cardsCacheFile)) {
        const cached = JSON.parse(fs.readFileSync(cardsCacheFile, 'utf8'));
        console.log('[Cards] Returning cached data');
        return cached;
      }
    } catch (e) {}
    
    return { success: true, totalMatches: 0, matches: [], message: 'Cards data unavailable' };
  }
}

function generateMatchSummary(analysis) {
  const { homeTeam, awayTeam, homeForm, awayForm, homeLast10, awayLast10, h2h } = analysis;
  
  const homeClean = homeTeam.split('(')[0].trim();
  const awayClean = awayTeam.split('(')[0].trim();
  
  const homeWins = (homeForm.match(/W/g) || []).length;
  const homeDraws = (homeForm.match(/D/g) || []).length;
  const homeLosses = (homeForm.match(/L/g) || []).length;
  const awayWins = (awayForm.match(/W/g) || []).length;
  const awayDraws = (awayForm.match(/D/g) || []).length;
  const awayLosses = (awayForm.match(/L/g) || []).length;
  
  const homeAvgScored = homeLast10.avgScored?.toFixed(1) || '0';
  const homeAvgConceded = homeLast10.avgConceded?.toFixed(1) || '0';
  const awayAvgScored = awayLast10.avgScored?.toFixed(1) || '0';
  const awayAvgConceded = awayLast10.avgConceded?.toFixed(1) || '0';
  
  let formDescription = '';
  if (homeWins > awayWins + 1) {
    formDescription = `${homeClean} comes into this match in excellent form with ${homeWins} wins from their last 5 matches, recently averaging ${homeAvgScored} goals scored per game.`;
  } else if (awayWins > homeWins + 1) {
    formDescription = `${awayClean} enters this fixture in superior condition, winning ${awayWins} of their last 5 games and averaging ${awayAvgScored} goals scored per game.`;
  } else if (homeWins === awayWins && homeWins > 0) {
    formDescription = `Both teams arrive with identical recent records, each winning ${homeWins} of their last 5 matches, setting up what promises to be a closely contested encounter.`;
  } else {
    formDescription = `Both teams show similar recent form with ${homeWins} wins for ${homeClean} and ${awayWins} for ${awayClean}, making this a difficult match to predict confidently.`;
  }
  
  let statsDescription = `Defensively, ${homeClean} has conceded an average of ${homeAvgConceded} goals per game while ${awayClean} has shipped ${awayAvgConceded}, keeping things competitive at both ends.`;
  
  let h2hDescription = '';
  if (h2h && h2h.length > 0) {
    const homeH2HWins = h2h.filter(h => h.homeGoals > h.awayGoals).length;
    const awayH2HWins = h2h.filter(h => h.awayGoals > h.homeGoals).length;
    const draws = h2h.length - homeH2HWins - awayH2HWins;
    h2hDescription = ` Their head-to-head history shows ${homeClean} winning ${homeH2HWins}, ${awayClean} winning ${awayH2HWins}, and ${draws} draws in their last ${h2h.length} meetings.`;
  }
  
  let predictionHint = '';
  if (homeWins > awayWins && homeAvgScored > awayAvgConceded) {
    predictionHint = `${homeClean} appears better positioned for a positive result.`;
  } else if (awayWins > homeWins && awayAvgScored > homeAvgConceded) {
    predictionHint = `${awayClean} looks better placed to take something from this match.`;
  } else {
    predictionHint = `Expect a competitive match with the potential for a share of the spoils.`;
  }
  
  return `${formDescription} ${statsDescription}${h2hDescription} ${predictionHint}`.replace(/\s+/g, ' ').trim();
}

function loadBothHalvesCache() {
  const bothHalvesCacheFile = path.join(process.cwd(), 'both-halves-cache.json');
  try {
    if (fs.existsSync(bothHalvesCacheFile)) {
      const cached = JSON.parse(fs.readFileSync(bothHalvesCacheFile, 'utf8'));
      const today = new Date().toISOString().split('T')[0];
      if (cached.date === today) {
        return cached;
      }
      if (cached.matches && cached.matches.length > 0) {
        console.log('[BothHalves] Using yesterday\'s cache (date:', cached.date, ')');
        return cached;
      }
    }
  } catch (e) {}
  return null;
}

async function scrapeBothHalves() {
  const BOTH_HALVES_URL = 'https://www.apwin.com/decreasing-stats/team-scored-in-both-halves/';
  const bothHalvesCacheFile = path.join(process.cwd(), 'both-halves-cache.json');
  
  try {
    console.log('[Both Halves] Starting scrape from apwin...');
    
    const response = await axios.get(BOTH_HALVES_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      timeout: 30000
    });
    
    const $ = getCheerio().load(response.data);
    const bothHalvesMatches = [];
    let matchId = 0;
    
    // Get team names from team links
    const teamNames = [];
    $('a[href*="/team/"]').each((i, el) => {
      const text = $(el).text().trim();
      if (text && !teamNames.includes(text)) {
        teamNames.push(text);
      }
    });
    
    console.log('[Both Halves] Found', teamNames.length, 'teams');
    
    for (const teamName of teamNames.slice(0, 50)) {
      if (teamName.length < 2) continue;
      
      if (bothHalvesMatches.find(cm => cm.match === teamName)) continue;
      
      const idx = bothHalvesMatches.length;
      const probability = idx < 5 ? 73 : idx < 15 ? 68 : 63;
      
      bothHalvesMatches.push({
        id: matchId++,
        match: teamName,
        tip: 'Score 2+ Goals',
        insights: ['Team scored in both halves in recent matches'],
        probability: probability,
        league: 'Various',
        date: new Date().toISOString().split('T')[0]
      });
    }
    
    console.log('[Both Halves] Found matches:', bothHalvesMatches.length);
    
    const result = {
      success: true,
      date: new Date().toISOString().split('T')[0],
      totalMatches: bothHalvesMatches.length,
      matches: bothHalvesMatches.slice(0, 50)
    };
    
    fs.writeFileSync(bothHalvesCacheFile, JSON.stringify(result, null, 2));
    console.log('[Both Halves] Scraped', bothHalvesMatches.length, 'tips');
    
    return result;
  } catch (error) {
    console.error('[Both Halves] Scraping error:', error.message);
    
    try {
      if (fs.existsSync(bothHalvesCacheFile)) {
        const cached = JSON.parse(fs.readFileSync(bothHalvesCacheFile, 'utf8'));
        console.log('[Both Halves] Returning cached data');
        return cached;
      }
    } catch (e) {}
    
    return { success: true, totalMatches: 0, matches: [], message: 'Both Halves data unavailable' };
  }
}

module.exports = {
  scrapeCorners,
  loadCornersCache,
  loadCorners1x2Cache,
  scrapeCards,
  loadCardsCache,
  scrapeBothHalves,
  loadBothHalvesCache,
  fetchPredictions,
  fetchAndCachePredictions,
  getTeamAnalysis,
  loadCachedPredictions,
  loadAnalysisCache,
  saveAnalysisCache,
  pruneResultsCache,
  scrapeMissingAnalysis,
  getResultsCache,
  scrapeRecentResults,
  scrapeYesterdayResults,
  getProSoccerUrl,
  getProSoccerCandidateUrls,
  extractProSoccerDate,
  parseProSoccerPage,
  findMissedMatches
};
