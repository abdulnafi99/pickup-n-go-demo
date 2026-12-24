// ---------------------------------------------------------------------------
// Kitchen Order TV (KDS — Kitchen Display System)
// Real-time big-screen display for kitchen / barista staff to monitor
// incoming orders (Online Pickup, Dine-in Table QR, & POS Walk-in), track
// wait times, batch items, and advance statuses in one tap.
// Route: #/tv (alias #/kitchen)
// ---------------------------------------------------------------------------
import { Store, ACTIVE_STATUSES } from '../store.js';
import { $, $$, esc, money, todayStr, fmtDate, fmtTime, timeToMin } from '../utils.js';
import { icon, toast, modal, busy, confirmDialog } from '../ui.js';
import { variantText } from '../cart.js';
import { PAY_LABEL } from '../whatsapp.js';
import { openOrderModal, deniedHTML } from './admin.js';
import { logoSVG } from './customer.js';
import { pushReminder } from '../push.js';

const PREF_KEY = 'png_tv_prefs';

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREF_KEY)) || {};
    return {
      layout: ['3col', '2col', 'grid'].includes(saved.layout) ? saved.layout : '3col',
      scope: saved.scope === 'all' ? 'all' : 'today',
      scale: ['normal', 'lg', 'xl'].includes(saved.scale) ? saved.scale : 'normal',
      sound: saved.sound !== false,
      batch: saved.batch !== false,
      overscan: Boolean(saved.overscan),
    };
  } catch {
    return { layout: '3col', scope: 'today', scale: 'normal', sound: true, batch: true, overscan: false };
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch { /* ignore */ }
}

const prefs = loadPrefs();

// In-memory session state
const checkedLines = new Map(); // orderId -> Set<number> of checked item indices
const colScroll = { 'col-new': 0, 'col-prep': 0, 'col-ready': 0 };
let knownIds = null;            // Set<string> of previously seen active order IDs
const newFlashUntil = new Map(); // orderId -> timestamp until card stops pulsing
let flashBanner = null;         // { text, until }
let tickTimer = null;
let wakeLock = null;
let audioCtx = null;
let audioUnlocked = false;
let globalListenersBound = false;
let activeCtx = null;
let offStoreWatcher = null;

// ---------------------------------------------------------------------------
// Kitchen Bell Chime (Web Audio API — works offline without external mp3)
// ---------------------------------------------------------------------------
function ensureAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    if (audioCtx.state === 'running') audioUnlocked = true;
    return audioCtx;
  } catch {
    return null;
  }
}

function playKitchenBell(test = false) {
  if (!prefs.sound && !test) return;
  try {
    const ctx = ensureAudio();
    if (!ctx) return;
    if (ctx.state === 'running') audioUnlocked = true;
    const now = ctx.currentTime;
    // Crisp two-strike service bell ("Ding - Dong - Ding!")
    const notes = [
      [1046.5, 0, 0.34, 0.28],     // C6
      [783.99, 0.16, 0.42, 0.24],  // G5
      [1318.51, 0.34, 0.55, 0.30], // E6
    ];
    notes.forEach(([freq, offset, dur, peak]) => {
      const osc = ctx.createOscillator();
      const oscHarm = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      oscHarm.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + offset);
      oscHarm.frequency.setValueAtTime(freq * 2, now + offset);

      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(peak, now + offset + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + dur);

      const harmGain = ctx.createGain();
      harmGain.gain.value = 0.25;

      osc.connect(gain);
      oscHarm.connect(harmGain);
      harmGain.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now + offset);
      oscHarm.start(now + offset);
      osc.stop(now + offset + dur + 0.04);
      oscHarm.stop(now + offset + dur + 0.04);
    });
    if (navigator.vibrate) navigator.vibrate([160, 80, 200]);
  } catch { /* audio blocked until first tap */ }
}

// Unlock Web Audio on first user interaction anywhere in TV mode
function unlockOnGesture() {
  const ctx = ensureAudio();
  if (ctx && ctx.state === 'running') {
    audioUnlocked = true;
    const hint = document.querySelector('[data-tv-audio-hint]');
    if (hint) hint.remove();
  }
}

// ---------------------------------------------------------------------------
// Screen Wake Lock & Fullscreen helpers
// ---------------------------------------------------------------------------
async function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    if (wakeLock) return;
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* ignore unsupported / low battery */ }
}

function releaseWakeLock() {
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible' && document.body.dataset.chrome === 'tv') {
    requestWakeLock();
  }
}

function isFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}

async function toggleFullscreen() {
  try {
    if (isFullscreen()) {
      await (document.exitFullscreen?.() || document.webkitExitFullscreen?.());
    } else {
      const el = document.documentElement;
      if (el.requestFullscreen) {
        await el.requestFullscreen({ navigationUI: 'hide' }).catch(() => el.requestFullscreen());
      } else if (el.webkitRequestFullscreen) {
        el.webkitRequestFullscreen();
      }
    }
  } catch {
    toast('Pelayar ini tidak menyokong skrin penuh automatik.', 'error');
  }
}

// ---------------------------------------------------------------------------
// Incoming-order detector (catches Online Pickup, Table QR, AND POS Prepare!)
// ---------------------------------------------------------------------------
function channelShortLabel(o) {
  if (o.table) return `Meja ${o.table}`;
  if (o.source === 'pos' || o.orderType === 'walk-in') return 'Walk-in POS';
  return `Pickup ${fmtTime(o.pickupTime)}`;
}

function shortOrderCode(id = '') {
  const parts = String(id).split('-');
  return parts[parts.length - 1] || id;
}

function checkIncomingOrders() {
  if (!Store.isStaff()) return;
  const active = Store.orders.filter((o) => ACTIVE_STATUSES.includes(o.status));
  if (knownIds === null) {
    knownIds = new Set(active.map((o) => o.id));
    return;
  }
  const fresh = active.filter((o) => !knownIds.has(o.id));
  knownIds = new Set(active.map((o) => o.id));

  if (!fresh.length) return;
  const now = Date.now();
  fresh.forEach((o) => newFlashUntil.set(o.id, now + 26000));

  const first = fresh[0];
  const label = fresh.length === 1
    ? `🔔 PESANAN BARU MASUK — #${shortOrderCode(first.id)} • ${first.customer?.name || 'Pelanggan'} (${channelShortLabel(first)})`
    : `🔔 ${fresh.length} PESANAN BARU MASUK KE DAPUR!`;
  flashBanner = { text: label, until: now + 11000 };
  playKitchenBell(false);
}

function ensureWatcher() {
  if (offStoreWatcher) return;
  offStoreWatcher = Store.on((topic) => {
    if (topic === 'orders' || topic === 'sync' || topic === 'reset') {
      if (topic === 'reset') knownIds = null;
      checkIncomingOrders();
    }
  });
}

// ---------------------------------------------------------------------------
// Time, Urgency & Sorting Logic
// ---------------------------------------------------------------------------
function getTicketTiming(o, now = Date.now()) {
  const today = todayStr();
  const isToday = o.pickupDate === today;
  const isFutureDate = o.pickupDate > today;
  const isWalkInOrTable = !!o.table || o.source === 'pos' || o.orderType === 'walk-in';
  const nowDate = new Date(now);
  const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  const pickupMin = o.pickupTime ? timeToMin(o.pickupTime) : nowMin;

  const elapsedMs = Math.max(0, now - (Number(o.createdAt) || now));
  const elapsedMin = Math.floor(elapsedMs / 60000);
  const elapsedSec = Math.floor((elapsedMs % 60000) / 1000);

  // Ready for Pickup shows time since marked ready (if available in history)
  if (o.status === 'Ready for Pickup') {
    const readyEntry = [...(o.history || [])].reverse().find((h) => h.status === 'Ready for Pickup');
    const sinceReadyMin = Math.max(0, Math.floor((now - (readyEntry?.at || o.updatedAt || now)) / 60000));
    return {
      cls: sinceReadyMin >= 15 ? 'urg-warn' : 'urg-ready',
      badge: sinceReadyMin < 1 ? 'Baru siap' : `Siap ${sinceReadyMin}m`,
      sub: 'Sedia diambil',
      priority: 1000 - sinceReadyMin,
    };
  }

  // Future date pre-order
  if (isFutureDate) {
    return {
      cls: 'urg-sched',
      badge: fmtDate(o.pickupDate, false),
      sub: `Jadual ${fmtTime(o.pickupTime)}`,
      priority: 9000 + pickupMin,
    };
  }

  // Scheduled order later today (> 25 minutes away): don't mark overdue based on createdAt!
  if (!isWalkInOrTable && isToday && pickupMin > nowMin + 25) {
    const diff = pickupMin - nowMin;
    const hrs = Math.floor(diff / 60);
    const mins = diff % 60;
    return {
      cls: 'urg-sched',
      badge: hrs > 0 ? `dlm ${hrs}j ${mins}m` : `dlm ${mins}m`,
      sub: `Jadual ${fmtTime(o.pickupTime)}`,
      priority: 5000 + diff,
    };
  }

  // Past pickup time on a pickup order today
  const pastSlot = !isWalkInOrTable && isToday && nowMin > pickupMin + 2;
  const dueSoon = !isWalkInOrTable && isToday && !pastSlot && pickupMin - nowMin <= 10;

  let cls = 'urg-ok';
  if (pastSlot || elapsedMin >= 15) cls = 'urg-late';
  else if (dueSoon || elapsedMin >= 8) cls = 'urg-warn';

  const mm = String(elapsedMin).padStart(2, '0');
  const ss = String(elapsedSec).padStart(2, '0');
  const badgeText = elapsedMin >= 60
    ? `${Math.floor(elapsedMin / 60)}j ${elapsedMin % 60}m`
    : `${mm}:${ss}`;

  return {
    cls,
    badge: badgeText,
    sub: pastSlot ? 'Lewat masa pickup!' : elapsedMin >= 15 ? 'Menunggu lama' : 'Masa menunggu',
    // Lower priority number = floats higher in column (oldest / most urgent at top!)
    priority: pastSlot ? -2000 - (nowMin - pickupMin) : -elapsedMin,
  };
}

function sortKitchenTickets(list, now = Date.now()) {
  return [...list].sort((a, b) => {
    const ta = getTicketTiming(a, now);
    const tb = getTicketTiming(b, now);
    if (ta.priority !== tb.priority) return ta.priority - tb.priority;
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
}

function formatClock(d = new Date()) {
  const h24 = d.getHours();
  const ap = h24 >= 12 ? 'PM' : 'AM';
  const h = h24 % 12 || 12;
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  return `${h}:${m}<small>:${s} ${ap}</small>`;
}

// ---------------------------------------------------------------------------
// Variant / Add-on chip splitter + Batch Aggregator
// ---------------------------------------------------------------------------
function itemModifierChips(variant) {
  if (!variant || typeof variant !== 'object') return [];
  const raw = variantText(variant);
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function computeBatchItems(orders) {
  const map = new Map();
  orders
    .filter((o) => ['Pending Confirmation', 'Order Accepted', 'Preparing'].includes(o.status))
    .forEach((o) => {
      const checked = checkedLines.get(o.id);
      (o.items || []).forEach((it, idx) => {
        if (checked?.has(idx)) return; // Already crossed off by barista/chef!
        const mod = variantText(it.variant);
        const key = `${it.name}||${mod}`;
        const prev = map.get(key) || { name: it.name, mod, qty: 0 };
        prev.qty += Number(it.qty) || 1;
        map.set(key, prev);
      });
    });
  return [...map.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Ticket & View HTML Builders
// ---------------------------------------------------------------------------
function channelStripHTML(o, today) {
  if (o.table) {
    return `<div class="tv-chan chan-dine">
      <span>🍽️ <strong>MEJA ${esc(o.table)}</strong></span>
      <small>DINE-IN</small>
    </div>`;
  }
  if (o.source === 'pos' || o.orderType === 'walk-in') {
    return `<div class="tv-chan chan-pos">
      <span>🏪 <strong>WALK-IN</strong></span>
      <small>KAUNTER POS</small>
    </div>`;
  }
  const datePart = o.pickupDate !== today ? ` • ${fmtDate(o.pickupDate, false)}` : '';
  return `<div class="tv-chan chan-pickup">
    <span>🛍️ <strong>PICKUP • ${fmtTime(o.pickupTime)}</strong>${esc(datePart)}</span>
    <small>${o.orderType === 'scheduled' ? 'PRA-TEMPAH' : 'AMBIL SEGERA'}</small>
  </div>`;
}

function ticketFooterHTML(o) {
  if (o.status === 'Pending Confirmation') {
    return `<div class="tv-actions two">
      <button type="button" class="tv-btn tv-btn-ghost" data-tv-status="Order Accepted" title="Terima pesanan sahaja">${icon.check} Terima</button>
      <button type="button" class="tv-btn tv-btn-start" data-tv-status="Preparing">👨‍🍳 Terima &amp; Mula Buat</button>
      <button type="button" class="tv-btn tv-btn-ico" data-tv-details title="Butiran penuh" aria-label="Butiran penuh">${icon.more}</button>
    </div>`;
  }
  if (o.status === 'Order Accepted') {
    return `<div class="tv-actions">
      <button type="button" class="tv-btn tv-btn-start" data-tv-status="Preparing">🔥 Mula Sediakan</button>
      <button type="button" class="tv-btn tv-btn-ico" data-tv-details title="Butiran penuh" aria-label="Butiran penuh">${icon.more}</button>
    </div>`;
  }
  if (o.status === 'Preparing') {
    return `<div class="tv-actions">
      <button type="button" class="tv-btn tv-btn-ready" data-tv-status="Ready for Pickup">🔔 Siap! Sedia Diambil</button>
      <button type="button" class="tv-btn tv-btn-ico" data-tv-details title="Butiran penuh" aria-label="Butiran penuh">${icon.more}</button>
    </div>`;
  }
  if (o.status === 'Ready for Pickup') {
    return `<div class="tv-actions">
      <button type="button" class="tv-btn tv-btn-done" data-tv-complete>✅ Selesai Diambil</button>
      ${o.pushSub ? `<button type="button" class="tv-btn tv-btn-ico" data-tv-push title="Hantar notifikasi panggil pelanggan" aria-label="Panggil pelanggan">🔔</button>` : ''}
      <button type="button" class="tv-btn tv-btn-ico" data-tv-details title="Butiran penuh" aria-label="Butiran penuh">${icon.more}</button>
    </div>`;
  }
  return '';
}

function tvTicketHTML(o, today, now) {
  const timing = getTicketTiming(o, now);
  const isNew = (newFlashUntil.get(o.id) || 0) > now;
  const checked = checkedLines.get(o.id) || new Set();
  const totalItems = (o.items || []).reduce((s, it) => s + (Number(it.qty) || 1), 0);
  const allChecked = o.items?.length > 0 && o.items.every((_, idx) => checked.has(idx));
  const unpaid = o.payment?.status !== 'Verified';
  const stSlug = o.status === 'Pending Confirmation'
    ? 'new'
    : o.status === 'Order Accepted'
      ? 'accepted'
      : o.status === 'Preparing'
        ? 'prep'
        : 'ready';

  return `<article class="tv-card tv-st-${stSlug} ${timing.cls} ${isNew ? 'is-new' : ''} ${allChecked && o.status !== 'Ready for Pickup' ? 'all-checked' : ''}" data-tv-id="${esc(o.id)}">
    <header class="tv-card-head">
      <div class="tv-code-wrap">
        <span class="tv-code">#${esc(shortOrderCode(o.id))}</span>
        <div class="tv-cust">
          <strong>${esc(o.customer?.name || 'Pelanggan')}</strong>
          <small>${esc(o.id)} • ${totalItems} item</small>
        </div>
      </div>
      <div class="tv-timer ${timing.cls}" data-tv-timer="${esc(o.id)}" title="${esc(timing.sub)}">
        <b data-tv-age>${esc(timing.badge)}</b>
        <small data-tv-sub>${esc(timing.sub)}</small>
      </div>
    </header>

    ${channelStripHTML(o, today)}

    <ul class="tv-items" aria-label="Senarai item pesanan">
      ${(o.items || []).map((it, idx) => {
        const isDone = checked.has(idx);
        const mods = itemModifierChips(it.variant);
        const qty = Number(it.qty) || 1;
        return `<li class="tv-item ${isDone ? 'is-done' : ''}" data-tv-line="${idx}" role="checkbox" aria-checked="${isDone}" tabindex="0" title="Tekan untuk tanda siap item ini">
          <span class="tv-qty ${qty > 1 ? 'multi' : ''}">${qty}×</span>
          <div class="tv-item-body">
            <strong class="tv-item-name">${esc(it.name)}</strong>
            ${mods.length ? `<div class="tv-mods">${mods.map((m) => `<span class="tv-mod">${esc(m)}</span>`).join('')}</div>` : ''}
            ${it.note ? `<div class="tv-item-note">📝 ${esc(it.note)}</div>` : ''}
          </div>
          <span class="tv-line-tick" aria-hidden="true">${isDone ? icon.check : ''}</span>
        </li>`;
      }).join('')}
    </ul>

    ${o.specialRequest ? `<div class="tv-special">🗒️ <strong>NOTA PESANAN:</strong> ${esc(o.specialRequest)}</div>` : ''}

    ${unpaid ? `<div class="tv-pay-warn">💵 Belum Bayar (${esc(PAY_LABEL[o.payment?.method] || o.payment?.method || 'Tunai')}) — <strong>${money(o.total)}</strong></div>` : ''}

    ${ticketFooterHTML(o)}
  </article>`;
}

// ---------------------------------------------------------------------------
// Complete Order & Recall Completed Tickets Modal
// ---------------------------------------------------------------------------
async function completeFromTV(id) {
  const o = Store.order(id);
  if (!o) return;
  const unpaid = o.payment?.status !== 'Verified';
  if (unpaid) {
    const msg = o.payment?.method === 'cash'
      ? `Sahkan bayaran tunai ${money(o.total)} daripada ${o.customer?.name || 'pelanggan'} telah diterima.`
      : `Status bayaran masih “${o.payment?.status}”. Tandakan telah dibayar & selesai?`;
    if (!(await confirmDialog(msg, { title: 'Selesaikan Pesanan', ok: 'Sudah Bayar & Selesai' }))) return;
  }
  await Store.updateOrder(id, {
    status: 'Completed',
    payment: { ...o.payment, status: 'Verified' },
  });
  checkedLines.delete(id);
  toast(`#${shortOrderCode(o.id)} selesai diambil`, 'success');
}

function openHistoryModal() {
  const today = todayStr();
  const doneToday = Store.orders
    .filter((o) => o.pickupDate === today && o.status === 'Completed')
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
    .slice(0, 20);

  const m = modal(
    `<div class="tv-recall-list">
      <p class="muted small" style="margin:0 0 12px">Tersilap tekan siap/selesai? Kembalikan tiket ke skrin Order TV dengan satu klik.</p>
      ${doneToday.length ? doneToday.map((o) => `<div class="tv-recall-row">
        <div>
          <strong>#${esc(shortOrderCode(o.id))} • ${esc(o.customer?.name || 'Pelanggan')}</strong>
          <small>${esc(channelShortLabel(o))} • ${(o.items || []).map((i) => `${i.qty}× ${esc(i.name)}`).join(', ')}</small>
        </div>
        <div class="btn-row">
          <button class="btn btn-ghost btn-sm" data-recall-prep="${esc(o.id)}">${icon.undo} Dapur</button>
          <button class="btn btn-primary btn-sm" data-recall-ready="${esc(o.id)}">${icon.undo} Sedia Diambil</button>
        </div>
      </div>`).join('') : '<p class="muted center" style="padding:20px 0">Belum ada pesanan yang selesai hari ini.</p>'}
    </div>`,
    { title: `Sejarah Siap Hari Ini (${doneToday.length})`, wide: true }
  );

  m.el.addEventListener('click', async (e) => {
    const prep = e.target.closest('[data-recall-prep]');
    if (prep) {
      return busy(prep, async () => {
        await Store.updateOrder(prep.dataset.recallPrep, { status: 'Preparing' });
        toast('Tiket dikembalikan ke Sedang Disediakan', 'success');
        m.close();
      });
    }
    const rdy = e.target.closest('[data-recall-ready]');
    if (rdy) {
      return busy(rdy, async () => {
        await Store.updateOrder(rdy.dataset.recallReady, { status: 'Ready for Pickup' });
        toast('Tiket dikembalikan ke Sedia Diambil', 'success');
        m.close();
      });
    }
  });
}

// ---------------------------------------------------------------------------
// Live 1-Second Ticker (updates clock + ticket timers in place without flicker)
// ---------------------------------------------------------------------------
function tickLiveDOM() {
  const root = document.querySelector('.tv-shell');
  if (!root || !root.isConnected) {
    stopTicker();
    return;
  }
  const now = Date.now();
  const clockEl = $('[data-tv-clock]', root);
  if (clockEl) clockEl.innerHTML = formatClock(new Date(now));

  // Clear expired flash banner
  const bannerEl = $('[data-tv-banner]', root);
  if (bannerEl && flashBanner && now > flashBanner.until) {
    flashBanner = null;
    bannerEl.remove();
  }

  // Update per-ticket age & urgency classes smoothly
  $$('[data-tv-timer]', root).forEach((el) => {
    const id = el.dataset.tvTimer;
    const o = Store.order(id);
    if (!o) return;
    const t = getTicketTiming(o, now);
    const ageEl = $('[data-tv-age]', el);
    const subEl = $('[data-tv-sub]', el);
    if (ageEl && ageEl.textContent !== t.badge) ageEl.textContent = t.badge;
    if (subEl && subEl.textContent !== t.sub) subEl.textContent = t.sub;

    el.classList.remove('urg-ok', 'urg-warn', 'urg-late', 'urg-sched', 'urg-ready');
    el.classList.add(t.cls);

    const card = el.closest('.tv-card');
    if (card) {
      card.classList.remove('urg-ok', 'urg-warn', 'urg-late', 'urg-sched', 'urg-ready');
      card.classList.add(t.cls);
      if (card.classList.contains('is-new') && (newFlashUntil.get(id) || 0) <= now) {
        card.classList.remove('is-new');
      }
    }
  });
}

function startTicker() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(tickLiveDOM, 1000);
}

function stopTicker() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Exported Route View (`orderTV`)
// ---------------------------------------------------------------------------
export const orderTV = {
  chrome: 'tv',
  live: true,

  enter() {
    ensureWatcher();
    checkIncomingOrders();
    requestWakeLock();
    startTicker();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
  },

  leave() {
    activeCtx = null;
    stopTicker();
    releaseWakeLock();
    document.removeEventListener('visibilitychange', onVisibilityChange);
  },

  render() {
    if (!Store.isStaff()) return deniedHTML('#/tv', 'staff');
    ensureWatcher();
    checkIncomingOrders();

    const now = Date.now();
    const today = todayStr();
    const allActive = Store.orders.filter((o) => ACTIVE_STATUSES.includes(o.status));
    const otherDatesCount = allActive.filter((o) => o.pickupDate !== today).length;

    const scoped = prefs.scope === 'today'
      ? allActive.filter((o) => o.pickupDate === today)
      : allActive;

    const colNew = sortKitchenTickets(
      scoped.filter((o) => o.status === 'Pending Confirmation' || o.status === 'Order Accepted'),
      now
    );
    const colPrep = sortKitchenTickets(
      scoped.filter((o) => o.status === 'Preparing'),
      now
    );
    const colReady = sortKitchenTickets(
      scoped.filter((o) => o.status === 'Ready for Pickup'),
      now
    );

    const doneTodayCount = Store.orders.filter(
      (o) => o.pickupDate === today && o.status === 'Completed'
    ).length;

    const batchItems = prefs.batch ? computeBatchItems(scoped) : [];
    const shopName = Store.settings?.shopName || 'PICK UP N GO';
    const isLive = Store.mode === 'firebase';
    const showBanner = flashBanner && flashBanner.until > now;

    // Clean up checkedLines for orders no longer active
    const activeSet = new Set(allActive.map((o) => o.id));
    for (const k of checkedLines.keys()) {
      if (!activeSet.has(k)) checkedLines.delete(k);
    }

    const emptyCol = (emoji, title, desc) => `<div class="tv-col-empty">
      <span>${emoji}</span>
      <strong>${title}</strong>
      <small>${desc}</small>
    </div>`;

    let boardHTML = '';
    if (prefs.layout === 'grid') {
      const combined = [
        ...colNew,
        ...colPrep,
        ...colReady,
      ];
      boardHTML = combined.length
        ? `<div class="tv-grid-board">${combined.map((o) => tvTicketHTML(o, today, now)).join('')}</div>`
        : `<div class="tv-all-clear">
            <div class="tv-clear-ico">👨‍🍳✨</div>
            <h2>Dapur Tenang — Tiada Pesanan Aktif</h2>
            <p>Pesanan baru dari aplikasi pelanggan, QR Meja, atau POS Walk-in akan terpapar secara automatik di sini berserta bunyi loceng.</p>
          </div>`;
    } else {
      const twoCol = prefs.layout === '2col';
      boardHTML = `<div class="tv-columns ${twoCol ? 'cols-2' : 'cols-3'}">
        <section class="tv-col col-new" aria-label="Pesanan Baru Masuk">
          <header class="tv-col-head">
            <div class="tv-col-title"><span class="tv-dot dot-new"></span><h2>BARU MASUK</h2></div>
            <span class="tv-col-count">${colNew.length}</span>
          </header>
          <div class="tv-col-body">
            ${colNew.length ? colNew.map((o) => tvTicketHTML(o, today, now)).join('') : emptyCol('📥', 'Tiada pesanan menunggu', 'Pesanan baru akan muncul di sini')}
          </div>
        </section>

        <section class="tv-col col-prep" aria-label="Sedang Disediakan">
          <header class="tv-col-head">
            <div class="tv-col-title"><span class="tv-dot dot-prep"></span><h2>SEDANG DISEDIAKAN</h2></div>
            <span class="tv-col-count">${colPrep.length}</span>
          </header>
          <div class="tv-col-body">
            ${colPrep.length ? colPrep.map((o) => tvTicketHTML(o, today, now)).join('') : emptyCol('🔥', 'Tiada pesanan sedang dimasak', 'Tekan "Mula Buat" pada tiket baru')}
          </div>
        </section>

        ${twoCol ? '' : `<section class="tv-col col-ready" aria-label="Sedia Diambil">
          <header class="tv-col-head">
            <div class="tv-col-title"><span class="tv-dot dot-ready"></span><h2>SEDIA DIAMBIL</h2></div>
            <span class="tv-col-count">${colReady.length}</span>
          </header>
          <div class="tv-col-body">
            ${colReady.length ? colReady.map((o) => tvTicketHTML(o, today, now)).join('') : emptyCol('🛍️', 'Tiada pesanan menunggu diambil', 'Pesanan siap akan dipaparkan di sini')}
          </div>
        </section>`}
      </div>`;
    }

    const safeIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4.5" width="19" height="15" rx="2.5"/><path d="M6.5 8.5h2.5M6.5 8.5V11M17.5 8.5H15M17.5 8.5V11M6.5 15.5h2.5M6.5 15.5V13M17.5 15.5H15M17.5 15.5V13"/></svg>';

    return `<div class="tv-shell tv-scale-${prefs.scale}${prefs.overscan ? ' tv-overscan' : ''}">
      <header class="tv-topbar">
        <div class="tv-brand">
          <a href="#/staff" class="tv-logo" title="Kembali ke Kaunter Staff">${logoSVG()}</a>
          <div class="tv-brand-text">
            <div class="tv-title-row">
              <h1>ORDER TV DAPUR</h1>
              <span class="tv-live-pill ${isLive ? 'is-live' : 'is-demo'}">
                <i></i>${isLive ? 'LIVE' : 'DEMO'}
              </span>
            </div>
            <small>${esc(shopName)} • ${fmtDate(today, false)}</small>
          </div>
        </div>

        <div class="tv-controls" role="toolbar" aria-label="Kawalan Order TV">
          <div class="tv-seg" role="group" aria-label="Susun atur skrin">
            <button type="button" class="${prefs.layout === '3col' ? 'on' : ''}" data-tv-layout="3col" title="3 Lajur penuh">3 Lajur</button>
            <button type="button" class="${prefs.layout === '2col' ? 'on' : ''}" data-tv-layout="2col" title="Fokus Dapur (sembunyikan Sedia Diambil)">Fokus<span class="hide-tv-lg"> Dapur</span>${prefs.layout === '2col' && colReady.length ? ` <em>${colReady.length}</em>` : ''}</button>
            <button type="button" class="${prefs.layout === 'grid' ? 'on' : ''}" data-tv-layout="grid" title="Susunan Grid Semua Tiket">Grid</button>
          </div>

          <div class="tv-seg" role="group" aria-label="Julat tarikh">
            <button type="button" class="${prefs.scope === 'today' ? 'on' : ''}" data-tv-scope="today">Hari Ini</button>
            <button type="button" class="${prefs.scope === 'all' ? 'on' : ''}" data-tv-scope="all">Semua${otherDatesCount ? ` <em>+${otherDatesCount}</em>` : ''}</button>
          </div>

          <button type="button" class="tv-ctrl-btn ${prefs.batch ? 'on' : ''}" data-tv-batch title="Paparkan jumlah terkumpul setiap menu untuk dimasak serentak (Pintasan: B)">
            📊 <span class="hide-tv-sm">Item</span><span class="hide-tv-lg"> Terkumpul</span>
          </button>

          <button type="button" class="tv-ctrl-btn" data-tv-scale title="Tukar saiz tulisan untuk TV jauh / tablet dekat (Pintasan: S)">
            ${prefs.scale === 'normal' ? 'A' : prefs.scale === 'lg' ? 'A+' : 'XL'}
          </button>

          <button type="button" class="tv-ctrl-btn ${prefs.sound ? 'sound-on' : 'sound-off'}" data-tv-sound title="Hidupkan/matikan bunyi loceng pesanan baru (Pintasan: M)">
            ${prefs.sound ? icon.volume : icon.mute}
            <span class="hide-tv-lg">${prefs.sound ? 'Bunyi' : 'Senyap'}</span>
            ${prefs.sound && !audioUnlocked ? '<i class="tv-audio-dot" data-tv-audio-hint title="Klik sekali untuk aktifkan audio pelayar"></i>' : ''}
          </button>

          <button type="button" class="tv-ctrl-btn" data-tv-history title="Lihat pesanan siap hari ini & panggil semula tiket">
            ✅ <span>${doneTodayCount}</span> <span class="hide-tv-lg">Siap</span>
          </button>

          <button type="button" class="tv-ctrl-btn ${prefs.overscan ? 'on' : ''}" data-tv-overscan title="Safe Area TV / Margin Bezel (Pintasan: O)" aria-pressed="${prefs.overscan}">
            ${safeIcon}
          </button>

          <button type="button" class="tv-ctrl-btn" data-tv-fs title="Skrin Penuh — sembunyi bar atas & bawah (Pintasan: F)" aria-label="Skrin Penuh">
            ${isFullscreen() ? icon.compress : icon.expand}
          </button>

          <a href="#/staff" class="tv-ctrl-btn tv-exit-btn" title="Pergi ke Kaunter Pickup / POS">
            ${icon.store} <span class="hide-tv-md">Kaunter</span>
          </a>
          ${Store.isAdmin() ? `<a href="#/admin" class="tv-ctrl-btn tv-exit-btn hide-tv-lg" title="Buka Panel Admin">${icon.chart}</a>` : ''}
        </div>

        <div class="tv-clock" data-tv-clock aria-live="off">${formatClock(new Date(now))}</div>
      </header>

      ${showBanner ? `<div class="tv-flash-banner" data-tv-banner role="status">
        <span>${esc(flashBanner.text)}</span>
        <button type="button" data-tv-banner-dismiss aria-label="Tutup">${icon.x}</button>
      </div>` : ''}

      ${prefs.batch && batchItems.length ? `<section class="tv-batch-bar" aria-label="Ringkasan item perlu disediakan">
        <span class="tv-batch-label">🔥 PERLU BUAT SEKARANG:</span>
        <div class="tv-batch-chips">
          ${batchItems.map((b) => `<span class="tv-batch-chip">
            <b>${b.qty}×</b> ${esc(b.name)}${b.mod ? ` <small>(${esc(b.mod)})</small>` : ''}
          </span>`).join('')}
        </div>
      </section>` : ''}

      <main class="tv-board">
        ${boardHTML}
      </main>
    </div>`;
  },

  mount(root, ctx) {
    if (!Store.isStaff()) return;
    activeCtx = ctx;
    startTicker();

    // Restore independent column scroll positions after live updates
    ['col-new', 'col-prep', 'col-ready'].forEach((cls) => {
      const body = root.querySelector(`.${cls} .tv-col-body`);
      if (body && colScroll[cls]) body.scrollTop = colScroll[cls];
    });
    root.addEventListener('scroll', (e) => {
      const body = e.target.closest?.('.tv-col-body');
      if (!body) return;
      const col = body.closest('.tv-col');
      ['col-new', 'col-prep', 'col-ready'].forEach((cls) => {
        if (col?.classList.contains(cls)) colScroll[cls] = body.scrollTop;
      });
    }, true);

    if (!globalListenersBound) {
      globalListenersBound = true;
      const syncFS = () => {
        if (document.body.dataset.chrome === 'tv') activeCtx?.refresh();
      };
      document.addEventListener('fullscreenchange', syncFS);
      document.addEventListener('webkitfullscreenchange', syncFS);

      document.addEventListener('keydown', (e) => {
        if (document.body.dataset.chrome !== 'tv') return;
        if (document.querySelector('.modal-wrap')) return;
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        const k = e.key.toLowerCase();
        if (k === 'f') { e.preventDefault(); toggleFullscreen(); }
        else if (k === 'm') {
          e.preventDefault();
          prefs.sound = !prefs.sound;
          savePrefs();
          if (prefs.sound) playKitchenBell(true);
          toast(prefs.sound ? '🔊 Bunyi loceng dapur dihidupkan' : '🔇 Bunyi loceng dapur disenyapkan');
          activeCtx?.refresh();
        } else if (k === 'b') {
          e.preventDefault();
          prefs.batch = !prefs.batch;
          savePrefs();
          activeCtx?.refresh();
        } else if (k === 's') {
          e.preventDefault();
          const order = ['normal', 'lg', 'xl'];
          prefs.scale = order[(order.indexOf(prefs.scale) + 1) % order.length];
          savePrefs();
          activeCtx?.refresh();
        } else if (k === 'o') {
          e.preventDefault();
          prefs.overscan = !prefs.overscan;
          savePrefs();
          toast(prefs.overscan ? '🖼️ Safe Area TV (margin bezel) diaktifkan' : '🖼️ Safe Area standard (tablet/monitor)');
          activeCtx?.refresh();
        }
      });
    }

    root.addEventListener('pointerdown', unlockOnGesture, { passive: true });

    // Keyboard toggle for item check-off rows
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const line = e.target.closest('[data-tv-line]');
        if (line) {
          e.preventDefault();
          line.click();
        }
      }
    });

    root.addEventListener('click', async (e) => {
      const t = e.target;

      // Toolbar controls
      const lay = t.closest('[data-tv-layout]');
      if (lay) {
        prefs.layout = lay.dataset.tvLayout;
        savePrefs();
        return ctx.refresh();
      }

      const scp = t.closest('[data-tv-scope]');
      if (scp) {
        prefs.scope = scp.dataset.tvScope;
        savePrefs();
        return ctx.refresh();
      }

      if (t.closest('[data-tv-batch]')) {
        prefs.batch = !prefs.batch;
        savePrefs();
        return ctx.refresh();
      }

      if (t.closest('[data-tv-scale]')) {
        const nextMap = { normal: 'lg', lg: 'xl', xl: 'normal' };
        prefs.scale = nextMap[prefs.scale] || 'normal';
        savePrefs();
        const labelMap = { normal: 'Saiz biasa (Tablet/Monitor)', lg: 'Saiz besar (A+)', xl: 'Saiz TV Dinding (XL)' };
        toast(labelMap[prefs.scale]);
        return ctx.refresh();
      }

      if (t.closest('[data-tv-sound]')) {
        prefs.sound = !prefs.sound;
        savePrefs();
        if (prefs.sound) {
          playKitchenBell(true);
          toast('🔊 Bunyi loceng pesanan baru aktif', 'success');
        } else {
          toast('🔇 Bunyi loceng disenyapkan');
        }
        return ctx.refresh();
      }

      if (t.closest('[data-tv-history]')) {
        return openHistoryModal();
      }

      if (t.closest('[data-tv-overscan]')) {
        prefs.overscan = !prefs.overscan;
        savePrefs();
        toast(prefs.overscan ? '🖼️ Safe Area TV (margin bezel) diaktifkan' : '🖼️ Safe Area standard (tablet/monitor)');
        return ctx.refresh();
      }

      if (t.closest('[data-tv-fs]')) {
        await toggleFullscreen();
        return ctx.refresh();
      }

      if (t.closest('[data-tv-banner-dismiss]')) {
        flashBanner = null;
        t.closest('[data-tv-banner]')?.remove();
        return;
      }

      // Per-ticket interactions
      const card = t.closest('[data-tv-id]');
      if (!card) return;
      const id = card.dataset.tvId;

      // Tap individual drink/food line to strike off
      const line = t.closest('[data-tv-line]');
      if (line) {
        const idx = Number(line.dataset.tvLine);
        const set = checkedLines.get(id) || new Set();
        if (set.has(idx)) set.delete(idx);
        else set.add(idx);
        if (set.size) checkedLines.set(id, set);
        else checkedLines.delete(id);
        return ctx.refresh();
      }

      // Advance status button
      const sb = t.closest('[data-tv-status]');
      if (sb) {
        const nextStatus = sb.dataset.tvStatus;
        return busy(sb, async () => {
          await Store.updateOrder(id, { status: nextStatus });
          const msgMap = {
            'Order Accepted': `#${shortOrderCode(id)} diterima`,
            Preparing: `👨‍🍳 #${shortOrderCode(id)} sedang disediakan`,
            'Ready for Pickup': `🔔 #${shortOrderCode(id)} sedia diambil!`,
          };
          toast(msgMap[nextStatus] || `#${shortOrderCode(id)}: ${nextStatus}`, 'success');
        });
      }

      // Complete pickup
      const done = t.closest('[data-tv-complete]');
      if (done) {
        return busy(done, () => completeFromTV(id));
      }

      // Send customer push notification reminder
      const pb = t.closest('[data-tv-push]');
      if (pb) {
        return busy(pb, async () => {
          await pushReminder(Store.order(id));
          toast(`Notifikasi dihantar kepada pelanggan #${shortOrderCode(id)}`, 'success');
        });
      }

      // Open full order modal
      if (t.closest('[data-tv-details]')) {
        return openOrderModal(id, { staffMode: true });
      }
    });
  },
};
