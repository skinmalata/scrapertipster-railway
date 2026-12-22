(function () {
  'use strict';

  var SELECTORS = ['#dayTabs', '#categoryTabs', '#categoryLinks', '.date-tabs'];
  var MOBILE_QUERY = '(max-width: 640px)';
  var mq = window.matchMedia ? window.matchMedia(MOBILE_QUERY) : null;
  var speed = 0.6;
  var active = [];
  var syncing = false;
  var rafStarted = false;

  function findContainers() {
    var found = [];
    SELECTORS.forEach(function (selector) {
      Array.prototype.forEach.call(document.querySelectorAll(selector), function (el) {
        if (found.indexOf(el) === -1) found.push(el);
      });
    });
    return found;
  }

  function syncClones(el) {
    var all = Array.prototype.slice.call(el.children);
    var originals = all.filter(function (node) {
      return !node.hasAttribute('data-marquee-clone');
    });
    all.forEach(function (node) {
      if (node.hasAttribute('data-marquee-clone')) el.removeChild(node);
    });
    el.classList.remove('wft-marquee');
    if (originals.length < 2) return false;
    if (el.scrollWidth <= el.clientWidth + 8) return false;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    originals.forEach(function (node) {
      var clone = node.cloneNode(true);
      clone.removeAttribute('id');
      clone.setAttribute('data-marquee-clone', '1');
      clone.setAttribute('aria-hidden', 'true');
      Array.prototype.forEach.call(clone.querySelectorAll('a, button'), function (child) {
        child.setAttribute('tabindex', '-1');
      });
      el.appendChild(clone);
    });
    el.classList.add('wft-marquee');
    return true;
  }

  function pause(el, ms) {
    var item = active.find(function (entry) { return entry.el === el; });
    if (item) item.pausedUntil = Date.now() + (ms || 4000);
  }

  function attach(el) {
    if (el.getAttribute('data-marquee-bound') === '1') return;
    el.setAttribute('data-marquee-bound', '1');
    el.addEventListener('touchstart', function () { pause(el, 5000); }, { passive: true });
    el.addEventListener('pointerdown', function () { pause(el, 5000); });
    el.addEventListener('mouseenter', function () { pause(el, 5000); });
    el.addEventListener('focusin', function () { pause(el, 8000); });
    if (window.MutationObserver) {
      var observer = new MutationObserver(function (mutations) {
        if (syncing) return;
        var needsSync = mutations.some(function (mutation) {
          return Array.prototype.some.call(mutation.addedNodes || [], function (node) {
            return node.nodeType === 1 && !node.hasAttribute('data-marquee-clone');
          });
        });
        if (needsSync) syncClones(el);
      });
      observer.observe(el, { childList: true });
    }
  }

  function enable() {
    findContainers().forEach(function (el) {
      attach(el);
      syncing = true;
      try {
        if (syncClones(el) && active.indexOf(el) === -1) {
          active.push({ el: el, pausedUntil: 0 });
        }
      } finally {
        syncing = false;
      }
    });
  }

  function disable() {
    active.forEach(function (entry) {
      entry.el.classList.remove('wft-marquee');
      entry.el.scrollLeft = 0;
      Array.prototype.forEach.call(entry.el.querySelectorAll('[data-marquee-clone]'), function (node) {
        node.parentNode.removeChild(node);
      });
    });
    active = [];
  }

  function tick() {
    active.forEach(function (entry) {
      if (Date.now() < entry.pausedUntil) {
        entry.needsResync = true;
        return;
      }
      var el = entry.el;
      var half = el.scrollWidth / 2;
      if (!half || el.scrollWidth <= el.clientWidth + 4) return;
      var pos = entry.needsResync ? el.scrollLeft : (typeof entry.pos === 'number' ? entry.pos : el.scrollLeft);
      entry.needsResync = false;
      pos += speed;
      if (pos >= half - 1) pos -= half;
      entry.pos = pos;
      var next = Math.floor(pos);
      if (next !== Math.floor(el.scrollLeft)) el.scrollLeft = next;
    });
    window.requestAnimationFrame(tick);
  }

  function startLoop() {
    if (rafStarted || !window.requestAnimationFrame) return;
    rafStarted = true;
    window.requestAnimationFrame(tick);
  }

  function apply() {
    if (mq && mq.matches) {
      enable();
      startLoop();
    } else {
      disable();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply);
  } else {
    apply();
  }

  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', apply);
    else if (mq.addListener) mq.addListener(apply);
  }
})();
