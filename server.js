require('dotenv').config();
const express = require('express');
const compression = require('compression');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const path = require('path');
const { applyLayout, staticWithLayout } = require('./src/templates/layout');
const { forceRestartIfMemoryCritical, startMemoryWatchdog } = require('./src/services/memoryGuard');
const { HEALTH_ONLY_MODE, HEAVY_SCRAPES_ENABLED, BACKGROUND_WORKERS_ENABLED } = require('./src/services/runtimeMode');

// On small Render instances Node's heap limit is auto-tuned close to the
// container ceiling; crossing it aborts the process (SIGABRT → exit 134),
// which Render reports as a server-failure alert. forceRestartIfMemoryCritical()
// logs the reason and exits cleanly (exit 0) before the OOM abort triggers.

// Surface the real crash cause in Render logs (an uncaught exception inside a
// timer previously killed the process with no trace, looking like exit 134).
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException] FATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason && reason.stack ? reason.stack : reason);
});

// Sample heap every 500ms so a fast mid-job memory spike (e.g. the 6h Author
// Picks build or 12h prediction refresh) triggers a clean restart BEFORE V8's
// ceiling aborts the process (exit 134).
startMemoryWatchdog();

const YOUTUBE_CHANNEL_URL = 'https://www.youtube.com/@winfulltime/videos';

let youtubeVideosCache = { videos: [], lastFetched: null };
const YOUTUBE_CACHE_DURATION = 30 * 60 * 1000; // 30 minutes

let scraperService = null;
let predictionsCache = null;
let predictionsCacheLoaded = false;

function getScraperService() {
  if (!scraperService) scraperService = require('./src/services/scraper');
  return scraperService;
}

function getPredictionsCache() {
  if (!predictionsCacheLoaded) {
    predictionsCache = getScraperService().loadCachedPredictions();
    predictionsCacheLoaded = true;
  }
  return predictionsCache;
}

const app = express();
const PORT = process.env.PORT || 3000;
app.set('trust proxy', 1);

let apiRuntime = null;
function getApiRuntime() {
  if (!apiRuntime) {
    apiRuntime = {
      api: require('./src/routes/api'),
      chat: require('./src/routes/chat'),
      bookingCodes: require('./src/routes/bookingCodes'),
      push: require('./src/routes/push')
    };
  }
  return apiRuntime;
}

let pushNotifications = null;
function getPushNotifications() {
  if (!pushNotifications) pushNotifications = require('./src/services/pushNotifications');
  return pushNotifications;
}

// Liveness probe for Render (render.yaml -> healthCheckPath). Registered ahead
// of every other middleware on purpose: it does no disk, network or cache work,
// so the only way it fails to answer is a blocked event loop -- which is exactly
// the state Render has to be able to detect. Without this the platform never
// probes the app at all, so a process that accepts TLS and then hangs stays
// down until someone notices and restarts it by hand.
app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime()),
    heapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
    pid: process.pid
  });
});

// Visitor Analytics (in-memory storage)
const visitorData = {
  visits: [],
  dailyStats: {},
  pageViews: {}
};

setInterval(() => {
  const now = Date.now();
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const cutoffDate = thirtyDaysAgo.toISOString().split('T')[0];
  
  for (const dateKey of Object.keys(visitorData.dailyStats)) {
    if (dateKey < cutoffDate) {
      delete visitorData.dailyStats[dateKey];
    }
  }

  if (visitorData.visits.length > 5000) {
    visitorData.visits = visitorData.visits.slice(-3000);
  }

  const memMB = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  console.log('[memory] Heap:', memMB + 'MB | visits:', visitorData.visits.length, '| dailyStats:', Object.keys(visitorData.dailyStats).length);
  logTrafficSummary();
}, 10 * 60 * 1000);

// ---------------------------------------------------------------------------
// Traffic telemetry.
//
// Render free instances stay awake only while inbound requests keep arriving,
// so the only way to find what is consuming service hours is to log the
// request rate and the endpoints responsible. This is deliberately aggregated
// on a 10 minute cadence: logging every request costs measurable CPU and would
// distort the very numbers it is trying to capture.
// ---------------------------------------------------------------------------
const trafficStats = {
  windowStartedAt: Date.now(),
  windowRequests: 0,
  byRoute: new Map(),
  byStatusClass: new Map()
};

// Coarse route labels: collapse ids and query noise so a few hot endpoints do
// not fragment into hundreds of keys.
function routeLabel(req) {
  const raw = (req.path || '/').replace(/\/+$/, '') || '/';
  return raw
    .split('/')
    .map(function (segment) {
      if (!segment) return '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(segment)) return ':date';
      if (/^\d+$/.test(segment)) return ':id';
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return ':uuid';
      return segment;
    })
    .join('/') || '/';
}

// Counts requests and their status classes. Must call next(): this is
// app.use()d ahead of every route, and an Express middleware that never calls
// next() leaves the request parked forever. Shipping this without a next() (in
// d1607485, 2026-09-28) hung every request that was not the /api/health probe
// registered above it -- the socket accepted TLS and then never answered, which
// reads exactly like a wedged process.
function trackTraffic(req, res, next) {
  trafficStats.windowRequests += 1;
  const route = routeLabel(req);
  trafficStats.byRoute.set(route, (trafficStats.byRoute.get(route) || 0) + 1);
  // Record the status on finish so failed upstream calls are visible too.
  res.on('finish', function () {
    const bucket = res.statusCode >= 500 ? '5xx' : res.statusCode >= 400 ? '4xx' : '2xx-3xx';
    trafficStats.byStatusClass.set(bucket, (trafficStats.byStatusClass.get(bucket) || 0) + 1);
  });
  next();
}

function logTrafficSummary() {
  const now = Date.now();
  const elapsedMin = Math.max(1, Math.round((now - trafficStats.windowStartedAt) / 60000));
  const top = Array.from(trafficStats.byRoute.entries())
    .sort(function (a, b) { return b[1] - a[1]; })
    .slice(0, 8)
    .map(function (entry) { return entry[0] + '=' + entry[1]; })
    .join(' ');
  const statuses = Array.from(trafficStats.byStatusClass.entries())
    .map(function (entry) { return entry[0] + '=' + entry[1]; })
    .join(' ') || 'none';

  console.log('[traffic] ' + trafficStats.windowRequests + ' req in ' + elapsedMin + 'min (' +
    (trafficStats.windowRequests / elapsedMin).toFixed(1) + '/min) | up=' +
    Math.round(process.uptime() / 60) + 'min | status ' + statuses + ' | top: ' + (top || 'none'));

  trafficStats.windowStartedAt = now;
  trafficStats.windowRequests = 0;
  trafficStats.byRoute = new Map();
  trafficStats.byStatusClass = new Map();
}

function trackVisit(req, res, next) {
  const today = new Date().toISOString().split('T')[0];
  const page = req.path || '/';
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const referer = req.get('referer') || 'direct';
  const userAgent = req.get('user-agent') || 'unknown';
  
  // Track unique daily visitors
  const dateKey = today;
  if (!visitorData.dailyStats[dateKey]) {
    visitorData.dailyStats[dateKey] = {
      visitors: new Set(),
      pageViews: 0,
      pages: {}
    };
  }
  
  visitorData.dailyStats[dateKey].visitors.add(ip);
  visitorData.dailyStats[dateKey].pageViews++;
  
  if (!visitorData.dailyStats[dateKey].pages[page]) {
    visitorData.dailyStats[dateKey].pages[page] = 0;
  }
  visitorData.dailyStats[dateKey].pages[page]++;
  
  // Track all visits for detailed analysis (last 1000)
  visitorData.visits.push({
    ip,
    page,
    referer,
    userAgent,
    timestamp: new Date().toISOString()
  });
  
  // Keep only last 3000 visits
  if (visitorData.visits.length > 3000) {
    visitorData.visits = visitorData.visits.slice(-3000);
  }
  
  next();
}

// Make visitorData available to routes
app.set('visitorData', visitorData);

// Rate Limiter
const ipRateLimit = new Map();
const RATE_LIMIT = 100;
const TIME_WINDOW = 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [ip, data] of ipRateLimit.entries()) {
    if (now > data.resetTime) {
      ipRateLimit.delete(ip);
    }
  }
}, 60 * 1000);

function rateLimiter(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress;
  const now = Date.now();
  
  if (!ipRateLimit.has(ip)) {
    ipRateLimit.set(ip, { count: 1, resetTime: now + TIME_WINDOW });
    return next();
  }
  
  const data = ipRateLimit.get(ip);
  
  if (now > data.resetTime) {
    ipRateLimit.set(ip, { count: 1, resetTime: now + TIME_WINDOW });
    return next();
  }
  
  if (data.count >= RATE_LIMIT) {
    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  }
  
  data.count++;
  next();
}

// Redirect www to non-www
app.use((req, res, next) => {
  const host = req.headers.host;
  if (host && host.startsWith('www.')) {
    return res.redirect(301, 'https://winfulltime.com' + req.originalUrl);
  }
  next();
});

app.use(cors({
  origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : ['https://winfulltime.com', 'https://www.winfulltime.com']
}));
// Placed before the rate limiters so throttled and rejected requests are still
// counted: those inbound hits are exactly what keeps a Render free instance
// awake, so they must appear in the traffic summary.
app.use(trackTraffic);
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' 'unsafe-eval' https: data:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https: data: https://www.googletagmanager.com https://www.google-analytics.com https://unpkg.com https://app.lemonsqueezy.com https://js.whop.com; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: https: https://i.ytimg.com https://yt3.ggpht.com; connect-src 'self' https: http://localhost http://127.0.0.1 ws://localhost ws://127.0.0.1 https://www.google-analytics.com https://www.googletagmanager.com https://xogkqpjtxfemcxzsuwke.supabase.co https://api.lemonsqueezy.com https://api.whop.com https://js.whop.com; frame-src https://www.youtube.com https://youtube.com https://app.lemonsqueezy.com https://www.highrevenueformat.com https://ss.mrmnd.com https://*.mrmnd.com;");
  next();
});
// Compress text responses (HTML, JSON, CSS, JS). Images and other already
// compressed types are skipped by the middleware itself.
app.use(compression({ threshold: 1024 }));
// The rate limiter runs before any body is read so a flood of requests is
// rejected without the server first buffering their payloads.
app.use(rateLimiter);
// Webhook payloads are a single payment object, so they are small. The reader
// used to buffer the whole body with no ceiling, which let one oversized POST
// pin the instance's memory; anything past the cap is rejected with 413.
const MAX_WEBHOOK_BYTES = 256 * 1024;
app.use(function (req, res, next) {
  if (req.path === '/api/webhook/payment' || req.path === '/api/webhook/whop' || req.path === '/api/webhook/paypal' || req.path === '/api/webhook/nowpayments' || req.path === '/api/webhook/telegram') {
    var declared = Number(req.headers['content-length']);
    if (isFinite(declared) && declared > MAX_WEBHOOK_BYTES) {
      return res.status(413).json({ error: 'Payload too large' });
    }
    req._body = true;
    var chunks = [];
    var size = 0;
    var rejected = false;
    req.on('data', function (chunk) {
      if (rejected) return;
      size += chunk.length;
      if (size > MAX_WEBHOOK_BYTES) {
        rejected = true;
        chunks = null;
        req.pause();
        res.setHeader('Connection', 'close');
        res.status(413).json({ error: 'Payload too large' });
        // Close the socket once the response is out so the rest of the body
        // is never transferred.
        res.on('finish', function () { req.destroy(); });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      if (rejected) return;
      req.rawBody = Buffer.concat(chunks).toString('utf8');
      try { req.body = JSON.parse(req.rawBody); } catch (e) { req.body = {}; }
      next();
    });
  } else {
    next();
  }
});
app.use(express.json({ limit: '10kb' }));
app.use(trackVisit);

// Stricter rate limits for API endpoints
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' }
});
app.use('/api/golden-tips', apiLimiter);
app.use('/api/live-tips', apiLimiter);
app.use('/api/odds/comparison', apiLimiter);

// Booking code converter calls live bookmaker APIs per request, so it gets a
// tighter limit than the internal endpoints to avoid the site being throttled
// by SportyBet/MSport/Bet9ja on behalf of its visitors.
const converterLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please slow down.' }
});
app.use('/api/converter', converterLimiter);



// Redirect old ?category= query params to clean URLs
const CATEGORY_REDIRECTS = {
  'unbeaten': 'unbeaten',
  'over15': 'over-1-5',
  'over25': 'over-2-5',
  'bttsno': 'btts-no',
  '1x2': '1x2',
  'btts': 'btts',
  'cards': 'cards'
};

app.get('/', (req, res, next) => {
  if (req.query.category) {
    const newSlug = CATEGORY_REDIRECTS[req.query.category];
    if (newSlug) {
      return res.redirect(301, '/predictions/' + newSlug);
    }
  }
  next();
});

// Consolidate the retired in-play betting article with the current guide.
app.get('/blog/in-play-betting-strategy.html', (req, res) => {
  res.redirect(301, '/blog/inplay-betting-strategies.html');
});

// Retired builder URLs no longer point to an active code builder.
app.get('/betway-builder.html', (req, res) => {
  res.redirect(301, '/');
});

// Static files with no cache
function serveBlogPost(req, res, next) {
  const slug = req.params.slug;
  if (!slug || slug === 'index' || slug === 'blog-template') return next();

  const filePath = path.join(__dirname, 'public', 'blog', `${slug}.html`);
  if (!fs.existsSync(filePath)) return next();

  try {
    const html = fs.readFileSync(filePath, 'utf8');
    const enhancedHtml = html.includes('/article-tools-cta.js')
      ? html
      : html.replace(/<\/body>/i, '<script src="/article-tools-cta.js" defer></script></body>');
    return res.set('Cache-Control', 'no-cache').type('html').send(applyLayout(enhancedHtml, req));
  } catch (error) {
    return next(error);
  }
}

// Serve article pages through one reusable conversion panel, including direct .html URLs.
app.get('/blog/:slug.html', serveBlogPost);

// Canonical blog URLs are /blog/<slug>.html (matches the canonical tags in the
// HTML, the sitemap and every internal link). The extensionless form is served
// with 200 by the static fallback below, which makes Google crawl two URLs per
// post and drop the extensionless one as an "alternate page with proper
// canonical". 301 it to the .html form so all signals consolidate on one URL.
app.get('/blog/:slug', (req, res, next) => {
  const slug = req.params.slug;
  if (!slug || slug === 'index' || slug === 'blog-template' || slug.endsWith('.html')) return next();
  const filePath = path.join(__dirname, 'public', 'blog', slug + '.html');
  if (!fs.existsSync(filePath)) return next();
  res.redirect(301, '/blog/' + slug + '.html');
});

// Serve every other HTML page through the shared nav/footer template. Non-HTML
// assets (css/js/images) fall through to express.static below.
app.use((req, res, next) => staticWithLayout(req, res, next, path.join(__dirname, 'public')));

// Static assets keep validators (ETag/Last-Modified) so browsers can
// revalidate with a cheap 304. CSS/JS are unversioned, so they get a short
// freshness window instead of a week; changing them must not leave returning
// visitors on stale code. Images and fonts rarely change and get the longer
// lifetime. HTML is rebuilt per request from the templates, so it always
// revalidates.
const STATIC_ASSET_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
app.use(express.static('public', {
  maxAge: STATIC_ASSET_MAX_AGE,
  etag: true,
  lastModified: true,
  extensions: ['html'],
  setHeaders: function (res, filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.html') {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (ext === '.css' || ext === '.js') {
      res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    }
  }
}));

// API responses are live data and must never be cached.
app.use('/api', function (req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// API Routes (optional local/dev API — production site is GitHub Pages)
app.use('/api', function (req, res, next) {
  if (req.path === '/health') return next();
  try {
    var runtime = getApiRuntime();
    var layers = [runtime.api, runtime.chat, runtime.bookingCodes, runtime.push.router];
    var index = 0;
    function runLayer(err) {
      if (err) return next(err);
      if (index >= layers.length) return next();
      layers[index++](req, res, runLayer);
    }
    runLayer();
  } catch (e) {
    next(e);
  }
});

// RSS Feed
const RSS_FEED_ARTICLES_FILE = path.join(__dirname, 'articles-manifest.json');

app.get('/feed.xml', (req, res) => {
  try {
    const data = fs.readFileSync(RSS_FEED_ARTICLES_FILE, 'utf8');
    const articles = JSON.parse(data);
    const published = articles.filter(a => a.published).sort((a, b) => new Date(b.publishDate) - new Date(a.publishDate));
    const now = new Date().toUTCString();

    let items = '';
    for (const article of published) {
      const pubDate = new Date(article.publishDate).toUTCString();
      const url = `https://winfulltime.com/blog/${article.slug}.html`;
      items += `    <item>
      <title><![CDATA[${article.title}]]></title>
      <link>${url}</link>
      <guid>${url}</guid>
      <pubDate>${pubDate}</pubDate>
      <category>${article.category}</category>
      <description><![CDATA[${article.excerpt}]]></description>
    </item>
`;
    }

    const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>WinFullTime - Football Betting Tips &amp; Predictions</title>
    <link>https://winfulltime.com/</link>
    <description>Daily football betting predictions, analysis, and strategy guides. Get BTTS, Over 2.5, Over 1.5, win streak, and draw streak tips.</description>
    <language>en</language>
    <lastBuildDate>${now}</lastBuildDate>
    <atom:link href="https://winfulltime.com/feed.xml" rel="self" type="application/rss+xml"/>
${items}  </channel>
</rss>`;

    res.set('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(feed);
  } catch (e) {
    console.error('RSS feed error:', e.message);
    res.status(500).send('Failed to generate RSS feed');
  }
});

// Predictions RSS Feed (for Flipboard / content distribution)
app.get('/predictions-feed.xml', (req, res) => {
  try {
    const cache = getPredictionsCache();
    if (!cache || !cache.matches || cache.matches.length === 0) {
      return res.status(503).send('Predictions data not available yet');
    }

    const now = new Date().toUTCString();
    const matches = cache.matches;
    const dates = [...new Set(matches.map(m => m.date))].sort();
    const catTotals = { '1X2': 0, 'Over 2.5': 0, 'Over 1.5': 0, 'BTTS YES': 0, 'BTTS NO': 0 };

    let items = '';
    for (const dateStr of dates) {
      const dayMatches = matches.filter(m => m.date === dateStr);
      const d = new Date(dateStr + 'T12:00:00');
      const pubDate = d.toUTCString();
      const matchCount = dayMatches.length;

      // Reset category counts
      for (const k in catTotals) catTotals[k] = 0;

      let matchRows = '';
      for (const m of dayMatches) {
        const tip = m.tip || '';
        const prob = m.probability || 0;
        const key = tip === '1' || tip === 'X' || tip === '2' ? '1X2' :
                    tip === 'Over 2.5' ? 'Over 2.5' :
                    tip === 'Over 1.5' ? 'Over 1.5' :
                    tip === 'BTTS YES' ? 'BTTS YES' : 'BTTS NO';
        catTotals[key]++;
        matchRows += `${m.match} → ${tip} (${prob}%)\n`;
      }

      const catSummary = Object.entries(catTotals)
        .filter(([,v]) => v > 0)
        .map(([k,v]) => `${v} ${k}`)
        .join(', ');

      items += `    <item>
      <title>Football Predictions for ${d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}</title>
      <link>https://winfulltime.com/</link>
      <guid>https://winfulltime.com/predictions/${dateStr}</guid>
      <pubDate>${pubDate}</pubDate>
      <description><![CDATA[${matchCount} match predictions: ${catSummary}.

${matchRows}]]></description>
    </item>
`;
    }

    const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>WinFulltime Daily Football Predictions</title>
    <link>https://winfulltime.com/</link>
    <description>Daily AI-powered football predictions for 1X2, Over/Under, BTTS, and Team to Score markets. Updated daily.</description>
    <language>en</language>
    <lastBuildDate>${now}</lastBuildDate>
    <atom:link href="https://winfulltime.com/predictions-feed.xml" rel="self" type="application/rss+xml"/>
${items}  </channel>
</rss>`;

    res.set('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(feed);
  } catch (e) {
    console.error('Predictions RSS feed error:', e.message);
    res.status(500).send('Failed to generate predictions RSS feed');
  }
});

// YouTube Videos API - using official YouTube Data API
const YOUTUBE_CHANNEL_ID = 'UCyDIjH4CQiITAGnjZ_ZTTYg'; // @winfulltime channel ID
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;

console.log('YouTube API Key loaded:', YOUTUBE_API_KEY ? 'Yes (' + YOUTUBE_API_KEY.substring(0, 10) + '...)' : 'No');
console.log('YouTube Channel ID:', YOUTUBE_CHANNEL_ID);

app.get('/api/youtube-videos', async (req, res) => {
  const now = Date.now();
  
  if (youtubeVideosCache.videos.length > 0 && 
      youtubeVideosCache.lastFetched && 
      (now - youtubeVideosCache.lastFetched) < YOUTUBE_CACHE_DURATION) {
    return res.json({ success: true, videos: youtubeVideosCache.videos });
  }

  if (!YOUTUBE_API_KEY) {
    console.error('YouTube API key not configured');
    if (youtubeVideosCache.videos.length > 0) {
      return res.json({ success: true, videos: youtubeVideosCache.videos, cached: true });
    }
    return res.status(500).json({ success: false, error: 'YouTube API not configured' });
  }

  try {
    const axios = require('axios');
    const response = await axios.get(`https://www.googleapis.com/youtube/v3/search`, {
      params: {
        key: YOUTUBE_API_KEY,
        channelId: YOUTUBE_CHANNEL_ID,
        part: 'snippet',
        order: 'date',
        maxResults: 4,
        type: 'video'
      },
      timeout: 15000
    });

    const videos = response.data.items.map(item => ({
      id: item.id.videoId,
      title: item.snippet.title,
      thumbnail: item.snippet.thumbnails.medium?.url || item.snippet.thumbnails.default?.url,
      publishDate: item.snippet.publishedAt,
      youtubeUrl: `https://www.youtube.com/watch?v=${item.id.videoId}`
    }));

    youtubeVideosCache = { videos, lastFetched: now };
    res.json({ success: true, videos });
  } catch (error) {
    console.error('Error fetching YouTube videos:', error.message);
    console.error('Error details:', error.response?.data || error.code || 'Unknown error');
    if (youtubeVideosCache.videos.length > 0) {
      return res.json({ success: true, videos: youtubeVideosCache.videos, cached: true });
    }
    res.status(500).json({ success: false, error: 'Failed to fetch videos', details: error.message });
  }
});

// Frontend Routes
// Serve the homepage through the shared layout too, so global injections
// (nav, footer, floating Telegram support button) are present at runtime
// instead of only on the statically baked pages.
app.get('/', (req, res) => {
  const filePath = path.join(__dirname, 'public', 'index.html');
  try {
    const html = fs.readFileSync(filePath, 'utf8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.type('html').send(applyLayout(html, req));
  } catch (err) {
    return res.sendFile(filePath);
  }
});

// Handle blog posts - try both with and without .html extension
app.get('/blog/:slug', (req, res, next) => {
  serveBlogPost(req, res, (error) => {
    if (error) return next(error);
    res.redirect('/blog/');
  });
});

// FotMob live scraping + API-Football stats — replaces Forebet (Cloudflare blocked axios on Render).
let liveScrapeService = null;
function getLiveScrapeService() {
  if (!liveScrapeService) liveScrapeService = require('./src/services/scrapeLive');
  return liveScrapeService;
}
const { buildGoldenTips } = require('./src/services/goldenOpportunities');
const { startTelegramBot } = require('./src/services/telegramBot');
const { startMastodonBot } = require('./src/services/mastodonBot');

// The pre-match scrape (fetchPredictions), the H2H Picks build
// (buildGiantPool) and the FotMob live scrape all buffer large responses in
// the same V8 heap. Running them concurrently at boot repeatedly blew past the
// 384MB heap cap and aborted the process (exit 134 / SIGABRT). Serialize them
// through one promise chain so heavy jobs always run one at a time.
let heavyJobChain = Promise.resolve();
function runHeavyExclusive(job) {
  const run = heavyJobChain.then(job, job);
  heavyJobChain = run.catch(function () {});
  return run;
}

const HEAVY_JOBS_START_DELAY_MS = parseInt(process.env.HEAVY_JOBS_START_DELAY_MS || '60000', 10);
const HEAVY_JOB_STAGGER_MS = parseInt(process.env.HEAVY_JOB_STAGGER_MS || '30000', 10);

function waitForNextHeavyJob() {
  return new Promise(function (resolve) { setTimeout(resolve, HEAVY_JOB_STAGGER_MS); });
}

function heapMB() {
  try {
    return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  } catch (e) {
    return 0;
  }
}

async function refreshPreMatchPredictions() {
  forceRestartIfMemoryCritical();
  if (heapMB() > 350) {
    console.warn('[prematch] Skipping refresh — memory too high (' + heapMB() + 'MB)');
    return;
  }
  try {
    const cached = getScraperService().loadCachedPredictions();
    if (!cached || cached.isStale || !cached.matches || !cached.matches.length) {
      console.log('[prematch] Cache missing or stale, refreshing...');
      await getScraperService().fetchPredictions();
      console.log('[prematch] Predictions refreshed');
    } else {
      console.log('[prematch] Cache OK, matches:', cached.matches.length);
    }
    // Always refresh completed results so the history/yesterday view shows
    // scores even when the prediction cache is still fresh.
    try {
      const collected = await getScraperService().scrapeRecentResults();
      console.log('[prematch] Recent results refreshed (' + Object.keys(collected).length + ' day(s))');
    } catch (re) {
      console.error('[prematch] Results refresh failed:', re.message);
    }
  } catch (e) {
    console.error('[prematch] Refresh failed:', e.message);
  }
}

async function refreshAuthorPicks() {
  forceRestartIfMemoryCritical();
  try {
    console.log('[author-picks] Building H2H Picks pool...');
    const { buildGiantPool } = require('./src/services/authorPicks');
    const result = await buildGiantPool();
    console.log('[author-picks] Ready:', result.analyzedFixtures, 'analyzed of', result.totalFixtures, 'fixtures');
  } catch (e) {
    console.error('[author-picks] Build failed:', e.message);
  }
}

// Corners and Cards are separate scrapes that the pre-match refresh does not
// touch, so their caches went stale for weeks (best-picks then showed old
// matches). Refresh them alongside the main predictions so they always hold
// today's fixtures.
async function refreshCornersAndCards() {
  forceRestartIfMemoryCritical();
  if (heapMB() > 350) {
    console.warn('[markets] Skipping corners/cards refresh — memory too high (' + heapMB() + 'MB)');
    return;
  }
  var today = new Date().toISOString().split('T')[0];

  var corners = getScraperService().loadCornersCache();
  if (!corners || corners.date !== today || !corners.matches || !corners.matches.length) {
    console.log('[markets] Corners cache missing or stale (date: ' + (corners ? corners.date : 'none') + '), refreshing...');
    try {
      await getScraperService().scrapeCorners();
      console.log('[markets] Corners refreshed');
    } catch (e) {
      console.error('[markets] Corners refresh failed:', e.message);
    }
  } else {
    console.log('[markets] Corners cache OK, matches:', corners.matches.length);
  }

  var cards = getScraperService().loadCardsCache();
  if (!cards || cards.date !== today || !cards.matches || !cards.matches.length) {
    console.log('[markets] Cards cache missing or stale (date: ' + (cards ? cards.date : 'none') + '), refreshing...');
    try {
      await getScraperService().scrapeCards();
      console.log('[markets] Cards refreshed');
    } catch (e) {
      console.error('[markets] Cards refresh failed:', e.message);
    }
  } else {
    console.log('[markets] Cards cache OK, matches:', cards.matches.length);
  }
}

function startSportyBuilderSettlement() {
  function settle() {
    try {
      require('./src/services/sportyBuilderHistory').settleHistory()
        .catch(function (e) { console.error('[sporty-learning] Settlement failed:', e.message); });
    } catch (e) {
      console.error('[sporty-learning] Settlement start failed:', e.message);
    }
  }
  const first = setTimeout(settle, 3 * 60 * 1000);
  if (first.unref) first.unref();
  const timer = setInterval(settle, 30 * 60 * 1000);
  if (timer.unref) timer.unref();
}

if (!HEALTH_ONLY_MODE) startSportyBuilderSettlement();

// Boot: build H2H Picks first, then pre-match predictions, then corners/cards,
// then start the live scrape loop — never overlapping, so the combined memory
// of the heavy jobs never sits in the heap at the same time.
//
// Author Picks goes first on purpose. It is the slowest single build (up to 60
// matchDetails fetches plus team-form lookups) and the one visitors notice
// immediately, so it should not be the job that gets starved by an abort in
// front of it. When the process died on the 384MB heap it happened before this
// ran, which left no file on disk and sent every page view into a fresh crawl.
function startBootJobs() {
  if (!HEAVY_SCRAPES_ENABLED) return;

  runHeavyExclusive(refreshAuthorPicks)
    .then(waitForNextHeavyJob)
    .then(function () { return runHeavyExclusive(refreshPreMatchPredictions); })
    .then(waitForNextHeavyJob)
    .then(function () { return runHeavyExclusive(refreshCornersAndCards); })
    .then(waitForNextHeavyJob)
    .then(function () {
      return runHeavyExclusive(async function () {
        const { warmEventIndex } = require('./src/services/bookingCodes/resolver');
        await warmEventIndex().catch(function (e) {
          console.error('[boot] Event index warm failed:', e.message);
        });
        await waitForNextHeavyJob();
        await require('./src/services/bookingCodes/1xbet').getXbetIndex().catch(function (e) {
          console.error('[boot] 1xBet index warm failed:', e.message);
        });
        await waitForNextHeavyJob();
        await require('./src/services/h2hWinningStreaks').fetchTodayStreaks().catch(function (e) {
          console.error('[boot] H2H streak warm failed:', e.message);
        });
      });
    })
    .then(waitForNextHeavyJob)
    .then(function () { getLiveScrapeService().startLiveScrapeLoop(); })
    .catch(function (e) { console.error('[boot] Heavy job chain failed:', e.message); });
}

if (HEALTH_ONLY_MODE) {
  console.log('[boot] HEALTH_ONLY_MODE enabled; heavy jobs, timers, workers and bots are disabled.');
} else if (!HEAVY_SCRAPES_ENABLED) {
  console.log('[boot] Thin web mode enabled; scheduled scrapes and index warming are disabled.');
  setTimeout(function () {
    getLiveScrapeService().startLiveScrapeLoop();
  }, HEAVY_JOBS_START_DELAY_MS);
} else {
  setTimeout(startBootJobs, HEAVY_JOBS_START_DELAY_MS);

  // Refresh pre-match predictions every 12h (serialized against other heavy jobs).
  setInterval(function () {
    runHeavyExclusive(refreshPreMatchPredictions);
  }, 12 * 60 * 60 * 1000);

  // Refresh corners/cards every 6h (serialized against other heavy jobs).
  setInterval(function () {
    runHeavyExclusive(refreshCornersAndCards);
  }, 6 * 60 * 60 * 1000);

  // Refresh H2H Picks every 6h (serialized against other heavy jobs).
  setInterval(function () {
    runHeavyExclusive(refreshAuthorPicks);
  }, 6 * 60 * 60 * 1000);
}

function scheduleSportyBuilderSettlement() {
  const run = async function () {
    try {
      const sporty = require('./src/services/sportyBuilderHistory');
      await sporty.ensurePersistence();
      const result = await sporty.settleHistory();
      if (result && (result.settled || result.checked)) {
        console.log('[sportybuilder] settle:', JSON.stringify(result));
      }
    } catch (e) {
      console.error('[sportybuilder] settle failed:', e.message);
    }
  };
  setTimeout(run, 2 * 60 * 1000);
  setInterval(run, 30 * 60 * 1000);
}

function getLiveTipsFromCache() {
  var liveData = getLiveScrapeService().getCachedLive();
  if (!liveData || !liveData.matches || !liveData.matches.length) return [];
  return buildGoldenTips(liveData);
}

// Daily push notification — 12:00 PM WAT (11:00 UTC)
function scheduleDailyPushNotification() {
  const now = new Date();
  const target = new Date(now);
  target.setUTCHours(11, 0, 0, 0); // 12:00 PM WAT = 11:00 UTC
  if (target <= now) target.setDate(target.getDate() + 1);
  const delay = target.getTime() - now.getTime();
  console.log('[push] Next daily notification in', Math.round(delay / 1000 / 60), 'minutes');
  setTimeout(function runPush() {
    var push = getPushNotifications();
    var subscriptions = getApiRuntime().push.subscriptions;
    push.sendDailyPredictionsNotification(subscriptions)
      .catch(function (e) { console.error('[push] Daily notification failed:', e.message); });
    setInterval(function () {
      push.sendDailyPredictionsNotification(subscriptions)
        .catch(function (e) { console.error('[push] Daily notification failed:', e.message); });
    }, 24 * 60 * 60 * 1000);
  }, delay);
}
if (BACKGROUND_WORKERS_ENABLED) {
  startTelegramBot(
    getLiveTipsFromCache,
    process.env.TELEGRAM_BOT_TOKEN,
    process.env.TELEGRAM_CHAT_ID
  );

  startMastodonBot(
    getLiveTipsFromCache,
    process.env.MASTODON_INSTANCE_URL || 'https://flipboard.social',
    process.env.MASTODON_ACCESS_TOKEN
  );

  scheduleSportyBuilderSettlement();
  scheduleDailyPushNotification();
}

const HOST = process.env.HOST || '0.0.0.0';

const server = app.listen(PORT, HOST, (err) => {
  if (err) {
    console.error('Server failed to start:', err.message);
    process.exit(1);
  }
  console.log(`Server running on port ${PORT}`);
  console.log(`Access at http://${HOST}:${PORT}`);
  if (!HEALTH_ONLY_MODE) {
    const cacheRestoreTimer = setTimeout(function () {
      require('./src/services/bookingCodes/resolver').restoreEventIndexCache()
        .catch(function (e) { console.warn('[boot] SportyBet schedule cache restore failed:', e.message); });
    }, 1500);
    if (cacheRestoreTimer.unref) cacheRestoreTimer.unref();
  }
});

module.exports = app;
