/* After-first-paint gate (J Massage copy of elitespautah.com assets/after-paint.js,
   2026-09-25). The Google tag, the chat widget and the /book calendar start only
   once the first frame is on screen; on the homepage (2026-09-29) so do the live
   reviews fetch and the service photos. Every page except /thank-you (its Ads
   conversion loads the tag at parse) loads this file since 2026-10-16. Lighthouse charges every request that
   finishes before first paint to LCP, and headless Chrome can hold that paint
   1-2 s.

   Queue API, same idea as dataLayer. Safe from inline, defer or async code,
   before or after this file runs:
     (window.__afterPaint = window.__afterPaint || []).push(fn);

   The gate opens on the first-contentful-paint entry, which the browser
   delivers after the frame is presented. If no paint is ever reported
   (background tab, no Paint Timing support) it opens 3 s after window load.
   The Google tag loads first. On ad-click URLs (gclid/gbraid/wbraid) the inline
   <head> block has already loaded it at parse, and loadGtag skips.

   With data-gtag="interaction" on this file's <script> tag (every page that
   loads this file, since 2026-10-16), the tag waits for the first tap, scroll or key after the gate
   opens, or 5 s, whichever comes first. The dataLayer queue keeps every
   gtag() call, and js/tracking.js keeps working off the inline gtag() stub.
   Visits from another site or with utm_* parameters still load the tag when
   the gate opens, so a first tap that leaves the page can't drop the landing
   hit and its source (GA4 would file the session as Direct).
   Vanilla, no deps. */
// Consumers find this file with script[src*="/js/after-paint.js"] (js/defer-load.js). Update them together if this file is renamed or moved.
// index.html's inline reviews fetch and photo swap push onto the queue without that check: drop this file from the homepage and the reviews never load (the photos have their own 6 s timer).
(function () {
  'use strict';

  // The ad click a visit lands with (gclid / gbraid / wbraid, utm_source / utm_medium / utm_campaign),
  // kept for the booking cart: cart.js reads localStorage "spa-click" and sends it with the order
  // (2026-12-13). An ad click (gclid / gbraid / wbraid) replaces the record, so the last ad click wins, as
  // in Google Ads. A utm-only landing (a Maps listing, an email) replaces it only when it holds no ad
  // click from the last 90 days; a visit without any of them leaves it alone. Runs before the gate, never throws.
  try {
    var CLICK_KEYS = ['gclid', 'gbraid', 'wbraid', 'utm_source', 'utm_medium', 'utm_campaign'];
    var params = new URLSearchParams(location.search), click = { v: 1 }, found = false;
    for (var k = 0; k < CLICK_KEYS.length; k++) {
      var val = (params.get(CLICK_KEYS[k]) || '').trim();
      if (k >= 3) val = val.slice(0, 200);                          // utm values: capped
      else if (!/^[A-Za-z0-9._~-]{1,256}$/.test(val)) val = '';    // click ids: whole or not at all
      if (val) { click[CLICK_KEYS[k]] = val; found = true; }
    }
    if (found && !(click.gclid || click.gbraid || click.wbraid)) {
      var held = null;
      try { held = JSON.parse(localStorage.getItem('spa-click')); } catch (e) {}
      if (held && (held.gclid || held.gbraid || held.wbraid) && Date.now() - held.at < 90 * 864e5) found = false;
    }
    if (found) {
      click.landing = location.pathname;
      click.at = Date.now();
      localStorage.setItem('spa-click', JSON.stringify(click));
    }
  } catch (e) { /* storage blocked or full: the cart falls back to Google's own click cookie */ }

  var GTAG_SRC = 'https://www.googletagmanager.com/gtag/js?id=G-W8JB6XPYH9';
  var FALLBACK_MS = 3000;
  var TAG_WAIT_MS = 5000;
  var INTERACTION_EVENTS = ['pointerdown', 'touchstart', 'keydown', 'scroll'];

  var pending = window.__afterPaint;
  if (pending && !Array.isArray(pending)) return; // already running on this page
  pending = pending || [];
  window.__afterPaint = pending;

  var self = document.currentScript || document.querySelector('script[src*="/js/after-paint.js"]');
  var tagOnInteraction = !!self && self.getAttribute('data-gtag') === 'interaction';

  var isOpen = false;
  var interacted = false;

  function run(fn) {
    try { fn(); } catch (e) {
      // Keep going with the next callback, but still report the error.
      setTimeout(function () { throw e; }, 0);
    }
  }

  function loadGtag() {
    if (document.querySelector('script[src*="googletagmanager.com/gtag/js"]')) return;
    var s = document.createElement('script');
    s.async = true;
    s.src = GTAG_SRC;
    document.head.appendChild(s);
  }

  function onInteraction() {
    if (interacted) return;
    interacted = true;
    if (isOpen) loadGtag(); // before the gate opens, startTag loads it
  }
  if (tagOnInteraction) {
    INTERACTION_EVENTS.forEach(function (evt) {
      if (evt === 'scroll' && window.__deepLinkScroll) return; // a /book deep link scrolls itself; not the visitor
      window.addEventListener(evt, onInteraction, { once: true, passive: true });
    });
  }

  // A landing from another site or a campaign link (utm_*) keeps the tag at the
  // gate, so its source is recorded before a first tap can leave the page.
  function landingNeedsTag() {
    try {
      if (/[?&]utm_[a-z]+=/i.test(location.search)) return true;
      if (!document.referrer) return false;
      var bare = function (host) { return host.replace(/^www\./, ''); };
      return bare(new URL(document.referrer).hostname) !== bare(location.hostname);
    } catch (e) { return false; }
  }

  function startTag() {
    if (!tagOnInteraction || interacted || landingNeedsTag()) { loadGtag(); return; }
    setTimeout(loadGtag, TAG_WAIT_MS);
  }

  function openGate() {
    if (isOpen) return;
    isOpen = true;
    window.__afterPaint = {
      push: function (fn) { setTimeout(function () { run(fn); }, 0); }
    };
    run(startTag);
    for (var i = 0; i < pending.length; i++) run(pending[i]);
    pending.length = 0;
  }

  function armFallback() { setTimeout(openGate, FALLBACK_MS); }
  if (document.readyState === 'complete') armFallback();
  else window.addEventListener('load', armFallback);

  var types = window.PerformanceObserver && PerformanceObserver.supportedEntryTypes;
  if (types && types.indexOf('paint') !== -1) {
    try {
      var po = new PerformanceObserver(function (list) {
        if (list.getEntriesByName('first-contentful-paint').length) {
          po.disconnect();
          openGate();
        }
      });
      po.observe({ type: 'paint', buffered: true });
    } catch (e) { /* the load fallback above still opens the gate */ }
  }
})();
