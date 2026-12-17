const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
let generatePostThumbnail;
function getGeneratePostThumbnail() {
  if (!generatePostThumbnail) {
    generatePostThumbnail = require('../../scripts/generate-thumbnail').generatePostThumbnail;
  }
  return generatePostThumbnail;
}
const { asNumber } = require('../services/liveTips');
const { getCachedLive } = require('../services/scrapeLive');
const { getSettledTodayTips, getSettledTipsForDate } = require('../services/liveTipHistory');
// The engine is async because it now prices legs from real bookmaker odds
// (The Odds API) instead of the resident model. Model-only pricing could never
// reach the 2.50-4.00 band, so the accumulator is built from verified lines.
const { buildTwoOddsOfDay, watDate } = require('../services/twoOddsOfDay');
const { buildTicket } = require('../services/ticketBuilder');
const { getAvailableMatches } = require('../services/bookingCodes/resolver');
const { buildGiantPool, getGiantPoolHistory } = require('../services/authorPicks');
const { fetchTodayStreaks } = require('../services/h2hWinningStreaks');
const { findMatchingResult } = require('../utils/helpers');
const { lagosDate } = require('../utils/dates');
const { FREE_VISIBLE, applyLimits } = require('../utils/limits');
const { HEAVY_SCRAPES_ENABLED } = require('../services/runtimeMode');
const { getOddsComparison } = require('../services/oddsComparison');
const { optionalAuth, requireAuth, requirePro: requireProMiddleware, requireAdmin, logAdminAction } = require('../middleware/auth');
const payment = require('../services/payment');
const whop = require('../services/whop');
const paypal = require('../services/paypal');
const nowpayments = require('../services/nowpayments');
const welcomeEmail = require('../services/welcomeEmail');
const { sendSiteEnquiry } = require('../services/siteEnquiryEmail');
const enquiryRateLimit = require('express-rate-limit');

const siteEnquiryLimiter = enquiryRateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many messages sent. Please try again later.' }
});

function enquiryValue(body, key, maxLength) {
  var value = String((body && body[key]) || '').trim();
  return value.length <= maxLength ? value : null;
}

function isValidEnquiryEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
}

router.post('/contact/enquiry', siteEnquiryLimiter, async function (req, res) {
  var body = req.body || {};
  if (String(body.website || '').trim()) return res.json({ success: true });
  var name = enquiryValue(body, 'name', 120);
  var email = enquiryValue(body, 'email', 254);
  var subject = enquiryValue(body, 'subject', 180);
  var message = enquiryValue(body, 'message', 5000);
  if (name === null || email === null || subject === null || message === null) {
    return res.status(400).json({ error: 'One or more fields are too long.' });
  }
  if (!name || !email || !subject || !message || !isValidEnquiryEmail(email)) {
    return res.status(400).json({ error: 'Please provide your name, a valid email, subject, and message.' });
  }
  var result = await sendSiteEnquiry({
    title: 'New WinFulltime contact message',
    subject: 'WinFulltime contact: ' + subject,
    replyTo: email,
    fields: [
      { label: 'Name', value: name },
      { label: 'Email', value: email },
      { label: 'Subject', value: subject },
      { label: 'Message', value: message }
    ]
  });
  if (!result.sent) return res.status(result.status || 502).json({ error: result.error });
  return res.json({ success: true });
});

router.post('/advertise/enquiry', siteEnquiryLimiter, async function (req, res) {
  var body = req.body || {};
  if (String(body.websiteTrap || '').trim()) return res.json({ success: true });
  var labels = [
    ['fullName', 'Contact person', 120, true], ['email', 'Email', 254, true],
    ['phone', 'Phone', 80, false], ['company', 'Company / brand', 160, true],
    ['websiteUrl', 'Website', 500, true], ['placement', 'Desired placement', 160, true],
    ['duration', 'Campaign duration', 120, true], ['budget', 'Approximate budget', 120, true],
    ['startDate', 'Preferred start date', 40, false], ['audience', 'Target audience / geography', 300, false],
    ['offerUrl', 'Landing page / offer', 500, false], ['campaignDetails', 'Campaign details', 5000, true]
  ];
  var fields = [];
  var values = {};
  for (var i = 0; i < labels.length; i++) {
    var item = labels[i];
    var value = enquiryValue(body, item[0], item[2]);
    if (value === null) return res.status(400).json({ error: 'One or more fields are too long.' });
    if (item[3] && !value) return res.status(400).json({ error: 'Please complete all required fields.' });
    values[item[0]] = value;
    fields.push({ label: item[1], value: value });
  }
  if (!isValidEnquiryEmail(values.email)) return res.status(400).json({ error: 'Please provide a valid email address.' });
  var result = await sendSiteEnquiry({
    title: 'New WinFulltime advertising enquiry',
    subject: 'WinFulltime advertising enquiry: ' + values.company,
    replyTo: values.email,
    fields: fields
  });
  if (!result.sent) return res.status(result.status || 502).json({ error: result.error });
  return res.json({ success: true });
});

// Active payment provider: set PAYMENT_PROVIDER=whop to route the existing
// /api/checkout, /api/portal and /api/subscription/cancel endpoints to Whop
// instead of Lemon Squeezy. Defaults to Lemon Squeezy.
function activePayment() {
  return process.env.PAYMENT_PROVIDER === 'whop' ? whop : payment;
}

// Resolve the payment provider that actually owns a subscription, by looking
// up the matching payments row (payment_method='whop' | 'lemonsqueezy' | 'paypal').
// Falls back to PAYMENT_PROVIDER so admin-/lifetime-created or legacy rows
// without a payment still behave correctly.
async function providerForPaymentId(paymentId) {
  try {
    if (supabase && paymentId) {
      var pay = await supabase.from('payments').select('payment_method')
        .eq('provider_payment_id', paymentId).limit(1).maybeSingle();
      if (pay.data && pay.data.payment_method === 'whop') return whop;
      if (pay.data && pay.data.payment_method === 'lemonsqueezy') return payment;
      if (pay.data && pay.data.payment_method === 'paypal') return paypal;
      if (pay.data && pay.data.payment_method === 'nowpayments') return nowpayments;
    }
  } catch (e) {}
  return activePayment();
}

// API-Football was fully removed: the upstream subscription is suspended, so every
// call failed and the request path was pure overhead. 2 Odds now prices its legs
// from live bookmaker odds (The Odds API) rather than resident model estimates --
// the model could not reach the 2.50-4.00 band at any confidence floor, so the
// accumulator was previously incapable of producing a ticket. buildTicket still
// falls back to estimatedOdds when no verified line is supplied.
let scraperService = null;
let cornersLastScrape = null;
const SCRAPE_INTERVAL_MS = 2 * 60 * 60 * 1000;
function getScraperService() {
  if (!scraperService) {
    scraperService = require('../services/scraper');
  }
  return scraperService;
}

let supabase = null;
let isRefreshing = false;
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

if (supabaseUrl && supabaseKey) {
  try {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(supabaseUrl, supabaseKey);
  } catch (e) {
    console.log('Supabase not available:', e.message);
  }
}

const DISPOSABLE_DOMAINS = [
  'mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com',
  'throwaway.email', 'yopmail.com', 'trashmail.com', 'mailnator.com',
  'temp-mail.org', 'disposablemail.com', 'mailmetrash.com', 'trash2009.com',
  'spamgourmet.com', '33mail.com', 'jetable.org', 'trashmail.net',
  'mailexpire.com', 'spambox.us', 'mytrashmail.com', 'mytemp.email',
  'fakemailgenerator.com', 'getairmail.com', 'emailondeck.com',
  'maildrop.cc', 'inboxbear.com', 'tempinbox.com', 'sharklasers.com',
  'guerrillamail.info', 'grr.la', 'pokemail.net', 'spam4.me'
];

function isDisposableEmail(email) {
  var domain = (email || '').split('@')[1];
  if (!domain) return false;
  domain = domain.toLowerCase().trim();
  var parts = domain.split('.');
  while (parts.length > 2) { parts.shift(); }
  var baseDomain = parts.join('.');
  return DISPOSABLE_DOMAINS.indexOf(baseDomain) !== -1;
}

const ANON_RATE_FILE = path.join(__dirname, '..', '..', 'anon-rate-cache.json');

function loadAnonRateCache() {
  try {
    if (fs.existsSync(ANON_RATE_FILE)) {
      return JSON.parse(fs.readFileSync(ANON_RATE_FILE, 'utf8'));
    }
  } catch (e) {
    console.warn('[anon-rate] Failed to load cache:', e.message);
  }
  return {};
}

function saveAnonRateCache(data) {
  try {
    fs.writeFileSync(ANON_RATE_FILE, JSON.stringify(data));
  } catch (e) {
    console.warn('[anon-rate] Failed to save cache:', e.message);
  }
}

async function checkUserVipStatus(userId) {
  if (!userId || !supabase) return { isVip: false };
  
  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('vip_status, vip_expires_at')
      .eq('id', userId)
      .single();
    
    if (profile && (profile.vip_status === 'vip' || profile.vip_status === 'admin')) {
      const isValid = !profile.vip_expires_at || new Date(profile.vip_expires_at) > new Date();
      if (isValid) return { isVip: true };
    }
  } catch (e) {
    console.log('VIP check error:', e.message);
  }
  
  return { isVip: false };
}

// Membership decisions for the new VIP product must be based on a Supabase
// bearer token, never on a browser-supplied user ID header.
async function getAuthenticatedUser(req) {
  const header = String(req.headers.authorization || '');
  const token = header.match(/^Bearer\s+(.+)$/i);
  if (!token || !supabase) return null;
  try {
    const { data, error } = await supabase.auth.getUser(token[1]);
    if (error || !data || !data.user) return null;
    return { id: data.user.id, email: data.user.email || '' };
  } catch (error) {
    console.warn('[vip-auth] Token validation failed:', error.message);
    return null;
  }
}

async function isAuthenticatedVip(req) {
  const user = await getAuthenticatedUser(req);
  if (!user) return false;
  const result = await checkUserVipStatus(user.id);
  return result.isVip === true;
}



function findLegResult(predMatch, fixtureResults) {
  const predTeams = splitMatch(predMatch);
  if (predTeams.length !== 2) return null;
  const [predHome, predAway] = predTeams;
  let bestMatch = null, bestScore = 0;
  for (const result of fixtureResults) {
    const resultTeams = splitMatch(result.key);
    if (resultTeams.length !== 2) continue;
    const [resHome, resAway] = resultTeams;
    const comparisons = [
      { home: teamSimilarity(predHome, resHome), away: teamSimilarity(predAway, resAway), score: result.score },
      { home: teamSimilarity(predHome, resAway), away: teamSimilarity(predAway, resHome), score: { home: result.score.away, away: result.score.home } }
    ];
    for (const comparison of comparisons) {
      const combined = (comparison.home + comparison.away) / 2;
      if (comparison.home >= 0.5 && comparison.away >= 0.5 && combined > bestScore && combined >= 0.7) {
        bestScore = combined;
        bestMatch = comparison.score;
      }
    }
  }
  return bestMatch;
}

function didLegWin(leg, score) {
  if (!score || score.home == null || score.away == null) return null;
  const h = Number(score.home), a = Number(score.away);
  const cat = (leg.category || '').toLowerCase();
  const sel = (leg.selection || '').toLowerCase();
  if (cat === '1x2') {
    if (sel === 'home win' || sel === '1') return h > a;
    if (sel === 'away win' || sel === '2') return a > h;
    if (sel === 'draw' || sel === 'x') return h === a;
    if (sel === '1x') return h >= a;
    if (sel === 'x2') return a >= h;
    if (sel === '12') return h !== a;
  }
  if (cat === 'over15') return (h + a) > 1.5;
  if (cat === 'over25') return (h + a) > 2.5;
  if (cat === 'under25') return (h + a) < 2.5;
  if (cat === 'btts') return h > 0 && a > 0;
  if (cat === 'bttsno') return h === 0 || a === 0;
  return null;
}

function vipPredictionData() {
  const data = getScraperService().loadCachedPredictions() || {};
  const corners = getScraperService().loadCornersCache();
  const corners1x2 = getScraperService().loadCorners1x2Cache();
  const cards = getScraperService().loadCardsCache();
  if (corners && Array.isArray(corners.matches)) data.cornersMatches = corners.matches;
  if (corners1x2 && Array.isArray(corners1x2.matches)) data.corners1x2Matches = corners1x2.matches;
  if (cards && Array.isArray(cards.matches)) data.cardsMatches = cards.matches;
  return data;
}

// Corners and Cards are scraped separately from the main predictions and their
// caches can sit stale for days, which made best-picks show old fixtures.
// Refresh either one when its cache is not from today so the daily build uses
// fresh matches. The load*Cache helpers keep returning stale data by design, so
// freshness is checked against the cache's own date field.
async function refreshCornersAndCardsIfStale() {
  if (!HEAVY_SCRAPES_ENABLED) return;
  const today = lagosDate(0);

  const corners = getScraperService().loadCornersCache();
  if (!corners || corners.date !== today || !corners.matches || !corners.matches.length) {
    try {
      await getScraperService().scrapeCorners();
      console.log('[API] Corners refreshed for best-picks (was: ' + (corners ? corners.date : 'none') + ')');
    } catch (e) {
      console.error('[API] Corners refresh failed:', e.message);
    }
  }

  const cards = getScraperService().loadCardsCache();
  if (!cards || cards.date !== today || !cards.matches || !cards.matches.length) {
    try {
      await getScraperService().scrapeCards();
      console.log('[API] Cards refreshed for best-picks (was: ' + (cards ? cards.date : 'none') + ')');
    } catch (e) {
      console.error('[API] Cards refresh failed:', e.message);
    }
  }
}

function emptyPredictionData(error) {
  return {
    success: true,
    dates: [],
    matches: [],
    over15Matches: [],
    over25Matches: [],
    under25Matches: [],
    bttsMatches: [],
    winstreakMatches: [],
    losestreakMatches: [],
    drawstreakMatches: [],
    perfectRecordMatches: [],
    teamToScoreMatches: [],
    teamToScore2PlusMatches: [],
    cardsMatches: [],
    cornersMatches: [],
    corners1x2Matches: [],
    totalMatches: 0,
    totalOver15: 0,
    totalOver25: 0,
    totalUnder25: 0,
    totalBtts: 0,
    totalWinstreak: 0,
    totalLosestreak: 0,
    totalDrawstreak: 0,
    totalPerfectRecord: 0,
    error: error
  };
}

router.get('/predictions', optionalAuth, async (req, res) => {
  try {
    const isVip = req.user ? await (async function() {
      if (!supabase) return false;
      try {
        const { data: profile } = await supabase.from('profiles').select('vip_status, vip_expires_at').eq('id', req.user.id).single();
        if (profile && (profile.vip_status === 'vip' || profile.vip_status === 'admin') && (!profile.vip_expires_at || new Date(profile.vip_expires_at) > new Date())) return true;
      } catch (e) {}
      return false;
    })() : false;
    
    let data;
    // Prefer the daily full snapshot committed by the GitHub Pages build. It is
    // the freshest complete dataset (every market merged and results-enriched),
    // and the live scraper cannot fully run on Render (Puppeteer is disabled).
    // Falls back to the scraper cache, then a live fetch.
    const snapshotFile = path.join(__dirname, '..', '..', 'data', 'full-predictions.json');
    let snapshot = null;
    try {
      if (fs.existsSync(snapshotFile)) {
        snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      }
    } catch (e) {
      console.error('[API] Failed to read full-predictions snapshot:', e.message);
    }

    const cached = (snapshot && snapshot.matches && snapshot.matches.length)
      ? null
      : getScraperService().loadCachedPredictions();

    if (snapshot && snapshot.matches && snapshot.matches.length) {
      console.log('[API] Serving from full-predictions snapshot');
      data = snapshot;
    } else if (cached && cached.isStale) {
      if (HEAVY_SCRAPES_ENABLED) {
        console.log('[API] Cache is stale, triggering background refresh...');
        setImmediate(async () => {
          try {
            await getScraperService().fetchPredictions();
            console.log('[API] Background refresh completed');
          } catch (e) {
            console.error('[API] Background refresh failed:', e.message);
          }
        });
      } else {
        console.log('[API] Cache is stale; thin web mode will not refresh it.');
      }
      delete cached.isStale;
      data = cached;
    } else if (cached) {
      console.log('[API] Serving from preloaded cache');
      data = cached;
    } else if (!HEAVY_SCRAPES_ENABLED) {
      console.log('[API] Thin web mode: no prediction cache available');
      return res.json(emptyPredictionData('Data temporarily unavailable'));
    } else {
      try {
        data = await getScraperService().fetchPredictions();
      } catch (scraperError) {
        console.error('Scraper error:', scraperError.message);
        return res.json(emptyPredictionData('Data temporarily unavailable'));
      }
    }
    
    // Load results cache and match with predictions
    let resultsCache = {};
    try {
      if (getScraperService().getResultsCache) {
        resultsCache = getScraperService().getResultsCache();
        console.log('[API] Results cache dates:', Object.keys(resultsCache));
      }
    } catch (e) {
      console.error('Error loading results cache:', e.message);
    }
    
    // Build results grouped by date for matching
    const resultsByDate = {};
    for (const dateKey of Object.keys(resultsCache)) {
      const arr = [];
      const dateResults = resultsCache[dateKey];
      for (const [resultKey, score] of Object.entries(dateResults)) {
        arr.push({ key: resultKey, score });
      }
      resultsByDate[dateKey] = arr;
    }
    console.log('[API] Results dates loaded:', Object.keys(resultsCache).length);
    
    // Normalize team name for matching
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
    
    // Get significant tokens from team name (filter out common words)
    function getSignificantTokens(name) {
      const commonWords = new Set(['fc', 'sc', 'ac', 'rc', 'us', 'ud', 'utd', 'as', 'ss', 'cf', 'cd', 'de', 'da', 'do', 'el', 'la', 'le', 'il', 'al', 'united', 'city', 'club', 'team', 'sporting', 'athletic', 'association', 'real', 'inter', 'san', 'saint', 'st']);
      return normalizeTeam(name).split(/\s+/).filter(t => t.length > 2 && !commonWords.has(t));
    }
    
    // Calculate similarity between two team names
    function teamSimilarity(name1, name2) {
      const norm1 = normalizeTeam(name1);
      const norm2 = normalizeTeam(name2);
      
      // Exact match
      if (norm1 === norm2) return 1.0;
      
      // One contains the other
      if (norm1.includes(norm2) || norm2.includes(norm1)) return 0.9;
      if (norm1.length >= 7 && norm2.length >= 7 && editSimilarity(norm1, norm2) >= 0.85) return 0.85;
      
      // Token-based similarity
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
    
    // Find best matching result for a prediction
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
          if (comparison.home >= 0.5 && comparison.away >= 0.5 && combined > bestScore && combined >= 0.7) {
            bestScore = combined;
            bestMatch = comparison.score;
          }
        }
      }
      
      return bestMatch;
    }
    
    // Enrich predictions with results
    const enrichWithResults = (matches) => {
      if (!matches) return [];
      
      const today = data.date || new Date().toISOString().split('T')[0];
      
      return matches.map(match => {
        const matchKey = match.match;
        const matchDateStr = (match.date || '').trim();
        
        if (matchDateStr > today) {
          return { ...match, result: null };
        }
        
        const result = findResult(matchKey, matchDateStr);
        return { ...match, result };
      });
    };
    
    // Only re-enrich when the runtime results cache has rows. When it is empty
    // (fresh deploy) the snapshot already carries baked-in results, and running
    // enrichWithResults would overwrite those with nulls.
    if (Object.keys(resultsByDate).length > 0) {
      data.matches = enrichWithResults(data.matches);
      data.over25Matches = enrichWithResults(data.over25Matches);
      data.over15Matches = enrichWithResults(data.over15Matches);
      data.under25Matches = enrichWithResults(data.under25Matches);
      data.bttsMatches = enrichWithResults(data.bttsMatches);
    }
    
    // Load corners data. The runtime caches may be absent or stale on Render,
    // so only override the snapshot/loaded arrays when we actually have rows.
    const cornersData = getScraperService().loadCornersCache();
    if (cornersData && cornersData.matches && cornersData.matches.length) {
      data.cornersMatches = cornersData.matches;
    } else {
      data.cornersMatches = data.cornersMatches || [];
    }

    const corners1x2Data = getScraperService().loadCorners1x2Cache();
    if (corners1x2Data && corners1x2Data.matches && corners1x2Data.matches.length) {
      data.corners1x2Matches = corners1x2Data.matches;
    } else {
      data.corners1x2Matches = data.corners1x2Matches || [];
    }
    
    // Load cards data
    const cardsData = getScraperService().loadCardsCache();
    if (cardsData && cardsData.matches && cardsData.matches.length) {
      data.cardsMatches = cardsData.matches;
    } else {
      data.cardsMatches = data.cardsMatches || [];
    }
    
    // Load both halves data (replaces Team to Score 2+)
    const bothHalvesData = getScraperService().loadBothHalvesCache();
    if (bothHalvesData && bothHalvesData.matches && bothHalvesData.matches.length) {
      data.teamToScore2PlusMatches = bothHalvesData.matches;
    } else {
      data.teamToScore2PlusMatches = data.teamToScore2PlusMatches || [];
    }
    
    if (!data.over15Matches || data.over15Matches.length === 0) {
      data.over15Matches = data.matches ? data.matches.filter(m => m.tip === 'Over 1.5') : [];
    }
    if (!data.over25Matches || data.over25Matches.length === 0) {
      data.over25Matches = data.matches ? data.matches.filter(m => m.tip === 'Over 2.5') : [];
    }
    if (!data.under25Matches || data.under25Matches.length === 0) {
      data.under25Matches = data.matches ? data.matches.filter(m => m.tip === 'Under 2.5') : [];
    }
    if (!data.bttsMatches || data.bttsMatches.length === 0) {
      data.bttsMatches = data.matches ? data.matches.filter(m => m.tip === 'BTTS') : [];
    }
    if (!data.winstreakMatches) data.winstreakMatches = [];
    if (!data.losestreakMatches) data.losestreakMatches = [];
    if (!data.drawstreakMatches) data.drawstreakMatches = [];
    if (!data.perfectRecordMatches) data.perfectRecordMatches = [];
    if (!data.teamToScoreMatches) data.teamToScoreMatches = [];
    if (!data.teamToScore2PlusMatches) data.teamToScore2PlusMatches = [];
    
    const limitedData = applyLimits(data, isVip);
    
    res.json(limitedData);
  } catch (err) {
    console.error('Predictions error:', err.message);
    const fallbackData = {
      success: true,
      date: new Date().toISOString().split('T')[0],
      totalMatches: 0,
      matches: [],
      over25Matches: [],
      over15Matches: [],
      under25Matches: [],
      bttsMatches: [],
      winstreakMatches: [],
      losestreakMatches: [],
      drawstreakMatches: [],
      perfectRecordMatches: [],
      teamToScoreMatches: [],
      teamToScore2PlusMatches: [],
      corners1x2Matches: [],
      message: 'Predictions currently unavailable. Please try again later.'
    };
    res.json(fallbackData);
  }
});

router.get('/refresh', requireAdmin, async (req, res) => {
  if (!HEAVY_SCRAPES_ENABLED) {
    return res.json({ success: false, message: 'Refresh is disabled in thin web mode' });
  }

  if (isRefreshing) {
    return res.json({ success: false, message: 'Refresh already in progress' });
  }
  
  isRefreshing = true;
  res.json({ success: true, message: 'Refresh started in background' });
  
  try {
    console.log('Manual refresh triggered');
    await getScraperService().fetchAndCachePredictions();
    console.log('Manual refresh completed');
  } catch (error) {
    console.error('Manual refresh error:', error.message);
  } finally {
    isRefreshing = false;
  }
});

router.post('/ai-summary', async (req, res) => {
  res.status(503).json({ success: false, message: 'AI summary service is currently disabled' });
});

router.get('/corners', async (req, res) => {
  try {
    let cornersData = getScraperService().loadCornersCache();

    if (!HEAVY_SCRAPES_ENABLED) {
      return res.json(cornersData || { success: true, totalMatches: 0, matches: [] });
    }
    
    if (cornersData) {
      const now = Date.now();
      const scrapedRecently = cornersLastScrape && (now - cornersLastScrape) < SCRAPE_INTERVAL_MS;
      
      if (scrapedRecently) {
        console.log('[API] Using cached corners data (within 2-hour window)');
        return res.json(cornersData);
      }
    }
    
    console.log('[API] Scraping corners... (no cache or stale)');
    cornersData = await getScraperService().scrapeCorners();
    cornersLastScrape = Date.now();
    
    res.json(cornersData);
  } catch (err) {
    console.error('Corners error:', err.message);
    res.json({ success: true, totalMatches: 0, matches: [] });
  }
});

let cardsLastScrape = null;

const NEWS_SOURCES = [
  { name: 'BBC Sport', url: 'https://feeds.bbci.co.uk/sport/rss.xml' },
  { name: 'The Guardian', url: 'https://www.theguardian.com/football/rss' },
  { name: 'ESPN', url: 'https://www.espn.com/espn/rss/soccer/news' }
];

let newsCache = { articles: [], lastFetched: null };
const NEWS_CACHE_DURATION = 15 * 60 * 1000;

async function fetchFootballNews() {
  const axios = require('axios');
  const Parser = require('rss-parser');
  const parser = new Parser();
  
  const allArticles = [];
  const seenUrls = new Set();
  
  for (const source of NEWS_SOURCES) {
    try {
      const feed = await parser.parseURL(source.url);
      feed.items.forEach(item => {
        const title = item.title || '';
        if (!seenUrls.has(item.link) && 
            (title.toLowerCase().includes('football') || 
             title.toLowerCase().includes('soccer') ||
             title.toLowerCase().includes('premier league') ||
             title.toLowerCase().includes('champions league') ||
             title.toLowerCase().includes('liga') ||
             title.toLowerCase().includes('world cup') ||
             title.toLowerCase().includes('transfer'))) {
          seenUrls.add(item.link);
          allArticles.push({
            title: title,
            description: item.contentSnippet || item.content || '',
            url: item.link,
            source: source.name,
            image: item.enclosure?.url || null,
            publishedAt: item.pubDate || item.isoDate || null
          });
        }
      });
    } catch (err) {
      console.log(`Error fetching from ${source.name}:`, err.message);
    }
  }
  
  allArticles.sort((a, b) => {
    const dateA = new Date(a.publishedAt || 0);
    const dateB = new Date(b.publishedAt || 0);
    return dateB - dateA;
  });
  
  return allArticles.slice(0, 20);
}

router.get('/news', async (req, res) => {
  const now = Date.now();
  
  if (newsCache.articles.length > 0 && 
      newsCache.lastFetched && 
      (now - newsCache.lastFetched) < NEWS_CACHE_DURATION) {
    return res.json({ success: true, articles: newsCache.articles, cached: true });
  }
  
  try {
    const articles = await fetchFootballNews();
    newsCache = { articles, lastFetched: now };
    res.json({ success: true, articles });
  } catch (error) {
    console.error('News error:', error.message);
    if (newsCache.articles.length > 0) {
      return res.json({ success: true, articles: newsCache.articles, cached: true });
    }
    res.json({ success: false, articles: [], error: 'Failed to fetch news' });
  }
});

router.get('/cards', async (req, res) => {
  try {
    let cardsData = getScraperService().loadCardsCache();

    if (!HEAVY_SCRAPES_ENABLED) {
      return res.json(cardsData || { success: true, totalMatches: 0, matches: [] });
    }
    
    if (cardsData) {
      const now = Date.now();
      const scrapedRecently = cardsLastScrape && (now - cardsLastScrape) < SCRAPE_INTERVAL_MS;
      
      if (scrapedRecently) {
        console.log('[API] Using cached cards data (within 2-hour window)');
        return res.json(cardsData);
      }
    }
    
    console.log('[API] Scraping cards... (no cache or stale)');
    cardsData = await getScraperService().scrapeCards();
    cardsLastScrape = Date.now();
    
    res.json(cardsData);
  } catch (err) {
    console.error('Cards error:', err.message);
    res.json({ success: true, totalMatches: 0, matches: [] });
  }
});

// Articles API
const articlesFile = path.join(__dirname, '../../articles-manifest.json');

router.get('/articles', (req, res) => {
  try {
    const data = fs.readFileSync(articlesFile, 'utf8');
    const articles = JSON.parse(data);
    const today = new Date().toISOString().split('T')[0];
    
    // Split into scheduled and published
    const published = articles.filter(a => a.published);
    const scheduled = articles.filter(a => !a.published);
    
    res.json({ success: true, published, scheduled, all: articles });
  } catch (e) {
    res.json({ success: false, error: e.message, published: [], scheduled: [] });
  }
});

router.post('/articles/publish', requireAdmin, async (req, res) => {
  const { slug } = req.body;
  if (!slug) {
    return res.json({ success: false, error: 'Missing slug' });
  }
  
  try {
    const data = fs.readFileSync(articlesFile, 'utf8');
    const articles = JSON.parse(data);
    
    const updated = articles.map(a => {
      if (a.slug === slug) {
        return { ...a, published: true };
      }
      return a;
    });
    
    const thumbnail = await getGeneratePostThumbnail()(slug);
    fs.writeFileSync(articlesFile, JSON.stringify(updated, null, 2));
    res.json({ success: true, message: `Published ${slug}`, thumbnailGenerated: Boolean(thumbnail) });
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

// H2H Unbeaten Streaks (cached from daily scrape)
const pathH2hCache = path.join(__dirname, '../../h2h-unbeaten-cache.json');
router.get('/h2h-unbeaten', (req, res) => {
  try {
    if (fs.existsSync(pathH2hCache)) {
      const cache = JSON.parse(fs.readFileSync(pathH2hCache, 'utf8'));
      // support both legacy { date, matches } and new { dates: { "date": [...] } } formats
      let dates = cache.dates;
      if (!dates && cache.date && Array.isArray(cache.matches)) {
        dates = { [cache.date]: cache.matches };
      }
      dates = dates || {};
      const requestedDate = req.query.date;
      if (requestedDate && dates[requestedDate]) {
        return res.json({ success: true, date: requestedDate, matches: dates[requestedDate], allDates: Object.keys(dates) });
      }
      return res.json({ success: true, dates, allDates: Object.keys(dates) });
    }
    res.json({ success: true, dates: {}, allDates: [], matches: [], message: 'No data yet - first scrape runs at 4 AM' });
  } catch (e) {
    res.json({ success: false, error: e.message, matches: [] });
  }
});

// GET /api/vip - Forebet Team To Score / match-winner record cert tips.
// Picks live in a committed forebet-vip-cache.json (scraped daily from a
// residential IP by scripts/scrape-forebet-vip.ps1; Forebet blocks datacenter
// IPs). Pro members get the full list; free users get a 3-pick preview with a
// lockedTotal so the page renders placeholder cards. Only the preview picks
// ever leave the server for free visitors - the rest are never placed in the
// static public/ tree, so non-members cannot fetch them.
const pathVipCache = path.join(__dirname, '../../forebet-vip-cache.json');

function vipLagosDateStr(dayOffset) {
  var parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  var v = {};
  parts.forEach(function (p) { v[p.type] = p.value; });
  var d = new Date(Date.UTC(Number(v.year), Number(v.month) - 1, Number(v.day)));
  d.setUTCDate(d.getUTCDate() + (dayOffset || 0));
  return d.toISOString().slice(0, 10);
}

// VIP picks are match-winner or team-to-score calls. Odds and any analysis
// text are NOT part of the tip presentation: strip every price field
// (top-level and inside the prop list) and any stale analysis field before
// the payload ever leaves the server.
function sanitizeVipPick(p) {
  if (!p || typeof p !== 'object') return p;
  const copy = Object.assign({}, p);
  delete copy.estimatedOdd;
  delete copy.analysis;
  if (Array.isArray(copy.teamScoreProps)) {
    copy.teamScoreProps = copy.teamScoreProps.map(function (x) {
      if (!x || typeof x !== 'object') return x;
      const c = Object.assign({}, x);
      delete c.estimatedOdd;
      return c;
    });
  }
  return copy;
}

router.get('/vip', optionalAuth, async function (req, res) {
  try {
    if (!fs.existsSync(pathVipCache)) {
      return res.json({ isPro: true, dates: {}, allDates: [], lastFetch: null, message: 'Team To Score picks publish each morning.' });
    }
    const cache = JSON.parse(fs.readFileSync(pathVipCache, 'utf8'));
    const isPro = await resolveIsPro(req);
    const requestedDate = req.query.date;

    if (isPro) {
      const dates = {};
      for (const d of Object.keys(cache.dates || {})) {
        dates[d] = (cache.dates[d] || []).map(sanitizeVipPick);
      }
      if (requestedDate && dates[requestedDate]) {
        return res.json({
          isPro: true,
          lastFetch: cache.lastFetch || null,
          meta: cache.meta || null,
          date: requestedDate,
          picks: dates[requestedDate],
          allDates: Object.keys(dates)
        });
      }
      return res.json({
        isPro: true,
        lastFetch: cache.lastFetch || null,
        meta: cache.meta || null,
        dates,
        allDates: Object.keys(dates)
      });
    }

    // Free preview: the today's-date pool only, trimmed to the middle 3 so the
    // highest-confidence calls stay behind the paywall, with the full-day count
    // surfaced as lockedTotal for the placeholder cards.
    var today = vipLagosDateStr(0);
    var full = (cache.dates[today] || []).map(sanitizeVipPick);
    var total = full.length;
    var freeVisible = Math.min(total, 3);
    var lockedTotal = Math.max(0, total - 3);
    var preview = full;
    if (total > 3) {
      var start = Math.floor((total - 3) / 2);
      preview = full.slice(start, start + 3);
    }
    var datesOut = {};
    if (preview.length) datesOut[today] = preview;
    res.json({
      isPro: false,
      lastFetch: cache.lastFetch || null,
      meta: cache.meta || null,
      dates: datesOut,
      allDates: Object.keys(datesOut),
      freeVisible: freeVisible,
      lockedTotal: lockedTotal,
      date: today
    });
  } catch (e) {
    console.error('[api/vip] Error:', e.message);
    res.status(500).json({ error: 'Failed to load Team To Score picks' });
  }
});

// GET /api/highest-scoring-half — gated market. Free users get a teaser of
// FREE_VISIBLE picks per date (plus the per-date totals used to render locked
// placeholder cards); Pro/VIP get the full cache. Picks live in the committed
// highest-scoring-half-cache.json produced from statarea.com predictions.
const pathHshCache = path.join(__dirname, '../../highest-scoring-half-cache.json');

router.get('/highest-scoring-half', optionalAuth, async function (req, res) {
  try {
    if (!fs.existsSync(pathHshCache)) {
      return res.json({ isPro: false, freeVisible: FREE_VISIBLE, dates: {}, allDates: [], counts: {}, lastFetch: null });
    }
    const cache = JSON.parse(fs.readFileSync(pathHshCache, 'utf8'));
    const isPro = await resolveIsPro(req);
    const dates = cache.dates || {};
    const counts = {};
    Object.keys(dates).forEach(function (d) { counts[d] = Array.isArray(dates[d]) ? dates[d].length : 0; });
    const requestedDate = req.query.date;
    if (requestedDate && dates[requestedDate]) {
      const arr = Array.isArray(dates[requestedDate]) ? dates[requestedDate] : [];
      return res.json({
        isPro,
        freeVisible: isPro ? null : FREE_VISIBLE,
        lastFetch: cache.lastFetch || null,
        meta: cache.meta || null,
        date: requestedDate,
        picks: isPro ? arr : arr.slice(0, FREE_VISIBLE),
        totalPicks: arr.length,
        allDates: Object.keys(dates)
      });
    }
    const limitedDates = {};
    Object.keys(dates).forEach(function (d) {
      const arr = Array.isArray(dates[d]) ? dates[d] : [];
      limitedDates[d] = isPro ? arr : arr.slice(0, FREE_VISIBLE);
    });
    res.json({
      isPro,
      freeVisible: isPro ? null : FREE_VISIBLE,
      lastFetch: cache.lastFetch || null,
      meta: cache.meta || null,
      dates: limitedDates,
      counts,
      allDates: Object.keys(dates)
    });
  } catch (e) {
    console.error('[api/highest-scoring-half] Error:', e.message);
    res.status(500).json({ error: 'Failed to load highest-scoring-half picks' });
  }
});

// API-Football was removed. The ticket builder and the 1X2 widget fall back to
// model estimates when this reports available:false, so this stays a stable
// endpoint rather than a 404.
router.get('/football-odds', function(req, res) {
  const requestedDate = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
    ? req.query.date
    : new Date().toISOString().slice(0, 10);
  res.json({
    available: false,
    source: 'Model estimate',
    date: requestedDate,
    message: 'Verified bookmaker prices are no longer available. The ticket builder will use model estimates instead.',
    response: []
  });
});

// Live 1X2 odds comparison for the analysis pages, backed by The Odds API.
// The browser only ever calls this endpoint; the API key stays server-side.
// Responses are shaped { available, bookmakers: [...] } and degrade to
// { available: false, reason: ... } whenever the provider has no data.
router.get('/odds/comparison', async (req, res) => {
  try {
    const result = await getOddsComparison({
      home: req.query.home,
      away: req.query.away,
      date: req.query.date,
      league: req.query.league
    });
    res.json(result);
  } catch (error) {
    console.warn('[odds-comparison] Endpoint error:', error.message);
    res.json({ available: false, reason: 'server-error' });
  }
});

// 2 Odds of the Day is temporarily free for everyone. The ticket engine keeps
// the same data and risk rules; only the membership presentation is disabled.
let twoOddsCache = null;
const TWO_ODDS_CACHE_MS = 10 * 60 * 1000;
// Fix 1.1: the stale-prediction branch used to fire an un-deduplicated
// fetchPredictions() on every single request. Under concurrency that started
// several heavy scrapes at once on a small heap (memoryGuard names
// fetchPredictions as a spike source). One in-flight refresh + a cooldown.
let twoOddsRefreshPending = null;
let twoOddsRefreshLastAttempt = 0;
const TWO_ODDS_REFRESH_COOLDOWN_MS = 30 * 60 * 1000;
function triggerTwoOddsBackgroundRefresh() {
  if (!HEAVY_SCRAPES_ENABLED) return null;
  const now = Date.now();
  if (twoOddsRefreshPending) return twoOddsRefreshPending;
  if (now - twoOddsRefreshLastAttempt < TWO_ODDS_REFRESH_COOLDOWN_MS) return null;
  twoOddsRefreshLastAttempt = now;
  console.log('[two-odds] Pre-match data is stale, scheduling single background refresh...');
  twoOddsRefreshPending = getScraperService().fetchPredictions()
    .then(function() { twoOddsCache = null; })
    .catch(function(e) { console.error('[two-odds] Background refresh failed:', e.message); })
    .finally(function() { twoOddsRefreshPending = null; });
  return twoOddsRefreshPending;
}

router.get('/two-odds/today', async function(req, res) {
  try {
    const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : watDate();
    if (twoOddsCache && twoOddsCache.date === date && Date.now() - twoOddsCache.createdAt < TWO_ODDS_CACHE_MS) {
      return res.json({ ...twoOddsCache.payload, cached: true });
    }
    const predictions = vipPredictionData();
    if (predictions && predictions.isStale) {
      triggerTwoOddsBackgroundRefresh();
    }
    // The H2H streak lookup used to be awaited here with a 15s axios timeout and
    // no fast path, which is what pushed /two-odds/today past the Render gateway
    // timeout and returned 502. The rebuilt accumulator does not use it at all:
    // legs come from real bookmaker prices and are ranked on market consensus,
    // so the predicted-fixture feed is not part of the ticket.
    const payload = await buildTwoOddsOfDay({ date: date });
    if (payload && payload.available) {
      twoOddsCache = { date, createdAt: Date.now(), payload };
      const entry = { date: date, available: true, ticket: payload.ticket, generatedAt: payload.generatedAt, savedAt: new Date().toISOString() };
      try {
        const disk = loadTwoOddsHistoryDisk();
        if (!disk[date]) {
          disk[date] = entry;
          saveTwoOddsHistoryDisk(disk);
          console.log('[two-odds] Saved ticket for', date, 'to history disk cache');
        }
      } catch (e) { console.warn('[two-odds] Failed to save to history disk:', e.message); }
      saveTwoOddsHistorySupabase(date, entry);
    } else {
      // Fix 1.3: this used to be twoOddsCache = null, so a failed build was never
      // cached and every request rebuilt from scratch. Cache the unavailable
      // result for the normal TTL instead.
      twoOddsCache = { date, createdAt: Date.now(), payload: payload || { available: false, ticket: null } };
    }
    res.json({ ...payload, isVip: false, freeAccess: true, feature: '2 Odds of the Day' });
  } catch (error) {
    console.error('[two-odds] Build failed:', error.message);
    res.json({ available: false, isVip: false, freeAccess: true, feature: '2 Odds of the Day', reason: '2 Odds of the Day is being refreshed. Please check again shortly.', ticket: null });
  }
});


  // API-Football was removed (subscription suspended upstream). Live tips now
  // come from the resident FotMob engine served by /golden-tips and /live-matches.
  router.get('/live-tips', function(req, res) {
    res.json({
      available: false,
      opportunities: [],
      budgetLimited: false,
      message: 'Live tips are served from the in-play engine.',
      redirect: '/api/golden-tips'
    });
  });

const TWO_ODDS_HISTORY_DAYS = 4;
let twoOddsHistoryCache = null;
const TWO_ODDS_HISTORY_CACHE_MS = 30 * 60 * 1000;
const TWO_ODDS_HISTORY_DISK = path.join(__dirname, '..', '..', 'two-odds-history.json');
const TWO_ODDS_HISTORY_MAX_DAYS = 30;

function watDateOffset(dayOffset) {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  return watDate(d);
}

function loadTwoOddsHistoryDisk() {
  try {
    if (fs.existsSync(TWO_ODDS_HISTORY_DISK)) {
      return JSON.parse(fs.readFileSync(TWO_ODDS_HISTORY_DISK, 'utf8'));
    }
  } catch (e) {
    console.warn('[two-odds-history] Failed to load disk cache:', e.message);
  }
  return {};
}

function saveTwoOddsHistoryDisk(data) {
  try {
    fs.writeFileSync(TWO_ODDS_HISTORY_DISK, JSON.stringify(data, null, 2));
  } catch (e) {
    console.warn('[two-odds-history] Failed to save disk cache:', e.message);
  }
}

async function loadTwoOddsHistorySupabase() {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.from('two_odds_history').select('date, data');
    if (error) throw error;
    const result = {};
    (data || []).forEach(function(row) { result[row.date] = row.data; });
    return result;
  } catch (e) {
    console.warn('[two-odds-history] Supabase load failed:', e.message);
    return null;
  }
}

async function saveTwoOddsHistorySupabase(date, entry) {
  if (!supabase) return;
  try {
    const { error } = await supabase.from('two_odds_history').upsert(
      { date: date, data: entry },
      { onConflict: 'date' }
    );
    if (error) throw error;
    console.log('[two-odds-history] Saved ticket for', date, 'to Supabase');
  } catch (e) {
    console.warn('[two-odds-history] Supabase save failed:', e.message);
  }
}

function pruneTwoOddsHistory(disk) {
  const cutoff = watDateOffset(-TWO_ODDS_HISTORY_MAX_DAYS);
  let pruned = false;
  for (const key of Object.keys(disk)) {
    if (key < cutoff) { delete disk[key]; pruned = true; }
  }
  if (pruned) saveTwoOddsHistoryDisk(disk);
}

router.get('/two-odds/history', async function(req, res) {
  try {
    if (twoOddsHistoryCache && Date.now() - twoOddsHistoryCache.createdAt < TWO_ODDS_HISTORY_CACHE_MS) {
      return res.json({ ...twoOddsHistoryCache.payload, cached: true });
    }

    const disk = loadTwoOddsHistoryDisk();
    pruneTwoOddsHistory(disk);

    // Merge Supabase data into disk (durable backup survives restarts)
    const supabaseData = await loadTwoOddsHistorySupabase();
    if (supabaseData) {
      var merged = false;
      Object.keys(supabaseData).forEach(function(key) {
        if (!disk[key]) { disk[key] = supabaseData[key]; merged = true; }
      });
      if (merged) saveTwoOddsHistoryDisk(disk);
    }

    const predictions = vipPredictionData();

    const neededDates = [];
    for (let i = 1; i <= TWO_ODDS_HISTORY_DAYS; i++) {
      neededDates.push(watDateOffset(-i));
    }

    const results = neededDates.map(function(d) { return disk[d] || { date: d, available: false, ticket: null }; });
    const payload = { days: results };
    twoOddsHistoryCache = { createdAt: Date.now(), payload };
    res.json(payload);
  } catch (error) {
    console.error('[two-odds-history] Failed:', error.message);
    res.json({ days: [] });
  }
});

router.get('/live-matches', function (req, res) {
  const data = getCachedLive();
  if (!data) {
    return res.json({ available: false, matches: [], message: 'Live data is being collected. Please check again shortly.' });
  }
  res.json({ available: true, fetchedAt: data.fetchedAt, matchCount: data.matchCount, matches: data.matches });
});

let goldenTipsCache = null;
const GOLDEN_TIPS_CACHE_MS = 60 * 1000;
const MAX_LIVE_DATA_AGE_MS = 20 * 60 * 1000;

router.get('/golden-tips', optionalAuth, async function (req, res) {
  let payload;
  if (goldenTipsCache && Date.now() - goldenTipsCache.createdAt < GOLDEN_TIPS_CACHE_MS) {
    payload = { ...goldenTipsCache.payload, cached: true };
  } else {
    const liveData = getCachedLive();
    const liveDataAge = liveData && liveData.fetchedAt ? Date.now() - new Date(liveData.fetchedAt).getTime() : Infinity;
    if (!liveData || liveDataAge > MAX_LIVE_DATA_AGE_MS || !liveData.matches || liveData.matches.length === 0) {
      var reason = !liveData ? 'noLiveCache' : liveDataAge > MAX_LIVE_DATA_AGE_MS ? 'stale (' + Math.round(liveDataAge / 1000) + 's old)' : 'noMatches';
      console.log('[golden-tips] API returning empty — reason: ' + reason);
      return res.json({ available: false, opportunities: [], message: 'Live data is not available yet. Tips will appear once live matches are detected.' });
    }

    // Return only new, first-time tips published during the current live-data
    // cycle. A fixture is never suggested twice on the same day.
    const opportunities = Array.isArray(liveData.publishedTips) ? liveData.publishedTips : [];

    payload = {
      available: true,
      fetchedAt: new Date().toISOString(),
      matchCount: liveData.matchCount,
      analyzedMatchCount: liveData.detailedMatchCount || 0,
      formMatchCount: liveData.formMatchCount || 0,
      streakMatchCount: liveData.streakMatchCount || 0,
      matchStreakCount: liveData.matchStreakCount || 0,
      refreshSeconds: GOLDEN_TIPS_CACHE_MS / 1000,
      opportunities: opportunities
    };

    console.log('[golden-tips] matches=' + liveData.matchCount + ' opportunities=' + opportunities.length);
    goldenTipsCache = { createdAt: Date.now(), payload: { ...payload } };
  }

  // In-play golden tips are a Pro feature. Free users get a small teaser; the
  // rest of the picks never leave the server (placeholder cards are rendered
  // client-side from lockedTotal). Users who want every alert in realtime can
  // join the Telegram channel (https://t.me/winfulltime).
  const allOpportunities = Array.isArray(payload.opportunities) ? payload.opportunities : [];
  const isPro = await resolveIsPro(req);
  if (isPro) {
    payload.opportunities = allOpportunities.map(function (o) {
      if (o.locked) return Object.assign({}, o, { locked: false });
      return o;
    });
    payload.isPro = true;
    payload.lockedTotal = 0;
    payload.lockedCount = 0;
  } else {
    payload.opportunities = allOpportunities.slice(0, FREE_VISIBLE).map(function (o) {
      if (o.locked) return Object.assign({}, o, { locked: false });
      return o;
    });
    payload.isPro = false;
    payload.freeVisible = FREE_VISIBLE;
    payload.lockedTotal = allOpportunities.length;
    payload.lockedCount = Math.max(0, allOpportunities.length - FREE_VISIBLE);
  }
  res.json(payload);
});

router.get('/golden-tips/history', function(req, res) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
  const requestedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : today;
  res.json({ available: true, date: requestedDate, today, tips: requestedDate === today ? getSettledTodayTips() : getSettledTipsForDate(requestedDate) });
});

// ===== PRO MEMBERSHIP ROUTES =====

// POST /api/register-checkout — paywall-first signup checkout (Whop).
// No account exists yet: only a pending registration is stored with a token.
// The webhook creates the account after Whop confirms payment.
router.post('/register-checkout', async function (req, res) {
  try {
    var email = String(req.body.email || '').trim().toLowerCase();
    var fullName = String(req.body.fullName || '').trim();
    var password = String(req.body.password || '');
    var planType = req.body.planType;

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    if (isDisposableEmail(email)) {
      return res.status(400).json({ error: 'Temporary email addresses are not allowed' });
    }
    if (!fullName) {
      return res.status(400).json({ error: 'Full name is required' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    if (!whop.PLANS[planType]) {
      return res.status(400).json({ error: 'Invalid plan. Choose: ' + Object.keys(whop.PLANS).join(', ') });
    }
    if (!supabase) {
      return res.status(503).json({ error: 'Database not configured' });
    }

    var existing = await supabase.from('profiles').select('id').eq('email', email).maybeSingle();
    if (existing.data) {
      return res.status(409).json({ error: 'An account with this email already exists. Please sign in instead.', code: 'EMAIL_EXISTS' });
    }

    var regToken = crypto.randomBytes(24).toString('hex');
    var inserted = await supabase.from('pending_registrations').insert({
      reg_token: regToken,
      email: email,
      full_name: fullName,
      plan_type: planType,
      status: 'pending'
    });
    if (inserted.error) {
      console.error('[register-checkout] Pending insert failed:', inserted.error.message);
      return res.status(500).json({ error: 'Failed to start registration. Please try again.' });
    }

    var result = await whop.createCheckout({
      userId: null,
      email: email,
      fullName: fullName,
      planType: planType,
      returnUrl: 'https://winfulltime-api.onrender.com/api/auth/welcome-redirect?token=' + regToken,
      regToken: regToken
    });
    res.json(result);
  } catch (e) {
    console.error('[register-checkout] Failed:', e.message);
    res.status(500).json({ error: 'Failed to create checkout. ' + e.message });
  }
});

// POST /api/paypal/register-checkout — paywall-first signup via PayPal.
// Same pending-registration token flow as /register-checkout; the token rides
// in the order custom_id ('r|<token>|<plan>') and the PayPal webhook creates
// the account after payment succeeds.
router.post('/paypal/register-checkout', async function (req, res) {
  try {
    if (!paypal.isEnabled()) {
      return res.status(503).json({ error: 'PayPal payments are temporarily unavailable. Please use another payment method.', code: 'PAYPAL_DISABLED' });
    }
    var email = String(req.body.email || '').trim().toLowerCase();
    var fullName = String(req.body.fullName || '').trim();
    var planType = req.body.planType;

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    if (isDisposableEmail(email)) {
      return res.status(400).json({ error: 'Temporary email addresses are not allowed' });
    }
    if (!fullName) {
      return res.status(400).json({ error: 'Full name is required' });
    }
    if (!paypal.PLANS[planType]) {
      return res.status(400).json({ error: 'Invalid plan. Choose: ' + Object.keys(paypal.PLANS).join(', ') });
    }
    if (!supabase) {
      return res.status(503).json({ error: 'Database not configured' });
    }

    var existing = await supabase.from('profiles').select('id').eq('email', email).maybeSingle();
    if (existing.data) {
      return res.status(409).json({ error: 'An account with this email already exists. Please sign in instead.', code: 'EMAIL_EXISTS' });
    }

    var password = String(req.body.password || '');
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    var account = await supabase.auth.admin.createUser({ email: email, password: password, email_confirm: true, user_metadata: { full_name: fullName } });
    if (account.error) {
      console.error('[paypal-register-checkout] Account creation failed:', account.error.message);
      return res.status(500).json({ error: 'Failed to create account. Please try again.' });
    }

    var regToken = crypto.randomBytes(24).toString('hex');
    var inserted = await supabase.from('pending_registrations').insert({
      reg_token: regToken,
      email: email,
      full_name: fullName,
      plan_type: planType,
      status: 'pending'
    });
    if (inserted.error) {
      console.error('[paypal-register-checkout] Pending insert failed:', inserted.error.message);
      return res.status(500).json({ error: 'Failed to start registration. Please try again.' });
    }

    var result = await paypal.createCheckout({
      userId: null,
      email: email,
      fullName: fullName,
      planType: planType,
      returnUrl: 'https://winfulltime-api.onrender.com/api/auth/welcome-redirect?token=' + regToken,
      regToken: regToken
    });
    res.json(result);
  } catch (e) {
    console.error('[paypal-register-checkout] Failed:', e.message);
    res.status(500).json({ error: 'Failed to create checkout. ' + e.message });
  }
});

// GET /api/nowpayments/config — public crypto checkout settings (no secrets)
router.get('/nowpayments/config', function (req, res) {
  res.json(nowpayments.publicConfig());
});

// POST /api/nowpayments/register-checkout — paywall-first signup via crypto.
// Same pending-registration token flow as the other providers; the token and
// plan ride in the invoice order_id and the IPN creates the account after the
// payment reaches the "finished" state.
router.post('/nowpayments/register-checkout', async function (req, res) {
  try {
    if (!nowpayments.isEnabled()) {
      return res.status(503).json({ error: 'Crypto payments are temporarily unavailable. Please use another payment method.', code: 'NOWPAYMENTS_DISABLED' });
    }
    var email = String(req.body.email || '').trim().toLowerCase();
    var fullName = String(req.body.fullName || '').trim();
    var planType = req.body.planType;

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    if (isDisposableEmail(email)) {
      return res.status(400).json({ error: 'Temporary email addresses are not allowed' });
    }
    if (!fullName) {
      return res.status(400).json({ error: 'Full name is required' });
    }
    if (!nowpayments.PLANS[planType]) {
      return res.status(400).json({ error: 'Invalid plan. Choose: ' + Object.keys(nowpayments.PLANS).join(', ') });
    }
    if (!supabase) {
      return res.status(503).json({ error: 'Database not configured' });
    }

    var existing = await supabase.from('profiles').select('id').eq('email', email).maybeSingle();
    if (existing.data) {
      return res.status(409).json({ error: 'An account with this email already exists. Please sign in instead.', code: 'EMAIL_EXISTS' });
    }

    var password = String(req.body.password || '');
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    var account = await supabase.auth.admin.createUser({ email: email, password: password, email_confirm: true, user_metadata: { full_name: fullName } });
    if (account.error) {
      console.error('[nowpayments-register-checkout] Account creation failed:', account.error.message);
      return res.status(500).json({ error: 'Failed to create account. Please try again.' });
    }

    var regToken = crypto.randomBytes(24).toString('hex');
    var inserted = await supabase.from('pending_registrations').insert({
      reg_token: regToken,
      email: email,
      full_name: fullName,
      plan_type: planType,
      status: 'pending'
    });
    if (inserted.error) {
      console.error('[nowpayments-register-checkout] Pending insert failed:', inserted.error.message);
      return res.status(500).json({ error: 'Failed to start registration. Please try again.' });
    }

    var result = await nowpayments.createCheckout({
      userId: null,
      email: email,
      fullName: fullName,
      planType: planType,
      returnUrl: 'https://winfulltime-api.onrender.com/api/auth/welcome-redirect?token=' + regToken,
      regToken: regToken
    });
    res.json(result);
  } catch (e) {
    console.error('[nowpayments-register-checkout] Failed:', e.message);
    res.status(500).json({ error: 'Failed to create checkout. ' + e.message });
  }
});

// GET /api/auth/welcome-redirect?token=<reg_token>
// Called from the Whop/PayPal/NowPayments return URL after a paywall-first registration.
// Looks up the completed registration, generates a Supabase magic link that
// lands the buyer on /account.html?welcome=1 (already logged-in), and redirects.
// Polls up to 30 seconds for the webhook to mark the registration completed
// (including a Render cold start). Falls back to
// /account.html?welcome=1 so the user at least lands on the right page and
// can sign in with the magic link from their welcome email.
router.get('/auth/welcome-redirect', async function (req, res) {
  var token = String(req.query.token || '').trim();
  var fallback = 'https://winfulltime.com/account.html?welcome=1';
  if (!token || !supabase) return res.redirect(302, fallback);

  try {
    // Poll for up to 30 s waiting for the webhook to complete registration.
    var email = null;
    for (var attempt = 0; attempt < 30; attempt++) {
      if (attempt > 0) await new Promise(function(r) { setTimeout(r, 1000); });
      var reg = await supabase.from('pending_registrations')
        .select('email, status')
        .eq('reg_token', token)
        .maybeSingle();

      if (reg.error || !reg.data) {
        console.warn('[welcome-redirect] Token not found:', token);
        return res.redirect(302, fallback);
      }
      if (reg.data.status === 'completed' && reg.data.email) {
        email = reg.data.email;
        break;
      }
      console.log('[welcome-redirect] Waiting for registration completion (attempt', attempt + 1, ')');
    }

    if (!email) {
      // Webhook not yet fired — the welcome email link will log them in.
      console.warn('[welcome-redirect] Registration not completed after polling, falling back:', token);
      return res.redirect(302, fallback);
    }

    var linkResult = await supabase.auth.admin.generateLink({
      type: 'magiclink',
      email: email,
      options: { redirectTo: 'https://winfulltime.com/account.html?welcome=1' }
    });

    if (linkResult.error || !linkResult.data) {
      console.warn('[welcome-redirect] Magic link failed for', email, ':', linkResult.error && linkResult.error.message);
      return res.redirect(302, fallback);
    }

    var props = (linkResult.data && linkResult.data.properties) || {};
    var actions = (linkResult.data && linkResult.data.actions) || [];
    var magicLink = props.action_link || (actions[0] && actions[0].link) || null;
    if (!magicLink) {
      console.warn('[welcome-redirect] Magic link data missing for', email);
      return res.redirect(302, fallback);
    }

    console.log('[welcome-redirect] Redirecting new Pro buyer to magic link:', email);
    return res.redirect(302, magicLink);
  } catch (e) {
    console.error('[welcome-redirect] Error:', e.message);
    return res.redirect(302, fallback);
  }
});

// POST /api/checkout — create subscription checkout (Lemon Squeezy or Whop)
router.post('/checkout', requireAuth, async function (req, res) {
  try {
    var planType = req.body.planType;
    var returnUrl = req.body.returnUrl || 'https://winfulltime.com/account.html';
    var provider = activePayment();
    var validPlans = Object.keys(provider.PLANS);
    if (validPlans.indexOf(planType) === -1) {
      return res.status(400).json({ error: 'Invalid plan. Choose: ' + validPlans.join(', ') });
    }
    var result = await provider.createCheckout({
      userId: req.user.id,
      email: req.user.email,
      planType: planType,
      returnUrl: returnUrl
    });
    res.json(result);
  } catch (e) {
    console.error('[checkout] Failed:', e.message);
    res.status(500).json({ error: 'Failed to create checkout. ' + e.message });
  }
});

// GET /api/paypal/config — public PayPal SDK settings (client id only, no secrets)
router.get('/paypal/config', function (req, res) {
  res.json({
    enabled: paypal.isEnabled(),
    clientId: process.env.PAYPAL_CLIENT_ID || null,
    mode: process.env.PAYPAL_MODE === 'sandbox' ? 'sandbox' : 'live'
  });
});

// POST /api/paypal/checkout — create a PayPal order for the signed-in user
router.post('/paypal/checkout', requireAuth, async function (req, res) {
  try {
    if (!paypal.isEnabled()) {
      return res.status(503).json({ error: 'PayPal payments are temporarily unavailable. Please use another payment method.', code: 'PAYPAL_DISABLED' });
    }
    var planType = req.body.planType;
    var returnUrl = req.body.returnUrl || 'https://winfulltime.com/account.html';
    if (!paypal.PLANS[planType]) {
      return res.status(400).json({ error: 'Invalid plan. Choose: ' + Object.keys(paypal.PLANS).join(', ') });
    }
    var result = await paypal.createCheckout({
      userId: req.user.id,
      email: req.user.email,
      planType: planType,
      returnUrl: returnUrl
    });
    res.json(result);
  } catch (e) {
    console.error('[paypal-checkout] Failed:', e.message);
    res.status(500).json({ error: 'Failed to create PayPal checkout. ' + e.message });
  }
});

// POST /api/nowpayments/checkout — create a hosted crypto invoice for a Pro plan
router.post('/nowpayments/checkout', requireAuth, async function (req, res) {
  try {
    if (!nowpayments.isEnabled()) {
      return res.status(503).json({ error: 'Crypto payments are temporarily unavailable. Please use another payment method.', code: 'NOWPAYMENTS_DISABLED' });
    }
    var planType = req.body.planType;
    var returnUrl = req.body.returnUrl || 'https://winfulltime.com/account.html';
    if (!nowpayments.PLANS[planType]) {
      return res.status(400).json({ error: 'Invalid plan. Choose: ' + Object.keys(nowpayments.PLANS).join(', ') });
    }
    var result = await nowpayments.createCheckout({
      userId: req.user.id,
      email: req.user.email,
      planType: planType,
      returnUrl: returnUrl
    });
    res.json(result);
  } catch (e) {
    console.error('[nowpayments-checkout] Failed:', e.message);
    res.status(500).json({ error: 'Failed to create crypto checkout. ' + e.message });
  }
});

// POST /api/webhook/paypal — PayPal webhook (verify-webhook-signature, raw body)
router.post('/webhook/paypal', function (req, res) {
  console.log('[paypal-webhook] Received event');
  var rawBody = req.rawBody || JSON.stringify(req.body);
  var headers = req.headers;

  paypal.verifyWebhook({ rawBody: rawBody, headers: headers }).then(function (verified) {
    if (!verified) {
      console.warn('[paypal-webhook] Signature verification failed');
      return res.status(400).json({ error: 'Invalid signature' });
    }

    if (!supabase) return res.status(503).json({ error: 'Database not configured' });

    var event = typeof req.body === 'object' ? req.body : JSON.parse(rawBody);
    var resource = event.resource || {};
    var eventId = String(resource.id || event.id || 'unknown');
    var eventName = event.event_type || 'unknown';

    supabase.from('payment_events').select('provider, event_id').eq('provider', 'paypal').eq('event_id', eventId).single()
      .then(function (existing) {
        if (existing.data) {
          console.log('[paypal-webhook] Duplicate event ignored:', eventId);
          return res.json({ received: true, duplicate: true });
        }

        // Claim first, remove the claim on processing failure so PayPal's
        // retry can deliver the event again (mirrors the Whop webhook).
        return supabase.from('payment_events').insert({ provider: 'paypal', event_id: eventId }).then(function () {
          return paypal.handleEvent(event).then(function (result) {
            console.log('[paypal-webhook] Processed event:', eventName, JSON.stringify(result));
            if (result && result.handled === false && result.reason) {
              return supabase.from('payment_events').delete()
                .eq('provider', 'paypal').eq('event_id', eventId)
                .then(function () {
                  res.status(502).json({ received: true, handled: false, error: result.reason });
                });
            }
            res.json({ received: true, handled: true, result: result });
          }).catch(function (err) {
            console.error('[paypal-webhook] Processing error:', err.message);
            return supabase.from('payment_events').delete()
              .eq('provider', 'paypal').eq('event_id', eventId)
              .then(function () {
                res.status(500).json({ error: 'Webhook processing failed' });
              });
          });
        });
      }).catch(function (err) {
        console.error('[paypal-webhook] Error:', err.message);
        res.status(500).json({ error: 'Webhook processing failed' });
      });
  }).catch(function (err) {
    console.error('[paypal-webhook] Verification error:', err.message);
    res.status(400).json({ error: 'Webhook verification failed' });
  });
});

// POST /api/webhook/nowpayments — NOWPayments IPN (HMAC SHA-512, raw body)
router.post('/webhook/nowpayments', function (req, res) {
  console.log('[nowpayments-webhook] Received event');
  if (!nowpayments.hasWebhookSecret()) {
    console.error('[nowpayments-webhook] NOWPAYMENTS_IPN_SECRET is not configured');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  var rawBody = req.rawBody || JSON.stringify(req.body);
  nowpayments.verifyWebhook({ rawBody: rawBody, headers: req.headers }).then(function (verified) {
    if (!verified) {
      console.warn('[nowpayments-webhook] Signature verification failed');
      return res.status(400).json({ error: 'Invalid signature' });
    }
    if (!supabase) return res.status(503).json({ error: 'Database not configured' });

    var event;
    try {
      event = typeof req.body === 'object' && req.body ? req.body : JSON.parse(rawBody);
    } catch (e) {
      return res.status(400).json({ error: 'Invalid JSON' });
    }

    var paymentId = event && event.payment_id !== undefined && event.payment_id !== null ? String(event.payment_id) : '';
    var paymentStatus = event && event.payment_status ? String(event.payment_status).toLowerCase() : '';
    if (!paymentId || !paymentStatus) {
      return res.status(400).json({ error: 'Missing payment id or status' });
    }

    var eventId = paymentId + ':' + paymentStatus;
    supabase.from('payment_events').select('provider, event_id').eq('provider', 'nowpayments').eq('event_id', eventId).single()
      .then(function (existing) {
        if (existing.data) {
          console.log('[nowpayments-webhook] Duplicate event ignored:', eventId);
          return res.json({ received: true, duplicate: true });
        }

        return supabase.from('payment_events').insert({ provider: 'nowpayments', event_id: eventId }).then(function (claim) {
          if (claim.error) {
            if (claim.error.code === '23505') {
              console.log('[nowpayments-webhook] Duplicate event ignored:', eventId);
              return res.json({ received: true, duplicate: true });
            }
            throw new Error(claim.error.message);
          }

          return nowpayments.handleEvent(event).then(function (result) {
            console.log('[nowpayments-webhook] Processed event:', paymentStatus, JSON.stringify(result));
            if (result && result.handled === false && !result.skipped) {
              return supabase.from('payment_events').delete()
                .eq('provider', 'nowpayments').eq('event_id', eventId)
                .then(function () {
                  res.status(502).json({ received: true, handled: false, error: result.reason || 'Processing failed' });
                });
            }
            res.json({ received: true, handled: !!(result && result.handled), skipped: !!(result && result.skipped), result: result });
          }).catch(function (err) {
            console.error('[nowpayments-webhook] Handler failed:', err.message);
            supabase.from('payment_events').delete()
              .eq('provider', 'nowpayments').eq('event_id', eventId)
              .then(function () {
                res.status(502).json({ received: true, handled: false, error: 'Payment processing failed' });
              });
          });
        });
      }).catch(function (err) {
        console.error('[nowpayments-webhook] Error:', err.message);
        res.status(500).json({ error: 'Webhook processing failed' });
      });
  }).catch(function (err) {
    console.error('[nowpayments-webhook] Verification error:', err.message);
    res.status(400).json({ error: 'Webhook verification failed' });
  });
});

// POST /api/webhook/paypal-ipn — IPN fallback for accounts that cannot create
// developer webhooks. The notify URL is set once in the PayPal account (Seller
// tools → Instant Payment Notifications) and posts form-encoded here. Verify
// by re-posting the raw body to PayPal, then run the same payment /
// registration flow as the webhook, deduped on txn_id.
router.post('/webhook/paypal-ipn', express.raw({ type: 'application/x-www-form-urlencoded', limit: '100kb' }), function (req, res) {
  var rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (!rawBody) return res.sendStatus(400);

  paypal.verifyIpn(rawBody).then(function (verified) {
    if (!verified) {
      console.warn('[paypal-ipn] Verification failed');
      return res.sendStatus(200);
    }
    var params = Object.fromEntries(new URLSearchParams(rawBody));
    var txnId = params.txn_id || '';
    if (!txnId || !supabase) return res.sendStatus(200);

    var eventId = 'ipn:' + txnId;
    supabase.from('payment_events').select('provider, event_id').eq('provider', 'paypal').eq('event_id', eventId).single()
      .then(function (existing) {
        if (existing.data) {
          console.log('[paypal-ipn] Duplicate IPN ignored:', txnId);
          return res.sendStatus(200);
        }
        // Claim first; on processing failure remove the claim and respond
        // non-2xx so PayPal's IPN retry can deliver it again.
        return supabase.from('payment_events').insert({ provider: 'paypal', event_id: eventId }).then(function () {
          return paypal.handleIpn(params).then(function (result) {
            console.log('[paypal-ipn] Processed:', JSON.stringify(result));
            if (result && result.handled === false && result.reason && !result.skipped) {
              return supabase.from('payment_events').delete()
                .eq('provider', 'paypal').eq('event_id', eventId)
                .then(function () {
                  res.status(502).send('Processing failed');
                });
            }
            res.sendStatus(200);
          }).catch(function (err) {
            console.error('[paypal-ipn] Processing error:', err.message);
            return supabase.from('payment_events').delete()
              .eq('provider', 'paypal').eq('event_id', eventId)
              .then(function () {
                res.status(500).send('Processing failed');
              });
          });
        });
      })
      .catch(function (err) {
        console.error('[paypal-ipn] Error:', err.message);
        res.sendStatus(500);
      });
  }).catch(function (err) {
    console.error('[paypal-ipn] Verification error:', err && err.message);
    res.sendStatus(200);
  });
});

// POST /api/webhook/payment — Lemon Squeezy webhook (raw body)
router.post('/webhook/payment', function (req, res) {
  console.log('[webhook] Received event');
  if (process.env.PAYMENT_PROVIDER === 'whop') {
    console.log('[webhook] Lemon Squeezy webhook ignored — PAYMENT_PROVIDER=whop');
    return res.status(200).json({ received: true, ignored: true });
  }
  var rawBody = req.rawBody || JSON.stringify(req.body);
  var headers = req.headers;

  payment.verifyWebhook({ rawBody: rawBody, headers: headers }).then(function (verified) {
    if (!verified) {
      console.warn('[webhook] Signature verification failed');
      return res.status(400).json({ error: 'Invalid signature' });
    }

    if (!supabase) return res.status(503).json({ error: 'Database not configured' });

    var event = typeof req.body === 'object' ? req.body : JSON.parse(rawBody);
    var eventId = event.data ? String(event.data.id) : 'unknown';
    var eventName = event.meta ? event.meta.event_name : 'unknown';

    supabase.from('payment_events').select('provider, event_id').eq('provider', 'lemonsqueezy').eq('event_id', eventId).single()
      .then(function (existing) {
        if (existing.data) {
          console.log('[webhook] Duplicate event ignored:', eventId);
          return res.json({ received: true, duplicate: true });
        }

        return supabase.from('payment_events').insert({ provider: 'lemonsqueezy', event_id: eventId }).then(function () {
          return payment.handleEvent(event).then(function (result) {
            console.log('[webhook] Processed event:', eventName, JSON.stringify(result));
            res.json({ received: true, handled: true });
          });
        });
      }).catch(function (err) {
        console.error('[webhook] Error:', err.message);
        res.status(500).json({ error: 'Webhook processing failed' });
      });
  }).catch(function (err) {
    console.error('[webhook] Verification error:', err.message);
    res.status(400).json({ error: 'Webhook verification failed' });
  });
});

// POST /api/whop/checkout — Whop checkout (parallel to /api/checkout for A/B testing)
router.post('/whop/checkout', requireAuth, async function (req, res) {
  try {
    var planType = req.body.planType;
    var returnUrl = req.body.returnUrl || 'https://winfulltime.com/account.html';
    var validPlans = Object.keys(whop.PLANS);
    if (validPlans.indexOf(planType) === -1) {
      return res.status(400).json({ error: 'Invalid plan. Choose: ' + validPlans.join(', ') });
    }
    var result = await whop.createCheckout({
      userId: req.user.id,
      email: req.user.email,
      planType: planType,
      returnUrl: returnUrl
    });
    res.json(result);
  } catch (e) {
    console.error('[whop/checkout] Failed:', e.message);
    res.status(500).json({ error: 'Failed to create Whop checkout. ' + e.message });
  }
});

// POST /api/webhook/whop — Whop webhook (Standard Webhooks, raw body)
router.post('/webhook/whop', function (req, res) {
  console.log('[whop-webhook] Received event');
  if (!process.env.WHOP_WEBHOOK_SECRET) {
    console.error('[whop-webhook] WHOP_WEBHOOK_SECRET is not configured');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }
  var rawBody = req.rawBody || JSON.stringify(req.body);
  var headers = req.headers;

  whop.verifyWebhook({ rawBody: rawBody, headers: headers }).then(function (verified) {
    if (!verified) {
      console.warn('[whop-webhook] Signature verification failed');
      return res.status(400).json({ error: 'Invalid signature' });
    }

    if (!supabase) return res.status(503).json({ error: 'Database not configured' });

    var event = typeof req.body === 'object' ? req.body : JSON.parse(rawBody);
    var eventId = String(headers['webhook-id'] || (event.id || 'unknown'));
    var eventName = event.type || 'unknown';

    supabase.from('payment_events').select('provider, event_id').eq('provider', 'whop').eq('event_id', eventId).single()
      .then(function (existing) {
        if (existing.data) {
          console.log('[whop-webhook] Duplicate event ignored:', eventId);
          return res.json({ received: true, duplicate: true });
        }

        // Claim the event first (unique per provider+event_id) to block
        // concurrent duplicates, then process. If processing fails, remove the
        // claim so Whop's retry can deliver the event again — previously the
        // claim was permanent, swallowing payments that failed mid-processing.
        return supabase.from('payment_events').insert({ provider: 'whop', event_id: eventId }).then(function () {
          return whop.handleEvent(event).then(function (result) {
            console.log('[whop-webhook] Processed event:', eventName, JSON.stringify(result));
            if (result && result.handled === false) {
              console.warn('[whop-webhook] Event not applied:', eventName, result.reason || result);
              // Unhandled event types are acknowledged so Whop does not keep
              // retrying them. A paid event that could not be applied is
              // released for retry instead; otherwise a transient failure
              // (e.g. pending registration not committed yet) becomes a paid
              // customer with no account.
              var mustApply = eventName === 'payment.succeeded' || eventName === 'membership.activated' || eventName === 'refund.created';
              if (mustApply && !result.skipped) {
                return supabase.from('payment_events').delete()
                  .eq('provider', 'whop').eq('event_id', eventId)
                  .then(function () {
                    res.status(502).json({ received: true, handled: false, error: result.reason || 'Event not applied' });
                  });
              }
              return res.json({ received: true, handled: false, reason: result.reason || null });
            }
            res.json({ received: true, handled: true, result: result });
          }).catch(function (err) {
            console.error('[whop-webhook] Processing error:', err.message);
            return supabase.from('payment_events').delete()
              .eq('provider', 'whop').eq('event_id', eventId)
              .then(function () {
                res.status(500).json({ error: 'Webhook processing failed' });
              });
          });
        });
      }).catch(function (err) {
        console.error('[whop-webhook] Error:', err.message);
        res.status(500).json({ error: 'Webhook processing failed' });
      });
  }).catch(function (err) {
    console.error('[whop-webhook] Verification error:', err.message);
    res.status(400).json({ error: 'Webhook verification failed' });
  });
});

// GET /api/whop/portal — Whop manage/cancel (parallel to /api/portal)
router.get('/whop/portal', requireAuth, function (req, res) {
  if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

  supabase.from('subscriptions')
    .select('payment_id,provider_subscription_id,payment_method')
    .eq('user_id', req.user.id)
    .eq('payment_status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
    .then(function (sub) {
      var membershipId = sub.data && (sub.data.provider_subscription_id || sub.data.payment_id);
      if (!membershipId) {
        return res.json({ error: 'No active subscription found' });
      }
      return whop.createCustomerPortal({ subscriptionId: membershipId }).then(function (result) {
        res.json(result);
      });
    })
    .catch(function (err) {
      console.error('[whop/portal] Error:', err.message);
      res.status(500).json({ error: 'Failed to get portal URL' });
    });
});

// POST /api/whop/cancel — cancel active Whop subscription (parallel to /api/cancel)
router.post('/whop/cancel', requireAuth, function (req, res) {
  if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

  supabase.from('subscriptions')
    .select('payment_id,provider_subscription_id,payment_method')
    .eq('user_id', req.user.id)
    .eq('payment_status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
    .then(function (sub) {
      var membershipId = sub.data && (sub.data.provider_subscription_id || sub.data.payment_id);
      if (!membershipId) {
        return res.json({ error: 'No active subscription found' });
      }
      return whop.cancelSubscription(membershipId).then(function (result) {
        if (result && result.error) return res.status(502).json({ error: result.error });
        res.json({ ok: true });
      });
    })
    .catch(function (err) {
      console.error('[whop/cancel] Error:', err.message);
      res.status(500).json({ error: 'Failed to cancel subscription' });
    });
});

// POST /api/ticket-builder/generate — free for all visitors
router.post('/ticket-builder/generate', optionalAuth, async function (req, res) {
  try {
    var FREE_MAX_LEGS = 30;
    var FREE_MAX_ODDS = 500;

    var body = req.body || {};
    var requestedMaxOdds = parseFloat(body.maxOdds) || FREE_MAX_ODDS;
    var clampedMaxOdds = Math.min(requestedMaxOdds, FREE_MAX_ODDS);
    var requestedTargetOdds = parseFloat(body.targetOdds) || 20;
    var clampedTargetOdds = Math.min(requestedTargetOdds, FREE_MAX_ODDS);

    var date = watDate();
    var predictions = vipPredictionData();
    predictions = predictions || { matches: [], dates: [] };
    try {
      var hshCache = JSON.parse(fs.readFileSync(pathHshCache, 'utf8'));
      predictions.highestScoringHalfMatches = (hshCache.dates && hshCache.dates[date] || []).map(function (pick) {
        if (!pick) return null;
        return { match: pick.home + ' - ' + pick.away, tip: pick.hsh && (pick.hsh.label || pick.hsh.pick),
          probability: pick.hsh && pick.hsh.prob, date: date, time: pick.time || '', league: pick.leagueName || pick.league || '' };
      }).filter(Boolean);
    } catch (e) { predictions.highestScoringHalfMatches = []; }
    try {
      var playerShotsData = JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/data/player-shots.json'), 'utf8'));
      predictions.playerShotsMatches = (playerShotsData.fixtures || []).reduce(function (all, fixture) {
        if (!fixture) return all;
        if (fixture.date !== date || !Array.isArray(fixture.tips)) return all;
        fixture.tips.forEach(function (tip) {
          if (!tip) return;
          all.push({ match: fixture.match || fixture.home + ' - ' + fixture.away, player: tip.player,
            tip: tip.tip, spg: tip.spg, line: tip.line, date: fixture.date, time: fixture.time || '', league: fixture.league || '' });
        });
        return all;
      }, []);
    } catch (e) { predictions.playerShotsMatches = []; }
    var oddsResponse = null; // API-Football removed: buildTicket falls back to model estimates.
    var h2hMatches = HEAVY_SCRAPES_ENABLED ? await fetchTodayStreaks() : [];

    // Merge recommended H2H home/away winners into the 1X2 candidate pool.
    // Their nested tip object is converted to the plain 1/2 selection expected
    // by the SportyBet code builder.
    try {
      var h2hFile = path.join(DATA_ROOT, 'author-picks', date.replace(/-/g, '') + '.json');
      var h2hData = JSON.parse(fs.readFileSync(h2hFile, 'utf8'));
      var marketArrays = { '1x2': 'matches', over15: 'over15Matches', over25: 'over25Matches', under25: 'under25Matches', btts: 'bttsMatches', bttsNo: 'bttsNoMatches', corners: 'cornersMatches', cards: 'cardsMatches' };
      predictions = Object.assign({}, predictions);
      Object.keys(marketArrays).forEach(function (type) { predictions[marketArrays[type]] = (predictions[marketArrays[type]] || []).slice(); });
      (h2hData.matches || []).forEach(function (pick) {
        if (!pick) return;
        var tipData = pick.tip && typeof pick.tip === 'object' ? pick.tip : {};
        var marketName = String(pick.type || tipData.market || pick.market || pick.category || '').toLowerCase();
        var market = ({ '1x2': '1x2', 'match winner': '1x2' })[marketName];
        var tip = String(tipData.tip || tipData.selection || (typeof pick.tip === 'string' ? pick.tip : '')).trim();
        if (market !== '1x2' || (tip !== '1' && tip !== '2')) return;
        var arrayName = marketArrays[market];
        var matchName = pick.home && pick.away ? pick.home + ' - ' + pick.away : pick.match;
        if (!arrayName || !matchName) return;
        var kickoff = pick.kickoff ? new Date(pick.kickoff) : null;
        var parts = kickoff && Number.isFinite(kickoff.getTime()) ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(kickoff) : [];
        var part = function (key) { var found = parts.find(function (p) { return p.type === key; }); return found ? found.value : ''; };
        var timeMatch = String(pick.time || '').match(/\d{1,2}:\d{2}/);
        predictions[arrayName].push({ match: matchName, nextMatch: matchName, tip: tip,
          probability: Number(tipData.confidence || pick.probability), date: parts.length ? part('year') + '-' + part('month') + '-' + part('day') : date,
          time: parts.length ? (part('hour') === '24' ? '00' : part('hour')) + ':' + part('minute') : (timeMatch ? timeMatch[0] : ''), league: pick.league || '', h2hPick: true });
      });
    } catch (e) {}

    var availableMatches = null;
    try {
      availableMatches = await getAvailableMatches();
    } catch (e) {
      availableMatches = null;
    }

    var buildOpts = {
      date: date,
      oddsResponse: oddsResponse,
      h2hMatches: h2hMatches,
      markets: ['1x2', 'over15', 'over25'],
      minProbability: 0.25,
      safeOnly: body.safeOnly === true,
      numLegs: FREE_MAX_LEGS,
      autoLegs: true,
      maxOdds: clampedMaxOdds,
      minOddsPerLeg: parseFloat(body.minOddsPerLeg) || 1.20,
      maxOddsPerLeg: parseFloat(body.maxOddsPerLeg) || 100,
      targetOdds: clampedTargetOdds,
      shuffle: body.shuffle === true,
      timeWindowHours: 24,
      bookingCodeMode: true,
      availableMatches: availableMatches
    };

    var payload = buildTicket(predictions, buildOpts);
    res.json({
      ...payload,
      tier: 'free',
      isPro: false,
      isLifetime: false,
      limit: null,
      remaining: null,
      maxLegs: FREE_MAX_LEGS,
      maxOdds: FREE_MAX_ODDS
    });
  } catch (e) {
    console.error('[ticket-builder] Error:', e.message);
    console.error('[ticket-builder] Stack:', e.stack);
    res.status(500).json({ error: 'Failed to generate ticket' });
  }
});

// Free tier code builders generate up to 5.0 odds; higher targets require Pro.
var FREE_CODE_BUILDER_MAX_ODDS = 5.0;

var SPORTY_CHAT_ENABLED = false;
var SPORTYBUILDER_ENABLED = true;

function isSportyChatRequest(body) {
  return body.source === 'chat';
}

function hasAdvancedSportyFilters(body) {
  var fields = ['leagues', 'minOddsPerLeg', 'maxOddsPerLeg', 'numLegs', 'straightWinsOnly'];
  return fields.some(function (field) {
    var value = body[field];
    if (value === undefined || value === null || value === '') return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'boolean') return value;
    return true;
  }) || (Array.isArray(body.markets) && body.markets.length > 0 &&
    !body.markets.every(function (market) {
      return market === 'corners' || market === 'cards';
    }));
}

// Code generation calls the SportyBet API, so cap it per IP in addition to the
// global site limiter. Normal UI usage (preview plus a few shuffles) stays well
// under this ceiling.
var codeBuilderLimiter = enquiryRateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many code requests. Please slow down.' }
});

router.get('/sportybuilder/performance', function (req, res) {
  try {
    var learning = require('../services/sportyBuilderHistory');
    var days = Math.min(120, Math.max(1, parseInt(req.query.days, 10) || 30));
    res.json({ success: true, performance: learning.getPerformanceSummary(days) });
  } catch (e) {
    res.status(500).json({ success: false, error: 'Could not load Sporty Code Generator performance' });
  }
});

router.get('/sportybuilder/history', function (req, res) {
  try {
    var learning = require('../services/sportyBuilderHistory');
    var days = Math.min(120, Math.max(1, parseInt(req.query.days, 10) || 7));
    var limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    res.json({ success: true, history: learning.getPublicHistory(days, limit) });
  } catch (e) {
    res.status(500).json({ success: false, error: 'Could not load Sporty Code Generator history' });
  }
});

router.get('/sportybuilder/persistence', async function (req, res) {
  try {
    var learning = require('../services/sportyBuilderHistory');
    res.json({ success: true, persistence: await learning.ensurePersistence() });
  } catch (e) {
    res.status(500).json({ success: false, error: 'Could not load Sporty Code Generator persistence status' });
  }
});

// POST /api/sportybuilder/generate — Sporty Code Generator: auto SportyBet code for 2–50 odds
router.post('/sportybuilder/generate', optionalAuth, codeBuilderLimiter, async function (req, res) {
  if (!SPORTYBUILDER_ENABLED) {
    return res.status(503).json({
      success: false,
      error: 'SportyBet code builder is temporarily unavailable.',
      code: 'SPORTYBUILDER_DISABLED'
    });
  }
  try {
    var body = req.body || {};
    var chatRequest = isSportyChatRequest(body);
    var advancedFilterRequest = hasAdvancedSportyFilters(body);
    if (!SPORTY_CHAT_ENABLED && chatRequest) {
      return res.status(403).json({
        success: false,
        error: 'Chat ticket booking is temporarily unavailable. Use the controls above to build a ticket.',
        code: 'CHAT_DISABLED'
      });
    }
    var { generateSportyTicket, validateSportyFilters } = require('../services/sportyBuilder');
    var validation = validateSportyFilters({
      sport: body.sport,
      markets: body.markets,
      leagues: body.leagues,
      minOddsPerLeg: body.minOddsPerLeg,
      maxOddsPerLeg: body.maxOddsPerLeg,
      numLegs: body.numLegs,
      straightWinsOnly: body.straightWinsOnly,
      windowHours: body.windowHours
    });
    if (!validation.ok) {
      return res.status(400).json({ success: false, error: validation.errors.join(' '), code: 'INVALID_FILTERS' });
    }
    var filters = validation.filters;
    var targetOdds = Math.min(50.0, Math.max(2.0, parseFloat(body.targetOdds) || 3.0));
    var avoidMatches = Array.isArray(body.avoidMatches) ? body.avoidMatches.slice(0, 20) : [];

    // Gating: Only Pro / VIP members can select more than 5 odds, choose a
    // custom kickoff time window, or use chat/advanced filters.
    var isPro = await resolveIsPro(req);
    if ((chatRequest || advancedFilterRequest) && !isPro) {
      return res.status(403).json({
        success: false,
        error: chatRequest
          ? 'Chat ticket booking is an exclusive Pro feature. Upgrade to Pro to describe your ticket in plain English.'
          : 'Advanced ticket filters are an exclusive Pro feature. Upgrade to Pro to use them.',
        code: 'PRO_REQUIRED',
        isPro: false,
        upgradeUrl: '/pricing.html'
      });
    }
    if (filters.windowHours !== null && !isPro) {
      return res.status(403).json({
        success: false,
        error: 'Choosing the kickoff time window is an exclusive Pro feature. Upgrade to Pro to build tickets for the next 3, 6, 12, 24 or 48 hours.',
        code: 'PRO_REQUIRED',
        isPro: false,
        upgradeUrl: '/pricing.html'
      });
    }
    if (targetOdds > FREE_CODE_BUILDER_MAX_ODDS && !isPro) {
      return res.status(403).json({
        success: false,
        error: 'Selecting more than 5 odds is an exclusive Pro feature. Upgrade to Pro to unlock 10x, 20x, and 50x tickets.',
        code: 'PRO_REQUIRED',
        isPro: false,
        upgradeUrl: '/pricing.html'
      });
    }

    var result = await generateSportyTicket({
      targetOdds: targetOdds,
      avoidMatches: avoidMatches,
      sport: filters.sport,
      markets: filters.markets,
      leagues: filters.leagues,
      minOddsPerLeg: filters.minOddsPerLeg,
      maxOddsPerLeg: filters.maxOddsPerLeg,
      numLegs: filters.numLegs,
      straightWinsOnly: filters.straightWinsOnly,
      windowHours: filters.windowHours,
      isPro: isPro
    });
    result.isPro = isPro;
    res.json(result);
  } catch (e) {
    console.error('[sportybuilder] Error:', e.message);
    console.error('[sportybuilder] Stack:', e.stack);
    var message = e.message || '';
    var clientError = /^(Unsupported market|League names|Minimum odds per leg|Maximum odds per leg|Number of matches|Basketball points totals|Football markets|Straight wins|.*would exceed the 50x|Not enough upcoming|Only \d+ distinct|No available combination currently meets)/.test(message);
    res.status(clientError ? 400 : 500).json({ success: false, error: message || 'Failed to generate SportyBet ticket' });
  }
});

// POST /api/betpawabuilder/generate — betPawaBuilder: auto betPawa code for 2–50 odds
router.post('/betpawabuilder/generate', optionalAuth, async function (req, res) {
  try {
    var body = req.body || {};
    var targetOdds = Math.min(50.0, Math.max(2.0, parseFloat(body.targetOdds) || 3.0));
    var avoidMatches = Array.isArray(body.avoidMatches) ? body.avoidMatches.slice(0, 20) : [];
    var sport = String(body.sport || 'football').toLowerCase() === 'basketball' ? 'basketball' : 'football';

    // Same Pro gate as Sporty Code Generator: more than 5 odds needs a Pro account.
    var isPro = await resolveIsPro(req);
    if (targetOdds > FREE_CODE_BUILDER_MAX_ODDS && !isPro) {
      return res.status(403).json({
        success: false,
        error: 'Selecting more than 5 odds is an exclusive Pro feature. Upgrade to Pro to unlock 10x, 20x, and 50x tickets.',
        code: 'PRO_REQUIRED',
        isPro: false,
        upgradeUrl: '/pricing.html'
      });
    }

    var { generateBetpawaTicket } = require('../services/betpawaBuilder');
    var result = await generateBetpawaTicket({ targetOdds: targetOdds, avoidMatches: avoidMatches, sport: sport });
    result.isPro = isPro;
    res.json(result);
  } catch (e) {
    console.error('[betpawabuilder] Error:', e.message);
    console.error('[betpawabuilder] Stack:', e.stack);
    res.status(500).json({ success: false, error: e.message || 'Failed to generate betPawa ticket' });
  }
});

// POST /api/xbetbuilder/generate — 1xBetBuilder: auto 1xBet code for 2–50 odds
router.post('/xbetbuilder/generate', optionalAuth, async function (req, res) {
  try {
    var body = req.body || {};
    var targetOdds = Math.min(50.0, Math.max(2.0, parseFloat(body.targetOdds) || 3.0));
    var avoidMatches = Array.isArray(body.avoidMatches) ? body.avoidMatches.slice(0, 20) : [];

    var isPro = await resolveIsPro(req);
    if (targetOdds > FREE_CODE_BUILDER_MAX_ODDS && !isPro) {
      return res.status(403).json({
        success: false,
        error: 'Selecting more than 5 odds is an exclusive Pro feature. Upgrade to Pro to unlock 10x, 20x, and 50x tickets.',
        code: 'PRO_REQUIRED',
        isPro: false,
        upgradeUrl: '/pricing.html'
      });
    }

    var { generateXbetTicket } = require('../services/xbetBuilder');
    var result = await generateXbetTicket({ targetOdds: targetOdds, avoidMatches: avoidMatches });
    result.isPro = isPro;
    res.json(result);
  } catch (e) {
    console.error('[xbetbuilder] Error:', e.message);
    console.error('[xbetbuilder] Stack:', e.stack);
    res.status(500).json({ success: false, error: e.message || 'Failed to generate 1xBet ticket' });
  }
});

// GET /api/best-picks — top pick per category, cached once per day
var DATA_ROOT = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.RENDER_DISK_PATH || path.join(__dirname, '../../data');

router.get('/best-picks', optionalAuth, async function (req, res) {
  try {
    var BEST_GATED_TYPES = { corners: 1, cards: 1, winStreak: 1, unbeaten: 1, gg2: 1, htft: 1, h2h: 1, teamToScore: 1, teamToScore2Plus: 1, highestScoringHalf: 1 };

    function applyTier(payload) {
      var isPro = payload.isPro === true;
      var fullToday = Array.isArray(payload.today) ? payload.today : [];
      var freeRows = fullToday.filter(function (p) { return !BEST_GATED_TYPES[p.type]; });
      var gatedRows = fullToday.filter(function (p) { return BEST_GATED_TYPES[p.type]; });
      if (isPro) {
        payload.isPro = true;
        payload.lockedTotal = 0;
        payload.today = fullToday;
        return payload;
      }
      // Free tier: full access to the free markets, plus a small teaser of the
      // gated markets. Real gated picks never leave the server for free users.
      payload.isPro = false;
      payload.freeVisible = FREE_VISIBLE;
      payload.lockedTotal = gatedRows.length;
      var teasers = gatedRows.slice(0, FREE_VISIBLE);
      payload.today = freeRows.concat(teasers);
      return payload;
    }

    var isPro = await resolveIsPro(req);

    var CACHE_DIR = path.join(DATA_ROOT, 'best-picks');
    try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (e) {}
    function lagosYmd(sep) { var parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      var v = {};
      parts.forEach(function (p) { v[p.type] = p.value; });
      return v.year + sep + v.month + sep + v.day;
    }
    var TODAY_FM = lagosYmd('').replace(/-/g, '');
    var TODAY_SYSTEM = lagosYmd('-');
    var CACHE_PATH = path.join(CACHE_DIR, TODAY_FM + '.json');
    var CACHE_VERSION = 5;

    // Serve from cache if exists, has picks, and was written by this build.
    try {
      var cached = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
      if (cached && cached.cacheVersion === CACHE_VERSION && cached.generatedAt && cached.today && cached.today.length > 0) {
        cached.isPro = isPro;
        return res.json(applyTier(cached));
      }
    } catch (e) {}

    // Win Streak & Unbeaten from h2h data — the fresh copy is regenerated
    // daily by CI and served on the CDN; fall back to committed/static copies.
    // Try multiple origins: Cloudflare CDN can block datacenter IPs, so also
    // try the GitHub Pages origin and github.io raw endpoint.
    var H2H_ORIGINS = [
      'https://winfulltime.com/data/h2h-unbeaten.json',
      'https://skinmalata.github.io/scrapertipster-railway/data/h2h-unbeaten.json'
    ];
    var h2hData = { dates: {} };
    for (var h2hOriginIdx = 0; h2hOriginIdx < H2H_ORIGINS.length; h2hOriginIdx++) {
      try {
        var h2hRes = await fetch(H2H_ORIGINS[h2hOriginIdx], { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }, signal: AbortSignal.timeout(10000) });
        var h2hJson = await h2hRes.json();
        if (h2hJson && h2hJson.dates && Object.keys(h2hJson.dates).length > 0) { h2hData = h2hJson; break; }
      } catch (e) {}
    }
    if (!h2hData || Object.keys(h2hData.dates).length === 0) {
      try { h2hData = JSON.parse(fs.readFileSync(path.join(__dirname, '../../h2h-unbeaten-cache.json'), 'utf8')); } catch (e) {}
    }
    if (!h2hData || Object.keys(h2hData.dates).length === 0) {
      try { h2hData = JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/data/h2h-unbeaten.json'), 'utf8')); } catch (e) {}
    }
    if (!h2hData || !h2hData.dates) h2hData = { dates: {} };

    var AUTHOR_DIR = path.join(DATA_ROOT, 'author-picks');
    var todayPicks = [];
    var bestByType = {};

    function fmtTime(kickoff) {
      if (!kickoff) return '';
      try { return new Date(kickoff).toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false }) + ' WAT'; } catch (e) { return ''; }
    }

    function considerPick(p) {
      if (!p || !p.type) return;
      var cur = bestByType[p.type];
      if (!cur || p.probability > cur.probability) bestByType[p.type] = p;
    }

    function mapTip(match) {
      var tip = match.tip;
      if (!tip || !tip.market) return null;
      var sel = String(tip.selection || tip.tip || '');
      var conf = Number(tip.confidence) || 0;
      var market = tip.market;
      if (market === 'Match Winner' && /^[1X2]$/.test(sel)) return { type: '1x2', label: '1X2', tip: sel, probability: conf, match: match };
      if (market === 'Goals Over/Under') {
        var m = sel.match(/^Over\s+(\d+\.?\d*)$/);
        if (m) { var ov = parseFloat(m[1]);
          if (ov === 1.5) return { type: 'over15', label: 'Over 1.5', tip: sel, probability: conf, match: match };
          if (ov === 2.5) return { type: 'over25', label: 'Over 2.5', tip: sel, probability: conf, match: match };
        }
        var um = sel.match(/^Under\s+(\d+\.?\d*)$/);
        if (um) { var uv = parseFloat(um[1]);
          if (uv === 2.5) return { type: 'under25', label: 'Under 2.5', tip: sel, probability: conf, match: match };
        }
      }
      if (market === 'Both Teams Score') {
        if (sel === 'BTTS Yes') return { type: 'btts', label: 'BTTS Yes', tip: 'BTTS YES', probability: conf, match: match };
        if (sel === 'BTTS No') return { type: 'bttsNo', label: 'BTTS No', tip: 'BTTS NO', probability: conf, match: match };
      }
      if (market === 'Corners') return { type: 'corners', label: 'Corners', tip: sel, probability: conf, match: match };
      if (market === 'Cards') return { type: 'cards', label: 'Cards', tip: sel, probability: conf, match: match };
      return null;
    }
    var CATEGORY_DEFS = [
      { type: '1x2', label: '1X2' }, { type: 'over15', label: 'Over 1.5' }, { type: 'over25', label: 'Over 2.5' },
      { type: 'under25', label: 'Under 2.5' },
      { type: 'btts', label: 'BTTS Yes' }, { type: 'bttsNo', label: 'BTTS No' },
      { type: 'corners', label: 'Corners' }, { type: 'cards', label: 'Cards' }
    ];

    // H2H Picks — the server cron pre-builds today's file; never build here.
    var authorPicks = [];
    try {
      var raw = JSON.parse(fs.readFileSync(path.join(AUTHOR_DIR, TODAY_FM + '.json'), 'utf8'));
      authorPicks = raw.matches || [];
    } catch (e) {}

    if (authorPicks && authorPicks.length > 0) {
      authorPicks.forEach(function(m) {
        var mapped = mapTip(m);
        if (!mapped) return;
        var mm = mapped.match;
        considerPick({ type: mapped.type, category: mapped.label, match: mm.home + ' - ' + mm.away,
          tip: mapped.tip, probability: mapped.probability, league: mm.league || '', time: fmtTime(mm.kickoff),
          streak: null, streakTeam: null, isHome: null });
      });
    }

    // Scraper cache — reliable coverage of every category, merged with Author
    // Picks above so nothing is missing when H2H Picks only covers 1X2.
    await refreshCornersAndCardsIfStale();
    var preds = vipPredictionData();
    if (preds && Object.keys(preds).length > 0) {
      [
        { key: 'matches', label: '1X2', type: '1x2' },
        { key: 'over15Matches', label: 'Over 1.5', type: 'over15' },
        { key: 'over25Matches', label: 'Over 2.5', type: 'over25' },
        { key: 'under25Matches', label: 'Under 2.5', type: 'under25' },
        { key: 'bttsMatches', label: 'BTTS Yes', type: 'btts' },
        { key: 'bttsNoMatches', label: 'BTTS No', type: 'bttsNo' },
        { key: 'cornersMatches', label: 'Corners', type: 'corners' },
        { key: 'cardsMatches', label: 'Cards', type: 'cards' }
      ].forEach(function(cat) {
        var arr = Array.isArray(preds[cat.key]) ? preds[cat.key] : [];
        if (arr.length === 0) return;
        var dates = {};
        arr.forEach(function(x) { if (x.date) dates[x.date] = true; });
        var dateKeys = Object.keys(dates).sort();
        var targetDate = dateKeys.indexOf(TODAY_SYSTEM) !== -1 ? TODAY_SYSTEM : (dateKeys.pop() || '');
        if (targetDate) arr = arr.filter(function(x) { return x.date === targetDate || !x.date; });
        if (arr.length === 0) return;
        var best = arr.reduce(function(a, b) { return (Number(b.probability) || 0) > (Number(a.probability) || 0) ? b : a; });
        var tip = best.tip || '';
        if (cat.type === 'cards' && /^Over 9\.5 Cards/i.test(tip)) tip = 'Over 4.5 Cards';
        if (cat.type === 'corners' && /^Over 9\.5 Corners/i.test(tip)) tip = 'Over 8.5 Corners';
        var prob = Number(best.probability) || 0;
        if (cat.type === 'corners' || cat.type === 'cards') prob = Math.min(prob, 92);
        considerPick({ type: cat.type, category: cat.label, match: best.nextMatch || best.match || '',
          tip: tip, probability: prob,
          league: best.league || '', time: best.time || '',
          streak: null, streakTeam: null, isHome: null });
      });
    }

    // Only confident selections qualify as "best picks".
    var MIN_BEST = 60;
    CATEGORY_DEFS.forEach(function(def) {
      var entry = bestByType[def.type];
      if (!entry || entry.probability < MIN_BEST) return;
      todayPicks.push({ category: def.label, type: def.type, match: entry.match, tip: entry.tip,
        probability: entry.probability, league: entry.league, time: entry.time,
        streak: entry.streak, streakTeam: entry.streakTeam, isHome: entry.isHome });
    });

    // Win Streak & Unbeaten — prefer the server-side h2hstats fetch (reachable
    // from Render, includes both win and unbeaten streaks), fall back to the
    // CI/CDN h2h file which only carries unbeaten data.
    var liveStreakMatches = [];
    if (HEAVY_SCRAPES_ENABLED) {
      try { liveStreakMatches = await fetchTodayStreaks(); } catch (e) {}
    }

    ['winStreak', 'unbeaten'].forEach(function(streakType) {
      var label = streakType === 'winStreak' ? 'Win Streak' : 'Unbeaten';
      var picks = [];

      (liveStreakMatches || []).forEach(function(m) {
        var home = String(m.home || '').trim();
        var away = String(m.away || '').trim();
        (m.streaks && m.streaks.all || []).forEach(function(s) {
          var isHome = s.team === home;
          if (streakType === 'winStreak') {
            if (s.type !== 'win') return;
            var prob = Math.min(s.count * 4, 85);
            picks.push({ match: m.match, nextMatch: m.match,
              tip: (isHome ? home : away) + ' to Win', probability: prob,
              league: m.league || '', time: m.time || '',
              streak: s.count, streakTeam: s.team, isHome: isHome });
          } else {
            if (s.type !== 'unbeaten') return;
            var prob = Math.min(s.count * 4, 85);
            picks.push({ match: m.match, nextMatch: m.match,
              tip: s.team + ' Unbeaten (' + s.count + ')', probability: prob,
              league: m.league || '', time: m.time || '',
              streak: s.count, streakTeam: s.team, isHome: isHome });
          }
        });
      });

      if (picks.length === 0) {
        var h2hDate = h2hData.dates[TODAY_SYSTEM] ? TODAY_SYSTEM : Object.keys(h2hData.dates).sort().pop() || '';
        var streakMatches = h2hData.dates[h2hDate] || [];
        streakMatches.forEach(function(m) {
          var home = String(m.home || '').trim();
          var away = String(m.away || '').trim();
          (m.streaks || []).forEach(function(s) {
            var isHome = s.team === home;
            var raw = String(s.text || '').toLowerCase();
            if (streakType === 'winStreak') {
              if (!raw.includes(' won') && !raw.includes('won ')) return;
            } else {
              if (!raw.includes('unbeaten') && !raw.includes('no losses')) return;
            }
            var tip = streakType === 'winStreak'
              ? (isHome ? home + ' to Win' : away + ' to Win')
              : s.team + ' Unbeaten (' + s.count + ')';
            var prob = Math.min(s.count * 4, 85);
            picks.push({
              match: m.match, nextMatch: m.match,
              tip: tip, probability: prob,
              league: m.league || '', time: m.time || '',
              streak: s.count, streakTeam: s.team, isHome: isHome
            });
          });
        });
      }

      var best = picks.reduce(function(b, item) {
        return (item.probability > (b ? b.probability : 0)) ? item : b;
      }, null);
      if (best) {
        todayPicks.push({
          category: label, type: streakType,
          match: best.match, tip: best.tip,
          probability: best.probability, league: best.league,
          time: best.time, streak: best.streak,
          streakTeam: best.streakTeam, isHome: best.isHome
        });
      }
    });

    function evaluateTip(tipStr, score) {
      if (!score || typeof score.home !== 'number') return 'pending';
      var total = score.home + score.away;
      var t = String(tipStr || '');
      if (t === '1') return score.home > score.away ? 'won' : 'lost';
      if (t === '2') return score.away > score.home ? 'won' : 'lost';
      if (t === 'X') return score.home === score.away ? 'won' : 'lost';
      if (/^Over\s+(\d+\.?\d*)$/.test(t)) { var ov = parseFloat(RegExp.$1); return total > ov ? 'won' : 'lost'; }
      if (/^Under\s+(\d+\.?\d*)$/.test(t)) { var uv = parseFloat(RegExp.$1); return total < uv ? 'won' : 'lost'; }
      if (/^BTTS\s+YES/i.test(t)) return score.home > 0 && score.away > 0 ? 'won' : 'lost';
      if (/^BTTS\s+NO/i.test(t)) return score.home === 0 || score.away === 0 ? 'won' : 'lost';
      return 'pending';
    }

    // History — build from the server's own local prediction + result caches
    // first (reliable from Render, no external fetch). Merge in any results
    // embedded in the CI-enriched CDN predictions to fill score gaps. Fall
    // back to the CDN predictions entirely, then to author-picks files.
    var history = [];
    try {
      var HISTORY_KEYS = [
        { key: 'matches', label: '1X2', type: '1x2' },
        { key: 'over15Matches', label: 'Over 1.5', type: 'over15' },
        { key: 'over25Matches', label: 'Over 2.5', type: 'over25' },
        { key: 'under25Matches', label: 'Under 2.5', type: 'under25' },
        { key: 'bttsMatches', label: 'BTTS Yes', type: 'btts' },
        { key: 'bttsNoMatches', label: 'BTTS No', type: 'bttsNo' },
        { key: 'cornersMatches', label: 'Corners', type: 'corners' },
        { key: 'cardsMatches', label: 'Cards', type: 'cards' }
      ];

      // Try to enrich scores with CI-published CDN results (reachable via
      // github.io). Each match has an embedded `result` for past dates.
      var cdnPred = null;
      var PRED_ORIGINS = [
        'https://winfulltime.com/data/predictions.json',
        'https://skinmalata.github.io/scrapertipster-railway/data/predictions.json'
      ];
      for (var predOriginIdx = 0; predOriginIdx < PRED_ORIGINS.length; predOriginIdx++) {
        try {
          var cdnRes = await fetch(PRED_ORIGINS[predOriginIdx], { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }, signal: AbortSignal.timeout(10000) });
          var candidate = await cdnRes.json();
          if (candidate && Array.isArray(candidate.matches) && candidate.matches.length > 0) { cdnPred = candidate; break; }
        } catch (e) {}
      }

      // Per-date result maps: local cache first, then CDN-embedded results.
      var resultsByDate = {};
      var localResults = (getScraperService().getResultsCache && getScraperService().getResultsCache()) || {};
      Object.keys(localResults).forEach(function(d) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d)) resultsByDate[d] = Object.assign({}, localResults[d]);
      });
      if (cdnPred) {
        HISTORY_KEYS.forEach(function(mk) {
          var arr = Array.isArray(cdnPred[mk.key]) ? cdnPred[mk.key] : [];
          arr.forEach(function(m) {
            var d = String(m.date || '').slice(0, 10);
            if (!d || !(m.result && typeof m.result.home === 'number')) return;
            var key = m.match || m.nextMatch || '';
            if (!key) return;
            if (!resultsByDate[d]) resultsByDate[d] = {};
            resultsByDate[d][key] = m.result;
          });
        });
      }

      var localByDate = {};
      HISTORY_KEYS.forEach(function(mk) {
        var arr = Array.isArray(preds[mk.key]) ? preds[mk.key] : [];
        arr.forEach(function(m) {
          var d = String(m.date || '').slice(0, 10);
          if (!d || d >= TODAY_SYSTEM) return;
          var prob = Number(m.probability) || 0;
          if (!localByDate[d]) localByDate[d] = {};
          var cur = localByDate[d][mk.type];
          if (!cur || prob > cur.probability) {
            localByDate[d][mk.type] = { category: mk.label, type: mk.type, match: m.nextMatch || m.match || '',
              tip: m.tip || '', probability: prob };
          }
        });
      });
      Object.keys(localByDate).sort().slice(-3).forEach(function(d) {
        var dayPicks = [];
        var dayResults = resultsByDate[d] || {};
        CATEGORY_DEFS.forEach(function(def) {
          var entry = localByDate[d][def.type];
          if (!entry) return;
          var score = findMatchingResult(entry.match, dayResults);
          var outcome = score ? evaluateTip(entry.tip, score) : 'pending';
          dayPicks.push({ category: def.label, type: def.type, match: entry.match, tip: entry.tip,
            probability: entry.probability, outcome: outcome,
            score: score ? score.home + '-' + score.away : null,
            streakTeam: null, isHome: null });
        });
        if (dayPicks.length > 0) history.push({ date: d, picks: dayPicks });
      });
    } catch (e) {}

    // History — prefer the CI-enriched CDN predictions (results embedded),
    // which works without any author-picks files on the server.
    if (history.length === 0) {
      try {
        var cdnPred = null;
        var PRED_ORIGINS = [
          'https://winfulltime.com/data/predictions.json',
          'https://skinmalata.github.io/scrapertipster-railway/data/predictions.json'
        ];
        for (var predOriginIdx = 0; predOriginIdx < PRED_ORIGINS.length; predOriginIdx++) {
          try {
            var cdnRes = await fetch(PRED_ORIGINS[predOriginIdx], { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }, signal: AbortSignal.timeout(10000) });
            var candidate = await cdnRes.json();
            if (candidate && Array.isArray(candidate.matches) && candidate.matches.length > 0) { cdnPred = candidate; break; }
          } catch (e) {}
        }

        if (cdnPred) {
          var byDate = {};
          HISTORY_KEYS.forEach(function(mk) {
            var arr = Array.isArray(cdnPred[mk.key]) ? cdnPred[mk.key] : [];
            arr.forEach(function(m) {
              var d = String(m.date || '').slice(0, 10);
              if (!d || d >= TODAY_SYSTEM) return;
              var prob = Number(m.probability) || 0;
              if (!byDate[d]) byDate[d] = {};
              var cur = byDate[d][mk.type];
              if (!cur || prob > cur.probability) {
                byDate[d][mk.type] = { category: mk.label, type: mk.type, match: m.match || m.nextMatch || '',
                  tip: m.tip || '', probability: prob, result: m.result || null };
              }
            });
          });
          Object.keys(byDate).sort().slice(-3).forEach(function(d) {
            var dayPicks = [];
            CATEGORY_DEFS.forEach(function(def) {
              var entry = byDate[d][def.type];
              if (!entry) return;
              var outcome = 'pending';
              var scoreStr = null;
              if (entry.result && typeof entry.result.home === 'number') {
                outcome = evaluateTip(entry.tip, entry.result);
                scoreStr = entry.result.home + '-' + entry.result.away;
              }
              dayPicks.push({ category: def.label, type: def.type, match: entry.match, tip: entry.tip,
                probability: entry.probability, outcome: outcome, score: scoreStr,
                streakTeam: null, isHome: null });
            });
            if (dayPicks.length > 0) history.push({ date: d, picks: dayPicks });
          });
        }
      } catch (e) {}
    }

    // Fallback: evaluate past H2H Picks files (local dev / when present).
    if (history.length === 0) {
      var allDates = [];
      try {
        var files = fs.readdirSync(AUTHOR_DIR).filter(function(f) { return /^\d{8}\.json$/.test(f) && f.slice(0, 8) !== TODAY_FM; }).sort().slice(-3);
        files.forEach(function(f) { allDates.push(f.slice(0, 8)); });
      } catch (e) {}

      var fotmobDateCache = {};
      async function fetchFotMobForDate(fmDate) {
        try {
          var url = 'https://www.fotmob.com/api/data/matches?date=' + fmDate;
          var res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } });
          var data = await res.json();
          var out = {};
          if (data && data.leagues) {
            data.leagues.forEach(function(l) {
              (l.matches || []).forEach(function(m) {
                if (m.status && m.status.finished && !m.status.ongoing && m.status.scoreStr) {
                  var parts = String(m.status.scoreStr).match(/(\d+)\s*-\s*(\d+)/);
                  if (parts) {
                    var key = (m.home ? m.home.name : '') + ' - ' + (m.away ? m.away.name : '');
                    out[key] = { home: parseInt(parts[1], 10), away: parseInt(parts[2], 10), league: l.name || '' };
                  }
                }
              });
            });
          }
          return out;
        } catch (e) { return {}; }
      }

      for (var hi = 0; hi < allDates.length; hi++) {
        var fmDate = allDates[hi];
        var niceDate = fmDate.slice(0, 4) + '-' + fmDate.slice(4, 6) + '-' + fmDate.slice(6, 8);
        var dayPicks = [];
        try {
          var dayData = JSON.parse(fs.readFileSync(path.join(AUTHOR_DIR, fmDate + '.json'), 'utf8'));
          var dayMatches = dayData.matches || [];
          if (!fotmobDateCache[fmDate]) fotmobDateCache[fmDate] = await fetchFotMobForDate(fmDate);
          var fotmobResults = fotmobDateCache[fmDate] || {};
          var dayBest = {};
          dayMatches.forEach(function(m) {
            var mapped = mapTip(m);
            if (!mapped) return;
            var t = mapped.type;
            if (!dayBest[t] || mapped.probability > dayBest[t].probability) dayBest[t] = mapped;
          });
          CATEGORY_DEFS.forEach(function(def) {
            var entry = dayBest[def.type];
            if (!entry) return;
            var mm = entry.match;
            var matchName = mm.home + ' - ' + mm.away;
            var score = fotmobResults[matchName] || null;
            var outcome = score ? evaluateTip(entry.tip, score) : 'pending';
            dayPicks.push({
              category: def.label, type: def.type,
              match: matchName, tip: entry.tip,
              probability: entry.probability,
              outcome: outcome,
              score: score ? score.home + '-' + score.away : null,
              streakTeam: null, isHome: null
            });
          });
        } catch (e) {}
        if (dayPicks.length > 0) history.push({ date: niceDate, picks: dayPicks });
      }
    }

    var payload = { today: todayPicks, history: history, generatedAt: new Date().toISOString(), cacheVersion: CACHE_VERSION };
    try { fs.writeFileSync(CACHE_PATH, JSON.stringify(payload), 'utf8'); } catch (e) {}
    payload.isPro = isPro;
    res.json(applyTier(payload));
  } catch (e) {
    console.error('[best-picks] Error:', e.message);
    res.status(500).json({ error: 'Failed to load best picks' });
  }
});

async function resolveIsPro(req) {
  if (!req.user || !supabase) return false;
  try {
    var prof = await supabase.from('profiles').select('id, vip_status, vip_expires_at').eq('id', req.user.id).maybeSingle();
    if (prof.error) throw prof.error;
    var profile = prof.data;
    // Match /api/me/subscription: some older accounts have a profile keyed by
    // email but not by the current Supabase auth UUID. Only use the verified
    // token email, never a caller-supplied email or user-id header.
    if (!profile && req.user.email) {
      var byEmail = await supabase.from('profiles').select('id, vip_status, vip_expires_at')
        .ilike('email', String(req.user.email)).maybeSingle();
      if (byEmail.error) throw byEmail.error;
      profile = byEmail.data;
    }
    return !!(profile && (profile.vip_status === 'vip' || profile.vip_status === 'admin') &&
      (!profile.vip_expires_at || new Date(profile.vip_expires_at) > new Date()));
  } catch (e) {
    console.warn('[vip-auth] Builder membership check failed:', e.message);
    return false;
  }
}

// GET /api/author-picks — all today's fixtures with best tip per match.
// Pro/VIP get the full pool; free users get a small mid-list sample so the
// highest-confidence picks stay behind the paywall. lockedTotal tells free
// clients how many placeholder cards to render (the pool itself never leaves
// the server, matching the other gated markets).
router.get('/author-picks', optionalAuth, async function (req, res) {
  try {
    var data;
    if (HEAVY_SCRAPES_ENABLED) {
      data = await buildGiantPool();
    } else {
      var files = [
        path.join(DATA_ROOT, 'author-picks', lagosDate(0).replace(/-/g, '') + '.json'),
        path.join(__dirname, '../../data/author-picks-public.json'),
        path.join(__dirname, '../../public/data/author-picks.json')
      ];
      for (var i = 0; i < files.length; i++) {
        try {
          if (fs.existsSync(files[i])) {
            data = JSON.parse(fs.readFileSync(files[i], 'utf8'));
            break;
          }
        } catch (e) {
          console.error('[author-picks] Failed to read cached pool:', e.message);
        }
      }
      if (!data) {
        data = { matches: [], totalFixtures: 0, analyzedFixtures: 0, generatedAt: null, stale: true, poolDate: lagosDate(0) };
      }
    }
    var matches = data.matches || [];
    var isPro = await resolveIsPro(req);
    var freeVisible = matches.length;
    var lockedTotal = 0;
    if (!isPro) {
      var total = matches.length;
      freeVisible = total > 3 ? 3 : total;
      lockedTotal = total > 3 ? total - 3 : 0;
      if (total > 3) {
        var start = Math.floor((total - 3) / 2);
        matches = matches.slice(start, start + 3);
      }
    }
    res.json({
      matches: matches,
      totalFixtures: data.totalFixtures,
      analyzedFixtures: data.analyzedFixtures,
      generatedAt: data.generatedAt,
      isPro: isPro,
      freeVisible: freeVisible,
      lockedTotal: lockedTotal,
      stale: !!data.stale,
      poolDate: data.poolDate === undefined ? null : data.poolDate
    });
  } catch (e) {
    console.error('[author-picks] Error:', e.message);
    res.status(500).json({ error: 'Failed to build author picks' });
  }
});

// GET /api/author-picks/history — past performance.
// Available to all users.
router.get('/author-picks/history', optionalAuth, async function (req, res) {
  try {
    var days = Math.min(5, Math.max(1, parseInt(req.query.days, 10) || 3));
    var data = await getGiantPoolHistory(days);
    res.json({ days: data, isPro: true });
  } catch (e) {
    console.error('[author-picks/history] Error:', e.message);
    res.status(500).json({ error: 'Failed to load history' });
  }
});

// GET /api/me/subscription — caller's subscription info
router.get('/me/subscription', requireAuth, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ isPro: false, error: 'Service unavailable' });

    // Profile and subscription are independent reads: run them in parallel
    // instead of serialising two Supabase round trips. The caller's email
    // confirmation status already came from requireAuth/optionalAuth, so no
    // third Supabase Auth request is needed here.
    var results = await Promise.all([
      supabase.from('profiles').select('id, vip_status, vip_expires_at, created_at').eq('id', req.user.id).maybeSingle(),
      supabase.from('subscriptions').select('plan_type, payment_status, expires_at, started_at, payment_id, payment_method')
        .eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(1).maybeSingle()
    ]);
    var profile = results[0].data;
    var subscription = results[1].data;

    // Fallback for rare auth/profile id mismatches: trust authenticated email.
    if (!profile && req.user.email) {
      var byEmail = await supabase.from('profiles').select('id, vip_status, vip_expires_at, created_at')
        .ilike('email', String(req.user.email)).maybeSingle();
      if (byEmail.data) {
        profile = byEmail.data;
        if (!subscription && profile.id) {
          var subByProfile = await supabase.from('subscriptions')
            .select('plan_type, payment_status, expires_at, started_at, payment_id, payment_method')
            .eq('user_id', profile.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
          subscription = subByProfile.data || null;
        }
      }
    }

    var isAdmin = profile && profile.vip_status === 'admin';
    var isPro = isAdmin || (profile && profile.vip_status === 'vip' && (!profile.vip_expires_at || new Date(profile.vip_expires_at) > new Date()));

    res.json({
      isPro: isPro,
      isAdmin: isAdmin,
      email: req.user.email,
      emailConfirmed: !!req.user.emailConfirmed,
      plan: isAdmin ? 'admin' : (subscription ? subscription.plan_type : null),
      status: subscription ? subscription.payment_status : null,
      expiresAt: subscription && subscription.expires_at ? subscription.expires_at : null,
      memberSince: profile ? profile.created_at : null,
      paymentId: subscription ? subscription.payment_id : null,
      paymentMethod: subscription ? subscription.payment_method : null
    });
  } catch (e) {
    console.error('[me/subscription] Error:', e.message);
    res.status(503).json({ isPro: false, error: 'Failed to load subscription' });
  }
});

// GET /api/portal — customer portal (Lemon Squeezy or Whop)
router.get('/portal', requireAuth, function (req, res) {
  if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

  supabase.from('subscriptions')
    .select('payment_id,provider_subscription_id,payment_method')
    .eq('user_id', req.user.id)
    .eq('payment_status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
    .then(function (sub) {
      var paymentId = sub.data && (sub.data.provider_subscription_id || sub.data.payment_id);
      if (!paymentId) {
        return res.json({ error: 'No active subscription' });
      }
      var providerPromise = sub.data.payment_method === 'whop' || sub.data.provider_subscription_id
        ? Promise.resolve(whop) : providerForPaymentId(paymentId);
      return providerPromise.then(function (provider) {
        return provider.createCustomerPortal({ subscriptionId: paymentId });
      }).then(function (result) {
        if (result.error) return res.json({ error: result.error });
        res.json({ url: result.url });
      });
    }).catch(function (err) {
      console.error('[portal] Error:', err.message);
      res.status(500).json({ error: 'Failed to get portal URL' });
    });
});

// POST /api/subscription/cancel — cancel subscription (Lemon Squeezy or Whop)
router.post('/subscription/cancel', requireAuth, function (req, res) {
  if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

  supabase.from('subscriptions')
    .select('payment_id,provider_subscription_id,payment_method')
    .eq('user_id', req.user.id)
    .eq('payment_status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .single()
    .then(function (sub) {
      var paymentId = sub.data && (sub.data.provider_subscription_id || sub.data.payment_id);
      if (!paymentId) {
        return res.json({ error: 'No active subscription found' });
      }
      var providerPromise = sub.data.payment_method === 'whop' || sub.data.provider_subscription_id
        ? Promise.resolve(whop) : providerForPaymentId(paymentId);
      return providerPromise.then(function (provider) {
        return provider.cancelSubscription(paymentId);
      }).then(function (result) {
        if (result && result.error) return res.status(502).json({ error: result.error });
        res.json({ message: 'Subscription cancelled' });
      });
    }).catch(function (err) {
      console.error('[cancel] Error:', err.message);
      res.status(500).json({ error: 'Failed to cancel subscription' });
    });
});

// POST /api/validate-email — server-side email validation
router.post('/validate-email', async function (req, res) {
  try {
    var email = String(req.body.email || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.json({ valid: false, error: 'Invalid email format' });
    }
    if (isDisposableEmail(email)) {
      return res.json({ valid: false, error: 'Temporary email addresses are not allowed' });
    }
    if (supabase) {
      var existing = await supabase.from('profiles').select('id').eq('email', email).maybeSingle();
      if (existing.data) {
        return res.json({ valid: false, error: 'An account with this email already exists' });
      }
    }
    res.json({ valid: true });
  } catch (e) {
    console.error('[validate-email] Error:', e.message);
    res.json({ valid: false, error: 'Validation service unavailable' });
  }
});

// ===== ADVERTISEMENTS =====

// Canonical catalogue of ad positions. Mirrors the rows seeded into
// public.ad_positions and the keys embedded by public/ads.js. Kept in code so
// the public endpoint and admin validation work without an extra round-trip.
const AD_POSITIONS = [
  { key: 'global_leaderboard', label: 'Global Leaderboard', description: 'Below header on all pages', width: 728, height: 90, pages: 'all' },
  { key: 'end_of_content', label: 'End of Content Leaderboard', description: 'Above the footer at the end of page content', width: 728, height: 90, pages: 'all' },
  { key: 'global_rectangle', label: 'Global Rectangle', description: 'Sidebar on all pages', width: 300, height: 250, pages: 'all' },
  { key: 'global_skyscraper', label: 'Global Skyscraper', description: 'Side rail on all pages', width: 160, height: 600, pages: 'all' },
  { key: 'in_content', label: 'In-Content', description: 'Between prediction cards', width: 728, height: 90, pages: 'predictions' },
  { key: 'homepage_featured', label: 'Homepage Featured', description: 'Above predictions on homepage', width: 728, height: 90, pages: 'homepage' },
  { key: 'carousel_slot', label: 'Homepage Carousel Slot', description: 'Featured bookmaker card in homepage carousel', width: null, height: null, pages: 'homepage' },
  { key: 'sponsored_match_card', label: 'Sponsored Match Card', description: 'In-feed sponsored creative between match cards', width: 800, height: 800, pages: 'predictions' }
];
const AD_POSITION_KEYS = AD_POSITIONS.map(function (p) { return p.key; });
const AD_POSITION_MAP = AD_POSITIONS.reduce(function (acc, p) { acc[p.key] = p; return acc; }, {});
const AD_STATUSES = ['active', 'paused', 'archived'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isSafeAdUrl(url) {
  if (!url) return true;
  var value = String(url).trim();
  if (!value) return true;
  if (value.charAt(0) === '/') return !/^\/\//.test(value);
  return /^https?:\/\//i.test(value);
}

// Creative image uploads land in a public Supabase Storage bucket. The service
// role client (module scope) owns the bucket, so no storage RLS policy is
// needed for writes; the bucket being public serves reads over the CDN URL.
const AD_BUCKET = 'ad-creatives';
const AD_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const AD_IMAGE_MIME = /^image\/(png|jpe?g|webp|gif|avif)$/i;

const adUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AD_IMAGE_MAX_BYTES, files: 1 },
  fileFilter: function (req, file, cb) {
    if (AD_IMAGE_MIME.test(file.mimetype || '')) return cb(null, true);
    var err = new Error('Unsupported image type. Use PNG, JPG, WebP, GIF or AVIF.');
    err.code = 'UNSUPPORTED_TYPE';
    cb(err);
  }
});

async function ensureAdBucket() {
  if (!supabase || !supabase.storage) return;
  try {
    await supabase.storage.createBucket(AD_BUCKET, { public: true });
  } catch (e) {
    // Bucket already exists (or a race to create it) — safe to ignore.
  }
}

function mapAdCreative(row) {
  var pos = AD_POSITION_MAP[row.position_key] || {};
  return {
    id: row.id,
    position: row.position_key,
    advertiser: row.advertiser || null,
    headline: row.headline || null,
    body: row.body || null,
    imageUrl: row.image_url || null,
    linkUrl: row.link_url || null,
    ctaText: row.cta_text || null,
    weight: row.weight || 1,
    status: row.status,
    startsAt: row.starts_at || null,
    endsAt: row.ends_at || null,
    impressions: row.impressions || 0,
    clicks: row.clicks || 0,
    width: pos.width || null,
    height: pos.height || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  };
}

// GET /api/ads — active, in-schedule creatives grouped by position (public).
router.get('/ads', async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable', positions: {} });

    var result = await supabase.from('ad_creatives')
      .select('id, position_key, advertiser, headline, body, image_url, link_url, cta_text, weight, status, starts_at, ends_at')
      .eq('status', 'active')
      .order('created_at', { ascending: true });

    if (result.error) return res.status(500).json({ error: result.error.message });

    var now = Date.now();
    var positions = {};
    (result.data || []).forEach(function (row) {
      if (row.starts_at && new Date(row.starts_at).getTime() > now) return;
      if (row.ends_at && new Date(row.ends_at).getTime() <= now) return;
      if (!positions[row.position_key]) positions[row.position_key] = [];
      positions[row.position_key].push(mapAdCreative(row));
    });

    res.set('Cache-Control', 'public, max-age=60');
    res.json({ positions: positions });
  } catch (e) {
    console.error('[ads] Error:', e.message);
    res.status(500).json({ error: 'Failed to load ads' });
  }
});

// POST /api/ads/impression — batched impression counter (fire-and-forget).
router.post('/ads/impression', async function (req, res) {
  try {
    if (!supabase) return res.status(204).end();
    var ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    ids = ids.filter(function (id) { return UUID_RE.test(String(id)); }).slice(0, 25);
    for (var i = 0; i < ids.length; i++) {
      await supabase.rpc('increment_ad_impression', { ad_id: ids[i] });
    }
    res.status(204).end();
  } catch (e) {
    res.status(204).end();
  }
});

// GET /api/ads/click/:id — record a click then redirect to the target.
router.get('/ads/click/:id', async function (req, res) {
  try {
    var id = req.params.id;
    if (!UUID_RE.test(String(id))) return res.redirect(302, '/advertise.html');

    if (supabase) {
      var row = await supabase.from('ad_creatives').select('link_url').eq('id', id).maybeSingle();
      if (row.data) {
        await supabase.rpc('increment_ad_click', { ad_id: id });
        var target = row.data.link_url || '/advertise.html';
        return res.redirect(302, target);
      }
    }
    res.redirect(302, '/advertise.html');
  } catch (e) {
    res.redirect(302, '/advertise.html');
  }
});

// ===== ADMIN ROUTES =====

// GET /api/admin/users — list users with search + pagination
router.get('/admin/users', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var page = Math.max(1, parseInt(req.query.page, 10) || 1);
    var perPage = Math.min(100, Math.max(1, parseInt(req.query.perPage, 10) || 20));
    var search = String(req.query.search || '').trim();

    var fromRow = (page - 1) * perPage;
    var toRow = fromRow + perPage - 1;

    var query = supabase.from('profiles')
      .select('id, email, full_name, vip_status, vip_expires_at, created_at', { count: 'exact' })
      .order('created_at', { ascending: false });

    if (search) {
      query = query.ilike('email', '%' + search + '%');
    }

    var result = await query.range(fromRow, toRow);
    if (result.error) return res.status(500).json({ error: result.error.message });

    var userIds = (result.data || []).map(function(u) { return u.id; });

    // last_sign_in_at lives on auth.users, so ask the Auth admin API for the
    // users on this page (in parallel) while subscriptions are loading.
    var subPromise = userIds.length
      ? supabase.from('subscriptions')
          .select('user_id, plan_type, payment_status, expires_at, created_at')
          .in('user_id', userIds)
          .order('created_at', { ascending: false })
      : Promise.resolve({ data: [] });
    var authPromise = Promise.all(userIds.map(function(id) {
      return supabase.auth.admin.getUserById(id).then(function(r) {
        return r && r.data && r.data.user ? (r.data.user.last_sign_in_at || null) : null;
      }).catch(function() { return null; });
    }));

    var combined = await Promise.all([subPromise, authPromise]);
    var subRes = combined[0];
    var lastSignIns = combined[1];
    var subs = subRes && !subRes.error ? (subRes.data || []) : [];

    var subMap = {};
    subs.forEach(function(s) {
      if (!subMap[s.user_id]) subMap[s.user_id] = s;
    });
    var lastSignInMap = {};
    userIds.forEach(function(id, i) {
      lastSignInMap[id] = lastSignIns[i] || null;
    });

    var users = (result.data || []).map(function(u) {
      var sub = subMap[u.id] || null;
      return {
        id: u.id,
        email: u.email,
        fullName: u.full_name,
        vipStatus: u.vip_status,
        vipExpiresAt: u.vip_expires_at,
        joinedAt: u.created_at,
        lastSignInAt: lastSignInMap[u.id] || null,
        plan: sub ? sub.plan_type : null,
        paymentStatus: sub ? sub.payment_status : null,
        expiresAt: sub ? sub.expires_at : null
      };
    });

    res.json({
      users: users,
      total: result.count || users.length,
      page: page,
      perPage: perPage,
      search: search || null
    });
  } catch (e) {
    console.error('[admin/users] Error:', e.message);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// POST /api/admin/users — create a new user with an admin-chosen password and plan
router.post('/admin/users', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var email = String(req.body.email || '').trim().toLowerCase();
    var fullName = String(req.body.fullName || '').trim();
    var password = req.body.password ? String(req.body.password) : '';
    var planType = req.body.planType || 'free';

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    if (isDisposableEmail(email)) {
      return res.status(400).json({ error: 'Temporary email addresses are not allowed' });
    }
    if (!fullName) {
      return res.status(400).json({ error: 'Full name is required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    if (['free', 'monthly', 'yearly', 'lifetime', 'admin'].indexOf(planType) === -1) {
      return res.status(400).json({ error: 'Invalid plan. Choose: free, monthly, yearly, lifetime, admin' });
    }

    var existing = await supabase.from('profiles').select('id').eq('email', email).maybeSingle();
    if (existing.data) {
      return res.status(409).json({ error: 'An account with this email already exists', code: 'EMAIL_EXISTS' });
    }

    var createResult = await supabase.auth.admin.createUser({
      email: email,
      password: password,
      email_confirm: true,
      user_metadata: { full_name: fullName }
    });
    if (createResult.error) {
      return res.status(500).json({ error: 'Failed to create user: ' + createResult.error.message });
    }
    var userId = createResult.data && createResult.data.user && createResult.data.user.id;
    if (!userId) {
      return res.status(500).json({ error: 'Account created without a user id' });
    }

    // Apply the chosen plan/status in the same step.
    if (planType === 'admin') {
      await supabase.from('profiles').update({
        vip_status: 'admin',
        vip_expires_at: null,
        updated_at: new Date().toISOString()
      }).eq('id', userId);
      await supabase.from('subscriptions').upsert({
        user_id: userId,
        plan_type: 'admin',
        payment_id: 'admin_' + userId,
        payment_status: 'active',
        amount: 0,
        currency: 'USD',
        expires_at: new Date(Date.now() + 864e11).toISOString()
      }, { onConflict: 'payment_id' });
    } else if (planType !== 'free') {
      var expiryDate = new Date();
      if (planType === 'yearly') expiryDate.setFullYear(expiryDate.getFullYear() + 1);
      else if (planType === 'lifetime') expiryDate.setFullYear(expiryDate.getFullYear() + 99);
      else expiryDate.setMonth(expiryDate.getMonth() + 1);

      await supabase.from('subscriptions').upsert({
        user_id: userId,
        plan_type: planType,
        payment_id: 'manual_' + userId + '_' + Date.now(),
        payment_status: 'active',
        amount: 0,
        currency: 'USD',
        expires_at: expiryDate.toISOString()
      }, { onConflict: 'payment_id' });

      var rpcResult = await supabase.rpc('set_vip_status', {
        user_uuid: userId,
        vip_expires: expiryDate.toISOString()
      });
      if (rpcResult.error) {
        return res.status(500).json({ error: 'User created but VIP setup failed: ' + rpcResult.error.message });
      }
    }

    logAdminAction(req.user, 'create_user', userId, email, { fullName: fullName, planType: planType });

    res.json({ success: true, userId: userId, email: email, planType: planType, message: 'User created' });
  } catch (e) {
    console.error('[admin/create-user] Error:', e.message);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

// GET /api/admin/users/:id — full user details
router.get('/admin/users/:id', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;
    var prof = await supabase.from('profiles').select('*').eq('id', userId).single();
    if (prof.error) return res.status(404).json({ error: 'User not found' });

    var subs = await supabase.from('subscriptions')
      .select('*').eq('user_id', userId).order('created_at', { ascending: false });
    var pymts = await supabase.from('payments')
      .select('*').eq('user_id', userId).order('created_at', { ascending: false });
    var usg = await supabase.from('usage')
      .select('*').eq('user_id', userId).order('usage_date', { ascending: false }).limit(30);

    res.json({
      profile: prof.data,
      subscriptions: subs.data || [],
      payments: pymts.data || [],
      usage: usg.data || []
    });
  } catch (e) {
    console.error('[admin/users/:id] Error:', e.message);
    res.status(500).json({ error: 'Failed to fetch user details' });
  }
});

// POST /api/admin/users/:id/set-vip — manually set VIP
router.post('/admin/users/:id/set-vip', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;
    var planType = req.body.planType || 'monthly';
    var expiresAt = req.body.expiresAt || null;

    if (['monthly', 'yearly', 'lifetime'].indexOf(planType) === -1) {
      return res.status(400).json({ error: 'Invalid plan type' });
    }

    var targetProfile = await supabase.from('profiles').select('email, vip_status').eq('id', userId).single();
    if (targetProfile.error) return res.status(404).json({ error: 'User not found' });
    if (targetProfile.data.vip_status === 'admin') {
      return res.status(400).json({ error: 'Cannot change VIP on an admin account' });
    }

    var expiryDate = expiresAt ? new Date(expiresAt) : new Date();
    if (!expiresAt) {
      if (planType === 'yearly') expiryDate.setFullYear(expiryDate.getFullYear() + 1);
      else if (planType === 'lifetime') expiryDate.setFullYear(expiryDate.getFullYear() + 99);
      else expiryDate.setMonth(expiryDate.getMonth() + 1);
    }

    var pid = 'manual_' + userId + '_' + Date.now();

    await supabase.from('subscriptions').upsert({
      user_id: userId,
      plan_type: planType,
      payment_id: pid,
      payment_status: 'active',
      amount: 0,
      currency: 'USD',
      expires_at: expiryDate.toISOString()
    }, { onConflict: 'payment_id' });

    var rpcResult = await supabase.rpc('set_vip_status', {
      user_uuid: userId,
      vip_expires: expiryDate.toISOString()
    });

    if (rpcResult.error) return res.status(500).json({ error: rpcResult.error.message });

    logAdminAction(req.user, 'set_vip', userId, targetProfile.data.email, { planType: planType, expiresAt: expiryDate.toISOString() });

    res.json({ success: true, planType: planType, expiresAt: expiryDate.toISOString() });
  } catch (e) {
    console.error('[admin/set-vip] Error:', e.message);
    res.status(500).json({ error: 'Failed to set VIP status' });
  }
});

// POST /api/admin/users/:id/revoke-vip — revoke VIP
router.post('/admin/users/:id/revoke-vip', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;

    var targetProfile = await supabase.from('profiles').select('email, vip_status').eq('id', userId).single();
    if (targetProfile.error) return res.status(404).json({ error: 'User not found' });
    if (targetProfile.data.vip_status === 'admin') {
      return res.status(400).json({ error: 'Cannot revoke VIP on an admin account' });
    }

    await supabase.from('subscriptions')
      .update({ payment_status: 'cancelled', cancelled_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('payment_status', 'active');

    var rpcResult = await supabase.rpc('revoke_vip_status', { user_uuid: userId });
    if (rpcResult.error) return res.status(500).json({ error: rpcResult.error.message });

    logAdminAction(req.user, 'revoke_vip', userId, targetProfile.data.email);

    res.json({ success: true });
  } catch (e) {
    console.error('[admin/revoke-vip] Error:', e.message);
    res.status(500).json({ error: 'Failed to revoke VIP' });
  }
});

// POST /api/admin/users/:id/extend-vip — extend VIP by N days
router.post('/admin/users/:id/extend-vip', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;
    var days = Math.max(1, Math.min(3650, parseInt(req.body.days, 10) || 30));

    var prof = await supabase.from('profiles').select('vip_expires_at, email, vip_status').eq('id', userId).single();
    if (prof.error) return res.status(404).json({ error: 'User not found' });
    if (prof.data.vip_status === 'admin') {
      return res.status(400).json({ error: 'Cannot extend VIP on an admin account' });
    }

    var currentExpiry = prof.data && prof.data.vip_expires_at ? new Date(prof.data.vip_expires_at) : new Date();
    if (currentExpiry < new Date()) currentExpiry = new Date();
    currentExpiry.setDate(currentExpiry.getDate() + days);

    await supabase.rpc('set_vip_status', {
      user_uuid: userId,
      vip_expires: currentExpiry.toISOString()
    });

    logAdminAction(req.user, 'extend_vip', userId, prof.data.email, { days: days, newExpiresAt: currentExpiry.toISOString() });

    res.json({ success: true, newExpiresAt: currentExpiry.toISOString(), extendedByDays: days });
  } catch (e) {
    console.error('[admin/extend-vip] Error:', e.message);
    res.status(500).json({ error: 'Failed to extend VIP' });
  }
});

// POST /api/admin/users/:id/set-admin — grant admin privileges
router.post('/admin/users/:id/set-admin', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;

    var targetProfile = await supabase.from('profiles').select('email').eq('id', userId).single();
    if (targetProfile.error) return res.status(404).json({ error: 'User not found' });

    await supabase.from('profiles').update({
      vip_status: 'admin',
      vip_expires_at: null,
      updated_at: new Date().toISOString()
    }).eq('id', userId);

    await supabase.from('subscriptions').upsert({
      user_id: userId,
      plan_type: 'admin',
      payment_id: 'admin_' + userId,
      payment_status: 'active',
      amount: 0,
      currency: 'USD',
      expires_at: new Date(Date.now() + 864e11).toISOString()
    }, { onConflict: 'payment_id' });

    logAdminAction(req.user, 'set_admin', userId, targetProfile.data.email);

    res.json({ success: true, message: 'Admin privileges granted' });
  } catch (e) {
    console.error('[admin/set-admin] Error:', e.message);
    res.status(500).json({ error: 'Failed to set admin' });
  }
});

// POST /api/admin/users/:id/revoke-admin — revoke admin privileges
router.post('/admin/users/:id/revoke-admin', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;

    if (userId === req.user.id) {
      return res.status(400).json({ error: 'You cannot revoke your own admin privileges' });
    }

    var targetProfile = await supabase.from('profiles').select('email').eq('id', userId).single();
    if (targetProfile.error) return res.status(404).json({ error: 'User not found' });

    await supabase.from('profiles').update({
      vip_status: 'free',
      vip_expires_at: null,
      updated_at: new Date().toISOString()
    }).eq('id', userId);

    logAdminAction(req.user, 'revoke_admin', userId, targetProfile.data.email);

    res.json({ success: true, message: 'Admin privileges revoked' });
  } catch (e) {
    console.error('[admin/revoke-admin] Error:', e.message);
    res.status(500).json({ error: 'Failed to revoke admin' });
  }
});

// PATCH /api/admin/users/:id — edit user (full name / email)
router.patch('/admin/users/:id', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;
    var fullName = req.body.fullName;
    var email = req.body.email;

    if (fullName !== undefined && fullName !== null) fullName = String(fullName).trim();
    if (email !== undefined && email !== null) email = String(email).trim().toLowerCase();

    var targetProfile = await supabase.from('profiles').select('email, vip_status').eq('id', userId).single();
    if (targetProfile.error) return res.status(404).json({ error: 'User not found' });
    var oldEmail = targetProfile.data.email;

    if (fullName !== undefined && !fullName) {
      return res.status(400).json({ error: 'Full name cannot be empty' });
    }

    var profilePatch = {};
    if (email !== undefined && email !== oldEmail) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Invalid email format' });
      }
      if (isDisposableEmail(email)) {
        return res.status(400).json({ error: 'Temporary email addresses are not allowed' });
      }
      var dup = await supabase.from('profiles').select('id').eq('email', email).maybeSingle();
      if (dup.data && dup.data.id !== userId) {
        return res.status(409).json({ error: 'Another account already uses this email' });
      }
      var authRes = await supabase.auth.admin.updateUserById(userId, { email: email });
      if (authRes.error) {
        return res.status(500).json({ error: 'Failed to update email: ' + authRes.error.message });
      }
      profilePatch.email = email;
    }
    if (fullName !== undefined && fullName !== null) {
      profilePatch.full_name = fullName;
    }

    if (Object.keys(profilePatch).length) {
      profilePatch.updated_at = new Date().toISOString();
      var upd = await supabase.from('profiles').update(profilePatch).eq('id', userId);
      if (upd.error) return res.status(500).json({ error: upd.error.message });
    }

    logAdminAction(req.user, 'edit_user', userId, oldEmail, { fullName: fullName || null, email: email || null });

    res.json({ success: true, message: 'User updated' });
  } catch (e) {
    console.error('[admin/edit-user] Error:', e.message);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

// DELETE /api/admin/users/:id — permanently delete a user
router.delete('/admin/users/:id', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;
    if (userId === req.user.id) {
      return res.status(400).json({ error: 'You cannot delete your own account' });
    }

    var targetProfile = await supabase.from('profiles').select('email').eq('id', userId).single();
    if (targetProfile.error) return res.status(404).json({ error: 'User not found' });
    var email = targetProfile.data.email;

    // Clean up child rows that reference the user (payments has ON DELETE SET NULL).
    await Promise.all([
      supabase.from('payments').delete().eq('user_id', userId),
      supabase.from('subscriptions').delete().eq('user_id', userId),
      supabase.from('usage').delete().eq('user_id', userId),
      supabase.from('pending_registrations').delete().eq('email', email)
    ]);

    var delRes = await supabase.auth.admin.deleteUser(userId);
    if (delRes.error) {
      var fallback = await supabase.from('profiles').delete().eq('id', userId);
      if (fallback.error) {
        return res.status(500).json({ error: 'Failed to delete user: ' + delRes.error.message });
      }
    }

    logAdminAction(req.user, 'delete_user', userId, email);

    res.json({ success: true, message: 'User deleted' });
  } catch (e) {
    console.error('[admin/delete-user] Error:', e.message);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// POST /api/admin/users/:id/reset-password — set a new password for a user
// (Supabase admin API; the user is not emailed — share the password securely).
router.post('/admin/users/:id/reset-password', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;
    var password = req.body && req.body.password ? String(req.body.password) : '';

    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    var targetProfile = await supabase.from('profiles').select('email').eq('id', userId).single();
    if (targetProfile.error) return res.status(404).json({ error: 'User not found' });

    var authRes = await supabase.auth.admin.updateUserById(userId, { password: password });
    if (authRes.error) {
      return res.status(500).json({ error: 'Failed to reset password: ' + authRes.error.message });
    }

    logAdminAction(req.user, 'reset_password', userId, targetProfile.data.email);

    res.json({ success: true, message: 'Password updated' });
  } catch (e) {
    console.error('[admin/reset-password] Error:', e.message);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// POST /api/admin/users/:id/send-login-link — email a one-time Supabase magic
// link to the user (works for passwordless paywall-created accounts). Supabase
// rate-limits to one email per 60s per address; the message is surfaced to the
// admin so they can simply retry.
router.post('/admin/users/:id/send-login-link', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var userId = req.params.id;
    var authUser = await supabase.auth.admin.getUserById(userId);
    if (authUser.error || !authUser.data || !authUser.data.user) {
      return res.status(404).json({ error: 'User not found' });
    }
    var email = authUser.data.user.email;
    if (!email) return res.status(400).json({ error: 'User has no email address' });

    var otpRes = await supabase.auth.signInWithOtp({
      email: email,
      options: { shouldCreateUser: false }
    });
    if (otpRes.error) {
      return res.status(400).json({ error: 'Failed to send login link: ' + otpRes.error.message });
    }

    logAdminAction(req.user, 'send_login_link', userId, email);

    res.json({ success: true, message: 'Login link sent to ' + email, email: email });
  } catch (e) {
    console.error('[admin/send-login-link] Error:', e.message);
    res.status(500).json({ error: 'Failed to send login link' });
  }
});

// GET /api/admin/pending-registrations — list paywall-first signups so stuck
// registrations (paid, but the webhook never created the account / granted Pro)
// can be found and completed manually.
router.get('/admin/pending-registrations', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var status = String(req.query.status || 'pending');
    if (['pending', 'completed', 'expired', 'all'].indexOf(status) === -1) status = 'pending';
    var page = Math.max(1, parseInt(req.query.page, 10) || 1);
    var perPage = Math.min(100, Math.max(1, parseInt(req.query.perPage, 10) || 50));

    var query = supabase.from('pending_registrations')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false });
    if (status !== 'all') query = query.eq('status', status);

    var result = await query.range((page - 1) * perPage, page * perPage - 1);
    if (result.error) return res.status(500).json({ error: result.error.message });

    res.json({
      registrations: result.data || [],
      total: result.count || 0,
      page: page,
      perPage: perPage,
      status: status
    });
  } catch (e) {
    console.error('[admin/pending-registrations] Error:', e.message);
    res.status(500).json({ error: 'Failed to fetch pending registrations' });
  }
});

// POST /api/admin/pending-registrations/:regToken/complete — manually finish a
// stuck registration: create the account (with an admin-chosen or generated
// password), grant the paid plan, and email the buyer their credentials plus
// a set-your-own-password link (magic-link-only when attaching to an
// existing account).
router.post('/admin/pending-registrations/:regToken/complete', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var regToken = req.params.regToken;
    var password = req.body && req.body.password ? String(req.body.password) : '';
    if (password && password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    var regRes = await supabase.from('pending_registrations').select('*').eq('reg_token', regToken).single();
    if (regRes.error || !regRes.data) return res.status(404).json({ error: 'Pending registration not found' });
    var reg = regRes.data;
    if (reg.status === 'completed') {
      return res.status(409).json({ error: 'Registration already completed', code: 'ALREADY_COMPLETED' });
    }

    var planType = reg.plan_type;
    if (['monthly', 'yearly', 'lifetime'].indexOf(planType) === -1) {
      return res.status(400).json({ error: 'Unsupported plan type on this registration: ' + planType });
    }

    // Find or create the account for the registration email. New accounts
    // always get a password (admin-supplied or generated) so the welcome
    // email can include credentials.
    var userId = null;
    var created = false;
    var accountPassword = password;
    var profile = await supabase.from('profiles').select('id').eq('email', reg.email).maybeSingle();
    if (profile.error) return res.status(500).json({ error: 'Profile lookup failed: ' + profile.error.message });
    if (profile.data) {
      userId = profile.data.id;
    } else {
      if (!accountPassword) accountPassword = welcomeEmail.generatePassword();
      var createArgs = { email: reg.email, email_confirm: true, password: accountPassword, user_metadata: { full_name: reg.full_name || '' } };
      var createRes = await supabase.auth.admin.createUser(createArgs);
      if (createRes.error) return res.status(500).json({ error: 'Failed to create account: ' + createRes.error.message });
      userId = createRes.data && createRes.data.user && createRes.data.user.id;
      if (!userId) return res.status(500).json({ error: 'Account created without a user id' });
      created = true;
    }

    // Grant the paid plan (same provisioning as create-user / set-vip).
    var expiryDate = new Date();
    if (planType === 'yearly') expiryDate.setFullYear(expiryDate.getFullYear() + 1);
    else if (planType === 'lifetime') expiryDate.setFullYear(expiryDate.getFullYear() + 99);
    else expiryDate.setMonth(expiryDate.getMonth() + 1);

    await supabase.from('subscriptions').upsert({
      user_id: userId,
      plan_type: planType,
      payment_id: 'manual_' + userId + '_' + Date.now(),
      payment_status: 'active',
      amount: 0,
      currency: 'USD',
      expires_at: expiryDate.toISOString()
    }, { onConflict: 'payment_id' });

    var rpcResult = await supabase.rpc('set_vip_status', {
      user_uuid: userId,
      vip_expires: expiryDate.toISOString()
    });
    if (rpcResult.error) return res.status(500).json({ error: 'VIP grant failed: ' + rpcResult.error.message });

    var upd = await supabase.from('pending_registrations')
      .update({ status: 'completed', completed_at: new Date().toISOString() })
      .eq('reg_token', regToken);
    if (upd.error) console.warn('[admin/complete-registration] Failed to mark completed:', upd.error.message);

    // Email the buyer their credentials + a set-your-own-password link
    // (magic-link-only when attaching to an existing account).
    var welcome = await welcomeEmail.sendWelcomeEmail(supabase, {
      email: reg.email,
      password: created ? accountPassword : null,
      logPrefix: '[admin/complete-registration]'
    });

    logAdminAction(req.user, 'complete_registration', userId, reg.email, {
      planType: planType,
      regToken: regToken,
      accountCreated: created,
      passwordSet: !!password,
      welcomeEmailSent: welcome.sent,
      welcomeRetryScheduled: !!welcome.retryScheduled
    });

    res.json({
      success: true,
      userId: userId,
      email: reg.email,
      planType: planType,
      expiresAt: expiryDate.toISOString(),
      accountCreated: created,
      loginEmailSent: welcome.sent,
      message: created ? 'Account created, Pro activated, and welcome email sent' : (welcome.sent ? 'Pro activated on existing account; sign-in email sent' : 'Pro activated on existing account')
    });
  } catch (e) {
    console.error('[admin/complete-registration] Error:', e.message);
    res.status(500).json({ error: 'Failed to complete registration' });
  }
});

// GET /api/admin/stats — system stats
router.get('/admin/stats', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var totalProfiles = await supabase.from('profiles').select('*', { count: 'exact', head: true });
    var proUsers = await supabase.from('profiles').select('*', { count: 'exact', head: true }).eq('vip_status', 'vip');
    var adminUsers = await supabase.from('profiles').select('*', { count: 'exact', head: true }).eq('vip_status', 'admin');
    var freeUsers = await supabase.from('profiles').select('*', { count: 'exact', head: true }).eq('vip_status', 'free');
    var lifetimeSubs = await supabase.from('subscriptions').select('*', { count: 'exact', head: true }).eq('plan_type', 'lifetime').eq('payment_status', 'active');

    res.json({
      totalUsers: totalProfiles.count || 0,
      proUsers: proUsers.count || 0,
      adminUsers: adminUsers.count || 0,
      freeUsers: freeUsers.count || 0,
      activeLifetimeSubs: lifetimeSubs.count || 0
    });
  } catch (e) {
    console.error('[admin/stats] Error:', e.message);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// GET /api/admin/ad-positions — position catalogue with ad counts
router.get('/admin/ad-positions', requireAdmin, async function (req, res) {
  try {
    var counts = {};
    if (supabase) {
      var result = await supabase.from('ad_creatives').select('position_key, status');
      if (!result.error) {
        (result.data || []).forEach(function (row) {
          if (!counts[row.position_key]) counts[row.position_key] = { total: 0, active: 0 };
          counts[row.position_key].total++;
          if (row.status === 'active') counts[row.position_key].active++;
        });
      }
    }
    var positions = AD_POSITIONS.map(function (p) {
      var c = counts[p.key] || { total: 0, active: 0 };
      return Object.assign({}, p, { total: c.total, active: c.active });
    });
    res.json({ positions: positions });
  } catch (e) {
    console.error('[admin/ad-positions] Error:', e.message);
    res.status(500).json({ error: 'Failed to fetch ad positions' });
  }
});

// GET /api/admin/ads — list creatives with filters + pagination
router.get('/admin/ads', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var page = Math.max(1, parseInt(req.query.page, 10) || 1);
    var perPage = Math.min(100, Math.max(1, parseInt(req.query.perPage, 10) || 20));
    var position = String(req.query.position || '').trim();
    var status = String(req.query.status || '').trim();

    var fromRow = (page - 1) * perPage;
    var toRow = fromRow + perPage - 1;

    var query = supabase.from('ad_creatives')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false });

    if (position && AD_POSITION_KEYS.indexOf(position) !== -1) query = query.eq('position_key', position);
    if (status && AD_STATUSES.indexOf(status) !== -1) query = query.eq('status', status);

    var result = await query.range(fromRow, toRow);
    if (result.error) return res.status(500).json({ error: result.error.message });

    res.json({
      ads: (result.data || []).map(mapAdCreative),
      total: result.count || 0,
      page: page,
      perPage: perPage
    });
  } catch (e) {
    console.error('[admin/ads] Error:', e.message);
    res.status(500).json({ error: 'Failed to fetch ads' });
  }
});

// POST /api/admin/ads/upload — upload a creative image to storage, returns URL
router.post('/admin/ads/upload', requireAdmin, function (req, res) {
  adUpload.single('file')(req, res, async function (err) {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'Image must be 5 MB or smaller' });
      }
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    try {
      if (!supabase || !supabase.storage) return res.status(503).json({ error: 'Service unavailable' });
      if (!req.file || !req.file.buffer || !req.file.buffer.length) {
        return res.status(400).json({ error: 'No image file provided' });
      }

      var sharp = require('sharp');
      var processed = await sharp(req.file.buffer, { failOn: 'none' })
        .rotate()
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 86 })
        .toBuffer();

      await ensureAdBucket();

      var name = 'ads/' + Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex') + '.webp';
      var up = await supabase.storage.from(AD_BUCKET).upload(name, processed, {
        contentType: 'image/webp',
        cacheControl: '31536000',
        upsert: false
      });
      if (up.error) return res.status(500).json({ error: up.error.message });

      var pub = supabase.storage.from(AD_BUCKET).getPublicUrl(name);
      var url = pub && pub.data ? pub.data.publicUrl : null;
      if (!url) return res.status(500).json({ error: 'Failed to resolve public URL' });

      logAdminAction(req.user, 'upload_ad_creative', null, null, { path: name, bytes: processed.length });
      res.json({ success: true, url: url, path: name });
    } catch (e) {
      console.error('[admin/ads/upload] Error:', e.message);
      res.status(500).json({ error: 'Upload failed' });
    }
  });
});

// POST /api/admin/ads — create an advertisement for a position
router.post('/admin/ads', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var positionKey = String(req.body.position || '').trim();
    if (AD_POSITION_KEYS.indexOf(positionKey) === -1) {
      return res.status(400).json({ error: 'Unknown ad position' });
    }

    var status = String(req.body.status || 'active');
    if (AD_STATUSES.indexOf(status) === -1) return res.status(400).json({ error: 'Invalid status' });

    var imageUrl = req.body.imageUrl ? String(req.body.imageUrl).trim() : null;
    var linkUrl = req.body.linkUrl ? String(req.body.linkUrl).trim() : null;
    if (!isSafeAdUrl(imageUrl)) return res.status(400).json({ error: 'Image URL must be http(s) or a site-relative path' });
    if (!isSafeAdUrl(linkUrl)) return res.status(400).json({ error: 'Link URL must be http(s) or a site-relative path' });

    var headline = req.body.headline ? String(req.body.headline).trim() : null;
    if (!imageUrl && !headline && !req.body.body) {
      return res.status(400).json({ error: 'Provide an image URL or headline text for the creative' });
    }

    var payload = {
      position_key: positionKey,
      advertiser: req.body.advertiser ? String(req.body.advertiser).trim() : null,
      headline: headline,
      body: req.body.body ? String(req.body.body).trim() : null,
      image_url: imageUrl,
      link_url: linkUrl,
      cta_text: req.body.ctaText ? String(req.body.ctaText).trim() : null,
      weight: Math.max(1, Math.min(100, parseInt(req.body.weight, 10) || 1)),
      status: status,
      starts_at: req.body.startsAt ? new Date(req.body.startsAt).toISOString() : null,
      ends_at: req.body.endsAt ? new Date(req.body.endsAt).toISOString() : null
    };

    var insert = await supabase.from('ad_creatives').insert(payload).select('*').single();
    if (insert.error) return res.status(500).json({ error: insert.error.message });

    logAdminAction(req.user, 'create_ad', null, null, { position: positionKey, advertiser: payload.advertiser });

    res.json({ success: true, ad: mapAdCreative(insert.data) });
  } catch (e) {
    console.error('[admin/ads/create] Error:', e.message);
    res.status(500).json({ error: 'Failed to create ad' });
  }
});

// PATCH /api/admin/ads/:id — update an advertisement
router.patch('/admin/ads/:id', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var id = req.params.id;
    if (!UUID_RE.test(String(id))) return res.status(400).json({ error: 'Invalid ad id' });

    var patch = {};
    if (req.body.position !== undefined) {
      var pk = String(req.body.position).trim();
      if (AD_POSITION_KEYS.indexOf(pk) === -1) return res.status(400).json({ error: 'Unknown ad position' });
      patch.position_key = pk;
    }
    if (req.body.status !== undefined) {
      if (AD_STATUSES.indexOf(String(req.body.status)) === -1) return res.status(400).json({ error: 'Invalid status' });
      patch.status = String(req.body.status);
    }
    if (req.body.advertiser !== undefined) patch.advertiser = req.body.advertiser ? String(req.body.advertiser).trim() : null;
    if (req.body.headline !== undefined) patch.headline = req.body.headline ? String(req.body.headline).trim() : null;
    if (req.body.body !== undefined) patch.body = req.body.body ? String(req.body.body).trim() : null;
    if (req.body.ctaText !== undefined) patch.cta_text = req.body.ctaText ? String(req.body.ctaText).trim() : null;
    if (req.body.imageUrl !== undefined) {
      var img = req.body.imageUrl ? String(req.body.imageUrl).trim() : null;
      if (!isSafeAdUrl(img)) return res.status(400).json({ error: 'Image URL must be http(s) or a site-relative path' });
      patch.image_url = img;
    }
    if (req.body.linkUrl !== undefined) {
      var link = req.body.linkUrl ? String(req.body.linkUrl).trim() : null;
      if (!isSafeAdUrl(link)) return res.status(400).json({ error: 'Link URL must be http(s) or a site-relative path' });
      patch.link_url = link;
    }
    if (req.body.weight !== undefined) patch.weight = Math.max(1, Math.min(100, parseInt(req.body.weight, 10) || 1));
    if (req.body.startsAt !== undefined) patch.starts_at = req.body.startsAt ? new Date(req.body.startsAt).toISOString() : null;
    if (req.body.endsAt !== undefined) patch.ends_at = req.body.endsAt ? new Date(req.body.endsAt).toISOString() : null;

    if (!Object.keys(patch).length) return res.status(400).json({ error: 'No changes supplied' });
    patch.updated_at = new Date().toISOString();

    var update = await supabase.from('ad_creatives').update(patch).eq('id', id).select('*').maybeSingle();
    if (update.error) return res.status(500).json({ error: update.error.message });
    if (!update.data) return res.status(404).json({ error: 'Ad not found' });

    logAdminAction(req.user, 'update_ad', null, null, { adId: id, changes: Object.keys(patch) });

    res.json({ success: true, ad: mapAdCreative(update.data) });
  } catch (e) {
    console.error('[admin/ads/update] Error:', e.message);
    res.status(500).json({ error: 'Failed to update ad' });
  }
});

// DELETE /api/admin/ads/:id — remove an advertisement
router.delete('/admin/ads/:id', requireAdmin, async function (req, res) {
  try {
    if (!supabase) return res.status(503).json({ error: 'Service unavailable' });

    var id = req.params.id;
    if (!UUID_RE.test(String(id))) return res.status(400).json({ error: 'Invalid ad id' });

    var del = await supabase.from('ad_creatives').delete().eq('id', id);
    if (del.error) return res.status(500).json({ error: del.error.message });

    logAdminAction(req.user, 'delete_ad', null, null, { adId: id });

    res.json({ success: true });
  } catch (e) {
    console.error('[admin/ads/delete] Error:', e.message);
    res.status(500).json({ error: 'Failed to delete ad' });
  }
});

// POST /api/webhook/telegram - Telegram Bot API updates (private support chat)
router.post('/webhook/telegram', function (req, res) {
  var secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (secret) {
    var header = req.headers['x-telegram-bot-api-secret-token'];
    if (String(header || '') !== String(secret)) {
      return res.status(401).json({ error: 'Invalid webhook secret' });
    }
  }

  var update = req.body && typeof req.body === 'object' ? req.body : {};
  res.status(200).json({ ok: true });

  setImmediate(function () {
    try {
      var telegramSupport = require('../services/telegramSupport');
      Promise.resolve(telegramSupport.handleTelegramUpdate(update)).catch(function (e) {
        console.error('[telegram-webhook] handler error:', e && e.message);
      });
    } catch (e) {
      console.error('[telegram-webhook] handler load error:', e && e.message);
    }
  });
});

// POST /api/admin/telegram/webhook - set Telegram webhook to this deployment (admin only)
router.post('/admin/telegram/webhook', requireAdmin, async function (req, res) {
  try {
    var token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return res.status(400).json({ error: 'TELEGRAM_BOT_TOKEN not configured' });
    var base = String((req.body && req.body.baseUrl) || process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'https://winfulltime-api.onrender.com').replace(/\/+$/, '');
    var webhookUrl = base + '/api/webhook/telegram';
    var payload = {
      url: webhookUrl,
      allowed_updates: ['message', 'edited_message'],
      drop_pending_updates: !!(req.body && req.body.dropPendingUpdates)
    };
    if (process.env.TELEGRAM_WEBHOOK_SECRET) payload.secret_token = process.env.TELEGRAM_WEBHOOK_SECRET;

    var tg = require('../services/telegramBot');
    var result = await tg.callTelegramApi(token, 'setWebhook', payload);
    if (!result || !result.ok) {
      return res.status(502).json({ error: 'Telegram setWebhook failed', details: result });
    }
    res.json({ success: true, webhookUrl: webhookUrl, result: result });
  } catch (e) {
    console.error('[admin/telegram/webhook] Error:', e.message);
    res.status(500).json({ error: 'Failed to set Telegram webhook' });
  }
});

router.get('/admin/telegram/webhook', requireAdmin, async function (req, res) {
  try {
    var token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return res.status(400).json({ error: 'TELEGRAM_BOT_TOKEN not configured' });
    var tg = require('../services/telegramBot');
    var result = await tg.callTelegramApi(token, 'getWebhookInfo', {});
    res.json({ success: !!(result && result.ok), result: result });
  } catch (e) {
    res.status(500).json({ error: 'Failed to get Telegram webhook info' });
  }
});

module.exports = router;
