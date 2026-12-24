// ---------------------------------------------------------------------------
// PICK UP N GO — app bootstrap + hash router
// ---------------------------------------------------------------------------
import { Store } from './store.js';
import { Cart } from './cart.js';
import { $, money } from './utils.js';
import { icon, toast, closeAllModals } from './ui.js';
import { initPWA } from './pwa.js';
import { startOrderWatcher, pushOrderStatus, refreshSubscription } from './push.js';
import * as C from './views/customer.js';
import { admin } from './views/admin.js';
import { staff } from './views/staff.js';
import { orderTV } from './views/order-tv.js';
import { initCustomerDrawer, syncCustomerDrawer } from './views/customer-drawer.js';
import { startAutoPrint } from './printer.js';
import { awardLoyalty } from './loyalty.js';

const routes = [
  [/^(home)?$/, C.home],
  [/^welcome$/, C.welcome],
  [/^table\/([^/]+)$/, C.table],
  [/^menu$/, C.catalog],
  [/^item\/([^/]+)$/, C.item],
  [/^cart$/, C.cart],
  [/^checkout$/, C.checkout],
  [/^order\/([^/]+)$/, C.order],
  [/^orders$/, C.orders],
  [/^profile$/, C.profile],
  [/^login$/, C.login],
  [/^staff$/, staff],
  [/^(?:tv|kitchen)$/, orderTV],
  [/^admin(?:\/([a-z-]+))?$/, admin],
];

const appEl = $('#app');
const viewEl = $('#view');
const navEl = $('#bottom-nav');
let current = null;   // { view, ctx, hash }
let bgCurrent = null; // { view, ctx, hash, scrollY, root, dirty } mounted in #view
const sheetState = { open: false, closing: false, timer: null };

function getSheetWrap() {
  let el = document.getElementById('item-sheet');
  if (!el) {
    el = document.createElement('div');
    el.id = 'item-sheet';
    el.className = 'isheet-wrap';
    el.hidden = true;
    el.setAttribute('aria-hidden', 'true');
    appEl.insertAdjacentElement('afterend', el);
  }
  return el;
}

// After Add to Cart on an item sheet we glide the sheet down and step the
// page behind (Menu / Home / Table / etc.) forward — same filters, same scroll
// — and make that item glow so the customer sees where they left off.
let returnTo = null;      // { hash, scrollY } of the underlying page
let pendingReturn = null; // { hash, scrollY, id, at } used by the next render

function parseHash() {
  const raw = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
  const [path, qs = ''] = raw.split('?');
  const query = Object.fromEntries(new URLSearchParams(qs));
  return { path: path.replace(/\/$/, ''), query };
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

/**
 * Jump to a scroll position with no animation. The stylesheet sets
 * `html { scroll-behavior: smooth }` for in-page links, which would otherwise
 * make every route change / live refresh visibly glide.
 */
function jumpTo(y) {
  const root = document.documentElement;
  const prev = root.style.scrollBehavior;
  root.style.scrollBehavior = 'auto';
  window.scrollTo(0, y);
  root.style.scrollBehavior = prev;
}

let lastNavCount = null;

function navHTML(path) {
  const active = (p) => (path === p || (p === 'home' && path === '') ? 'on' : '');
  const count = Cart.count;
  const bump = lastNavCount !== null && count > lastNavCount; // pop the badge only when it goes up
  lastNavCount = count;
  return `<div class="nav-pill">
    <a href="#/home" class="${active('home')}" aria-label="Home">${icon.home}<span>Home</span></a>
    <a href="#/menu" class="${active('menu')}" aria-label="Menu">${icon.grid}<span>Menu</span></a>
    <a href="#/cart" class="nav-cart ${active('cart')}" aria-label="Cart, ${count} items">${icon.bag}${count ? `<i class="cart-badge${bump ? ' bump' : ''}">${count > 99 ? '99+' : count}</i>` : ''}</a>
    <a href="#/orders" class="${active('orders')}" aria-label="My orders">${icon.receipt}<span>Orders</span></a>
    <button type="button" class="${active('profile')}" data-cdrawer-open aria-controls="customer-drawer" aria-expanded="false" aria-label="Open menu">${icon.menu}<span>More</span></button>
  </div>`;
}

// ---------------------------------------------------------------------------
// Floating cart bar — always visible while the cart has items, on browsing
// pages (Home, Menu, Table). Hidden while the item sheet is open, on
// Cart/Checkout, and wherever a page already shows its own sticky CTA.
// ---------------------------------------------------------------------------
const FCART_VIEWS = new Set([C.home, C.catalog, C.table]);
const chevron = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
let fcartEl = null;
let lastCount = null;

function updateFloatingCart() {
  if (!fcartEl) {
    fcartEl = document.createElement('a');
    fcartEl.href = '#/cart';
    fcartEl.className = 'fcart';
    document.body.appendChild(fcartEl);
  }
  const count = Number(Cart.count) || 0;
  const inItemSheet = current?.view === C.item;
  const show = !!current && !inItemSheet && count > 0 && FCART_VIEWS.has(current.view) && !viewEl.querySelector('.sticky-cta');
  const body = document.body;
  body.classList.toggle('fcart-show', show);
  body.classList.toggle('fcart-nav', !navEl.hidden);
  fcartEl.setAttribute('aria-hidden', show ? 'false' : 'true');
  fcartEl.tabIndex = show ? 0 : -1;

  if (count > 0) {
    const total = money(Cart.totals().total);
    const label = `${count} item${count === 1 ? '' : 's'}`;
    fcartEl.setAttribute('aria-label', `View cart, ${label}, ${total}`);
    fcartEl.innerHTML = `
      <span class="fcart-ico">${icon.bag}<i>${count > 99 ? '99+' : count}</i></span>
      <span class="fcart-main">
        <small>Your cart · ${label}</small>
        <strong>${total}</strong>
      </span>
      <span class="fcart-go">View cart ${chevron}</span>`;
  }

  // Little "pop" whenever an item is added (deferred until the sheet steps forward if added from item sheet).
  if (!inItemSheet) {
    if (show && lastCount !== null && count > lastCount) {
      fcartEl.classList.remove('bump');
      void fcartEl.offsetWidth; // restart the animation
      fcartEl.classList.add('bump');
    }
    lastCount = count;
  }
}

function updateNav() {
  const chromeTarget = current?.view === C.item && bgCurrent ? bgCurrent : current;
  if (!chromeTarget) return;
  const show = chromeTarget.view.chrome === 'customer';
  navEl.hidden = !show;
  document.body.dataset.chrome = chromeTarget.view.chrome;
  if (show) navEl.innerHTML = navHTML(chromeTarget.ctx.path);
  syncCustomerDrawer(chromeTarget.ctx.path, chromeTarget.view.chrome);
  updateFloatingCart();
}

// ---------------------------------------------------------------------------
// Interactive drag-to-dismiss for the stacked Menu Item card sheet
// ---------------------------------------------------------------------------
function bindSheetGestures(wrap) {
  const backdrop = wrap.querySelector('.isheet-backdrop');
  const card = wrap.querySelector('.isheet-card');
  backdrop?.addEventListener('click', () => {
    if (sheetState.closing) return;
    current?.ctx?.back?.('#/menu');
  });
  if (!card) return;

  let active = false;
  let dragging = false;
  let fromHeader = false;
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let lastT = 0;
  let dy = 0;
  let vy = 0;

  const applyDrag = (offsetY) => {
    const clamped = offsetY < 0 ? offsetY * 0.14 : offsetY;
    const maxTravel = Math.max(280, window.innerHeight * 0.68);
    const p = Math.min(1, Math.max(0, clamped / maxTravel));
    const wide = window.innerWidth >= 720;
    const baseScale = wide ? 0.955 : 0.92;
    const scale = baseScale + (1 - baseScale) * p;
    const radius = (wide ? 26 : 22) * (1 - p);
    const yKeep = (1 - p).toFixed(3);

    card.style.transform = `translate3d(0, ${clamped.toFixed(1)}px, 0)`;
    if (backdrop) backdrop.style.opacity = (1 - p * 0.92).toFixed(3);
    appEl.style.transform = wide
      ? `translate3d(0, ${(14 * (1 - p)).toFixed(1)}px, 0) scale(${scale.toFixed(4)})`
      : `translate3d(0, calc((var(--safe-t) + 6px) * ${yKeep}), 0) scale(${scale.toFixed(4)})`;
    appEl.style.borderRadius = `${radius.toFixed(1)}px`;
  };

  const clearInlineDrag = () => {
    card.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';
    appEl.style.transform = '';
    appEl.style.borderRadius = '';
  };

  const finishDrag = (cancelled = false) => {
    if (!active) return;
    const wasDragging = dragging;
    active = false;
    dragging = false;
    if (!wasDragging) return;

    const shouldDismiss = !cancelled && (dy > 105 || (dy > 32 && vy > 0.55));
    if (shouldDismiss && !sheetState.closing) {
      current?.ctx?.back?.('#/menu');
    } else {
      document.body.classList.remove('isheet-dragging');
      void card.offsetWidth;
      clearInlineDrag();
    }
  };

  // Drag on the sheet grip / header bar (mouse + touch)
  card.addEventListener('pointerdown', (e) => {
    if (sheetState.closing || e.button > 0) return;
    const dragHead = e.target.closest('[data-sheet-drag]');
    if (!dragHead || e.target.closest('button, a, input, textarea, select')) return;
    active = true;
    dragging = false;
    fromHeader = true;
    startX = e.clientX;
    startY = lastY = e.clientY;
    lastT = performance.now();
    dy = 0;
    vy = 0;
    dragHead.setPointerCapture?.(e.pointerId);
  });
  card.addEventListener('pointermove', (e) => {
    if (!active || !fromHeader || sheetState.closing) return;
    const cx = e.clientX - startX;
    const cy = e.clientY - startY;
    if (!dragging) {
      if (Math.abs(cy) < 5) return;
      if (Math.abs(cx) > Math.abs(cy)) { active = false; return; }
      dragging = true;
      document.body.classList.add('isheet-dragging');
    }
    const now = performance.now();
    const dt = now - lastT;
    if (dt > 0) vy = (e.clientY - lastY) / dt;
    lastY = e.clientY;
    lastT = now;
    dy = cy;
    applyDrag(dy);
  });
  card.addEventListener('pointerup', () => { if (fromHeader) finishDrag(false); });
  card.addEventListener('pointercancel', () => { if (fromHeader) finishDrag(true); });

  // Pull down when the scrollable sheet body is at scrollTop === 0 (touch)
  card.addEventListener('touchstart', (e) => {
    if (sheetState.closing || e.touches.length !== 1) return;
    if (e.target.closest('[data-sheet-drag], .isheet-dock, [data-swipe], .h-scroll, textarea, input, select')) return;
    const scroller = card.querySelector('[data-sheet-scroll]');
    if ((scroller ? scroller.scrollTop : 0) > 2) return;
    const t = e.touches[0];
    active = true;
    dragging = false;
    fromHeader = false;
    startX = t.clientX;
    startY = lastY = t.clientY;
    lastT = performance.now();
    dy = 0;
    vy = 0;
  }, { passive: true });

  card.addEventListener('touchmove', (e) => {
    if (!active || fromHeader || sheetState.closing) return;
    const t = e.touches[0];
    const cx = t.clientX - startX;
    const cy = t.clientY - startY;
    const scroller = card.querySelector('[data-sheet-scroll]');
    if (!dragging) {
      if (scroller && scroller.scrollTop > 2) { active = false; return; }
      if (cy <= 8) {
        if (cy < -8 || Math.abs(cx) > 10) active = false;
        return;
      }
      if (Math.abs(cx) * 1.15 > cy) { active = false; return; }
      dragging = true;
      document.body.classList.add('isheet-dragging');
    }
    if (e.cancelable) e.preventDefault();
    const now = performance.now();
    const dt = now - lastT;
    if (dt > 0) vy = (t.clientY - lastY) / dt;
    lastY = t.clientY;
    lastT = now;
    dy = Math.max(0, cy);
    applyDrag(dy);
  }, { passive: false });

  card.addEventListener('touchend', () => { if (!fromHeader) finishDrag(false); }, { passive: true });
  card.addEventListener('touchcancel', () => { if (!fromHeader) finishDrag(true); }, { passive: true });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sheetState.open && !sheetState.closing && !document.querySelector('.modal-wrap')) {
    current?.ctx?.back?.('#/menu');
  }
});

/** Render the current route (fresh=true on navigation). */
function render(fresh = true, opts = {}) {
  const { path, query } = parseHash();
  let view = null;
  let params = [];
  for (const [re, v] of routes) {
    const m = path.match(re);
    if (m) { view = v; params = m.slice(1).filter((x) => x !== undefined); break; }
  }
  if (!view) { go('#/home'); return; }
  if (view === C.home && !localStorage.getItem('png_welcomed')) view = C.login;

  const goBack = (fallback = '#/menu') => {
    const target = returnTo || { hash: fallback, scrollY: 0 };
    pendingReturn = { hash: target.hash, scrollY: target.scrollY, at: Date.now() };
    go(target.hash);
  };
  const ctx = { path, query, params, go, back: goBack, refresh: (o) => render(false, o) };
  const hash = location.hash || '#/home';

  // -------------------------------------------------------------------------
  // 1. Opening or updating the Menu Item Card Stack Sheet (`#/item/:id`)
  //    The underlying page stays mounted in `#view` and steps back in space.
  // -------------------------------------------------------------------------
  if (view === C.item) {
    if (sheetState.timer) {
      clearTimeout(sheetState.timer);
      sheetState.timer = null;
    }
    const wasOpen = sheetState.open && !sheetState.closing;

    if (!bgCurrent) {
      // Direct entry to `#/item/:id`: mount Menu behind the sheet so the card stack has its backdrop page
      const bgCtx = {
        path: 'menu',
        query: {},
        params: [],
        go,
        back: goBack,
        refresh: () => { if (bgCurrent) bgCurrent.dirty = true; },
      };
      C.catalog.enter?.(bgCtx);
      const bgRoot = document.createElement('div');
      bgRoot.className = 'view-root';
      bgRoot.innerHTML = C.catalog.render(bgCtx);
      viewEl.replaceChildren(bgRoot);
      C.catalog.mount?.(bgRoot, bgCtx);
      bgCurrent = { view: C.catalog, ctx: bgCtx, hash: '#/menu', scrollY: 0, root: bgRoot, dirty: false };
      returnTo = { hash: '#/menu', scrollY: 0 };
    } else if (!sheetState.open) {
      bgCurrent.scrollY = window.scrollY;
      returnTo = { hash: bgCurrent.hash, scrollY: bgCurrent.scrollY };
    }

    if (!sheetState.open) {
      document.body.classList.add('isheet-lock');
      document.body.style.setProperty('--bg-scroll', `${bgCurrent.scrollY}px`);
      viewEl.style.transform = `translate3d(0, -${bgCurrent.scrollY}px, 0)`;
      jumpTo(0);
    }

    if (fresh) {
      closeAllModals();
      view.enter?.(ctx);
    }
    current = { view, ctx, hash };
    pendingTopic = null;

    const wrap = getSheetWrap();
    const prevScroll = !fresh ? (wrap.querySelector('[data-sheet-scroll]')?.scrollTop || 0) : 0;
    const focusSel = opts.keepFocus;
    let caret = null;
    if (focusSel) {
      const el = wrap.querySelector(focusSel);
      if (el) caret = el.selectionStart;
    }

    if (!wrap.querySelector('.isheet-card')) {
      wrap.innerHTML = `
        <div class="isheet-backdrop" data-sheet-close></div>
        <div class="isheet-card" role="dialog" aria-modal="true" aria-label="Menu item details"></div>`;
      bindSheetGestures(wrap);
    }

    const card = wrap.querySelector('.isheet-card');
    const backdrop = wrap.querySelector('.isheet-backdrop');
    const itemRoot = document.createElement('div');
    itemRoot.className = 'isheet-root' + (wasOpen && fresh ? ' swap' : '');
    itemRoot.innerHTML = view.render(ctx);
    card.replaceChildren(itemRoot);
    view.mount?.(itemRoot, ctx);

    const scroller = card.querySelector('[data-sheet-scroll]');
    if (scroller) scroller.scrollTop = fresh ? 0 : prevScroll;

    if (focusSel) {
      const el = itemRoot.querySelector(focusSel);
      if (el) {
        el.focus({ preventScroll: true });
        try { el.setSelectionRange(caret ?? el.value.length, caret ?? el.value.length); } catch { /* ignore */ }
      }
    }

    wrap.hidden = false;
    wrap.setAttribute('aria-hidden', 'false');
    sheetState.open = true;
    sheetState.closing = false;
    updateNav();

    if (!wasOpen) {
      document.body.classList.remove('isheet-dragging');
      card.style.transform = '';
      if (backdrop) backdrop.style.opacity = '';
      appEl.style.transform = '';
      appEl.style.borderRadius = '';
      void wrap.offsetWidth;
      requestAnimationFrame(() => {
        if (sheetState.open && !sheetState.closing) {
          document.body.classList.add('isheet-open');
          syncThemeColor();
        }
      });
    } else {
      syncThemeColor();
    }
    return;
  }

  // -------------------------------------------------------------------------
  // 2. Leaving the Item Sheet → Slide sheet down & step background page forward
  // -------------------------------------------------------------------------
  let back = null;
  if (fresh && pendingReturn) {
    if (pendingReturn.hash === hash && Date.now() - pendingReturn.at < 3000) back = pendingReturn;
    pendingReturn = null;
  }

  if (sheetState.open) {
    if (!back && bgCurrent && bgCurrent.hash === hash) {
      back = { hash, scrollY: bgCurrent.scrollY };
    }
    if (fresh) closeAllModals();
    current = { view, ctx, hash };
    pendingTopic = null;

    const sameBg = bgCurrent && bgCurrent.view === view && bgCurrent.hash === hash && !bgCurrent.dirty;
    let targetScrollY = back ? back.scrollY : 0;

    if (sameBg) {
      bgCurrent.ctx = ctx;
      targetScrollY = back ? back.scrollY : bgCurrent.scrollY;
    } else {
      const hScrolls = bgCurrent?.view === view
        ? [...viewEl.querySelectorAll('.h-scroll')].map((el) => el.scrollLeft)
        : [];
      if (fresh && !back) view.enter?.(ctx);
      const root = document.createElement('div');
      root.className = 'view-root';
      root.innerHTML = view.render(ctx);
      viewEl.replaceChildren(root);
      view.mount?.(root, ctx);
      [...root.querySelectorAll('.h-scroll')].forEach((el, i) => {
        if (hScrolls[i]) el.scrollLeft = hScrolls[i];
      });
      bgCurrent = { view, ctx, hash, scrollY: targetScrollY, root, dirty: false };
      document.body.style.setProperty('--bg-scroll', `${targetScrollY}px`);
      viewEl.style.transform = `translate3d(0, -${targetScrollY}px, 0)`;
    }

    sheetState.closing = true;
    updateNav();
    syncThemeColor();

    const wrap = getSheetWrap();
    const card = wrap.querySelector('.isheet-card');
    const backdrop = wrap.querySelector('.isheet-backdrop');
    document.body.classList.remove('isheet-dragging');
    void wrap.offsetWidth;
    if (card) card.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';
    appEl.style.transform = '';
    appEl.style.borderRadius = '';
    document.body.classList.remove('isheet-open');

    if (back?.id && bgCurrent?.root) highlightAddedCard(bgCurrent.root, back.id);

    if (sheetState.timer) clearTimeout(sheetState.timer);
    const dur = matchMedia('(prefers-reduced-motion: reduce)').matches ? 20 : 400;
    sheetState.timer = setTimeout(() => {
      sheetState.timer = null;
      sheetState.open = false;
      sheetState.closing = false;
      document.body.classList.remove('isheet-lock');
      document.body.style.removeProperty('--bg-scroll');
      viewEl.style.transform = '';
      jumpTo(targetScrollY);
      wrap.hidden = true;
      wrap.setAttribute('aria-hidden', 'true');
      wrap.innerHTML = '';
      if (back?.id && bgCurrent?.root) scrollAddedCardIntoView(bgCurrent.root, back.id);
    }, dur);
    return;
  }

  // -------------------------------------------------------------------------
  // 3. Standard page render
  // -------------------------------------------------------------------------
  if (fresh) {
    if (current?.view && current.view !== view) current.view.leave?.();
    closeAllModals();
    if (!back) view.enter?.(ctx);
  }
  current = { view, ctx, hash };
  pendingTopic = null;

  const scrollY = window.scrollY;
  const focusSel = opts.keepFocus;
  let caret = null;
  if (focusSel) {
    const el = viewEl.querySelector(focusSel);
    if (el) caret = el.selectionStart;
  }

  const root = document.createElement('div');
  root.className = 'view-root' + (fresh ? ' enter' : '');
  root.innerHTML = view.render(ctx);
  viewEl.replaceChildren(root);
  view.mount?.(root, ctx);
  bgCurrent = { view, ctx, hash, scrollY: fresh ? 0 : scrollY, root, dirty: false };
  updateNav();
  syncThemeColor();

  jumpTo(fresh ? 0 : scrollY);
  if (back) returnToItem(root, back);
  if (focusSel) {
    const el = root.querySelector(focusSel);
    if (el) {
      el.focus({ preventScroll: true });
      try { el.setSelectionRange(caret ?? el.value.length, caret ?? el.value.length); } catch { /* type=search etc */ }
    }
  }
}

function findNearestCard(root, id) {
  if (!id) return null;
  const cards = [...root.querySelectorAll(`.fcard[data-id="${CSS.escape(id)}"]`)];
  if (!cards.length) return null;
  const mid = window.innerHeight / 2;
  const dist = (el) => Math.abs(el.getBoundingClientRect().top - mid);
  return cards.reduce((a, b) => (dist(b) < dist(a) ? b : a));
}

function highlightAddedCard(root, id) {
  const card = findNearestCard(root, id);
  if (!card) return;
  card.classList.remove('just-added');
  void card.offsetWidth;
  card.classList.add('just-added');
  setTimeout(() => card.classList.remove('just-added'), 2200);
}

function scrollAddedCardIntoView(root, id) {
  const card = findNearestCard(root, id);
  if (!card) return;
  const smooth = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  const row = card.closest('.h-scroll');
  if (row) row.scrollTo({ left: card.offsetLeft - (row.clientWidth - card.offsetWidth) / 2, behavior: smooth });
  const r = card.getBoundingClientRect();
  const bottomUI = 170;
  if (r.top < 80 || r.bottom > window.innerHeight - bottomUI) {
    window.scrollBy({ top: r.top - (window.innerHeight - bottomUI - r.height) / 2, behavior: smooth });
  }
}

/**
 * Back on the browsing page: restore the scroll position, bring the item
 * just added into view and make its card glow for a moment.
 */
function returnToItem(root, { scrollY, id }) {
  jumpTo(scrollY);
  if (!id) return;
  scrollAddedCardIntoView(root, id);
  highlightAddedCard(root, id);
}

/**
 * Wait briefly so the customer sees the "added" confirmation, then navigate.
 */
let leaving = false;
function leaveTo(hash, fromView, { wait = 320, fade = 280 } = {}) {
  if (leaving) return;
  leaving = true;
  setTimeout(() => {
    if (current?.view !== fromView) { leaving = false; return; }
    if (fade <= 0) {
      leaving = false;
      go(hash);
      return;
    }
    viewEl.firstElementChild?.classList.add('leaving');
    setTimeout(() => {
      leaving = false;
      if (current?.view === fromView) go(hash);
    }, fade);
  }, wait);
}

function isTyping() {
  const a = document.activeElement;
  const wrap = document.getElementById('item-sheet');
  const inApp = a && (viewEl.contains(a) || wrap?.contains(a));
  return inApp && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'file'].includes(a.type)) || a.tagName === 'SELECT');
}

let pendingTopic = null;

/**
 * Re-render in place, unless the user is typing — then defer until the field
 * loses focus so we never wipe what they're entering.
 */
function safeRefresh(topic = 'refresh') {
  if (!current) return;
  if (isTyping()) { pendingTopic = topic; return; }
  render(false);
}

function onDataChange(topic) {
  if (!current) return;
  if (sheetState.open && bgCurrent) bgCurrent.dirty = true;
  if (topic === 'auth' || topic === 'reset') return render(false);
  const live = current.view.live;
  const wants = typeof live === 'function' ? live(topic) : !!live;
  if (!wants) return;
  safeRefresh(topic);
}

// ---------------------------------------------------------------------------
// Theme toggle (Light / Night mode) — floating FAB on the right
// ---------------------------------------------------------------------------
const THEME_KEY = 'png_theme';
const SUN_ICO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
const MOON_ICO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

function currentTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch { /* ignore */ }
  return 'light';
}

function syncThemeColor() {
  const dark = document.documentElement.dataset.theme === 'dark';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  if (current?.view === orderTV) {
    meta.setAttribute('content', '#090f0c');
  } else if (sheetState.open && !sheetState.closing) {
    meta.setAttribute('content', '#080d0a');
  } else {
    meta.setAttribute('content', dark ? '#111814' : '#244B38');
  }
}

function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  syncThemeColor();
  const fab = document.getElementById('theme-fab');
  if (fab) {
    fab.innerHTML = dark ? SUN_ICO : MOON_ICO;
    fab.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to night mode');
    fab.setAttribute('aria-pressed', String(dark));
    fab.title = dark ? 'Light mode' : 'Night mode';
  }
}

function initThemeFab() {
  if (document.getElementById('theme-fab')) return;
  const fab = document.createElement('button');
  fab.id = 'theme-fab';
  fab.type = 'button';
  fab.className = 'theme-fab';
  fab.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
    applyTheme(next);
  });
  document.body.appendChild(fab);
  applyTheme(currentTheme());
}

applyTheme(currentTheme());

async function boot() {
  initPWA();
  initCustomerDrawer();
  initThemeFab();
  try {
    await Store.init();
  } catch (e) {
    console.error(e);
    $('#boot').innerHTML = `<div class="boot-error"><h2>Unable to start</h2><p>${e.message}</p><button onclick="location.reload()">Retry</button></div>`;
    return;
  }
  if (Store.initError && !sessionStorage.getItem('png_fb_warned')) {
    sessionStorage.setItem('png_fb_warned', '1');
    toast('Couldn’t connect to the server — running in demo mode for now.', 'error', 6000);
  }

  Store.on(onDataChange);
  window.addEventListener('table:change', () => safeRefresh('table'));
  // Notifications: push to the customer when staff change status, plus local alerts.
  Store.onStatusChanged = (order) => {
    if (!Store.isStaff()) return;
    pushOrderStatus(order);
    // Completed → +1 stamp / +10 points in the Selagi Coffee loyalty app.
    if (order?.status === 'Completed') awardLoyalty(order);
  };
  startOrderWatcher();
  refreshSubscription();
  // Bluetooth receipt printer on the counter tablet: auto-print new orders.
  startAutoPrint();
  window.addEventListener('printer:change', () => { if (current?.view === staff) safeRefresh('printer'); });
  window.addEventListener('notify:change', () => safeRefresh('notify'));
  // Notification clicks from the service worker
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'navigate' && e.data.url) {
      const hash = e.data.url.includes('#') ? e.data.url.slice(e.data.url.indexOf('#')) : '#/home';
      go(hash);
    }
  });
  let lastCartCount = Number(Cart.count) || 0;
  window.addEventListener('cart:change', () => {
    const count = Number(Cart.count) || 0;
    const added = count > lastCartCount;
    lastCartCount = count;
    if (sheetState.open && bgCurrent?.view === C.cart) bgCurrent.dirty = true;
    updateNav();
    // Added via the item sheet's Add to Cart / Slide to add → slide the sheet
    // down and step the underlying page forward with the item highlighted.
    const addedItemId = window.__pngMainItemAdded;
    if (added && current?.view === C.item && addedItemId) {
      const back = returnTo || { hash: '#/menu', scrollY: 0 };
      pendingReturn = { ...back, id: addedItemId, at: Date.now() + 1200 };
      return leaveTo(back.hash, C.item, { wait: 320, fade: 0 });
    }
    if (current?.view === C.cart || current?.view === C.checkout) safeRefresh('cart');
  });
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      if (pendingTopic && !isTyping()) render(false);
    }, 150);
  });
  window.addEventListener('pwa:install-change', () => {
    if (current?.view === C.home || current?.view === C.profile) safeRefresh('pwa');
  });
  window.addEventListener('hashchange', () => render(true));

  render(true);
  document.body.classList.add('ready');
  setTimeout(() => $('#boot')?.remove(), 450);
}

boot();
