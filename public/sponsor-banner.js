// Shared in-feed ad slots for WinFulltime prediction grids.
// Loaded by the JS-rendered pages (index.html, author-picks.html,
// predictions/<slug>.html). Mirrors scripts/lib/sponsor-banner.js used by the
// server-rendered matrix and league pages.
//
// Placement:
//   1. A site ad slot after the 3rd card on phones and after the 5th card on
//      wider screens. Bitmedia is no longer used.
(function () {
  var MARKER = '<div class="match-card fade-in"';
  var SPORTY_BANNER_PAGES = /^(?:\/(?:index\.html)?|\/predictions\/(?:1x2|over-1-5|over-2-5|under-2-5|btts)(?:\.html)?\/?)$/;
  var SPORTY_BANNER_STYLE_ID = 'wft-sporty-banner-style';
  var SPORTY_BANNER_HTML = '<a class="wft-sporty-banner" href="/ticket-builder.html" aria-label="Open Sporty Code Generator">' +
    '<picture>' +
      '<source type="image/webp" srcset="/images/sporty-code-generator-banner-600.webp 600w, /images/sporty-code-generator-banner.webp 900w" sizes="(max-width: 639px) calc(100vw - 32px), 420px">' +
      '<img src="/images/sporty-code-generator-banner.webp" width="900" height="900" loading="lazy" decoding="async" alt="Sporty Code Generator banner - build free SportyBet booking codes from today’s predictions">' +
    '</picture>' +
  '</a>';

  function renderLegacySlot() {
    return '<div class="wft-ad-slot wft-sponsor" data-ad-position="sponsored_match_card" aria-label="Advertisement"></div>' +
      '<div class="wft-ad-slot" data-ad-position="in_content" aria-label="Advertisement"></div>';
  }

  function insertAt(html, index, markup) {
    var at = index;
    while (at > 0 && (html.charAt(at - 1) === '\n' || html.charAt(at - 1) === ' ')) at--;
    return html.slice(0, at) + '\n\n' + markup + '\n\n  ' + html.slice(index);
  }

  function cardPositions(gridHtml) {
    var positions = [];
    var at = gridHtml.indexOf(MARKER);
    while (at >= 0) {
      positions.push(at);
      at = gridHtml.indexOf(MARKER, at + MARKER.length);
    }
    return positions;
  }

  function isPhone() {
    return typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 639px)').matches
      : window.innerWidth <= 639;
  }

  function ensureSportyBannerStyle() {
    if (document.getElementById(SPORTY_BANNER_STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = SPORTY_BANNER_STYLE_ID;
    style.textContent = '.wft-sporty-banner{display:none}@media(max-width:639px){.wft-sporty-banner{display:block;margin:16px 0;text-decoration:none}.wft-sporty-banner img{display:block;width:100%;max-width:420px;height:auto;margin:0 auto;border-radius:16px;box-shadow:0 6px 24px rgba(0,0,0,.18)}}';
    document.head.appendChild(style);
  }

  function insertSportyBanner(gridHtml) {
    if (!SPORTY_BANNER_PAGES.test(location.pathname)) return gridHtml;
    ensureSportyBannerStyle();
    var positions = cardPositions(gridHtml);
    var bannerAt = positions.length > 3 ? positions[3] : gridHtml.length;
    return insertAt(gridHtml, bannerAt, SPORTY_BANNER_HTML);
  }

  function insertSponsor(gridHtml) {
    gridHtml = insertSportyBanner(gridHtml);
    var positions = cardPositions(gridHtml);
    if (positions.length < 2) return gridHtml;

    // Phones see one card per row, so the second ad moves to card 3. On wider
    // screens it follows card 5.
    var afterCard = isPhone() ? 3 : (positions.length >= 5 ? 5 : 3);
    var sponsorAt = positions.length > afterCard ? positions[afterCard] : gridHtml.length;
    gridHtml = insertAt(gridHtml, sponsorAt, renderLegacySlot());
    return gridHtml;
  }

  window.wftSponsor = { insertSponsor: insertSponsor, insertSportyBanner: insertSportyBanner };
})();
