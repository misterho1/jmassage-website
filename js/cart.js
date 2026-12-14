/* Online cart: several massages, one time for the group, one card payment, set up like a
   store cart. Talks to the spa-phone-booking Worker (GET /api/cart/menu, GET /api/cart/times,
   POST /api/cart/checkout, GET /api/cart/order/:id, POST /api/cart/order/:id/timing). The page
   prices each line from the menu so totals move as options are tapped; the Worker's priceCart is
   the only source of the charged amount, and a browser test proves the two agree. Card numbers
   never touch this page: Pay opens Authorize.Net's hosted card form (AcceptUI), loaded on the
   first Pay tap. Turnstile loads on first need, and checkout's token is fetched while the guest
   types and pays.

   <section id="cart" data-spa="elite" data-api="https://..." hidden> — while the section
   is hidden the page makes no cart request at all, unless a staff preview link
   (#cartpreview=) opened it. One file for both spa sites, copied byte for byte, with the same cart.css.
   Vanilla, no deps. Matches nav.js / defer-load.js. */
(function () {
  'use strict';

  var root = document.getElementById('cart');
  if (!root) return;
  var API = root.getAttribute('data-api');
  var SPA = root.getAttribute('data-spa');
  var TZ = 'America/Denver';
  // Per-site look: each site's button classes and its copy of cart.css.
  var BTN = root.getAttribute('data-btn') || 'btn btn--primary';
  var BTN2 = root.getAttribute('data-btn-secondary') || 'btn btn--secondary';
  var CSS = root.getAttribute('data-css') || '/assets/cart.css?v=13';

  // Staff preview token: the page's inline loader takes it from #cartpreview= and strips it from
  // the address bar before analytics loads (never in the query string or a referrer).
  var preview = window.__cartPreview || null;
  try { preview = preview || sessionStorage.getItem('cartpreview'); } catch (e) {}
  if (root.hidden && !preview) return; // `hidden` on the section takes the cart off the page for guests

  // The cart. A line is { kind, minutes, format, qty, guests }; a guest is { style, addons: [], picks }.
  // Kinds booked per person (menu guests 1-8): ONE template guest, and qty people share its choices.
  // Couples (at any number of treatments) and 4-Hand: qty 1 and exactly guests.min guests.
  var menu = null, lines = [];
  // The Add panel: `draft` is the line being built (or edited), `editIndex` its place in `lines`
  // (-1 while adding). Edits stay in the draft until Save changes.
  var draft = null, editIndex = -1, sheetEl = null;
  // The cart page. `screen` is 'cards' or 'cart'. `notice` is the one line of news for the guest (an
  // item we removed, a time we cleared). `day` and `start` are the picked day and time: the time
  // step sets them, the cart keeps them through a refresh and clears the time when the cart changes.
  var KEY = 'cart-v2:' + SPA;
  var day = null, start = null, screen = 'cards', notice = '';
  var inner = null, barEl = null, panelEl = null, orderEl = null;
  // The time step. `times` is the list for `day` and the current cart, null while it loads or after
  // the cart changed; `timesErr` is the message when it could not load. timesSeq: only the newest
  // times request may update the page. autoLeft: days the first open may still skip ahead.
  // shown: the calendar month the arrows moved to ('YYYY-MM'); empty means the picked day's month.
  // reveal: a guest just picked a day, so its times are brought into view.
  var times = null, timesErr = '', timesLoading = false, timesSeq = 0, reload = null, autoLeft = 0, shown = '', reveal = false;
  // The time, details and Pay sections: made once and moved into each new cart page, so what the
  // guest typed survives every redraw. tsBox holds the Turnstile widget.
  var whenEl = null, calTitleEl = null, prevEl = null, nextEl = null, daysEl = null, timesDayEl = null, timesEl = null, formEl = null, payboxEl = null, payEl = null, paySpokenEl = null, sayEl = null, tsBox = null;
  // busy: the card form is opening or a payment is under way. order: the payment attempt (checkout).
  // paying: from the card form's answer until that order's outcome is handled; the cart is locked.
  // ended: the message of an order that ended paid, held or unclear; the cart is cleared, Pay stays off.
  // progEl: the waiting screen while an order runs, with its steps, meter, title and note.
  var busy = false, order = null, paying = false, ended = '', progEl = null, stepsEl = null, fillEl = null, workTitleEl = null, workNoteEl = null;

  // Step events for analytics: one at each point a guest can leave the cart, so the step where people
  // stop can be counted. Names, counts and menu keys only: never a name, phone, email, time, price or
  // card detail. They go through the page's own gtag queue (nothing new loads) to the Analytics ID the
  // page names in data-ga. No gtag on the page, or a staff preview: nothing is sent.
  // once: sent the first time only on this page view.
  var GA = root.getAttribute('data-ga'), tracked = {};
  function track(name, params, once) {
    if (preview || typeof window.gtag !== 'function' || (once && tracked[name])) return;
    tracked[name] = true;
    var p = params || {};
    if (GA) p.send_to = GA;
    try { window.gtag('event', name, p); } catch (e) {}
  }

  // ---------- helpers ----------
  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'on') for (var ev in attrs.on) n.addEventListener(ev, attrs.on[ev]);
      else if (attrs[k] === true) n.setAttribute(k, '');
      else if (attrs[k] !== false && attrs[k] != null) n.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function money(n) { return '$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, ''); }
  // A message as nodes, with the spa's phone number (data-phone) as a link that calls it: one tap on a phone.
  function withPhone(text) {
    var p = menu.phone, at = p ? text.indexOf(p) : -1;
    if (at < 0) return [text];
    return [text.slice(0, at), el('a', { class: 'cart__tel', href: 'tel:' + p.replace(/\D/g, ''), text: p }), text.slice(at + p.length)].filter(Boolean);
  }
  // Free Deep Tissue promotion (Andrew 2026-11-07): the Worker charges nothing extra and sends what it used to
  // add (deepWas). The page strikes the old extra out and says Free. With no promotion this returns 0.
  function deepWas(k, m) { return k.deepWas && k.deepWas[m] > 0 && !(k.deepAdd && k.deepAdd[m]) ? k.deepWas[m] : 0; }
  function wasFree(amount) {
    return [el('s', { class: 'cart__was', 'aria-hidden': 'true', text: '+' + money(amount) }), ' ', el('span', { class: 'cart__free', text: 'Free' })];
  }
  function denverDate(d) { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d); }
  function timeLabel(iso) { return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ }); }
  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16); crypto.getRandomValues(b);
    return Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
  }
  // Time limits on the two requests a guest can only wait for. The menu answers in well under a second: past
  // MENU_WAIT_MS the page's old calendar takes over. CHECKOUT_WAIT_MS is twice this page's own high estimate for
  // the largest order (8 appointments, about 45 s) and later than its "Taking a little longer than usual" for any
  // order; past it the answer counts as lost: the checkout is never sent again, and the order's status, checked for
  // about 20 s more, decides. LATE_WAIT_MS ends that wait as unconfirmed even if a status check hangs too; a page that
  // slept through it gets it again on waking (lateCap). The page only stops waiting: the checkout request stays open,
  // so the Worker finishes its work (the charge and booking, or the reversal and refund).
  var MENU_WAIT_MS = 8000, CHECKOUT_WAIT_MS = 90000, LATE_WAIT_MS = 25000;
  // opts.wait: a time limit in ms for the whole answer, body included. Past it the promise fails with `timedOut`
  // set, so a late answer is never used. opts.abort: at the limit also call the request off (the menu only, never
  // the checkout). Without wait, no limit (as before).
  function api(path, opts) {
    opts = opts || {};
    var headers = opts.headers || {};
    if (preview) headers['X-Cart-Preview'] = preview;
    if (opts.body) headers['Content-Type'] = 'application/json';
    var ctl = opts.wait && opts.abort && window.AbortController ? new AbortController() : null;
    var call = fetch(API + path, { method: opts.method || 'GET', headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        return r.json().catch(function () { return { ok: false }; }).then(function (j) { j.status = r.status; return j; });
      });
    if (!opts.wait) return call;
    return new Promise(function (ok, fail) {
      var timer = setTimeout(function () {
        var e = new Error('timeout'); e.timedOut = true;
        fail(e);
        if (ctl) ctl.abort();
      }, opts.wait);
      call.then(function (j) { clearTimeout(timer); ok(j); }, function (e) { clearTimeout(timer); fail(e); });
    });
  }
  function kindOf(k) { for (var i = 0; i < menu.kinds.length; i++) if (menu.kinds[i].kind === k) return menu.kinds[i]; return null; }
  function addonOf(id) { for (var i = 0; i < menu.addons.length; i++) if (menu.addons[i].id === id) return menu.addons[i]; return null; }

  // ---------- cart state and prices ----------
  function exact(k) { return k.guests.min === k.guests.max; }
  // Only a guest who gets a massage picks a style and can pay the deep surcharge: a styled kind,
  // couples in the massage format, or a spa package with Massage among its picks.
  function getsMassage(line, g) {
    var k = kindOf(line.kind);
    if (!k || !k.styles) return false;
    if (k.picks) return !!g.picks && g.picks.indexOf('massage') >= 0;
    return !line.format || line.format === 'massage';
  }
  function people(line) { return line.guests.length * line.qty; }
  // Rows and total as priceCart charges them. Per-person kinds: qty x (length price + deep
  // surcharge + add-ons). Exact kinds (qty 1): one length price + each guest's surcharge and add-ons.
  // A row after the first carries the index of the guest it belongs to.
  function priceLine(line) {
    var k = kindOf(line.kind), m = line.minutes, q = line.qty, two = line.guests.length > 1;
    var rows = [{ label: m + ' min', amount: k.prices[m] * q }];
    line.guests.forEach(function (g, i) {
      var who = two ? 'Guest ' + (i + 1) + ' · ' : '';
      if (g.style === 'deep' && getsMassage(line, g)) rows.push({ label: who + menu.styleNames.deep, amount: k.deepAdd[m] * q, was: deepWas(k, m) * q, guest: i });
      g.addons.forEach(function (id) { var a = addonOf(id); rows.push({ label: who + a.name, amount: a.price * q, guest: i }); });
    });
    return { rows: rows, total: rows.reduce(function (s, r) { return s + r.amount; }, 0) };
  }
  function sumLines(ls) { return ls.reduce(function (s, l) { return s + priceLine(l).total; }, 0); }
  function cartTotal() { return sumLines(lines); }
  // The cart exactly as the Worker reads it, and the only shape ever sent: each guest repeated qty
  // times, a style only for a guest who gets a massage, picks only on the spa packages.
  function toWorker(ls) {
    return { lines: (ls || lines).map(function (l) {
      var k = kindOf(l.kind), guests = [];
      for (var i = 0; i < l.qty; i++) l.guests.forEach(function (g) {
        var o = { addons: g.addons.slice() };
        if (getsMassage(l, g)) o.style = g.style;
        if (k && k.picks) o.picks = g.picks.slice();
        guests.push(o);
      });
      var out = { kind: l.kind, minutes: l.minutes, guests: guests };
      if (l.format) out.format = l.format;
      return out;
    }) };
  }
  // Would the Worker take this line? Mirrors priceCart's refusals against the loaded menu, so a
  // line saved under an older menu is dropped, never posted.
  function validLine(l) {
    var k = l && kindOf(l.kind);
    if (!k || k.minutes.indexOf(l.minutes) < 0) return false;
    if (l.format != null && !(k.formats && k.formats.indexOf(l.format) >= 0)) return false;
    if (!Array.isArray(l.guests) || typeof l.qty !== 'number' || !(l.qty >= 1 && l.qty % 1 === 0)) return false;
    if (exact(k) ? l.qty !== 1 || l.guests.length !== k.guests.min : l.guests.length !== 1 || l.qty > k.guests.max) return false;
    return l.guests.every(function (g) {
      if (!g || !Array.isArray(g.addons)) return false;
      var groups = {};
      for (var i = 0; i < g.addons.length; i++) {
        var a = addonOf(g.addons[i]);
        if (!a || g.addons.indexOf(a.id) !== i || (a.only && a.only.indexOf(l.kind) < 0)) return false;
        if (a.group) { if (groups[a.group]) return false; groups[a.group] = true; }
      }
      var p = g.picks;
      if (k.picks && !(Array.isArray(p) && p.length === k.pickCount && p.every(function (x, i) { return k.picks.indexOf(x) >= 0 && p.indexOf(x) === i; }))) return false;
      return !getsMassage(l, g) || k.styles.indexOf(g.style) >= 0;
    });
  }

  // ---------- the Add panel ----------
  // Names for the couples formats and the combo picks (the menu sends only their ids).
  var PART = { massage: 'Massage', headspa: 'Head Spa', foot: 'Foot' };
  function partName(id) { return PART[id] || id; }
  // A guest has a style only while they get a massage: any other guest has none, and a guest who
  // starts getting one starts on the kind's first style.
  function settleStyle(line, g) {
    var k = kindOf(line.kind);
    if (!getsMassage(line, g)) g.style = null;
    else if (!g.style || k.styles.indexOf(g.style) < 0) g.style = k.styles[0];
  }
  // A new line: shortest length, first style, one person. Picks start empty, or all of them on a package with no choice.
  function newLine(k) {
    var line = { kind: k.kind, minutes: Math.min.apply(null, k.minutes), format: k.formats && k.formats.length > 1 ? k.formats[0] : null, qty: 1, guests: [] };
    for (var i = 0; i < k.guests.min; i++) {
      var g = { style: null, addons: [], picks: k.picks ? (k.pickCount === k.picks.length ? k.picks.slice() : []) : null };
      settleStyle(line, g);
      line.guests.push(g);
    }
    return line;
  }
  function cloneLine(l) {
    return { kind: l.kind, minutes: l.minutes, format: l.format, qty: l.qty, guests: l.guests.map(function (g) {
      return { style: g.style, addons: g.addons.slice(), picks: g.picks ? g.picks.slice() : g.picks };
    }) };
  }
  function perPerson(k) { return k.guests.min === 1 && k.guests.max > 1; }
  function lowestPrice(k) {
    var p = [];
    for (var m in k.prices) p.push(k.prices[m]);
    return Math.min.apply(null, p);
  }
  // The card a kind is shown on, and every kind chosen on that card (Couples: massage, any two, all three).
  function baseOf(k) { return k.under ? kindOf(k.under) : k; }
  function familyOf(k) { return menu.kinds.filter(function (o) { return o.kind === k.kind || o.under === k.kind; }); }
  function cardMinutes(k) {
    var all = [];
    familyOf(k).forEach(function (o) { o.minutes.forEach(function (m) { if (all.indexOf(m) < 0) all.push(m); }); });
    return all.sort(function (a, b) { return a - b; });
  }
  // The packages say what is in them; every other card's name already does.
  var CARD_NOTES = { combo: 'Any two: head spa, foot reflexology, or massage.', toes: 'All three: head spa, foot reflexology, and massage.' };
  // The Massage card names the styles it covers, from the menu: "A, B or C."
  function cardNote(k) {
    if (CARD_NOTES[k.kind]) return CARD_NOTES[k.kind];
    if (k.kind !== 'single' || !k.styles || !k.styles.length) return '';
    var names = k.styles.map(function (s) { return menu.styleNames[s] || s; });
    return (names.length > 1 ? names.slice(0, -1).join(', ') + ' or ' + names[names.length - 1] : names[0]) + '.';
  }
  function minutesRange(all) { return (all.length > 1 ? all[0] + '–' + all[all.length - 1] : all[0]) + ' min'; }
  function cardFrom(k) { return Math.min.apply(null, familyOf(k).map(lowestPrice)); }

  // ---------- limits (menu.limits: 6 lines, 8 guests; quantity and both couples guests count) ----------
  // People in the cart, leaving out the line at index `skip` (-1 leaves none out).
  function peopleIn(ls, skip) {
    var n = 0;
    ls.forEach(function (l, i) { if (i !== skip) n += people(l); });
    return n;
  }
  // Most people one line of kind k can hold: the kind's own cap, then what the other lines leave.
  // `skip` is the line being edited (default: the one in the panel; -1 while adding a new line).
  function qtyMax(k, skip) {
    return Math.min(k.guests.max, menu.limits.guests - peopleIn(lines, skip === undefined ? editIndex : skip));
  }
  // Is there room for one more line of kind k, and would a finished line fit (skip = line it replaces)?
  function canAdd(k) { return lines.length < menu.limits.lines && peopleIn(lines, -1) + k.guests.min <= menu.limits.guests; }
  function fits(line, skip) { return (skip >= 0 || lines.length < menu.limits.lines) && peopleIn(lines, skip) + people(line) <= menu.limits.guests; }
  // One sentence per limit, shown only while that limit is what holds a control back: the line limit
  // disables every card (and "massages" is how it is worded), the guest limit disables the kinds
  // that need more people than are left (and "people" is how it is worded).
  function limitEl(n, what) {
    return el('p', { class: 'cart__limit', role: 'status' }, withPhone('Up to ' + n + ' ' + what + ' per online order. Please call us' + (menu.phone ? ' at ' + menu.phone : '') + ' for larger groups.'));
  }
  function guestLimitEl() { return limitEl(menu.limits.guests, 'people'); }
  function limitEls() {
    var out = [];
    if (lines.length >= menu.limits.lines) out.push(limitEl(menu.limits.lines, 'massages'));
    if (menu.kinds.some(function (k) { return peopleIn(lines, -1) + k.guests.min > menu.limits.guests; })) out.push(guestLimitEl());
    return out;
  }

  // ---------- the two dialogs: page lock, focus, Tab, Escape ----------
  // The Add panel (sheetEl) and the cart page (panelEl) are modal. While either is open the page behind
  // stays where it was (its scroll position is kept and put back), Tab stays inside the top dialog,
  // Escape closes it, and focus goes back to the control that opened it. sheetFrom and cartFrom are
  // those controls as selectors, because the cards and the cart page are drawn again after each change.
  var lockY = null, sheetFrom = '', cartFrom = '';
  function lockPage() {
    if (lockY !== null) return;
    var b = document.body, gap = window.innerWidth - document.documentElement.clientWidth;
    lockY = window.pageYOffset;
    b.style.top = -lockY + 'px';
    if (gap > 0) b.style.paddingRight = gap + 'px'; // the scroll bar goes: the page must not widen
    b.classList.add('cart-lock');
  }
  function unlockPage() {
    if (lockY === null) return;
    var b = document.body, y = lockY;
    lockY = null;
    b.classList.remove('cart-lock'); b.style.top = ''; b.style.paddingRight = '';
    // instant: the page's smooth scrolling must not animate the put-back (older browsers: plain scrollTo)
    try { window.scrollTo({ top: y, left: 0, behavior: 'instant' }); } catch (e) { window.scrollTo(0, y); }
  }
  // The page lock and the Back entries follow the open dialogs.
  function syncLock() { if ((sheetEl && sheetEl.parentNode) || screen === 'cart') lockPage(); else unlockPage(); syncBack(); }
  function cardAddSel(kind) { return '.cart__card[data-kind="' + kind + '"] .cart__card-add'; }
  // After a dialog closes: the control that opened it, else the first service card, else the cart bar.
  function focusBack(sel) {
    var t = sel ? root.querySelector(sel) : null;
    if (!t || t.disabled) t = root.querySelector('.cart__card-add:not(:disabled)') || root.querySelector('.cart__bar') || root.querySelector('.cart__title');
    if (t) t.focus({ preventScroll: true });
  }
  function tabbables(box) {
    return Array.prototype.filter.call(box.querySelectorAll('button, input, select, textarea, a[href], iframe, [tabindex]'), function (n) {
      return !n.disabled && n.getAttribute('tabindex') !== '-1' && !n.classList.contains('cart__trap') && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
    });
  }
  // A stop at each end of a dialog. Keys pressed inside the robot-check iframe never reach onKey, so a Tab out of
  // it (Pay off, the box last) lands here and goes round to the first control; Shift+Tab out of the first goes to the last.
  // Not a global focusin guard: that could take focus from Authorize.Net's card form, which sits outside the dialogs.
  function trap(which) {
    return el('span', { class: 'cart__trap', tabindex: '0', 'data-trap': which, on: { focus: function (e) {
      var d = e.currentTarget.parentNode, list = tabbables(d), from = e.relatedTarget;
      var last = which === 'start' && from && from !== d && d.contains(from); // coming back from the first control
      (list.length ? list[last ? list.length - 1 : 0] : d).focus({ preventScroll: true });
    } } });
  }
  function onKey(e) {
    var d = sheetEl && sheetEl.parentNode ? sheetEl : screen === 'cart' ? panelEl : null;
    if (!d || e.defaultPrevented) return;
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      if (d === sheetEl) closeSheet(true); else closeCart();
      return;
    }
    if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) return;
    var list = tabbables(d), a = document.activeElement;
    if (!list.length) { e.preventDefault(); d.focus({ preventScroll: true }); return; }
    var first = list[0], last = list[list.length - 1];
    if (!d.contains(a) || a === d) { e.preventDefault(); (e.shiftKey ? last : first).focus({ preventScroll: true }); }
    else if (e.shiftKey && a === first) { e.preventDefault(); last.focus({ preventScroll: true }); }
    else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus({ preventScroll: true }); }
  }

  // ---------- Back: one history entry per open dialog ----------
  // A phone's Back button (or a swipe back) closes the top dialog instead of leaving /book. Each open
  // dialog (the cart page, the Add panel) has one history entry: pushed when it opens, taken off again
  // when it closes any other way (Close, a tap outside, Escape, Add to cart, the last line removed), so
  // one more Back still leaves the page. An entry changes neither the address nor its hash (the staff
  // preview link uses the hash), and carries this page's own marker: an entry this page did not push
  // never closes anything. During a payment (the card form open, or an order under way: when Close is
  // off) Back closes nothing and the entry is put back, so the guest stays on the page.
  // backAt: the depth of the current entry (0: the page's own entry, marked when the first dialog opens).
  // backGoing: this page's own history.go() has not landed yet. backSoon: fixBack is queued.
  // backScroll: the page entry's own scroll restoration while dialogs are above it. The browser would put
  // back the scroll it saved for that entry (the top, saved while the page was locked) after unlockPage
  // put the page where it was, so the entry is 'manual' until a Back lands on it with nothing open.
  // BACK is kept for the tab (sessionStorage): a reload keeps the tab's entries, so the ones pushed before it still
  // count as this page's. The depth is read from the current entry when Back starts being handled (startCart): a
  // Back pressed while the cart loads has already moved it. The first paint then matches entries to open dialogs.
  var BACK = backId(), backAt = 0, backGoing = false, backSoon = false, backScroll = '';
  function backId() {
    try { var b = sessionStorage.getItem('cart-back'); if (!b) sessionStorage.setItem('cart-back', b = uid()); return b; } catch (e) { return uid(); }
  }
  function layers() { return (screen === 'cart' ? 1 : 0) + (sheetEl && sheetEl.parentNode ? 1 : 0); }
  function depthOf(s) { return s && s.cartBack === BACK && typeof s.cartLayer === 'number' ? s.cartLayer : -1; }
  // Authorize.Net's card form is on screen: its own container is marked open and visible. Pay's busy lasts only 4 s
  // (the form has no closed event), so Back and Close go by this after that. Either mark missing reads as closed.
  function cardFormOpen() {
    var c = document.getElementById('AcceptUIContainer');
    return !!c && /(^|\s)show(\s|$)/.test(c.className) && getComputedStyle(c).visibility === 'visible';
  }
  // Waits for the end of the current task, so Add to cart (the panel closes and the cart opens in one
  // tap) keeps its one entry instead of taking it off and pushing another.
  function syncBack() {
    if (backSoon) return;
    backSoon = true;
    Promise.resolve().then(function () { backSoon = false; fixBack(); });
  }
  function fixBack() {
    var want = layers();
    if (backGoing || want === backAt) return;
    try {
      if (want < backAt) { backGoing = true; history.go(want - backAt); return; } // its popstate lands in onPop
      if (!backAt) { // leaving the page's own entry: mark it as this page's, and keep the browser from scrolling it
        if (depthOf(history.state) !== 0) history.replaceState(Object.assign({}, typeof history.state === 'object' ? history.state : null, { cartBack: BACK, cartLayer: 0 }), '');
        if (history.scrollRestoration !== 'manual') { backScroll = history.scrollRestoration || 'auto'; history.scrollRestoration = 'manual'; }
      }
      for (; backAt < want; backAt++) history.pushState({ cartBack: BACK, cartLayer: backAt + 1 }, '');
    } catch (e) { backGoing = false; } // no history to use (a sandboxed frame): the dialogs work as before, Back leaves
  }
  // Back (or Forward) reached another entry. On one of this page's entries the guest's Back closes the
  // top dialog, as Escape does, unless a payment is under way. On any other entry nothing closes and
  // that entry becomes the page's own. Either way fixBack then matches the entries to the open dialogs:
  // during a payment that puts the entry back; after a Forward it steps back to where the dialogs are.
  function onPop(e) {
    var n = depthOf(e.state), own = backGoing;
    backGoing = false;
    backAt = Math.max(n, 0);
    if (!own && n >= 0 && !paying && !busy && !cardFormOpen()) { // closeCart's own rule: Close is off, or the card form is over it
      if (n < layers() && sheetEl && sheetEl.parentNode) closeSheet(true);
      if (n < layers() && screen === 'cart') closeCart();
    }
    fixBack();
    // On the page's own entry with nothing open, its scrolling goes back to the browser (after this Back,
    // whose restore the browser runs once this handler is done).
    if (!backAt && backScroll) setTimeout(function () {
      if (backAt || !backScroll) return;
      try { history.scrollRestoration = backScroll; } catch (e) {}
      backScroll = '';
    }, 0);
  }

  // Open the panel on a new line of a kind (a kind key) or on a cart line to edit (its index).
  function openSheet(which) {
    if (locked()) return;
    if (typeof which === 'number') {
      if (!lines[which]) return;
      draft = cloneLine(lines[which]); editIndex = which; treats = treatsOf(draft);
    } else {
      var k = kindOf(which);
      if (!k || !canAdd(k)) return;
      draft = newLine(k); editIndex = -1; treats = treatsOf(draft);
    }
    if (!sheetEl || !sheetEl.parentNode) {
      sheetFrom = typeof which === 'number' ? '.cart__panel .cart__line-edit[data-line="' + which + '"]' : cardAddSel(which);
      sheetEl = el('div', { class: 'cart__sheet', role: 'dialog', 'aria-modal': 'true', tabindex: '-1' });
      root.appendChild(sheetEl);
    }
    renderSheet();
    syncLock();
    sheetEl.focus({ preventScroll: true });
  }
  // back: give focus to the control that opened the panel (Escape, Close, a tap outside the panel).
  function closeSheet(back) {
    if (sheetEl && sheetEl.parentNode) sheetEl.parentNode.removeChild(sheetEl);
    sheetEl = null; draft = null; editIndex = -1; treats = null;
    syncLock();
    if (back === true) focusBack(sheetFrom);
  }
  // Add to cart pushes the draft, Save changes replaces the line it came from. Either way the cart opens.
  function addDraft() {
    if (locked() || !draft || !draftReady() || !fits(draft, editIndex)) return;
    if (editIndex >= 0) lines[editIndex] = draft;
    else { lines.push(draft); track('cart_add', { service: draft.kind, guests: people(draft), minutes: draft.minutes }); }
    closeSheet();
    cartChanged();
    openCart(sheetFrom);
  }

  function chip(kids, attrs, on, fn) {
    attrs['class'] = 'cart__chip'; attrs.type = 'button'; attrs['aria-pressed'] = on ? 'true' : 'false'; attrs.on = { click: fn };
    return el('button', attrs, kids);
  }
  // aria: what a screen reader hears, when it needs more than the label on screen.
  function group(label, nodes, aria) {
    return el('div', { class: 'cart__group', role: 'group', 'aria-label': aria || label }, [
      el('p', { class: 'cart__label', text: label }),
      el('div', { class: 'cart__chips' }, nodes)]);
  }
  function togglePick(g, id) {
    var at = g.picks.indexOf(id);
    if (at >= 0) g.picks.splice(at, 1);
    else { if (g.picks.length >= 2) g.picks.shift(); g.picks.push(id); }
    settleStyle(draft, g);
    renderSheet();
  }
  // The Couples card: one choice of treatments for both guests. How many decides the kind: massage alone,
  // any two, or all three. treats: what is pressed now, null on a card without this choice. Head spa or
  // foot alone has no kind here (it books by phone), so Add stays off until the choice has one.
  var treats = null;
  function treatsOf(line) {
    var k = kindOf(line.kind);
    if (familyOf(baseOf(k)).length < 2) return null;
    if (!k.picks) return ['massage'];
    var first = line.guests[0].picks;
    return line.guests.every(function (g) { return g.picks.join() === first.join(); }) ? first.slice() : [];
  }
  function treatKind() {
    var n = treats.length;
    return familyOf(baseOf(kindOf(draft.kind))).filter(function (o) { return o.picks ? o.pickCount === n : n === 1 && treats[0] === 'massage'; })[0] || null;
  }
  function draftReady() { return validLine(draft) && (!treats || !!treatKind()); }
  function toggleTreat(t) {
    var at = treats.indexOf(t);
    if (at >= 0) treats.splice(at, 1); else treats.push(t);
    var o = treatKind();
    if (o) moveDraft(o);
    renderSheet();
  }
  // Put the draft on another kind of the card: the nearest length it offers, the add-ons it allows, a style only with massage.
  function moveDraft(o) {
    if (o.minutes.indexOf(draft.minutes) < 0) {
      var up = o.minutes.filter(function (n) { return n >= draft.minutes; });
      draft.minutes = up.length ? up[0] : o.minutes[o.minutes.length - 1];
    }
    draft.kind = o.kind;
    draft.guests.forEach(function (g) {
      g.picks = o.picks ? o.picks.filter(function (p) { return treats.indexOf(p) >= 0; }) : null;
      g.addons = g.addons.filter(function (id) { var a = addonOf(id); return a && (!a.only || a.only.indexOf(o.kind) >= 0); });
      settleStyle(draft, g);
    });
  }
  // Within one add-on group (the foot add-ons) turning one on turns the other off.
  function toggleAddon(g, a) {
    var at = g.addons.indexOf(a.id);
    if (at >= 0) g.addons.splice(at, 1);
    else {
      if (a.group) g.addons = g.addons.filter(function (id) { var o = addonOf(id); return !(o && o.group === a.group); });
      g.addons.push(a.id);
    }
    renderSheet();
  }
  // Which button had focus, so the same one can take it back after the panel redraws.
  function keyOf(n) {
    var s = n.className;
    for (var i = 0; i < n.attributes.length; i++) if (n.attributes[i].name.indexOf('data-') === 0) s += '|' + n.attributes[i].name + '=' + n.attributes[i].value;
    return s;
  }

  function renderSheet() {
    var k = kindOf(draft.kind), m = draft.minutes, two = draft.guests.length > 1, edit = editIndex >= 0;
    var oldMain = sheetEl.querySelector('.cart__sheet-main'), scroll = oldMain ? oldMain.scrollTop : 0;
    var active = document.activeElement, key = active && sheetEl.contains(active) && active.tagName === 'BUTTON' ? keyOf(active) : '';
    var parts = [];

    if (treats) {
      var treatBox = group('Treatments for both of you (pick any)', Object.keys(PART).map(function (t) {
        return chip([partName(t)], { 'data-treat': t }, treats.indexOf(t) >= 0, function () { toggleTreat(t); });
      }));
      treatBox.appendChild(el('p', { class: 'cart__hint cart__treat-hint' }, familyOf(baseOf(k)).reduce(function (out, o, i) {
        if (i) out.push(' ');
        out.push(el('span', { text: (o.picks ? (o.pickCount === 2 ? 'Any two' : 'All three') : 'Massage') + ' from ' + money(lowestPrice(o)) + '.' }));
        return out;
      }, [])));
      if (treats.length && !treatKind()) treatBox.appendChild(el('p', { class: 'cart__hint cart__treat-note', role: 'status' }, withPhone('Head spa or foot alone for two books by phone. Call us at ' + menu.phone + '.')));
      parts.push(treatBox);
    }

    // One length is not a choice, so it is a line of text, not a button already pressed.
    parts.push(k.minutes.length > 1 ? group('Length', k.minutes.map(function (n) {
      return chip([el('span', { class: 'cart__chip-main', text: n + ' min' }), ' ', el('span', { class: 'cart__chip-sub', text: money(k.prices[n]) })],
        { 'data-len': n }, n === m, function () { draft.minutes = n; renderSheet(); });
    })) : el('div', { class: 'cart__group' }, [
      el('p', { class: 'cart__label', text: 'Length' }),
      el('p', { class: 'cart__only', 'data-len': k.minutes[0] }, [el('span', { text: k.minutes[0] + ' min' }), ' ', el('span', { class: 'cart__addon-price', text: money(k.prices[k.minutes[0]]) })])]));

    if (k.formats && k.formats.length > 1) parts.push(group('Treatment', k.formats.map(function (f) {
      return chip([partName(f)], { 'data-format': f }, draft.format === f, function () {
        draft.format = f;
        draft.guests.forEach(function (g) { settleStyle(draft, g); });
        renderSheet();
      });
    })));

    if (perPerson(k)) parts.push(el('div', { class: 'cart__group cart__qty', role: 'group', 'aria-label': 'How many people' }, [
      el('p', { class: 'cart__label', text: 'How many people' }),
      el('div', { class: 'cart__qty-row' }, [
        el('button', { type: 'button', class: 'cart__qty-minus', 'aria-label': 'One fewer person', disabled: draft.qty <= 1,
          on: { click: function () { if (draft.qty > 1) { draft.qty--; renderSheet(); } } } }),
        el('span', { class: 'cart__qty-n', text: String(draft.qty) }),
        el('button', { type: 'button', class: 'cart__qty-plus', 'aria-label': 'One more person', disabled: draft.qty >= qtyMax(k),
          on: { click: function () { if (draft.qty < qtyMax(k)) { draft.qty++; renderSheet(); } } } })]),
      el('p', { class: 'cart__hint', text: 'Same choices for each person. Want different ones? Add another massage.' }),
      peopleIn(lines, editIndex) + draft.qty >= menu.limits.guests ? guestLimitEl() : null]));

    draft.guests.forEach(function (g, gi) {
      var who = two ? ' for guest ' + (gi + 1) : '', box = [];
      if (two) box.push(el('p', { class: 'cart__guest-label', text: 'Guest ' + (gi + 1) }));
      if (k.picks && !k.under && k.pickCount < k.picks.length) box.push(group('Pick two', k.picks.map(function (p) {
        return chip([partName(p)], { 'data-pick': p, 'data-guest': gi }, g.picks.indexOf(p) >= 0, function () { togglePick(g, p); });
      }), 'Pick two' + who));
      // One person choosing: add-ons come before the style tiles, so a phone shows them above the pinned Add button.
      // Two guests: each guest's add-ons stay right after that guest's own styles.
      var opts = menu.addons.filter(function (a) { return !a.only || a.only.indexOf(draft.kind) >= 0; });
      var addBox = opts.length ? el('div', { class: 'cart__group', role: 'group', 'aria-label': 'Add-ons' + who }, [
        el('p', { class: 'cart__label', text: 'Add-ons' }),
        el('div', { class: 'cart__addons' }, opts.map(function (a) {
          return el('button', { type: 'button', class: 'cart__addon', 'data-addon': a.id, 'data-guest': gi, 'aria-pressed': g.addons.indexOf(a.id) >= 0 ? 'true' : 'false',
            on: { click: function () { toggleAddon(g, a); } } },
          [el('span', { class: 'cart__addon-name', text: a.name }), ' ', el('span', { class: 'cart__addon-price', text: '+' + money(a.price) })]);
        }))]) : null;
      if (addBox && !two) box.push(addBox);
      if (getsMassage(draft, g)) box.push(group('Massage style', k.styles.map(function (s) {
        var name = menu.styleNames[s] || s, extra = s === 'deep' && k.deepAdd && k.deepAdd[m] != null;
        var sub = deepWas(k, m) ? el('span', { class: 'cart__chip-sub' }, wasFree(deepWas(k, m))) : el('span', { class: 'cart__chip-sub', text: '+' + money(k.deepAdd[m]) });
        return chip(extra ? [el('span', { class: 'cart__chip-main', text: name }), ' ', sub] : [name],
          { 'data-style': s, 'data-guest': gi }, g.style === s, function () { g.style = s; renderSheet(); });
      }), 'Massage style' + who));
      if (addBox && two) box.push(addBox);
      parts.push(el('div', { class: 'cart__guest' }, box));
    });

    var ready = draftReady();
    var go = el('button', { type: 'button', class: BTN + ' cart__sheet-go', disabled: !ready, on: { click: addDraft },
      text: ready ? (edit ? 'Save changes' : 'Add to cart') + ' · ' + money(priceLine(draft).total) : treats ? 'Pick a treatment' : 'Pick two' });

    var main = el('div', { class: 'cart__sheet-main' }, parts);
    sheetEl.setAttribute('aria-label', k.name);
    sheetEl.textContent = '';
    sheetEl.appendChild(trap('start'));
    // The tap-outside area is for fingers and mice only: screen readers and the keyboard have the Close button and Escape.
    sheetEl.appendChild(el('div', { class: 'cart__sheet-scrim', 'aria-hidden': 'true', on: { click: function () { closeSheet(true); } } }));
    sheetEl.appendChild(el('div', { class: 'cart__sheet-panel' }, [
      el('div', { class: 'cart__sheet-head' }, [
        el('h3', { class: 'cart__sheet-title', text: k.name }),
        el('button', { type: 'button', class: 'cart__sheet-close', 'aria-label': 'Close', on: { click: function () { closeSheet(true); } } })]),
      main,
      el('div', { class: 'cart__sheet-foot' }, [go])]));
    sheetEl.appendChild(trap('end'));
    main.scrollTop = scroll;
    if (key) refocus(sheetEl, key);
  }
  // After a redraw, give focus back to the button that had it (same classes and data-*), else to the box.
  function refocus(box, key) {
    var target = null, btns = box.querySelectorAll('button');
    for (var i = 0; i < btns.length && !target; i++) if (keyOf(btns[i]) === key) target = btns[i];
    (target && !target.disabled ? target : box).focus({ preventScroll: true });
  }

  // ---------- keeping the cart ----------
  // sessionStorage holds { v: 1, lines, day, start } under cart-v2:<spa>. Every read and write is
  // wrapped: private mode and blocked storage throw, and the cart must work without them.
  function save() {
    try { sessionStorage.setItem(KEY, JSON.stringify({ v: 1, lines: lines, day: day, start: start })); } catch (e) {}
  }
  // Runs once the menu is in. A saved line the menu no longer takes is dropped with a notice and
  // never posted: validLine goes first because priceLine throws on a kind or add-on that is gone.
  // The limits across lines are applied here too, since validLine only looks at one line.
  function restore() {
    var raw = null;
    try { raw = JSON.parse(sessionStorage.getItem(KEY)); } catch (e) {}
    if (!raw || raw.v !== 1 || !Array.isArray(raw.lines)) return;
    var kept = [], dropped = false;
    raw.lines.forEach(function (l) {
      if (validLine(l) && kept.length < menu.limits.lines && peopleIn(kept, -1) + people(l) <= menu.limits.guests) kept.push(cloneLine(l));
      else dropped = true;
    });
    lines = kept;
    day = typeof raw.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.day) && raw.day >= denverDate(new Date()) ? raw.day : null;
    start = day && typeof raw.start === 'string' && !isNaN(Date.parse(raw.start)) ? raw.start : null;
    if (dropped) {
      start = null;
      notice = 'We removed an item that is no longer offered online.';
      save();
    }
  }
  // Every change to the cart comes through here: save it, drop the picked time (the times on offer
  // depend on the cart) and say so, reload the times, and redraw.
  function cartChanged() {
    notice = start ? 'We cleared your time because your cart changed. Pick a time again.' : '';
    start = null;
    save();
    timesSoon();
    paint();
  }

  // ---------- pick a time ----------
  var AHEAD = 60; // the furthest day the calendar offers (today's range)
  function today() { return denverDate(new Date()); }
  // Calendar days after a Denver date (noon UTC never crosses a date line, so DST cannot skip a day).
  function addDays(ymd, n) { var d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
  function sameTime(a, b) { return Date.parse(a) === Date.parse(b); }
  function offered(iso) { return !!times && times.some(function (t) { return sameTime(t, iso); }); }
  // The cart changed: the old times no longer apply. Fresh ones load shortly (700 ms, so quick taps
  // send one request), and only while the cart page is open; a closed cart loads them when it opens.
  function timesSoon() {
    clearTimeout(reload); reload = null;
    timesSeq++; timesLoading = false; times = null; timesErr = '';
    if (screen === 'cart') reload = setTimeout(function () { reload = null; loadTimes(); }, 700);
  }
  // Times for `day` and the cart exactly as the Worker reads it, with no robot check: they show as
  // soon as a day is picked. On first open (no day yet) it starts today and skips ahead at most 2
  // days to the first day with times, so the per-IP limit (30 times requests an hour) is not burned.
  // keep: leave the message under Pay as it is (after a refused checkout).
  function loadTimes(keep) {
    clearTimeout(reload); reload = null;
    if (screen !== 'cart' || !lines.length || locked()) return; // loads when the cart page opens (or the order ends)
    if (!day) { day = today(); autoLeft = 2; save(); }
    if (!keep && !asking) say('');
    var seq = ++timesSeq, d = day;
    times = null; timesErr = ''; timesLoading = true; shown = '';
    paintWhen(); paintPay();
    api('/api/cart/times?spa=' + SPA + '&date=' + d + '&cart=' + encodeURIComponent(JSON.stringify(toWorker()))).then(function (r) {
      if (seq !== timesSeq) return; // an older day or cart: a newer request owns the page
      timesLoading = false;
      if (!r.ok) { autoLeft = 0; timesErr = r.message || 'We could not load times. Please try again.'; return timesFailed(); }
      var list = Array.isArray(r.times) ? r.times : [];
      if (!list.length && autoLeft > 0) { autoLeft--; day = addDays(d, 1); save(); return loadTimes(keep); }
      autoLeft = 0;
      times = list;
      track(list.length ? 'cart_times' : 'cart_no_times', { count: list.length }, true);
      if (start && !offered(start)) { start = null; save(); }
      paintWhen(); paintPay();
      prerunTs();
    }).catch(function () {
      if (seq !== timesSeq) return;
      timesLoading = false; autoLeft = 0;
      timesErr = 'We could not load times. Please try again.';
      timesFailed();
    });
  }
  function timesFailed() {
    times = [];
    if (start) { start = null; save(); }
    paintWhen(); paintPay();
  }
  // A day on the calendar: a new day drops the picked time and loads that day's times. The same day
  // again only reloads after an error.
  function pickDay(date) {
    var t0 = today();
    if (locked() || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date < t0 || date > addDays(t0, AHEAD)) return;
    if (date === day && !timesErr && (times || timesLoading || reload)) return;
    day = date; start = null; autoLeft = 0; reveal = true;
    save();
    loadTimes();
  }
  function pickTime(iso) {
    if (locked() || !offered(iso)) return;
    start = iso; notice = '';
    track('cart_time_pick', null, true);
    save();
    paint();
    prerunTs();
  }
  function longDay(d) { return new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }); }
  function dayButton(d, t0, last) {
    return el('button', { type: 'button', class: 'cart__day', 'data-date': d, 'aria-pressed': d === day ? 'true' : 'false', 'aria-current': d === t0 ? 'date' : null,
      disabled: locked() || d < t0 || d > last, text: String(Number(d.slice(8))),
      'aria-label': longDay(d), on: { click: function () { pickDay(d); } } });
  }
  function monthOf(ymd) { return ymd.slice(0, 7); }
  function shownMonth() { return shown || monthOf(day || today()); }
  // The arrows move the calendar only: the picked day and its times stay until another day is tapped.
  function moveMonth(n) {
    var d = new Date(shownMonth() + '-15T12:00:00Z');
    d.setUTCMonth(d.getUTCMonth() + n);
    shown = monthOf(d.toISOString());
    paintWhen();
  }
  // The month on a Sunday-first grid, with a blank cell for each day before the 1st.
  function paintCal(t0) {
    var last = addDays(t0, AHEAD), ym = shownMonth(), first = new Date(ym + '-01T12:00:00Z');
    var title = first.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    if (calTitleEl.textContent !== title) calTitleEl.textContent = title; // a live region: only news is read out
    prevEl.disabled = locked() || ym <= monthOf(t0);
    nextEl.disabled = locked() || ym >= monthOf(last);
    daysEl.textContent = '';
    for (var i = 0; i < first.getUTCDay(); i++) daysEl.appendChild(el('span'));
    for (var d = ym + '-01'; monthOf(d) === ym; d = addDays(d, 1)) daysEl.appendChild(dayButton(d, t0, last));
  }
  // Redraw the calendar and times in place, keeping focus on the button that had it.
  function paintWhen() {
    if (!whenEl) return;
    whenEl.querySelector('.cart__same').hidden = peopleIn(lines, -1) < 2;
    var a = document.activeElement, key = a && whenEl.contains(a) && a.tagName === 'BUTTON' ? keyOf(a) : '';
    paintCal(today());
    // An arrow that just turned off cannot keep focus (the browser drops it to the page): keep it in the cart.
    if ((a === prevEl || a === nextEl) && a.disabled && panelEl) panelEl.focus({ preventScroll: true });
    // The arrows can show another month while these times stay bookable, so they always name their day.
    timesDayEl.textContent = day ? 'Times for ' + longDay(day) : '';
    timesEl.textContent = '';
    if (times && times.length) times.forEach(function (iso) {
      var on = !!start && sameTime(iso, start);
      timesEl.appendChild(el('button', { type: 'button', class: 'cart__time', 'data-start': iso, 'aria-pressed': on ? 'true' : 'false', disabled: locked(),
        text: timeLabel(iso), on: { click: function () { pickTime(iso); } } }));
    });
    else timesEl.appendChild(el('p', { class: 'cart__times-msg' + (timesErr ? ' cart__times-msg--error' : ''), role: 'status',
      text: times == null ? 'Finding times…' : timesErr || 'No times left on this day. Try another day.' }));
    if (key && !whenEl.contains(document.activeElement)) refocus(panelEl || whenEl, key);
    // The times sit above the calendar: bring the day's name and its times on screen together.
    if (reveal) { if (times) reveal = false; timesDayEl.scrollIntoView({ block: 'nearest' }); timesEl.scrollIntoView({ block: 'nearest' }); }
  }

  // ---------- your details and the Pay button ----------
  function detailsIn() {
    var f = formEl && formEl.elements;
    return !!f && !!f.name.value.trim() && f.phone.value.replace(/\D/g, '').length >= 10;
  }
  function ready() { return !!start && offered(start) && detailsIn(); }
  // Says what is still missing: a time, then a name and a 10-digit phone; then "Pay $X and book".
  function paintPay() {
    if (!payEl) return;
    var had = document.activeElement === payEl;
    if (ended) payEl.disabled = true; // the order ended: Pay stays off
    else {
      var ok = ready(), text = ok ? 'Pay ' + money(cartTotal()) + ' and book' : start && offered(start) ? 'Add your name and phone' : 'Pick a time to continue';
      payEl.disabled = !ok || busy || paying;
      payEl.textContent = text;
      if (paySpokenEl.textContent !== text) paySpokenEl.textContent = text; // a live region: only news is read out
    }
    // A disabled button cannot keep focus (the browser drops it to the page): keep it in the cart.
    if (had && payEl.disabled && panelEl) panelEl.focus({ preventScroll: true });
  }
  // The line of news under the time step and over Pay (the robot check, the card form, checkout).
  function say(msg, kind) {
    if (!sayEl) return;
    sayEl.textContent = '';
    if (msg) withPhone(msg).forEach(function (n) { sayEl.append(n); });
    sayEl.className = 'cart__say' + (kind ? ' cart__say--' + kind : '');
  }
  function checkoutEls() {
    if (whenEl) return [whenEl, formEl, payboxEl];
    calTitleEl = el('p', { class: 'cart__cal-title', 'aria-live': 'polite' });
    prevEl = el('button', { type: 'button', class: 'cart__cal-nav cart__cal-prev', 'aria-label': 'Previous month', on: { click: function () { moveMonth(-1); } } });
    nextEl = el('button', { type: 'button', class: 'cart__cal-nav cart__cal-next', 'aria-label': 'Next month', on: { click: function () { moveMonth(1); } } });
    daysEl = el('div', { class: 'cart__days', role: 'group', 'aria-label': 'Day' });
    timesDayEl = el('p', { class: 'cart__times-day' });
    timesEl = el('div', { class: 'cart__times', role: 'group', 'aria-label': 'Start times' });
    whenEl = el('section', { class: 'cart__when', 'aria-label': 'Pick a day and time' }, [
      el('h3', { class: 'cart__when-title', text: 'Pick a day and time' }),
      timesDayEl,
      timesEl,
      el('p', { class: 'cart__same', text: 'Everyone in your order starts at the same time.' }),
      el('div', { class: 'cart__cal' }, [
        el('div', { class: 'cart__cal-head' }, [prevEl, calTitleEl, nextEl]),
        el('div', { class: 'cart__cal-week', 'aria-hidden': 'true' }, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(function (w) { return el('span', { text: w }); })),
        daysEl])]);
    var typed = { input: function () { if (detailsIn()) track('cart_details', null, true); paintPay(); } };
    formEl = el('form', { class: 'cart__details', 'aria-label': 'Your details', on: { submit: function (e) { e.preventDefault(); pay(); } } }, [
      el('h3', { class: 'cart__details-title', text: 'Your details' }),
      el('label', { for: 'cart-name', class: 'cart__field' }, [el('span', { text: 'Name' }),
        el('input', { id: 'cart-name', name: 'name', autocomplete: 'name', required: true, on: typed })]),
      el('label', { for: 'cart-phone', class: 'cart__field' }, [el('span', { text: 'Mobile phone' }),
        el('input', { id: 'cart-phone', name: 'phone', type: 'tel', autocomplete: 'tel', inputmode: 'tel', required: true, on: typed })]),
      // data-opinly-no-capture: the Opinly pixel must not read a typed email (site rule).
      el('label', { for: 'cart-email', class: 'cart__field' }, [el('span', { text: 'Email (optional)' }),
        el('input', { id: 'cart-email', name: 'email', type: 'email', autocomplete: 'email', pattern: '[^@\\s]+@[^@\\s]+\\.[^@\\s]+',
          title: 'An email like name@example.com', 'data-opinly-no-capture': true })])]);
    tsBox = el('div', { class: 'cart__ts' });
    sayEl = el('p', { class: 'cart__say', role: 'status', 'aria-live': 'polite' });
    payEl = el('button', { type: 'button', class: BTN + ' cart__pay', disabled: true, text: 'Pick a time to continue', on: { click: function () { pay(); } } });
    paySpokenEl = el('p', { class: 'cart__spoken', role: 'status' }); // Tab skips a disabled button, so what it says is also said here
    payboxEl = el('div', { class: 'cart__paybox' }, [tsBox, sayEl, paySpokenEl, payEl, el('p', { class: 'cart__pay-note', text: 'You enter your card on Authorize.Net\'s secure form.' })]);
    if (window.ResizeObserver) new ResizeObserver(fitPay).observe(payboxEl); // it grows with the robot-check box, a message, the steps
    return [whenEl, formEl, payboxEl];
  }
  // The Pay area is stuck to the bottom of the cart page: a field that takes focus is scrolled to clear it.
  function fitPay() {
    var body = panelEl && panelEl.querySelector('.cart__panel-body');
    if (body && payboxEl) body.style.scrollPaddingBottom = payboxEl.offsetHeight + 'px';
  }
  // The cart page closed, and the Turnstile box with it: a run still going could never answer, so it
  // is settled now (a pre-run then leaves no token). A times request in flight is dropped and the
  // times load again when the cart opens.
  function leftCart() {
    clearTimeout(reload); reload = null;
    shown = ''; reveal = false;
    if (timesLoading) { timesSeq++; timesLoading = false; times = null; }
    if (turnstileToken.pending) turnstileToken.pending.done(null);
  }

  // ---------- robot check (Turnstile), loaded on first need ----------
  // Every run settles: a token, or a failure after an error, Turnstile's own timeout, or 20 s without
  // an answer, loading Cloudflare's script included (unless Cloudflare asks the guest to tap the box).
  // Each run gets its own widget, and only the newest run may answer: starting a run settles the one
  // before it as failed, so an answer from a run the page gave up on is dropped, never used.
  var TS_WAIT = 20000, tsScript = null, ts = null, asking = false;
  var ASK = 'Tap the check box to confirm you are not a robot.';
  function loadTurnstile() { // one load, shared by every run
    if (!tsScript) tsScript = new Promise(function (ok, fail) {
      var s = el('script', { src: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', async: true });
      s.onload = ok; s.onerror = function () { tsScript = null; fail(); };
      document.head.appendChild(s);
    });
    return tsScript;
  }
  function turnstileToken() {
    return new Promise(function (resolve, reject) {
      var timer, run = {
        done: function (t) {
          if (turnstileToken.pending !== run) return;
          turnstileToken.pending = null; clearTimeout(timer);
          if (asking) { asking = false; tsBox.removeAttribute('data-asking'); if (sayEl.textContent === ASK) say(''); }
          if (t) resolve(t); else reject(new Error('turnstile'));
        }
      };
      if (turnstileToken.pending) turnstileToken.pending.done(null); // an older run never hangs
      turnstileToken.pending = run;
      timer = setTimeout(function () { run.done(null); }, TS_WAIT);
      var mine = function (fn) { return function (x) { if (turnstileToken.pending === run) fn(x); }; };
      var go = function () {
        if (turnstileToken.pending !== run) return; // given up while the script loaded
        if (ts != null) try { window.turnstile.remove(ts); } catch (e) {}
        ts = window.turnstile.render(tsBox, { sitekey: menu.turnstileSiteKey, execution: 'execute', appearance: 'interaction-only',
          callback: mine(function (t) { run.done(t); }),
          'error-callback': mine(function () { run.done(null); }), 'expired-callback': mine(function () { run.done(null); }),
          'timeout-callback': mine(function () { run.done(null); }),
          'before-interactive-callback': mine(function () {
            clearTimeout(timer); asking = true; tsBox.setAttribute('data-asking', 'true');
            // No scrolling: the box is in the Pay area, stuck to the bottom of the cart page, so it is always in view
            // (a scroll here would also fight the room fitPay keeps clear above that area).
            say(ASK);
          }) });
        window.turnstile.execute(ts);
      };
      (window.turnstile ? Promise.resolve() : loadTurnstile()).then(go, function () { run.done(null); });
    });
  }

  // ---------- the robot check before Pay ----------
  // Checkout needs a fresh Turnstile token. The pre-run gets it once the
  // cart is open and a time is picked, so it is ready when the card form answers. held: its answer,
  // good for 4.5 min (Turnstile keeps a token 5) and used once. prerun: the pre-run still going.
  var TOKEN_AGE = 270000, held = null, prerun = null;
  function fresh() { return !!held && Date.now() - held.at < TOKEN_AGE; }
  function prerunTs() {
    if (screen !== 'cart' || !start || prerun || fresh() || locked()) return; // locked: checkout's own takeToken owns the widget
    held = null;
    prerun = turnstileToken().then(function (t) { return t; }, function () { return null; }).then(function (t) {
      prerun = null;
      if (t) held = { token: t, at: Date.now() }; // dropped or failed: no token, takeToken runs fresh
    });
  }
  // The token for one checkout: the pre-run's while it is under 4.5 min old, else a fresh run. A
  // pre-run still going is waited for (its own 20 s limit applies); if it ends without a token, a
  // fresh run follows. Either way the token is used once.
  function takeToken() {
    var use = function () { var t = fresh() ? held.token : null; held = null; return t; };
    var t = use();
    if (t) return Promise.resolve(t);
    if (prerun) return prerun.then(function () { return use() || turnstileToken(); });
    return turnstileToken();
  }

  // ---------- Pay: Authorize.Net's hosted card form ----------
  // The form's answer goes to window.cartCardResponse (data-responseHandler), which posts the checkout.
  var acceptBtn = null;
  function openCardForm() {
    if (acceptBtn) { acceptBtn.click(); return; }
    acceptBtn = el('button', { type: 'button', class: 'AcceptUI', hidden: true, 'data-billingAddressOptions': '{"show":false,"required":false}',
      'data-apiLoginID': menu.payment.loginId, 'data-clientKey': menu.payment.clientKey, 'data-acceptUIFormBtnTxt': 'Pay',
      'data-acceptUIFormHeaderTxt': 'Card details', 'data-paymentOptions': '{"showCreditCard":true,"showBankAccount":false}',
      'data-responseHandler': 'cartCardResponse' });
    root.appendChild(acceptBtn);
    var s = el('script', { src: menu.payment.env === 'production' ? 'https://js.authorize.net/v3/AcceptUI.js' : 'https://jstest.authorize.net/v3/AcceptUI.js', charset: 'utf-8' });
    s.onload = function () { setTimeout(function () { acceptBtn.click(); }, 50); };
    s.onerror = function () { acceptBtn.remove(); acceptBtn = null; busy = false; paintPay(); say('The card form did not load. Please try again.', 'error'); };
    document.body.appendChild(s);
  }
  function pay() {
    if (busy || locked() || !ready()) return;
    if (!formEl.reportValidity()) return;
    busy = true; order = null; paintPay();
    if (!asking) say('');
    track('cart_details', null, true); // autofill can fill the fields with no input event: counted here at the latest
    track('cart_pay_form', null, true);
    prerunTs(); // no token yet, or an old one: get one while the card is typed
    openCardForm();
    // The hosted form has no "closed" event: Pay works again after a short wait.
    setTimeout(function () { if (busy && !order) { busy = false; paintPay(); } }, 4000);
  }

  // ---------- checkout: one order per card-form answer, live progress, the outcome ----------
  // An order is { id, t0, charged, booked, of, lost, tries, resumed, sent, missed, done, timer }. Its id
  // is kept in sessionStorage (cart-order, 30 min), so a refresh asks the Worker about it and never pays
  // again; `sent: 1` is added just before the checkout POST goes out (an older value without it reads
  // as not sent). From the card form's answer until the outcome is handled the cart is locked: a times
  // reload or a robot-check run could otherwise start under the order, or the cart change under a paid order.
  function locked() { return paying || !!ended; }
  function remember(id, sent) {
    var v = { id: id, spa: SPA, at: Date.now() };
    if (sent) v.sent = 1;
    try { sessionStorage.setItem('cart-order', JSON.stringify(v)); } catch (e) {}
  }
  function forget() { try { sessionStorage.removeItem('cart-order'); } catch (e) {} }
  function savedOrder() {
    try { var o = JSON.parse(sessionStorage.getItem('cart-order')); return o && o.spa === SPA && Date.now() - o.at < 30 * 60000 ? o : null; } catch (e) { return null; }
  }
  function unconfirmed() { return 'We could not confirm your order yet. Please do not pay again. Call us' + (menu.phone ? ' at ' + menu.phone : '') + '.'; }
  // Appointments in the cart until the Worker says (`of`): one per person on a per-person line, one
  // for each couples, couples combo or 4-hand line.
  function appointments() { return lines.reduce(function (n, l) { return n + (exact(kindOf(l.kind)) ? 1 : l.qty); }, 0); }

  // The steps follow the Worker: "Confirming your time" until the card is charged (a 404 or
  // charged:false keeps it: the order may not be saved yet), then "Card approved" and "Booking
  // appointment k of N". booked only goes up: during a reversal the Worker's count falls.
  // The promise is on the high side on purpose: real orders took 6 s for one appointment and 11.6 s for two, about 3 s more each.
  function progress(r) {
    var o = order;
    if (r && r.pending && r.charged) {
      o.charged = true;
      o.booked = Math.max(o.booked, r.booked || 0);
      if (r.of) o.of = r.of;
    }
    var n = o.of || appointments() || 1, k = Math.min(o.booked + 1, n), on = o.charged, secs = 5 + 5 * n;
    var steps = [[on ? 'Time confirmed' : 'Confirming your time', on ? 'done' : 'active'], ['Card approved', on ? 'done' : 'todo'],
      ['Booking appointment ' + k + ' of ' + n, on ? 'active' : 'todo']];
    if (!progEl) {
      stepsEl = el('ol', { class: 'cart__progress', 'aria-label': 'Order progress', 'aria-live': 'polite' },
        steps.map(function () { return el('li', { class: 'cart__step' }); }));
      fillEl = el('span', { class: 'cart__meter-fill' });
      workTitleEl = el('h3', { class: 'cart__working-title' });
      workNoteEl = el('p', { class: 'cart__working-note' });
      progEl = el('div', { class: 'cart__working' }, [workTitleEl,
        start ? el('p', { class: 'cart__working-when', text: longDay(day) + ' at ' + timeLabel(start) }) : null,
        el('div', { class: 'cart__meter', 'aria-hidden': 'true' }, [fillEl]), stepsEl, workNoteEl]);
    }
    if (!progEl.parentNode && payboxEl) payboxEl.insertBefore(progEl, payboxEl.firstChild); // above the robot-check box, which stays usable
    workTitleEl.textContent = n > 1 ? 'Booking your ' + n + ' appointments' : 'Booking your appointment';
    workNoteEl.textContent = (o.t0 != null && performance.now() - o.t0 > secs * 1500 ? 'Taking a little longer than usual.' : 'About ' + secs + ' seconds.') + ' Please keep this page open.';
    var share = on ? 0.5 + 0.45 * (o.booked + 0.7) / n : 0.42, fill = fillEl;
    setTimeout(function () { fill.style.transform = 'scaleX(' + share.toFixed(3) + ')'; }, 30); // after the first paint, so it moves
    steps.forEach(function (s, i) { // only what changed, so a screen reader hears each change once
      var li = stepsEl.children[i];
      if (li.textContent !== s[0]) li.textContent = s[0];
      if (li.getAttribute('data-state') === s[1]) return;
      li.setAttribute('data-state', s[1]);
      if (s[1] === 'active') li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
  }
  // The browser asks before a refresh or close while an order runs. Harmless if they go ahead: a refresh picks the order back up.
  function stayHere(e) { e.preventDefault(); e.returnValue = ''; }
  function dropProgress() {
    window.removeEventListener('beforeunload', stayHere);
    if (progEl && progEl.parentNode) progEl.parentNode.removeChild(progEl);
    progEl = null;
  }
  // Lock the cart and show the first step at once, so the page never looks frozen (takeToken() can
  // wait up to ~40 s on the robot check).
  function begin(o) {
    o.charged = false; o.booked = 0; o.tries = 0; o.missed = 0;
    order = o; paying = busy = true;
    window.addEventListener('beforeunload', stayHere);
    screen = 'cart'; // the steps are on the cart page: they must never start off screen
    paint();
    progress();
    if (panelEl && !panelEl.contains(document.activeElement)) panelEl.focus({ preventScroll: true });
  }

  // Status checks for the open order: every 700 ms while the page waits for its checkout's answer, every
  // 2.5 s once that answer is lost or says pending, 9 at most (about 20 s), then "do not pay again". An
  // answer that has not come by CHECKOUT_WAIT_MS is lost. While the page waits for the answer the checks
  // only move the steps and the answer decides: a status can be a passing state (during a reversal it
  // reads pending until the refund lands, then reversed).
  // After a refresh (resumed), a 404 for an order whose POST never went out means nothing was charged.
  // One whose POST went out may still be on its way (the Worker saves it within about a second of
  // receiving it), so its 404s are checked again every 700 ms for about 10 s, still locked, before
  // the cart comes back. Any 200 answer means the Worker has it: from then on a 404 never ends it.
  var GRACE = 14;
  function poll(o, wait) {
    o.timer = setTimeout(function () {
      if (o !== order || o.done) return;
      api('/api/cart/order/' + o.id).then(function (r) {
        if (o !== order || o.done) return;
        if (r.status === 404 && o.resumed) return o.sent && ++o.missed <= GRACE ? poll(o, 700) : settle({ nothing: true });
        if (r.status === 200) o.resumed = false;
        if (o.lost && r.status === 200 && !r.pending && (r.ok || r.message)) return settle(r);
        progress(r);
        next(o);
      }, function () { if (o === order && !o.done) next(o); });
    }, wait);
  }
  function next(o) {
    if (o.lost && ++o.tries > 8) return settle({ unconfirmed: true });
    poll(o, o.lost ? 2500 : 700);
  }
  // Ends the wait past CHECKOUT_WAIT_MS as unconfirmed after LATE_WAIT_MS, in case a status check hangs as the checkout
  // did. A timer more than 2 s late means the page was asleep (a locked phone, another app, the back-forward cache):
  // timers stop there, the status checks' own too, and both run on waking, so a check has only just gone out and its
  // answer may say paid. So LATE_WAIT_MS starts over; the count of checks does not. Date.now() counts the time asleep;
  // performance.now() can stop while a phone sleeps.
  function lateCap(o) {
    var at = Date.now();
    setTimeout(function () {
      if (o !== order) return;
      if (Date.now() - at > LATE_WAIT_MS + 2000) return lateCap(o);
      settle({ unconfirmed: true });
    }, LATE_WAIT_MS);
  }

  // Where an answer leads. Paid, held, unclear or unconfirmed: the cart is cleared and Pay stays off,
  // because a kept cart would invite a second charge (staff may still approve a held one). Anything
  // else charged nothing, or was reversed: back to the cart as it was, with the Worker's message.
  // Unconfirmed (the status checks ran out) keeps the saved order id: a refresh within its 30 min checks it again.
  function settle(r) {
    var o = order;
    if (!o || o.done) return;
    if (r.pending) { o.lost = true; progress(r); return; } // still running: the status checks carry on
    o.done = true; clearTimeout(o.timer);
    if (r.ok && r.thankYouUrl) return thank(o, r.thankYouUrl);
    // Why an order ended without a booking, as a group: held, unclear, reversed, or the Worker's stage name.
    if (!r.nothing && !r.ok && !r.paid) track('cart_pay_refused', { reason: r.held ? 'held' : r.uncertain || r.duplicate || r.unconfirmed ? 'unclear' : r.reversed ? 'reversed' : /^[a-z_]{1,20}$/.test(r.stage || '') ? r.stage : 'other' });
    if (!r.unconfirmed) forget();
    if (r.ok || r.paid || r.held || r.uncertain || r.duplicate || r.unconfirmed) return stop(r.unconfirmed || !r.message ? unconfirmed() : r.message, r.paid ? 'notice' : 'error');
    var refill = r.stage === 'time' || !!r.reversed; // that time is gone: reload the times, keep the message
    if (refill) { start = null; save(); }
    order = null; paying = busy = false;
    dropProgress();
    paint();
    if (refill || times == null) loadTimes(true);
    if (r.stage === 'price') reloadMenu();
    var msg = r.nothing ? '' : r.message || '';
    say(msg, msg && (r.reversed ? 'notice' : 'error'));
  }
  // Paid and booked: clear the cart and the saved order, send the page's own time (card form answer to
  // the redirect) beside the Worker's stage times, then go to the thank-you page. Back may bring this
  // page out of the back-forward cache still locked on the paid order: then it reloads, fresh.
  function thank(o, url) {
    try { sessionStorage.removeItem(KEY); } catch (e) {}
    forget();
    if (o.t0 != null) { // a resumed order has no start time on this page
      var ms = Math.max(1, Math.round(performance.now() - o.t0));
      try { navigator.sendBeacon(API + '/api/cart/order/' + o.id + '/timing', new Blob([JSON.stringify({ pageMs: ms })], { type: 'text/plain' })); } catch (e) {}
      if (window.console && console.info) console.info('cart timing page ' + ms + ' ms');
    }
    window.addEventListener('pageshow', function (e) { if (e.persisted) location.reload(); });
    window.removeEventListener('beforeunload', stayHere);
    if (fillEl) fillEl.style.transform = 'scaleX(1)';
    // The thank-you page takes the cart's own Back entry, so Back from it comes to /book once, not twice.
    if (backAt > 0) location.replace(url); else location.href = url;
  }
  // The order ended without a booking we can confirm: clear the cart and its storage, keep the message
  // (it is also the cards' notice if the cart is closed), and leave Pay off for this page.
  function stop(msg, kind) {
    ended = notice = msg;
    lines = []; start = null;
    try { sessionStorage.removeItem(KEY); } catch (e) {}
    order = null; paying = busy = false; // busy too: closing the cart is refused while it is on (Pay stays off, `ended`)
    dropProgress();
    paint();
    say(msg, kind);
  }
  // A refused total means this page's menu is out of date: load it again, so every price shown and
  // the next shownTotal come from the current menu. If an item in the cart left the menu, the old menu
  // stays (a refresh then drops that item with a notice) and the Worker's message says the total.
  function reloadMenu() {
    api('/api/cart/menu?spa=' + SPA).then(function (r) {
      if (!r.ok || locked()) return;
      var old = menu;
      r.phone = old.phone; menu = r;
      if (!lines.every(validLine)) { menu = old; return; }
      paint();
    }).catch(function () {});
  }

  // The ad click the guest landed with, sent with the order (2026-12-13). after-paint.js keeps the
  // landing's gclid / gbraid / wbraid and utm_* in localStorage "spa-click"; past 90 days (Google's
  // click window) it no longer counts. With no valid click id there, Google's own _gcl_aw cookie
  // (GCL.<seconds>.<gclid>) stands in, with its own time and nothing else. A click id is sent whole or
  // not at all. Known fields only; never throws; undefined when there is nothing.
  var CLICK_MAX_MS = 90 * 864e5, CLICK_ID = /^[A-Za-z0-9._~-]{1,256}$/;
  function clickAttribution() {
    try {
      var out = {}, rec = null, now = Date.now();
      try { rec = JSON.parse(localStorage.getItem('spa-click')); } catch (e) {}
      if (rec && typeof rec === 'object' && typeof rec.at === 'number' && now - rec.at < CLICK_MAX_MS) {
        ['gclid', 'gbraid', 'wbraid'].forEach(function (k) {
          if (typeof rec[k] === 'string' && CLICK_ID.test(rec[k])) out[k] = rec[k];
        });
        ['utm_source', 'utm_medium', 'utm_campaign', 'landing'].forEach(function (k) {
          if (typeof rec[k] === 'string' && rec[k]) out[k] = rec[k].slice(0, 200);
        });
        out.at = rec.at;
      }
      if (!out.gclid && !out.gbraid && !out.wbraid) {
        var m = /(?:^|;\s*)_gcl_aw=GCL\.(\d+)\.([A-Za-z0-9._~-]{1,256})(?:;|$)/.exec(document.cookie);
        if (m && now - m[1] * 1000 < CLICK_MAX_MS) return { gclid: m[2], src: 'gcl_aw', at: m[1] * 1000 };
      }
      return out.gclid || out.gbraid || out.wbraid || out.utm_source || out.utm_medium || out.utm_campaign ? out : undefined;
    } catch (e) { return undefined; }
  }

  // Authorize.Net's card form answers here (data-responseHandler). One answer, one order: the cart,
  // time and details are taken now, then the robot-check token, then one checkout.
  window.cartCardResponse = function (res) {
    var t0 = performance.now();
    if (locked()) return; // an order is already under way, or has ended
    if (!res || !res.opaqueData) {
      busy = false; paintPay();
      track('cart_pay_refused', { reason: 'card_form' });
      var m = res && res.messages && res.messages.message && res.messages.message[0];
      say(m && m.text ? m.text : 'Your card was not accepted. Please check it and try again.', 'error');
      return;
    }
    var o = { id: uid(), t0: t0 }, f = formEl.elements;
    var body = { orderId: o.id, spa: SPA, cart: toWorker(), start: start, shownTotal: cartTotal(),
      customer: { name: f.name.value, phone: f.phone.value, email: f.email.value }, opaqueData: res.opaqueData,
      attribution: clickAttribution() };
    remember(o.id);
    begin(o);
    track('cart_pay_sent');
    if (!asking) say('');
    takeToken().then(function (token) {
      if (o !== order) return;
      body.turnstileToken = token;
      poll(o, 700);
      remember(o.id, true); // from here a refresh must allow for the POST arriving late
      api('/api/cart/checkout', { method: 'POST', body: body, wait: CHECKOUT_WAIT_MS }).then(function (r) {
        if (o !== order || o.done) return;
        // An answer the page cannot read, or a server error that is not one of checkout's own replies,
        // may come after the charge: the status checks find out what happened.
        if ((!r.ok && !r.message) || (r.status >= 500 && !r.stage)) { o.lost = true; return; }
        settle(r);
      }, function (e) {
        if (o !== order) return;
        // No answer, or none within CHECKOUT_WAIT_MS (the order may still finish on the Worker): the status checks
        // decide, still locked, and the checkout is never re-sent. Past the limit lateCap ends it if they hang too.
        o.lost = true;
        if (e && e.timedOut) lateCap(o);
      });
    }, function () { // the robot check did not finish, so the order was never sent
      if (o === order) settle({ stage: 'robot', message: 'The robot check did not finish, so nothing was charged. Tap Pay and book to try again.' });
    });
  };
  // After a refresh mid-payment (or a tab reopened within 30 min): ask about the saved order.
  function resume(saved) {
    screen = 'cart';
    begin({ id: saved.id, t0: null, lost: true, resumed: true, sent: !!saved.sent });
    if (panelEl) panelEl.focus({ preventScroll: true });
    poll(order, 0);
  }

  // ---------- the cards and the cart bar ----------
  function peopleLabel(n) { return n + (n === 1 ? ' person' : ' people'); }
  function noticeEl() { return el('p', { class: 'cart__notice', role: 'status' }, withPhone(notice)); }
  // The root keeps its children in this order: cards, cart bar, cart page, Add panel.
  function place(node) { root.insertBefore(node, sheetEl && sheetEl.parentNode === root ? sheetEl : null); }
  function cards() {
    return el('div', { class: 'cart__cards' }, menu.kinds.filter(function (k) { return !k.under; }).map(function (k) {
      // A tap anywhere on the card does what its Add button does. The button stays the one Tab stop and does nothing when off.
      return el('div', { class: 'cart__card', 'data-kind': k.kind, on: { click: function (e) {
        var add = e.currentTarget.querySelector('.cart__card-add');
        if (add && !add.disabled && !add.contains(e.target)) add.click();
      } } }, [el('span', { class: 'cart__card-photo', 'aria-hidden': 'true' }),
        el('div', { class: 'cart__card-info' }, [
          el('h3', { class: 'cart__card-name', text: k.name })].concat(cardNote(k) ? [el('p', { class: 'cart__card-note', text: cardNote(k) })] : [], [
          el('p', { class: 'cart__card-meta' }, [
            el('span', { class: 'cart__card-from', text: 'From ' + money(cardFrom(k)) }),
            el('span', { class: 'cart__card-sub', text: minutesRange(cardMinutes(k)) })])])),
        el('button', { type: 'button', class: BTN + ' cart__card-add', 'aria-label': 'Add ' + k.name, text: 'Add', disabled: locked() || !canAdd(k), on: { click: function () { openSheet(k.kind); } } })]);
    }));
  }
  function paintCards() {
    var onCards = screen === 'cards';
    inner.textContent = '';
    [el('h2', { class: 'cart__title', tabindex: '-1', text: 'Book one or more massages' }), // tabindex: the place focus goes when nothing else on the cards can take it
      el('p', { class: 'cart__lead', text: 'Add each massage to your cart. Pay once for everyone.' }),
      onCards && notice ? noticeEl() : null
    ].concat(onCards ? limitEls() : [], [
      cards()
    ]).forEach(function (n) { if (n) inner.appendChild(n); });
  }
  // "View cart (N people) · $total": only while the cart is closed and has lines.
  function paintBar() {
    if (barEl && barEl.parentNode) barEl.parentNode.removeChild(barEl);
    barEl = null;
    if (screen === 'cart' || !lines.length) return;
    barEl = el('button', { type: 'button', class: 'cart__bar', text: 'View cart (' + peopleLabel(peopleIn(lines, -1)) + ') · ' + money(cartTotal()), on: { click: function () { openCart('.cart__bar'); } } });
    place(barEl);
  }

  // ---------- the cart page ----------
  function lineTitle(l) {
    var k = kindOf(l.kind), g = l.guests[0];
    return (l.kind === 'single' && g.style ? (menu.styleNames[g.style] || g.style) + ' ' : '') + k.name + (l.qty > 1 ? ' × ' + l.qty : '');
  }
  // What a line shows under its title. Every amount comes from priceLine (nothing is priced here). With no extras
  // the title's price is the whole story, so the first row carries no amount of its own.
  // Rows without an amount only say what was chosen: a couples format other than Massage (the title
  // says Massage), combo picks, a guest's style (the title already names a single massage's style),
  // each in its guest's turn.
  function lineRows(line, pl) {
    var k = kindOf(line.kind), q = line.qty, xq = q > 1 ? ' × ' + q : '', two = line.guests.length > 1;
    var rows = [{ label: pl.rows[0].label + (exact(k) ? (line.kind === 'fourhand' ? ', 2 therapists' : ', 2 guests') : xq), amount: pl.rows.length > 1 ? pl.rows[0].amount : null }];
    if (line.format && line.format !== 'massage') rows.push({ label: partName(line.format) });
    // A package of all three is named by its title. The Couples card's one choice for both is one row, with no guest rows of its own.
    var allThree = k.picks && k.pickCount === k.picks.length;
    var shared = !allThree && k.under && line.guests.every(function (g) { return g.picks.join() === line.guests[0].picks.join(); });
    if (shared) rows.push({ label: line.guests[0].picks.map(partName).join(' + ') });
    line.guests.forEach(function (g, i) {
      var who = two ? 'Guest ' + (i + 1) + ' · ' : '', said = shared || allThree;
      if (!said && g.picks && g.picks.length) { rows.push({ label: who + g.picks.map(partName).join(' + ') }); said = true; }
      if (getsMassage(line, g)) {
        if (g.style === 'deep') said = true;
        else if (two || line.kind !== 'single') { rows.push({ label: who + (menu.styleNames[g.style] || g.style) }); said = true; }
      }
      // Guests of a couples line are always listed: a guest with nothing to say (Head Spa or Foot
      // format, no extras) gets a bare "Guest N". A Deep Tissue guest is named by the surcharge row.
      if (two && !said) rows.push({ label: 'Guest ' + (i + 1) });
      pl.rows.forEach(function (r) { if (r.guest === i) rows.push({ label: r.label + xq, amount: r.amount, was: r.was, plus: true }); });
    });
    return rows;
  }
  function rowEl(r) {
    var amt = r.amount == null ? null : !r.amount && r.was ? el('span', { class: 'cart__row-amt' }, wasFree(r.was))
      : el('span', { class: 'cart__row-amt', text: (r.plus ? '+' : '') + money(r.amount) });
    return el('div', { class: 'cart__row' }, [el('span', { class: 'cart__row-label', text: r.label }), amt ? ' ' : null, amt]);
  }
  function setQty(i, n) {
    if (locked()) return;
    var l = lines[i];
    n = Math.max(1, Math.min(n, qtyMax(kindOf(l.kind), i)));
    if (n === l.qty) return;
    l.qty = n;
    cartChanged();
  }
  function removeLine(i) {
    if (locked()) return;
    lines.splice(i, 1);
    cartChanged(); // paint() closes the cart page when the last line goes
  }
  function lineEl(l, i) {
    var k = kindOf(l.kind), pl = priceLine(l), name = lineTitle(l), off = locked(), foot = [
      el('button', { type: 'button', class: 'cart__line-edit', 'data-line': i, 'aria-label': 'Edit ' + name, text: 'Edit', disabled: off, on: { click: function () { openSheet(i); } } }),
      el('button', { type: 'button', class: 'cart__line-remove', 'data-line': i, 'aria-label': 'Remove ' + name, text: 'Remove', disabled: off, on: { click: function () { removeLine(i); } } })];
    if (perPerson(k)) foot.push(el('div', { class: 'cart__line-qtybox', role: 'group', 'aria-label': 'How many people' }, [
      el('button', { type: 'button', class: 'cart__line-minus', 'data-line': i, 'aria-label': 'One fewer person', disabled: off || l.qty <= 1, on: { click: function () { setQty(i, l.qty - 1); } } }),
      el('span', { class: 'cart__line-qty', text: String(l.qty) }),
      el('button', { type: 'button', class: 'cart__line-plus', 'data-line': i, 'aria-label': 'One more person', disabled: off || l.qty >= qtyMax(k, i), on: { click: function () { setQty(i, l.qty + 1); } } })]));
    return el('div', { class: 'cart__line', 'data-line': i }, [
      el('div', { class: 'cart__line-head' }, [el('h3', { class: 'cart__line-title', text: name }), ' ', el('span', { class: 'cart__line-total', text: money(pl.total) })]),
      el('div', { class: 'cart__rows' }, lineRows(l, pl).map(rowEl)),
      el('div', { class: 'cart__line-foot' }, foot)]);
  }
  function sumRow(cls, label, amount) {
    return el('p', { class: cls }, [el('span', { class: 'cart__sum-label', text: label }), ' ', el('span', { class: 'cart__sum-amt', text: money(amount) })]);
  }
  // The whole page: lines, "Add another massage", totals, then the time, details and Pay sections at
  // the end of .cart__panel-body. While the cart is open the page stays: each redraw rebuilds the
  // order part (.cart__order) and updates the rest in place, so a typed field keeps its focus.
  function paintPanel() {
    if (screen !== 'cart') {
      if (panelEl) {
        var held = panelEl.contains(document.activeElement); // the last line removed, an ended order closed: focus must not fall to the page
        if (panelEl.parentNode) panelEl.parentNode.removeChild(panelEl);
        panelEl = null;
        leftCart();
        if (held) focusBack(cartFrom);
      }
      return;
    }
    var a = document.activeElement, had = !!panelEl && panelEl.contains(a), key = had && a.tagName === 'BUTTON' ? keyOf(a) : '';
    if (!panelEl) {
      orderEl = el('div', { class: 'cart__order' });
      // A tap on the dimmed page beside the panel (wide screens) lands on the panel's own box and closes it.
      panelEl = el('div', { class: 'cart__panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Your cart', tabindex: '-1',
        on: { click: function (e) { if (e.target === panelEl) closeCart(); } } }, [
        trap('start'),
        el('div', { class: 'cart__panel-head' }, [
          el('h2', { class: 'cart__panel-title', text: 'Your cart' }),
          el('button', { type: 'button', class: 'cart__panel-close', 'aria-label': 'Close cart', on: { click: function () { closeCart(); } } })]),
        el('div', { class: 'cart__panel-body' }, [orderEl].concat(checkoutEls())),
        trap('end')]);
      place(panelEl);
      fitPay();
    }
    orderEl.textContent = '';
    // An ended order leaves only its message and Pay, off: no lines, times or details.
    if (!ended) [notice ? noticeEl() : null,
      el('div', { class: 'cart__lines' }, lines.map(lineEl)),
      el('button', { type: 'button', class: 'cart__more', text: 'Add another massage', disabled: locked(), on: { click: function () { closeCart(true); } } })
    ].concat(limitEls(), [
      el('div', { class: 'cart__sum' }, [sumRow('cart__total', 'Total today (' + peopleLabel(peopleIn(lines, -1)) + ')', cartTotal())])
    ]).forEach(function (n) { if (n) orderEl.appendChild(n); });
    whenEl.hidden = formEl.hidden = !!ended;
    panelEl.querySelector('.cart__panel-close').disabled = paying; // the progress stays in view until the order is settled
    panelEl.setAttribute('data-paying', paying ? '1' : '0');
    paintWhen();
    paintPay();
    if (had && !panelEl.contains(document.activeElement)) refocus(panelEl, key);
  }
  // Opening the page loads the times when there are none yet (first open: today, or the next day
  // with times), and starts the robot check when a time is already picked (after a refresh).
  // from: the control that opened the cart (a selector), so Escape and Close can give focus back to it.
  function openCart(from) {
    if (screen !== 'cart') cartFrom = from || '';
    screen = 'cart';
    paint();
    if (panelEl) panelEl.focus({ preventScroll: true });
    if (times == null && !reload && !timesLoading) loadTimes();
    prerunTs();
  }
  // toCards: Add another massage, which goes on to the service cards; otherwise focus goes back to the opener.
  function closeCart(toCards) {
    if (paying || busy || cardFormOpen()) return; // the card form is open, or a payment is under way: the cart stays
    screen = 'cards';
    paint();
    focusBack(toCards === true ? '' : cartFrom);
  }
  // Redraw everything that shows the cart. An empty cart has no page to show, unless an order is
  // running or has ended (its progress or message is on that page).
  function paint() {
    if (screen === 'cart' && !lines.length && !locked()) screen = 'cards';
    paintCards();
    paintBar();
    paintPanel();
    root.setAttribute('data-screen', screen);
    syncLock();
    // After the lock, so a scroll position being saved or put back is never clamped by a page that just got shorter.
    document.body.classList.toggle('cart-has-bar', lines.length > 0);
  }
  function build() {
    root.textContent = '';
    inner = el('div', { class: 'cart__inner' });
    root.appendChild(inner);
    root.hidden = false;
    paint();
  }

  // ---------- start ----------
  // The stylesheet comes in before the cards are drawn, so they never show unstyled and then jump (a
  // layout shift). One that fails, or takes over 4 s, no longer holds the cart back.
  function styled() {
    var link = document.querySelector('link[href="' + CSS + '"]');
    if (!link) { link = el('link', { rel: 'stylesheet', href: CSS }); document.head.appendChild(link); }
    return link.sheet ? Promise.resolve() : new Promise(function (ok) {
      link.addEventListener('load', ok); link.addEventListener('error', ok); setTimeout(ok, 4000);
    });
  }
  // The page's old calendar is the backup: it takes over when the cart is switched off or the Worker cannot be reached.
  function useCalendar() {
    root.hidden = true;
    if (window.__showCalendar) window.__showCalendar();
  }
  // Service pages link to /book?service=<slug>, some with &len= and &style=. The link opens that massage's Add panel,
  // ready to add. [kind, style]. Slugs on elitespautah.com and jmassageslc.com; any other value just shows the cards.
  var SERVICE_LINKS = {
    single: ['single'], 'swedish-massage': ['single', 'swedish'], 'deep-tissue-massage': ['single', 'deep'], 'sports-massage': ['single', 'sports'],
    'ashiatsu-massage': ['single', 'ashiatsu'], 'shiatsu-massage': ['single', 'shiatsu'], 'individual-massage': ['single'], 'chair-massage': ['single'],
    prenatal: ['prenatal'], 'prenatal-massage': ['prenatal'], couples: ['couples'], 'couples-massage': ['couples'], 'couples-spa': ['couplesCombo'],
    '4hand': ['fourhand'], '4-hands-massage': ['fourhand'], 'head-spa-massage': ['headspa'], 'foot-reflexology-massage': ['reflex'], 'spa-combo': ['combo'],
    'head-to-toes': ['toes'], 'couples-head-to-toes': ['couplesToes']
  };
  function openLinkedService() {
    var q = new URLSearchParams(location.search), to = SERVICE_LINKS[q.get('service')], k = to && kindOf(to[0]);
    if (!k) return;
    openSheet(k.kind);
    if (!draft) return;
    var len = Number(q.get('len')), style = to[1] || q.get('style');
    if (k.minutes.indexOf(len) >= 0) draft.minutes = len;
    if (k.kind === 'single' && k.styles.indexOf(style) >= 0) draft.guests[0].style = style;
    renderSheet();
  }
  function startCart() {
    var css = styled();
    api('/api/cart/menu?spa=' + SPA, { wait: MENU_WAIT_MS, abort: true }).then(function (r) { return css.then(function () { return r; }); }).then(function (r) {
      if (!r.ok) { useCalendar(); return; }
      menu = r; menu.phone = root.getAttribute('data-phone') || '';
      // Test hook for the browser harness (on the element, never a global).
      root.__cart = {
        price: function (ls) { return { lines: ls.map(function (l) { return priceLine(l).total; }), total: sumLines(ls) }; },
        state: function () { return lines; },
        draft: function () { return draft; },
        openSheet: openSheet,
        closeSheet: closeSheet,
        toWorker: toWorker,
        validLine: validLine,
        when: function () { return { day: day, start: start }; },
        takeToken: takeToken,
        prerun: function () { return { held: fresh(), pending: !!prerun }; }
      };
      restore();
      document.addEventListener('keydown', onKey);
      backAt = Math.max(depthOf(history.state), 0); // after a reload: the entry the page is on now
      window.addEventListener('popstate', onPop);
      build();
      track('cart_open', null, true);
      var saved = savedOrder();
      if (saved) resume(saved); else openLinkedService();
    }).catch(useCalendar);
  }

  if (document.querySelector('script[src*="/after-paint.js"]')) (window.__afterPaint = window.__afterPaint || []).push(startCart);
  else startCart();
})();
