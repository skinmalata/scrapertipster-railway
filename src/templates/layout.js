'use strict';

// Shared site layout: one canonical nav + footer injected into every HTML
// response, so future menu/footer changes are global instead of per-page.

const fs = require('fs');
const path = require('path');

// Shared "More football tools" strip button. Pages bake their own copy of the
// strip, so the layout pass adds this link when it is missing.
const BETPAWA_TOOL_BUTTON = '';
const ONEXBET_TOOL_BUTTON = '';

const NAV_LINKS = [
  { href: '/', label: 'Home', match: (p) => p === '/' || p === '/index.html' },
  {
    label: 'Betting Tools',
    children: [
      { href: '/converter.html', label: 'AI Code Converter', match: (p) => p.startsWith('/converter') },
      { href: '/code-merger.html', label: 'AI Code Merger', match: (p) => p.startsWith('/code-merger') },
      { href: '/code-splitter.html', label: 'AI Code Splitter', match: (p) => p.startsWith('/code-splitter') },
      { href: '/predictions/in-play', label: 'In-Play', match: (p) => p.startsWith('/predictions/in-play') },
      { href: '/ticket-builder.html', label: 'Auto SportyBet Code Builder', match: (p) => p.startsWith('/ticket-builder') },
      { href: '/code-analyzer.html', label: 'AI Code Analyzer', match: (p) => p.startsWith('/code-analyzer') }
    ]
  },
  { href: '/blog/', label: 'Blog', match: (p) => p.startsWith('/blog') },
  { href: '/contact.html', label: 'Contact Us', match: (p) => p.startsWith('/contact') },
  { href: '/pricing.html', label: 'Become VIP', match: (p) => p.startsWith('/pricing') }
];

const AUTH_BTN_STYLE = 'background:linear-gradient(135deg,#ff2448,#d41a38);color:#fff;padding:8px 18px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px;white-space:nowrap;';

const TELEGRAM_BTN_STYLE = 'display:inline-flex;align-items:center;background:linear-gradient(135deg,#1e96c8,#1a7da8);color:#fff;padding:8px 16px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px;white-space:nowrap;';

// Floating "message support" button. Points at the public support account (not
// the broadcast channel) so visitors can report issues directly.
const TELEGRAM_SUPPORT_URL = 'https://t.me/officialwinfulltime';

const TELEGRAM_FAB_HTML = `
<!-- wf-telegram-fab -->
<style>
.wft-tg-fab{position:fixed;right:20px;bottom:calc(20px + env(safe-area-inset-bottom,0px));z-index:99998;display:flex;align-items:center;justify-content:center;width:56px;height:56px;border-radius:50%;background:linear-gradient(135deg,#2aabee,#229ed9);color:#fff;box-shadow:0 6px 20px rgba(34,158,217,.45);text-decoration:none;transition:transform .18s ease,box-shadow .18s ease;}
.wft-tg-fab:hover{transform:translateY(-2px) scale(1.05);box-shadow:0 10px 26px rgba(34,158,217,.55);}
.wft-tg-fab:focus-visible{outline:3px solid #7fd0f5;outline-offset:3px;}
.wft-tg-fab svg{width:28px;height:28px;display:block;fill:#fff;}
.wft-tg-fab::after{content:"Chat support on Telegram";position:absolute;right:calc(100% + 12px);top:50%;transform:translateY(-50%) translateX(6px);background:#181e30;color:#e8edf5;font:600 13px/1.2 system-ui,-apple-system,sans-serif;padding:8px 12px;border-radius:8px;white-space:nowrap;opacity:0;pointer-events:none;transition:opacity .18s ease,transform .18s ease;box-shadow:0 6px 18px rgba(0,0,0,.35);}
.wft-tg-fab:hover::after,.wft-tg-fab:focus-visible::after{opacity:1;transform:translateY(-50%) translateX(0);}
@media (max-width:600px){.wft-tg-fab{width:52px;height:52px;right:16px;bottom:calc(16px + env(safe-area-inset-bottom,0px));}.wft-tg-fab::after{display:none;}}
@media (prefers-reduced-motion:reduce){.wft-tg-fab{transition:none;}}
</style>
<a class="wft-tg-fab" href="${TELEGRAM_SUPPORT_URL}" target="_blank" rel="noopener noreferrer" aria-label="Chat with WinFulltime support on Telegram" title="Chat support on Telegram">
<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>
</a>`;

function applyTelegramFab(html) {
  if (/wft-tg-fab/.test(html)) return html;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, TELEGRAM_FAB_HTML + '\n</body>');
  }
  return html;
}

function navLinksHtml(activePath) {
  let html = '';
  for (const link of NAV_LINKS) {
    if (link.children) {
      const anyActive = link.children.some((c) => c.match(activePath));
      let sub = '';
      for (const child of link.children) {
        const cActive = child.match(activePath) ? ' class="active"' : '';
        sub += `\n   <a href="${child.href}"${cActive}>${child.label}</a>`;
      }
      html += `\n <details class="nav-dropdown">\n  <summary${anyActive ? ' class="active"' : ''}>${link.label}<span class="nav-caret" aria-hidden="true"></span></summary>\n  <div class="nav-dropdown-menu">${sub}\n  </div>\n </details>`;
    } else {
      const active = link.match(activePath) ? ' class="active"' : '';
      html += `\n <a href="${link.href}"${active}>${link.label}</a>`;
    }
  }

  html += '\n <span class="nav-auth" style="margin-left:auto;display:flex;align-items:center;gap:10px;">';
  html += `\n  <a href="/login.html" class="wft-auth-login" style="display:inline-block;${AUTH_BTN_STYLE}">Login</a>`;
  html += `\n  <a href="/account.html" class="wft-auth-account" style="display:none;${AUTH_BTN_STYLE}">Account</a>`;
  html += '\n </span>';
  return html;
}

const FOOTER_HTML = `
 <div class="footer-grid">
  <div class="footer-brand">
   <a href="/" class="footer-brand-link">
    <img src="/winfulltimelogo.png" alt="WinFulltime" class="footer-logo" width="34" height="34">
    <span class="footer-brand-name">Win<span>Fulltime</span></span>
   </a>
   <p class="footer-about">Data-driven football predictions, in-play alerts and expert analysis — built for smart bettors who want an edge, every single day.</p>
  </div>

  <div class="footer-col">
   <h5>Predictions</h5>
   <ul>
    <li><a href="/predictions/1x2.html">1X2</a></li>
     <li><a href="/predictions/over-2-5.html">Over 2.5</a></li>
     <li><a href="/predictions/over-1-5.html">Over 1.5</a></li>
     <li><a href="/predictions/highest-scoring-half.html">Highest Scoring Half</a></li>
    <li><a href="/predictions/btts.html">BTTS Yes</a></li>
    <li><a href="/predictions/btts-no.html">BTTS No</a></li>
    <li><a href="/predictions/unbeaten.html">Unbeaten</a></li>
    <li><a href="/predictions/in-play.html">In-Play</a></li>
    <li><a href="/predictions/1x2.html">All Predictions</a></li>
   </ul>
  </div>

  <div class="footer-col">
   <h5>Top Leagues</h5>
   <ul>
    <li><a href="/predictions/league/premier-league/">Premier League</a></li>
    <li><a href="/predictions/league/la-liga/">La Liga</a></li>
    <li><a href="/predictions/league/serie-a/">Serie A</a></li>
    <li><a href="/predictions/league/ligue-1/">Ligue 1</a></li>
    <li><a href="/predictions/league/uefa-champions-league/">Champions League</a></li>
   </ul>
  </div>

  <div class="footer-col">
   <h5>Picks &amp; Tools</h5>
   <ul>
    <li><a href="/best-picks.html">Best Picks</a></li>
    <li><a href="/2-odds-of-the-day.html">2 Odds</a></li>
    <li><a href="/author-picks.html">H2H Picks</a></li>
    <li><a href="/ticket-builder.html">Auto SportyBet Code Builder</a></li>
    <li><a href="/betpawa-builder.html">Auto betPawa Code Builder</a></li>
    <li><a href="/1xbet-builder.html">Auto 1xBet Code Builder</a></li>
    <li><a href="/converter.html">AI Code Converter</a></li>
    <li><a href="/code-splitter.html">AI Code Splitter</a></li>
    <li><a href="/code-merger.html">AI Code Merger</a></li>
    <li><a href="/code-analyzer.html">AI Code Analyzer</a></li>
   </ul>
  </div>

  <div class="footer-col">
   <h5>Company</h5>
   <ul>
    <li><a href="/about.html">About</a></li>
    <li><a href="/pricing.html">Pricing</a></li>
    <li><a href="/login.html">Login</a></li>
    <li><a href="/signup.html">Sign up</a></li>
    <li><a href="/blog/">Blog</a></li>
    <li><a href="/advertise.html">Advertise</a></li>
    <li><a href="/contact.html">Contact</a></li>
   </ul>
  </div>
 </div>

 <div class="footer-bottom">
  <span>&copy; <span class="js-year">2026</span> <a href="/">WinFulltime</a>. All rights reserved.</span>
  <span class="footer-bottom-links">
   <a href="/terms.html">Terms</a>
   <a href="/privacy.html">Privacy</a>
   <a href="/policy.html">Editorial Policy</a>
   <a href="https://t.me/winfulltime" target="_blank" rel="noopener" style="${TELEGRAM_BTN_STYLE}">Telegram Channel</a>
  </span>
  <span class="kofi-footer">
   <script type='text/javascript' src='https://storage.ko-fi.com/cdn/widget/Widget_2.js'></script>
   <script type='text/javascript'>kofiwidget2.init('Support us', '#ff2448', 'winfulltime');kofiwidget2.draw();</script>
  </span>
   <button id="themeToggle" class="theme-toggle" aria-label="Toggle theme" title="Toggle theme">Light</button>
 </div>
 <div style="text-align:center;padding:0 0 8px;"><div google-add-preferred-source-btn data-theme="dark"></div></div>
 </div>`;

function applyFooterToHtml(html) {
  const footerRe = /<footer\b[^>]*>[\s\S]*?<\/footer>/i;
  if (footerRe.test(html)) {
    html = html.replace(footerRe, '<footer>' + FOOTER_HTML + '\n</footer>');
  } else if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, '<footer>' + FOOTER_HTML + '\n</footer>\n</body>');
  }

  if (!/href=["'][^"']*\/footer\.css(?:\?[^"']*)?["']/i.test(html)) {
    html = html.replace(/<\/head>/i, '<link rel="stylesheet" href="/footer.css?v=1">\n</head>');
  }
  return html;
}

function headerHtml(activePath) {
  return `
<header>
 <div class="header-content">
  <div class="logo">
   <a href="/" class="logo"><img src="/winfulltimelogo.png" alt="WinFulltime" class="logo-icon" width="28" height="28">Win<span>Fulltime</span></a>
  </div>
  <button class="hamburger" id="hamburger" aria-label="Menu"><span></span><span></span><span></span></button>
  <nav id="nav">${navLinksHtml(activePath)}
 </nav>
 </div>
</header>`;
}

const HEADER_STYLE_OVERRIDE = `
<!-- wf-layout-styles -->
<style>
body > header, header {
  background: rgba(24,30,48,0.85);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border-bottom: 1px solid var(--border, rgba(255,255,255,0.06));
  padding: 0;
  position: sticky;
  top: 0;
  z-index: 100;
}
body > header .header-content {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px;
  max-width: 960px;
  margin: 0 auto;
}
body > header .logo {
  display: flex;
  align-items: center;
  font-size: 22px;
  font-weight: 800;
  letter-spacing: -0.5px;
  text-align: left;
  margin: 0;
}
body > header .logo a {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: inherit;
  text-decoration: none;
}
body > header .logo-icon {
  height: 28px;
  width: auto;
  flex-shrink: 0;
  margin-right: 8px;
}
body > header .logo span { color: #ff7e7e; }
body > header .hamburger {
  display: none;
  background: none;
  border: none;
  cursor: pointer;
  padding: 8px;
  z-index: 1001;
}
body > header .hamburger span {
  display: block;
  width: 22px;
  height: 2px;
  background: var(--text-primary, #e8edf5);
  margin: 5px 0;
  transition: all 0.3s;
  border-radius: 2px;
}
body > header .hamburger.active span:nth-child(1) { transform: rotate(45deg) translate(5px, 5px); }
body > header .hamburger.active span:nth-child(2) { opacity: 0; }
body > header .hamburger.active span:nth-child(3) { transform: rotate(-45deg) translate(5px, -5px); }
/* Seven links plus the login button need ~680px, and .header-content caps at
   960px, so the inline nav only fits on genuinely wide screens. Collapse to
   the hamburger earlier to keep the header from overflowing on tablets. */
body > header nav { display: flex; gap: 18px; }
body > header nav a {
  color: var(--text-muted, #94a3b8);
  text-decoration: none;
  font-weight: 500;
  font-size: 14px;
  transition: color 0.2s;
  padding: 4px 0;
  position: relative;
}
body > header nav a:hover,
body > header nav a.active { color: var(--text-primary, #e8edf5); }
body > header nav .nav-dropdown { position: relative; }
body > header nav .nav-dropdown > summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-muted, #94a3b8);
  font-weight: 500;
  font-size: 14px;
  padding: 4px 0;
  transition: color 0.2s;
}
body > header nav .nav-dropdown > summary::-webkit-details-marker { display: none; }
body > header nav .nav-dropdown > summary::marker { content: ''; }
body > header nav .nav-dropdown > summary:hover,
body > header nav .nav-dropdown > summary.active,
body > header nav .nav-dropdown[open] > summary { color: var(--text-primary, #e8edf5); }
body > header nav .nav-caret {
  width: 0; height: 0;
  border-left: 4px solid transparent;
  border-right: 4px solid transparent;
  border-top: 5px solid currentColor;
  margin-top: 1px;
  transition: transform 0.2s;
}
body > header nav .nav-dropdown[open] .nav-caret { transform: rotate(180deg); }
body > header nav .nav-dropdown-menu {
  position: absolute;
  top: calc(100% + 12px);
  left: 0;
  min-width: 210px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px;
  background: var(--bg-primary, #181e30);
  border: 1px solid var(--border, rgba(255,255,255,0.08));
  border-radius: 12px;
  box-shadow: 0 18px 40px rgba(0,0,0,0.45);
  z-index: 1200;
}
body > header nav .nav-dropdown-menu a {
  display: block;
  padding: 9px 12px;
  border-radius: 8px;
  white-space: nowrap;
  font-size: 14px;
}
body > header nav .nav-dropdown-menu a:hover,
body > header nav .nav-dropdown-menu a.active { background: rgba(255,255,255,0.06); color: var(--text-primary, #e8edf5); }
body > header nav .nav-dropdown-menu a.active::after { display: none; }
body > header nav .wft-auth-login,
body > header nav .wft-auth-account { display: inline-block; }
body > header nav .wft-auth-login:hover,
body > header nav .wft-auth-account:hover { color: #fff; opacity: 0.92; }

.theme-toggle {
  background: none;
  border: 1px solid var(--border, rgba(255,255,255,0.06));
  border-radius: 8px;
  padding: 8px 12px;
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
  color: var(--text-muted, #94a3b8);
  transition: all 0.2s;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
}
.theme-toggle:hover { border-color: var(--border-hover, rgba(255,255,255,0.12)); color: var(--text-primary, #e8edf5); }
@media (max-width: 1024px) {
body > header .hamburger { display: block; }
  body > header nav {
    display: none !important;
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    background: var(--bg-primary, #181e30);
    border-bottom: 1px solid var(--border, rgba(255,255,255,0.06));
    flex-direction: column;
    padding: 16px;
    gap: 12px;
    z-index: 1000;
  }
  body > header nav.open { display: flex !important; }
  body > header nav .nav-dropdown { width: 100%; }
  body > header nav .nav-dropdown > summary { font-size: 15px; padding: 12px 0; min-height: 44px; }
  body > header nav .nav-dropdown-menu { position: static; width: 100%; min-width: 0; box-shadow: none; border: 0; padding: 4px 0 4px 12px; margin-top: 4px; background: transparent; }
}
</style>`;

// Pages that keep their own custom shell and must never get the shared layout.
const SKIP_PAGES = new Set(['admin.html', 'app.html', 'offline.html', 'yandex_7d24d4a4103b655d.html']);






function applyLayout(html, req) {
  return applyLayoutToHtml(html, (req && req.path) || '/');
}

// The Featured Bookmakers carousel was retired. Pages already carrying baked
// copies are cleaned on every bake/render so the markup does not linger.
function stripFeaturedBooks(html) {
  return html
    .replace(/[ \t]*<link[^>]*featured-bookmakers-carousel\.css[^>]*>\r?\n?/gi, '')
    .replace(/[ \t]*<script[^>]*featured-bookmakers-carousel\.js[^>]*><\/script>\r?\n?/gi, '')
    .replace(/[ \t]*<section class="featured-books"[\s\S]*?<\/section>\r?\n?/gi, '');
    }

// Every page used to carry its own inline Google Analytics loader, so GA
// fired while the document was still parsing. The loader is now owned by
// /consent.js, which requests it for every visitor regardless of the consent
// decision.
//
// Stripping happens here rather than in each page because this function runs
// over every file in public/ during the CI bake, so the generated pages are
// covered by the same rule as the hand-written ones.
function stripInlineAnalytics(html) {
  html = html.replace(/[ \t]*<!--\s*Google tag \(gtag\.js\)\s*-->\r?\n?/gi, '');
  html = html.replace(/[ \t]*<script[^>]*src=["'][^"']*googletagmanager\.com\/gtag\/js[^"']*["'][^>]*>\s*<\/script>\r?\n?/gi, '');
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, function (block) {
    // Only the block that configures the property is dropped; any other
    // script on the page is left untouched.
    if (/gtag\(\s*['"]config['"]/i.test(block) && /G-HMGZMW9EDP/.test(block)) return '';
    return block;
  });
}

function stripDisabledAds(html) {
  return html
    .replace(/<meta\b[^>]*\bname=["']bitmedia-site-verification["'][^>]*>\s*/gi, '')
    .replace(/<ins\b[^>]*\bclass=["'](?:6ae882436485fffa717939a1|6ae8887bf30577b049694c23|6ae8959ff30577b0496d401f)["'][^>]*>\s*<\/ins>\s*/gi, '')
    .replace(/<script\b[^>]*\bdata-wft-(?:bitmedia-sticky|activated)\b[^>]*>[\s\S]*?<\/script>\s*/gi, '')
    .replace(/<script\b[^>]*\bsrc=["'][^"']*(?:bmcdn6\.com|bitmedia-prebid\.js|prebid-[\d.]+\.js)[^"']*["'][^>]*>\s*<\/script>\s*/gi, '')
    .replace(/<div\b[^>]*\bdata-wft-prebid=["'][^"']*["'][^>]*>\s*<\/div>\s*/gi, '')
    .replace(/<div\b[^>]*\bid=["']classname-container-placement(?:-article)?["'][^>]*>\s*<\/div>\s*/gi, '');
}

function applyLayoutToHtml(html, activePath) {
  html = stripFeaturedBooks(html);
  html = stripInlineAnalytics(html);
  html = stripDisabledAds(html);

  // Bump the gate's cache-busting version on every bake so a changed
  // /consent.js is picked up immediately instead of sitting behind the
  // four-hour edge cache GitHub Pages sets on static assets.
  html = html.replace(/(<script[^>]*src=["'][^"']*\/consent\.js)(?:\?v=\d+)?(["'][^>]*>)/gi, '$1?v=3$2');
  // Refresh the ad runtime cache-buster after removing Bitmedia support.
  html = html.replace(/(<script[^>]*src=["'][^"']*\/ads\.js)(?:\?v=[^"']*)?(["'][^>]*>)/gi, '$1?v=20261122-cwv$2');
  // Make sure static pages pick up changes to the shared login/tier runtime.
  html = html.replace(/(<script[^>]*src=["'][^"']*\/auth\.js)(?:\?v=[^"']*)?(["'][^>]*>)/gi, '$1?v=20261104$2');
  // The in-feed grid helper only needs the DOM, so defer it. Keep the version
  // bump and add defer when the tag lacks it.
  html = html.replace(/(<script\b[^>]*\bsrc=["'][^"']*\/sponsor-banner\.js)(?:\?v=[^"']*)?(["'][^>]*>)/gi, function (m, pre, post) {
    const tag = pre + '?v=7' + post;
    return /\b(?:defer|async)\b/i.test(tag) ? tag : tag.replace(/>$/, ' defer>');
  });
  // Bitmedia and header-bidding artifacts are stripped by stripDisabledAds().
  // Non-critical footer/PWA helpers do not need to block parsing.
  html = html.replace(/(<script\b[^>]*\bsrc=["'][^"']*\/(?:responsible-gambling|pwa)\.js)(\?v=[^"']*)?(["'][^>]*>)/gi, function (m, pre, query, post) {
    const tag = pre + (query || '') + post;
    return /\b(?:defer|async)\b/i.test(tag) ? tag : tag.replace(/>$/, ' defer>');
  });
  // Some pages carry the Preferred Sources loader twice (head + body). Keep the
  // first occurrence so the browser only fetches and executes it once.
  (function () {
    let seen = false;
    html = html.replace(/<script\b[^>]*\bsrc=["'][^"']*news\.google\.com\/swg\/js\/v1\/publisher\.js[^"']*["'][^>]*><\/script>\s*/gi, function (tag) {
      if (seen) return '';
      seen = true;
      return tag;
    });
  })();

  const navRe = /(<nav id="nav">)[\s\S]*?(<\/nav>)/;
  // 1. Nav: replace the inner content of an existing <nav id="nav">, or inject
  //    the full shared header when the page has none.
  if (navRe.test(html)) {
    html = html.replace(navRe, (m, open, close) => open + navLinksHtml(activePath) + close);
  } else if (/<nav class="nav">/.test(html)) {
    html = html.replace(/<nav class="nav">[\s\S]*?<\/nav>/, headerHtml(activePath));
  } else if (!/<header[^>]*>/.test(html)) {
    html = html.replace(/<body([^>]*)>/i, (m, attrs) => `<body${attrs}>` + headerHtml(activePath));
  }

  // 1b. Global leaderboard slot below the header. No Bitmedia unit is injected.
  const leaderboardSlot = '<div class="wft-ad-slot" data-ad-position="global_leaderboard" aria-label="Advertisement"></div>';
  const leaderboardRe = /<div\b(?=[^>]*\bdata-ad-position=["']global_leaderboard["'])[^>]*>[\s\S]*?<\/div>/i;
  if (leaderboardRe.test(html)) {
    html = html.replace(leaderboardRe, leaderboardSlot);
  } else if (/<\/header>/i.test(html)) {
    html = html.replace(/<\/header>/i, '</header>\n' + leaderboardSlot);
  }

  html = html.replace(/<div\b(?=[^>]*\bdata-ad-position=["']end_of_content["'])[^>]*>[\s\S]*?<\/div>/i, '');

  // 1c. Sticky Bitmedia banners are disabled; strip any previously baked slot.
  html = html.replace(/<aside\b(?=[^>]*\bdata-ad-position=["']sticky_banner["'])[^>]*>[\s\S]*?<\/aside>\s*/gi, '');


  // 1d. Keep the shared "More football tools" strip in sync with the main nav.
  //     Strip retired builder buttons from baked copies of the strip.
  html = html.replace(/<nav\b[^>]*\bprediction-tools\b[^>]*>[\s\S]*?<\/nav>/gi, (nav) => {
    let updated = nav;
    updated = updated.replace(/[ \t]*<a\b[^>]*\btool-betpawa\b[^>]*>[\s\S]*?<\/a>\r?\n?/gi, '');
    updated = updated.replace(/[ \t]*<a\b[^>]*\btool-1xbet\b[^>]*>[\s\S]*?<\/a>\r?\n?/gi, '');
    updated = updated.replace(/[ \t]*<a\b[^>]*href=["'][^"']*\/(?:betpawa-builder|1xbet-builder)\.html[^"']*["'][^>]*>[\s\S]*?<\/a>\r?\n?/gi, '');
    return updated;
  });

  // 2. Pages that don't load app.css need the header/theme styles so the
  //    injected header + theme toggle render like the rest of the site.
  if (!/app\.css/.test(html) && !/wf-layout-styles/.test(html)) {
    html = html.replace(/<\/head>/i, HEADER_STYLE_OVERRIDE + '\n</head>');
  }

  // 2b. Inject RSS feed auto-discovery tag into <head>
  if (!/type="application\/rss\+xml"/i.test(html)) {
    html = html.replace(/<\/head>/i, '<link rel="alternate" type="application/rss+xml" title="WinFulltime Football Predictions RSS" href="/feed.xml">\n</head>');
  }

  // 2c. Inject Preferred Sources script into <head>
  if (!/news\.google\.com\/swg\/js\/v1\/publisher\.js/.test(html)) {
    html = html.replace(/<\/head>/i, '<script async src="https://news.google.com/swg/js/v1/publisher.js"></script>\n</head>');
  }

  // 2c-alt. Canonical alternates (query-string variants and extensionless
  // copies) are not distinct pages. Mark them noindex so Search Console stops
  // listing them as "Alternate page with proper canonical tag".
  if (!/data-wft-alt-noindex/.test(html)) {
    html = html.replace(/<\/head>/i, `<script data-wft-alt-noindex>
(function () {
  var p = location.pathname;
  var q = location.search;
  var alt = (q && (/^\\/(?:analysis|converter)\\.html$/.test(p) || p === '/')) ||
    p === '/index.html' || p === '/predictions/in-play.html' ||
    /^\\/(?:ticket-builder|privacy|contact|terms)$/.test(p) ||
    /^\\/blog\\/[^/.]+$/.test(p);
  if (!alt) return;
  var robots = document.querySelector('meta[name="robots"]');
  if (!robots) {
    robots = document.createElement('meta');
    robots.name = 'robots';
    document.head.appendChild(robots);
  }
  robots.setAttribute('content', 'noindex,follow');
  var canonical = document.querySelector('link[rel="canonical"]');
  if (canonical) canonical.remove();
})();
</script>\n</head>`);
  }

  // 2d. The consent banner is styled by its own stylesheet. The generated
  //     pages load the gate but never linked the sheet, so the banner
  //     appeared unstyled there.
  if (!/consent\.css/.test(html)) {
    html = html.replace(/<\/head>/i, '<link rel="stylesheet" href="/consent.css?v=2">\n</head>');
  }

  // 2c. Inject Organization (brand entity) schema unless the page already carries it.
  if (!/"@type": "Organization"/.test(html)) {
    const orgSchema = `<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Organization",
  "name": "WinFulltime",
  "url": "https://winfulltime.com/",
  "logo": { "@type": "ImageObject", "url": "https://winfulltime.com/winfulltimelogo.png" },
  "description": "Data-driven football predictions, in-play alerts and expert analysis.",
  "sameAs": [
    "https://web.facebook.com/profile.php?id=61583581716476",
    "https://www.threads.net/@officialwinfulltime",
    "https://www.youtube.com/@winfulltime"
  ]
}
</script>`;
    html = html.replace(/<\/head>/i, orgSchema + '\n</head>');
  }

  // 3. Footer: replace the existing <footer> or inject one before </body>.
  html = applyFooterToHtml(html);

  // 3b. Floating Telegram support button on every page.
  html = applyTelegramFab(html);

  // 4. Ensure the auth stack + theme/hamburger scripts are present so the
  //    auth-driven nav links and theme toggle work on every page.
  const needsTheme = !/wf-theme/.test(html);
  const needsConfig = !/config\.js/.test(html);
  const needsSupabase = !/supabase-client\.js/.test(html);
  const needsAuth = !/auth\.js/.test(html);
  const needsHamburger = !/getElementById\(['"]hamburger['"]\)/.test(html);
  const needsVipTab = !/vip-tab\.js/.test(html) && /id="categoryLinks"|id="categoryTabs"/.test(html);
  const needsPlayerShotsTab = false;
  const needsBuilderTabs = !/builder-tabs\.js/.test(html) && /id="categoryLinks"|id="categoryTabs"/.test(html);
  const needsAds = !/ads\.js/.test(html);
  // The consent gate is what decides whether Google Analytics may run, so
  // every page needs it. The generated pages used to ship without it.
  const needsConsent = !/consent\.js/.test(html);
  if (needsTheme || needsAuth || needsConfig || needsSupabase || needsHamburger || needsVipTab || needsPlayerShotsTab || needsBuilderTabs || needsAds || needsConsent) {
    let block = '\n';
    if (needsConfig) block += '<script src="/config.js"></script>\n';
    if (needsSupabase) block += '<script src="/supabase-client.js"></script>\n';
    if (needsAuth) block += '<script src="/auth.js?v=20261104"></script>\n';
    if (needsVipTab) block += '<script src="/vip-tab.js?v=20261027" defer></script>\n';

    if (needsBuilderTabs) block += '<script src="/builder-tabs.js?v=20261115b" defer></script>\n';
    if (needsAds) block += '<script src="/ads.js?v=20261122-cwv" defer></script>\n';
    if (needsConsent) block += '<script src="/consent.js?v=3" defer></script>\n';
    if (needsTheme) {
      block += `<script>
(function() {
  const saved = localStorage.getItem("wf-theme");
  const theme = saved || "dark";
  document.documentElement.setAttribute("data-theme", theme === "dark" ? "" : "light");
  const btn = document.getElementById("themeToggle");
  if (btn) btn.textContent = theme === "dark" ? "Light" : "Dark";
})();
document.addEventListener("DOMContentLoaded", function() {
  const btn = document.getElementById("themeToggle");
  if (!btn) return;
  btn.addEventListener("click", function() {
    const html = document.documentElement;
    const isLight = html.getAttribute("data-theme") === "light";
    if (isLight) {
      html.removeAttribute("data-theme");
      btn.textContent = "Light";
      localStorage.setItem("wf-theme", "dark");
    } else {
      html.setAttribute("data-theme", "light");
      btn.textContent = "Dark";
      localStorage.setItem("wf-theme", "light");
    }
  });
});
</script>`;
    }
    if (needsHamburger) {
      block += `<script>
document.getElementById('hamburger')?.addEventListener('click', function() {
  this.classList.toggle('active');
  document.getElementById('nav')?.classList.toggle('open');
});
</script>`;
    }
    html = html.replace(/<\/body>/i, block + '</body>');
  }

  return html;
}

function staticWithLayout(req, res, next, publicDir) {
  if (req.method !== 'GET') return next();

  const base = req.path.split('?')[0];
  const bare = base.replace(/^\/+/, '');

  let filePath;
  if (bare === '') {
    filePath = path.join(publicDir, 'index.html');
  } else {
    const firstSegment = bare.split('/')[0];
    if (SKIP_PAGES.has(firstSegment)) return next();

    const publicPath = path.join(publicDir, bare);
    if (base.endsWith('/')) {
      filePath = path.join(publicPath, 'index.html');
    } else if (!path.extname(bare)) {
      filePath = publicPath + '.html';
    } else {
      filePath = publicPath;
    }
  }

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return next();
  if (path.extname(filePath).toLowerCase() !== '.html') return next();

  try {
    const html = fs.readFileSync(filePath, 'utf8');
    // HTML is rebuilt per request, so it must always be revalidated.
    res.setHeader('Cache-Control', 'no-cache');
    return res.type('html').send(applyLayout(html, req));
  } catch (err) {
    return next(err);
  }
}

module.exports = { applyLayout, applyLayoutToHtml, applyFooterToHtml, staticWithLayout, stripInlineAnalytics, SKIP_PAGES, FOOTER_HTML };
