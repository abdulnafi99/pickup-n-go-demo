// ---------------------------------------------------------------------------
// Loyverse-style POS for the staff counter: walk-in & dine-in sales.
//   Split screen: left color-coded item tile grid + bottom category bar,
//   right Ticket panel with live drop zone, order type, Open Tickets & Charge.
//   Supports smooth pointer-based drag & drop (mouse + touch) into Ticket
//   as well as quick tap selection.
// ---------------------------------------------------------------------------
import { Store } from '../store.js';
import { categories } from '../categories.js';
import { itemVisual } from '../food-art.js';
import { defaultVariant, unitPrice, variantText, normalizeVariant, priceRange } from '../cart.js';
import { addonsFor, addonsHTML, toggleAddon } from '../addons.js';
import { $, esc, money, orderId, todayStr } from '../utils.js';
import { icon, toast, modal, busy, confirmDialog } from '../ui.js';
import { renderQR } from '../qr.js';
import { printReceipt } from './shared.js';
import { normalizeLoyaltyPhone, loyaltyResult } from '../loyalty.js';
import { printerState, printPosCustomerReceipt, connectPrinter, posPrintConfig } from '../printer.js';
import { payLabel } from '../whatsapp.js';

const OPEN_TICKETS_KEY = 'png_pos_open_tickets_v1';

const TILE_PALETTE = [
  { id: 'rice-noodles', cls: 'lpos-t-cream' },
  { id: 'main-course', cls: 'lpos-t-chili-oct' },
  { id: 'snacks', cls: 'lpos-t-peach' },
  { id: 'desserts', cls: 'lpos-t-olive' },
  { id: 'drinks', cls: 'lpos-t-avocado' },
  { id: 'kuih', cls: 'lpos-t-cream' },
  { id: 'combo', cls: 'lpos-t-peach' },
];
const CYCLE_TILES = ['lpos-t-cream', 'lpos-t-avocado', 'lpos-t-peach', 'lpos-t-chili-oct', 'lpos-t-olive'];

function tileClassFor(catId) {
  const mapped = TILE_PALETTE.find((x) => x.id === catId);
  if (mapped) return mapped.cls;
  const idx = categories().findIndex((c) => c.id === catId);
  return CYCLE_TILES[(idx >= 0 ? idx : 0) % CYCLE_TILES.length];
}

function loadOpenTickets() {
  try {
    const raw = JSON.parse(localStorage.getItem(OPEN_TICKETS_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
function saveOpenTickets(list) {
  try { localStorage.setItem(OPEN_TICKETS_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

const pos = {
  q: '',
  searchOpen: false,
  catMenuOpen: false,
  moreMenuOpen: false,
  cat: '',
  orderType: 'dine-in', // 'dine-in' | 'takeaway' | 'walk-in'
  table: '',
  lines: [], // { key, menuId, qty, variant, note }
  name: '',
  phone: '',
  note: '',
  method: 'cash',
  payRef: '',
  cash: '',
  discType: 'none', // 'none' | 'percent' | 'fixed' | 'code'
  discValue: '',
  discCode: '',
  ticketOpen: false, // phone: bottom ticket drawer expanded
  lastKey: '', // highlight the line just added
  justDropped: false,
  openTickets: loadOpenTickets(),
};

const ORDER_TYPES = [
  ['dine-in', 'Dine in'],
  ['takeaway', 'Take away'],
  ['walk-in', 'Walk-in'],
];

/** Discount for the current ticket: { amount, label, error }. Never more than the subtotal. */
function discountInfo(subtotal) {
  const none = { amount: 0, label: '', error: '' };
  if (!subtotal || pos.discType === 'none') return none;
  if (pos.discType === 'percent') {
    const v = Math.min(100, Math.max(0, Number(pos.discValue) || 0));
    if (!v) return none;
    return { amount: +(subtotal * v / 100).toFixed(2), label: `${+v.toFixed(2)}%`, error: '' };
  }
  if (pos.discType === 'fixed') {
    const v = Math.max(0, Number(pos.discValue) || 0);
    if (!v) return none;
    return { amount: +Math.min(v, subtotal).toFixed(2), label: money(Math.min(v, subtotal)), error: '' };
  }
  const code = pos.discCode.trim().toUpperCase();
  if (!code) return none;
  const promo = (Store.settings.promos || []).find((p) => p.active && String(p.code).toUpperCase() === code);
  if (!promo) return { ...none, error: 'Kod promo tidak sah.' };
  if (subtotal < (Number(promo.minSpend) || 0)) return { ...none, error: `Min. belanja ${money(promo.minSpend)} untuk ${promo.code}.` };
  const amt = promo.type === 'percent' ? subtotal * Number(promo.value) / 100 : Number(promo.value);
  return { amount: +Math.min(amt, subtotal).toFixed(2), label: promo.code, error: '' };
}
const payable = () => { const sub = ticketTotal(); return +(sub - discountInfo(sub).amount).toFixed(2); };

const lineKey = (menuId, variant, note = '') => `${menuId}|${JSON.stringify(variant)}|${note.trim()}`;
const hasVariations = (m) => (m?.variants || []).some((g) => (g.options || []).length > 1);
const hasChoices = (m) => !!m && (hasVariations(m) || addonsFor(m).length > 0);

function ticketLines() {
  return pos.lines
    .map((l) => {
      const m = Store.menuItem(l.menuId);
      if (!m) return null;
      const price = unitPrice(m, l.variant);
      return { ...l, item: m, unitPrice: price, lineTotal: +(price * l.qty).toFixed(2) };
    })
    .filter(Boolean);
}
const ticketTotal = () => +ticketLines().reduce((s, l) => s + l.lineTotal, 0).toFixed(2);
const ticketCount = () => pos.lines.reduce((s, l) => s + l.qty, 0);

function addItem(id, variant, qty = 1, note = '') {
  const m = Store.menuItem(id);
  if (!m) return;
  if (!m.available) return toast(`${m.name} sold out`, 'error');
  const v = normalizeVariant(m, variant || defaultVariant(m));
  const key = lineKey(id, v, note);
  const ex = pos.lines.find((l) => l.key === key);
  if (ex) ex.qty = Math.min(99, ex.qty + qty);
  else pos.lines.push({ key, menuId: id, qty: Math.min(99, qty), variant: v, note: note.trim() });
  pos.lastKey = key;
  pos.justDropped = true;
  if (navigator.vibrate) navigator.vibrate(18);
}

/** Variation picker for items with choices (portion, spice, hot/iced, add-ons…). */
function openVariantPicker(id, onDone, editKey = null) {
  const m = Store.menuItem(id);
  if (!m) return;
  const editing = editKey ? pos.lines.find((l) => l.key === editKey) : null;
  const sel = { ...defaultVariant(m), ...(editing?.variant || {}) };
  let qty = editing?.qty || 1;
  let note = editing?.note || '';
  const md = modal('', { title: editing ? 'Ubah pilihan' : hasVariations(m) ? 'Pilih variasi' : 'Pilih add-on' });
  const draw = () => {
    const price = unitPrice(m, sel);
    md.el.innerHTML = `<div class="pos-variant">
      <div class="pv-head"><span class="pv-art">${itemVisual(m)}</span><div><strong>${esc(m.name)}</strong><small class="muted">Harga asas ${money(m.price)}</small></div></div>
      ${(m.variants || []).map((g, gi) => `<div class="pv-group">
        <p class="pv-label">${esc(g.name)}</p>
        <div class="pv-opts">${g.options.map((o, oi) => `<button type="button" class="pv-opt ${sel[g.name] === o.label ? 'on' : ''}" data-g="${gi}" data-o="${oi}" aria-pressed="${sel[g.name] === o.label}">
          <span>${esc(o.label)}</span>${Number(o.price) ? `<small>${o.price > 0 ? '+' : '−'}${money(Math.abs(o.price))}</small>` : ''}
        </button>`).join('')}</div>
      </div>`).join('')}
      ${addonsHTML(m, sel, { esc, money, btnClass: 'pv-opt', groupClass: 'pv-opts', titleTag: 'p' }).split('<p class="addon-title">').join('<p class="pv-label addon-title">')}
      <input class="input sm pv-note" data-pv-note value="${esc(note)}" maxlength="80" placeholder="Nota item (pilihan), cth: kurang ais">
      <div class="pv-foot">
        <div class="stepper big-ish"><button type="button" data-pv-dec aria-label="Kurang">${icon.minus}</button><output>${qty}</output><button type="button" data-pv-inc aria-label="Tambah">${icon.plus}</button></div>
        <button type="button" class="btn btn-primary btn-lg pv-add" data-pv-add>${editing ? 'Simpan' : 'Tambah'} • ${money(price * qty)}</button>
      </div>
    </div>`;
  };
  draw();
  md.el.addEventListener('input', (e) => { if (e.target.matches('[data-pv-note]')) note = e.target.value; });
  md.el.addEventListener('click', (e) => {
    const opt = e.target.closest('[data-g]');
    if (opt) {
      const g = m.variants[Number(opt.dataset.g)];
      sel[g.name] = g.options[Number(opt.dataset.o)].label;
      return draw();
    }
    const ao = e.target.closest('[data-addon]');
    if (ao) {
      const g = addonsFor(m).find((x) => x.id === ao.closest('[data-addon-group]').dataset.addonGroup);
      const err = g && toggleAddon(sel, g, ao.dataset.addon);
      if (err) toast(err, 'error');
      return draw();
    }
    if (e.target.closest('[data-pv-inc]')) { qty = Math.min(99, qty + 1); return draw(); }
    if (e.target.closest('[data-pv-dec]')) { qty = Math.max(1, qty - 1); return draw(); }
    if (e.target.closest('[data-pv-add]')) {
      if (editing) pos.lines = pos.lines.filter((l) => l.key !== editKey);
      addItem(id, { ...sel }, qty, note);
      md.close();
      onDone?.();
    }
  });
}

function setQty(key, qty) {
  const l = pos.lines.find((x) => x.key === key);
  if (!l) return;
  if (qty <= 0) pos.lines = pos.lines.filter((x) => x.key !== key);
  else l.qty = Math.min(99, qty);
}

function resetTicket() {
  Object.assign(pos, {
    lines: [],
    name: '',
    phone: '',
    note: '',
    table: '',
    method: defaultPosMethod(),
    payRef: '',
    cash: '',
    discType: 'none',
    discValue: '',
    discCode: '',
    lastKey: '',
    justDropped: false,
    moreMenuOpen: false,
    ticketOpen: false,
  });
}

/** Quick modal to attach customer name, Demo Rewards phone & order note to Ticket. */
function openCustomerModal(refresh) {
  const md = modal(`<div class="lpos-cust-modal">
    <label class="label" for="lpos-cname">Nama pelanggan</label>
    <input id="lpos-cname" class="input" data-cf="name" value="${esc(pos.name)}" placeholder="Walk-in" maxlength="40">
    <label class="label" for="lpos-cphone">No. telefon Demo Rewards <small>(pilihan)</small></label>
    <input id="lpos-cphone" class="input" data-cf="phone" value="${esc(pos.phone)}" placeholder="010-000 0000" inputmode="tel" maxlength="15">
    <label class="label" for="lpos-cnote">Nota pesanan <small>(pilihan)</small></label>
    <textarea id="lpos-cnote" class="input" data-cf="note" rows="2" maxlength="120" placeholder="Cth: kurang manis, asing sos">${esc(pos.note)}</textarea>
    <div class="btn-row">
      <button type="button" class="btn btn-ghost" data-close>Tutup</button>
      <button type="button" class="btn btn-primary" data-save-cust>Simpan</button>
    </div>
  </div>`, { title: 'Pelanggan & Nota' });
  const draft = { name: pos.name, phone: pos.phone, note: pos.note };
  md.el.addEventListener('input', (e) => { if (e.target.dataset.cf) draft[e.target.dataset.cf] = e.target.value; });
  md.el.querySelector('[data-save-cust]')?.addEventListener('click', () => {
    Object.assign(pos, draft);
    md.close();
    refresh();
  });
}

/** Park current ticket as an Open Ticket so counter staff can serve another customer. */
function saveCurrentAsOpenTicket(labelOverride = '') {
  if (!pos.lines.length) return false;
  const sub = ticketTotal();
  const label = (labelOverride || pos.name || (pos.orderType === 'dine-in' && pos.table ? `Meja ${pos.table}` : ORDER_TYPES.find(([k]) => k === pos.orderType)?.[1] || 'Ticket')).trim();
  const saved = {
    id: `TK-${Date.now().toString(36).toUpperCase().slice(-5)}`,
    label,
    at: Date.now(),
    orderType: pos.orderType,
    table: pos.table,
    name: pos.name,
    phone: pos.phone,
    note: pos.note,
    discType: pos.discType,
    discValue: pos.discValue,
    discCode: pos.discCode,
    lines: pos.lines.map((l) => ({ ...l, variant: { ...(l.variant || {}) } })),
    total: sub,
    count: ticketCount(),
  };
  pos.openTickets.unshift(saved);
  saveOpenTickets(pos.openTickets);
  toast(`Tiket "${label}" disimpan`, 'success');
  resetTicket();
  return true;
}

/** Modal to hold current ticket or reopen / delete previously held tickets. */
function openTicketsModal(refresh) {
  const md = modal('', { title: 'Open Tickets' });
  const draw = () => {
    const canHold = pos.lines.length > 0;
    const defaultName = pos.name || (pos.orderType === 'dine-in' && pos.table ? `Meja ${pos.table}` : `Ticket #${pos.openTickets.length + 1}`);
    md.el.innerHTML = `<div class="lpos-ot-wrap">
      ${canHold ? `<div class="lpos-ot-hold">
        <input class="input sm" data-ot-name value="${esc(defaultName)}" maxlength="30" placeholder="Nama tiket (cth: Meja 3)">
        <button type="button" class="btn btn-primary btn-sm" data-ot-save>Simpan Tiket Semasa</button>
      </div>` : ''}
      ${pos.openTickets.length ? `<ul class="lpos-ot-list">${pos.openTickets.map((tk) => `<li data-ot-id="${esc(tk.id)}">
        <div class="lpos-ot-meta">
          <strong>${esc(tk.label)}</strong>
          <small>${esc(tk.orderType === 'dine-in' ? `Dine in${tk.table ? ` · Meja ${tk.table}` : ''}` : tk.orderType)} · ${tk.count} item · ${new Date(tk.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small>
        </div>
        <strong class="lpos-ot-amt">${money(tk.total)}</strong>
        <div class="lpos-ot-btns">
          <button type="button" class="btn btn-primary btn-xs" data-ot-load>Buka</button>
          <button type="button" class="icon-btn sm danger" data-ot-del aria-label="Padam">${icon.trash}</button>
        </div>
      </li>`).join('')}</ul>` : `<div class="empty"><div class="empty-emoji">🧾</div><h3>Tiada tiket disimpan</h3><p>Tambah item ke Ticket kemudian tekan Open Tickets untuk simpan sementara.</p></div>`}
    </div>`;
  };
  draw();
  md.el.addEventListener('click', (e) => {
    if (e.target.closest('[data-ot-save]')) {
      const name = md.el.querySelector('[data-ot-name]')?.value || '';
      saveCurrentAsOpenTicket(name);
      draw();
      refresh();
      return;
    }
    const row = e.target.closest('[data-ot-id]');
    if (!row) return;
    const id = row.dataset.otId;
    if (e.target.closest('[data-ot-del]')) {
      pos.openTickets = pos.openTickets.filter((x) => x.id !== id);
      saveOpenTickets(pos.openTickets);
      draw();
      refresh();
      return;
    }
    if (e.target.closest('[data-ot-load]')) {
      const idx = pos.openTickets.findIndex((x) => x.id === id);
      if (idx < 0) return;
      const tk = pos.openTickets[idx];
      if (pos.lines.length) saveCurrentAsOpenTicket();
      pos.openTickets = pos.openTickets.filter((x) => x.id !== id);
      saveOpenTickets(pos.openTickets);
      Object.assign(pos, {
        orderType: tk.orderType || 'dine-in',
        table: tk.table || '',
        name: tk.name || '',
        phone: tk.phone || '',
        note: tk.note || '',
        discType: tk.discType || 'none',
        discValue: tk.discValue || '',
        discCode: tk.discCode || '',
        lines: tk.lines || [],
        lastKey: '',
        ticketOpen: true,
      });
      toast(`Tiket "${tk.label}" dibuka`, 'success');
      md.close();
      refresh();
    }
  });
}

// ---------------------------------------------------------------------------
/** Loyverse-style right-side Ticket panel (also acts as the drag-and-drop zone). */
function ticketHTML() {
  const lines = ticketLines();
  const count = ticketCount();
  const sub = ticketTotal();
  const disc = discountInfo(sub);
  const total = +(sub - disc.amount).toFixed(2);
  const openCount = pos.openTickets.length;
  const tables = Array.isArray(Store.settings.tables?.list) ? Store.settings.tables.list : ['1', '2', '3', '4', '5', '6'];
  const typeLabel = ORDER_TYPES.find(([k]) => k === pos.orderType)?.[1] || 'Dine in';

  return `<aside class="lpos-ticket ${count ? 'has-items' : 'is-empty'} ${pos.ticketOpen ? 'open' : ''} ${pos.justDropped ? 'dropped' : ''}" data-pos-dropzone aria-label="Ticket semasa">
    <div class="lpos-drop-overlay" aria-hidden="true">
      <div class="lpos-drop-badge">${icon.plus}<span>Lepas di sini untuk masuk Ticket</span></div>
    </div>

    <header class="lpos-thead">
      <button type="button" class="lpos-thead-title" data-t-toggle aria-expanded="${pos.ticketOpen}">
        <span>Ticket</span>
        ${count ? `<i class="lpos-tcount">${count}</i>` : ''}
        <span class="lpos-tmobile-sum">${money(total)}</span>
      </button>
      <div class="lpos-thead-actions">
        <button type="button" class="lpos-ico-btn ${pos.name || pos.phone || pos.note ? 'has-data' : ''}" data-lpos-cust title="Pelanggan &amp; Nota" aria-label="Pelanggan &amp; Nota">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="7" r="4"/><path d="M2 21a7 7 0 0 1 14 0"/><path d="M19 8v6M16 11h6"/></svg>
        </button>
        <div class="lpos-menu-anchor">
          <button type="button" class="lpos-ico-btn" data-lpos-more title="Pilihan tiket" aria-label="Pilihan tiket" aria-expanded="${pos.moreMenuOpen}">${icon.more}</button>
          ${pos.moreMenuOpen ? `<div class="lpos-popover" role="menu">
            <button type="button" data-lpos-cust>${icon.user} Nama &amp; Nota</button>
            ${count ? `<button type="button" data-lpos-hold>${icon.receipt} Simpan Tiket (Hold)</button>` : ''}
            <button type="button" data-pos-disc-open>${icon.star} Diskaun / Promo</button>
            ${count ? `<button type="button" class="danger" data-pos-clear>${icon.trash} Kosongkan Tiket</button>` : ''}
          </div>` : ''}
        </div>
      </div>
    </header>

    <div class="lpos-type-bar">
      <label class="lpos-type-select">
        <select data-lpos-type aria-label="Jenis pesanan">
          ${ORDER_TYPES.map(([k, l]) => `<option value="${k}" ${pos.orderType === k ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        ${icon.chevronDown}
      </label>
      ${pos.orderType === 'dine-in' ? `<select class="lpos-table-select" data-lpos-table aria-label="Nombor meja">
        <option value="">Meja?</option>
        ${tables.map((t) => `<option value="${esc(t)}" ${String(pos.table) === String(t) ? 'selected' : ''}>Meja ${esc(t)}</option>`).join('')}
      </select>` : ''}
    </div>

    ${pos.name || pos.note ? `<button type="button" class="lpos-cust-strip" data-lpos-cust>
      ${pos.name ? `<strong>${esc(pos.name)}</strong>` : ''}${pos.note ? `<span>📝 ${esc(pos.note)}</span>` : ''}
    </button>` : ''}

    <div class="lpos-tbody">
      ${count ? `<ul class="pt-lines lpos-lines">${lines.map((l) => `<li class="pt-line lpos-line ${l.key === pos.lastKey ? 'just' : ''}" data-key="${esc(l.key)}">
        <div class="lpos-line-main">
          <strong>${esc(l.item.name)}</strong>
          ${variantText(l.variant) ? `<small class="lpos-line-var">${esc(variantText(l.variant))}</small>` : ''}
          ${l.note ? `<small class="pt-note">📝 ${esc(l.note)}</small>` : ''}
          <small class="muted">${money(l.unitPrice)}${hasChoices(l.item) ? ` · <button type="button" class="link-btn" data-t-edit>Ubah</button>` : ''}</small>
        </div>
        <div class="lpos-line-right">
          <strong class="pt-total">${money(l.lineTotal)}</strong>
          <div class="pt-qty lpos-qty">
            <button type="button" data-t-dec aria-label="Kurang ${esc(l.item.name)}">${l.qty === 1 ? icon.trash : icon.minus}</button>
            <output aria-label="Kuantiti">${l.qty}</output>
            <button type="button" data-t-inc aria-label="Tambah ${esc(l.item.name)}">${icon.plus}</button>
          </div>
        </div>
      </li>`).join('')}</ul>`
      : `<div class="lpos-empty">
        <div class="lpos-empty-ico">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v10M8 11l4 4 4-4"/><rect x="3" y="17" width="18" height="4" rx="1.5"/></svg>
        </div>
        <strong>Tarik &amp; lepas item ke sini</strong>
        <small>Seret mana-mana item dari sebelah kiri ke ruangan Ticket untuk ${esc(typeLabel)}.</small>
      </div>`}
    </div>

    ${count ? `<div class="lpos-sum">
      ${disc.amount ? `<div class="lpos-sum-row muted"><span>Subtotal</span><span>${money(sub)}</span></div><div class="lpos-sum-row ok"><span>Diskaun (${esc(disc.label)})</span><span>−${money(disc.amount)}</span></div>` : ''}
      <div class="lpos-sum-row lpos-sum-total"><span>Total</span><strong>${money(total)}</strong></div>
    </div>` : ''}

    <footer class="lpos-actions">
      <button type="button" class="lpos-btn lpos-btn-open" data-lpos-open-tickets>
        OPEN TICKETS${openCount ? ` <i class="lpos-ot-badge">${openCount}</i>` : ''}
      </button>
      <button type="button" class="lpos-btn lpos-btn-charge" data-pos-checkout ${count ? '' : 'disabled'}>
        CHARGE${count ? `<span>${money(total)}</span>` : ''}
      </button>
    </footer>
  </aside>`;
}

export function posHTML({ drawerBtn = '', pickupCount = 0 } = {}) {
  const q = pos.q.trim().toLowerCase();
  const cats = categories();
  const activeCat = cats.find((c) => c.id === pos.cat);
  const list = Store.menu
    .filter((m) => (!pos.cat || m.category === pos.cat) && (!q || `${m.name} ${m.desc || ''}`.toLowerCase().includes(q)))
    .sort((a, b) => (b.available - a.available) || a.name.localeCompare(b.name));
  const qtyIn = (id) => pos.lines.filter((l) => l.menuId === id).reduce((s, l) => s + l.qty, 0);

  return `<div class="lpos" data-lpos>
    <section class="lpos-left" aria-label="Senarai item POS">
      <header class="lpos-topbar">
        <div class="lpos-top-left">
          ${drawerBtn}
          <div class="lpos-cat-drop">
            <button type="button" class="lpos-cat-trigger" data-lpos-catmenu aria-expanded="${pos.catMenuOpen}">
              <span>${esc(activeCat ? activeCat.name : 'All items')}</span>
              ${icon.chevronDown}
            </button>
            ${pos.catMenuOpen ? `<div class="lpos-cat-menu" role="menu">
              <button type="button" class="${!pos.cat ? 'on' : ''}" data-pos-cat="">All items</button>
              ${cats.map((c) => `<button type="button" class="${pos.cat === c.id ? 'on' : ''}" data-pos-cat="${esc(c.id)}">${esc(c.icon || '')} ${esc(c.name)}</button>`).join('')}
            </div>` : ''}
          </div>
        </div>

        <div class="lpos-top-right">
          ${pos.searchOpen || pos.q ? `<div class="lpos-search-wrap">
            <input type="search" data-pos-q value="${esc(pos.q)}" placeholder="Cari item…" autocomplete="off" aria-label="Cari item">
            <button type="button" class="lpos-top-ico" data-lpos-search-close aria-label="Tutup carian">${icon.x}</button>
          </div>` : `<button type="button" class="lpos-top-ico" data-lpos-search-open aria-label="Cari item" title="Cari item">${icon.search}</button>`}
          <button type="button" class="lpos-queue-pill" data-mode="orders" title="Kembali ke senarai Pickup">
            ${icon.bag}<span>Pickup</span>${pickupCount ? `<i>${pickupCount}</i>` : ''}
          </button>
        </div>
      </header>

      <div class="lpos-grid-scroll">
        ${list.length ? `<div class="lpos-grid">${list.map((m) => {
          const n = qtyIn(m.id);
          const tileCls = tileClassFor(m.category);
          const r = priceRange(m);
          const priceLabel = r.max > r.min ? `${money(r.min)}+` : money(r.min);
          return `<div class="lpos-tile-slot">
            <button type="button" class="lpos-tile ${tileCls} ${m.available ? '' : 'is-off'} ${n ? 'in-cart' : ''}" data-pos-add="${esc(m.id)}" data-pos-drag="${esc(m.id)}" ${m.available ? '' : 'disabled'} aria-label="${esc(m.name)} ${priceLabel}">
              ${n ? `<i class="lpos-qty-badge">${n}</i>` : ''}
              <span class="lpos-tile-name">${esc(m.name)}</span>
              <span class="lpos-tile-price">${m.available ? priceLabel : 'Sold out'}</span>
            </button>
          </div>`;
        }).join('')}</div>`
        : `<div class="lpos-noitems"><div class="empty-emoji">🔍</div><h3>Tiada item</h3><p>Cuba carian atau kategori lain.</p></div>`}
      </div>

      <nav class="lpos-catbar" aria-label="Kategori menu">
        <div class="lpos-catbar-tabs">
          ${cats.map((c) => `<button type="button" class="lpos-ctab ${pos.cat === c.id ? 'on' : ''}" data-pos-cat="${esc(c.id)}">${esc(c.name)}</button>`).join('')}
        </div>
        <button type="button" class="lpos-ctab lpos-ctab-grid ${!pos.cat ? 'on' : ''}" data-pos-cat="" title="All items" aria-label="All items">${icon.grid}</button>
      </nav>
    </section>

    ${ticketHTML()}
  </div>`;
}

// ---------------------------------------------------------------------------
function discountHTML(subtotal) {
  const d = discountInfo(subtotal);
  const t = pos.discType;
  return `<div class="pos-disc">
    <div class="pos-disc-head"><span>Diskaun</span>
      <div class="seg sm">${[['none', 'Tiada'], ['percent', '%'], ['fixed', 'RM'], ['code', 'Kod']].map(([k, l]) => `<button type="button" class="${t === k ? 'on' : ''}" data-disc-type="${k}">${l}</button>`).join('')}</div>
    </div>
    ${t === 'percent' ? `<div class="pos-disc-row">
        <input class="input sm" data-disc="discValue" value="${esc(pos.discValue)}" inputmode="decimal" placeholder="cth: 10" aria-label="Peratus diskaun"><span class="pos-disc-unit">%</span>
        <div class="pos-quick">${[5, 10, 15, 20].map((v) => `<button type="button" class="fchip ${Number(pos.discValue) === v ? 'on' : ''}" data-disc-quick="${v}">${v}%</button>`).join('')}</div>
      </div>` : ''}
    ${t === 'fixed' ? `<div class="pos-disc-row"><span class="pos-disc-unit">RM</span><input class="input sm" data-disc="discValue" value="${esc(pos.discValue)}" inputmode="decimal" placeholder="cth: 5.00" aria-label="Jumlah diskaun"></div>` : ''}
    ${t === 'code' ? `<div class="pos-disc-row">
        <input class="input sm" data-disc="discCode" value="${esc(pos.discCode)}" placeholder="Kod promo, cth: DEMO10" autocapitalize="characters" aria-label="Kod promo">
        <button type="button" class="btn btn-dark btn-sm" data-disc-apply>Guna</button>
      </div>` : ''}
    <small class="pos-disc-msg ${d.error ? 'danger' : 'ok'}" data-disc-msg>${d.error ? esc(d.error) : d.amount ? `✓ Diskaun ${esc(d.label)} = −${money(d.amount)}` : ''}</small>
  </div>`;
}

function sumHTML(subtotal) {
  const d = discountInfo(subtotal);
  return `<div class="pos-sum">
    ${d.amount ? `<div><span>Subtotal</span><span>${money(subtotal)}</span></div><div class="discount"><span>Diskaun (${esc(d.label)})</span><span>−${money(d.amount)}</span></div>` : ''}
    <div class="pos-total"><span>Jumlah</span><strong>${money(+(subtotal - d.amount).toFixed(2))}</strong></div>
  </div>`;
}

function openDiscountModal(refresh) {
  const md = modal('', { title: 'Diskaun / Kod Promo' });
  const draw = () => {
    const sub = ticketTotal();
    md.el.innerHTML = `${discountHTML(sub)}${sub ? sumHTML(sub) : ''}<div class="btn-row"><button type="button" class="btn btn-primary btn-block" data-close>Selesai</button></div>`;
  };
  draw();
  md.el.addEventListener('input', (e) => {
    const df = e.target.dataset.disc;
    if (!df) return;
    pos[df] = df === 'discValue' ? e.target.value.replace(/[^0-9.]/g, '') : e.target.value;
    if (df === 'discValue') {
      const sub = ticketTotal();
      const d = discountInfo(sub);
      const sum = md.el.querySelector('.pos-sum');
      if (sum) sum.outerHTML = sumHTML(sub);
      const msg = md.el.querySelector('[data-disc-msg]');
      if (msg) {
        msg.className = `pos-disc-msg ${d.error ? 'danger' : 'ok'}`;
        msg.textContent = d.error || (d.amount ? `✓ Diskaun ${d.label} = −${money(d.amount)}` : '');
      }
      refresh();
    }
  });
  md.el.addEventListener('click', (e) => {
    const dt = e.target.closest('[data-disc-type]');
    if (dt) { pos.discType = dt.dataset.discType; pos.discValue = ''; pos.discCode = ''; draw(); refresh(); return; }
    const dq = e.target.closest('[data-disc-quick]');
    if (dq) { pos.discValue = dq.dataset.discQuick; draw(); refresh(); return; }
    if (e.target.closest('[data-disc-apply]')) {
      const d = discountInfo(ticketTotal());
      if (d.error) toast(d.error, 'error');
      else if (d.amount) toast(`Kod ${d.label} digunakan`, 'success');
      draw();
      refresh();
    }
  });
}

/** Demo Rewards phone on the payment screen. */
function loyaltyState() {
  const raw = pos.phone.trim();
  if (!raw) return { cls: '', phone: '', hint: 'Masukkan nombor telefon demo untuk simulasi point Demo Rewards. Biar kosong jika tidak mahu.' };
  const phone = normalizeLoyaltyPhone(raw);
  if (!phone) return { cls: 'bad', phone: '', hint: 'Nombor tidak sah — guna nombor mobile Malaysia (cth: 0100000000).' };
  return { cls: 'ok', phone, hint: `✓ Simulasi: 1 cap + 10 point akan dimasukkan ke <b>${esc(phone)}</b> bila jualan selesai.` };
}

function availablePosPayments() {
  const s = Store.settings;
  const list = [];
  if (s.payments?.cash !== false) list.push({ id: 'cash', label: 'Tunai', icon: '💵', builtin: true, requireRef: false });
  if (s.payments?.duitnow !== false) list.push({ id: 'duitnow', label: 'DuitNow QR', icon: '📱', builtin: true, requireRef: false });
  if (s.payments?.online) list.push({ id: 'online', label: 'Online / FPX', icon: '🌐', builtin: true, requireRef: false });
  (s.customPayments || []).forEach((cp) => {
    if (cp.enabled && String(cp.name || '').trim()) {
      list.push({
        id: cp.id,
        label: cp.name.trim(),
        icon: cp.icon || '💳',
        builtin: false,
        requireRef: !!cp.requireRef,
        refLabel: cp.refLabel || 'No. rujukan',
      });
    }
  });
  if (!list.length) list.push({ id: 'cash', label: 'Tunai', icon: '💵', builtin: true, requireRef: false });
  return list;
}

function defaultPosMethod() {
  const methods = availablePosPayments();
  const preferred = Store.settings?.posSettings?.defaultMethod;
  return methods.some((m) => m.id === preferred) ? preferred : methods[0].id;
}

function checkoutHTML() {
  const lines = ticketLines();
  const subtotal = ticketTotal();
  const total = payable();
  const cashNum = Number(pos.cash) || 0;
  const change = +(cashNum - total).toFixed(2);
  const quick = [...new Set([Math.ceil(total), Math.ceil(total / 5) * 5, Math.ceil(total / 10) * 10, 50, 100].filter((v) => v >= total))].slice(0, 4);
  const s = Store.settings;
  const methods = availablePosPayments();
  if (!methods.some((m) => m.id === pos.method)) pos.method = defaultPosMethod();
  const activeMethod = methods.find((m) => m.id === pos.method) || methods[0];
  return `<div class="pos-checkout">
    <ul class="pos-lines">${lines.map((l) => `<li data-key="${esc(l.key)}">
      <div class="pl-main">
        <strong>${esc(l.item.name)}</strong>
        ${variantText(l.variant) ? `<small>${esc(variantText(l.variant))}</small>` : ''}
        ${l.note ? `<small class="note">📝 ${esc(l.note)}</small>` : ''}
        <small class="muted">${money(l.unitPrice)}${hasChoices(l.item) ? ` • <button type="button" class="link-btn pl-edit" data-edit-line>Ubah</button>` : ''}</small>
      </div>
      <div class="stepper"><button data-dec aria-label="Kurang">${icon.minus}</button><output>${l.qty}</output><button data-inc aria-label="Tambah">${icon.plus}</button></div>
      <strong class="pl-total">${money(l.lineTotal)}</strong>
    </li>`).join('')}</ul>
    ${discountHTML(subtotal)}
    ${sumHTML(subtotal)}

    <div class="pos-loyalty ${loyaltyState().cls}">
      <div class="plo-head"><span class="plo-chip">⭐ Demo Rewards</span><small>Simulasi: 1 cap + 10 point</small></div>
      <input class="input" data-pf="phone" value="${esc(pos.phone)}" placeholder="No. telefon demo (cth: 010-000 0000)" inputmode="tel" autocomplete="off" maxlength="15" aria-describedby="pos-loyalty-hint">
      <small id="pos-loyalty-hint" class="plo-hint" data-loyalty-hint>${loyaltyState().hint}</small>
    </div>

    <details class="pos-cust" ${pos.name || pos.note ? 'open' : ''}>
      <summary>Nama &amp; nota <small>(pilihan)</small></summary>
      <input class="input sm" data-pf="name" value="${esc(pos.name)}" placeholder="Nama (Walk-in)" maxlength="40">
      <input class="input sm" data-pf="note" value="${esc(pos.note)}" placeholder="Nota (cth: kurang manis, bungkus)" maxlength="120">
    </details>

    <div class="pos-pay-methods" role="radiogroup" aria-label="Kaedah bayaran">
      ${methods.map((m) => `<button type="button" class="pos-pm-btn ${pos.method === m.id ? 'on' : ''}" data-method="${esc(m.id)}" aria-pressed="${pos.method === m.id}"><span>${esc(m.icon)}</span><b>${esc(m.label)}</b></button>`).join('')}
    </div>
    ${activeMethod.id === 'cash' ? `<div class="pos-cash">
        <label class="label" for="pos-cash">Tunai diterima (RM)</label>
        <input id="pos-cash" class="input pos-cash-in" data-pf="cash" value="${esc(pos.cash)}" inputmode="decimal" placeholder="${total.toFixed(2)}">
        <div class="pos-quick">${quick.map((v) => `<button class="fchip" data-cash="${v}">RM${v}</button>`).join('')}<button class="fchip" data-cash="${total.toFixed(2)}">Tepat</button></div>
        <div class="pos-change ${pos.cash && change < 0 ? 'short' : ''}">
          <span>${pos.cash && change < 0 ? 'Tidak cukup' : 'Baki'}</span><strong>${pos.cash ? money(Math.abs(change)) : '—'}</strong>
        </div>
      </div>` : activeMethod.id === 'duitnow' ? `<div class="pos-qr">
        <div class="pos-qr-box">${s.duitnowQR ? `<img src="${esc(s.duitnowQR)}" alt="DuitNow QR">` : '<div data-pos-demo-qr></div>'}</div>
        <p class="muted small center">Minta pelanggan scan &amp; bayar <b class="pos-qr-amt">${money(total)}</b>${s.duitnowQR ? '' : ' (QR demo — muat naik QR sebenar di Shop &amp; Payment)'}. Sahkan bayaran diterima sebelum tekan.</p>
      </div>` : `<div class="pos-custom-pay">
        <div class="pos-cp-head"><span>${esc(activeMethod.icon)}</span><div><strong>${esc(activeMethod.label)}</strong><small class="muted">Jumlah: <b class="pos-qr-amt">${money(total)}</b></small></div></div>
        <label class="label" for="pos-payref">${esc(activeMethod.refLabel || 'No. rujukan')}${activeMethod.requireRef ? ' *' : ' (pilihan)'}</label>
        <input id="pos-payref" class="input sm" data-pf="payRef" value="${esc(pos.payRef)}" placeholder="${activeMethod.requireRef ? 'Wajib diisi' : 'Pilihan (cth: ID transaksi)'}" maxlength="40">
      </div>`}

    <div class="pos-actions">
      <button class="btn btn-ghost" data-pos-pay="prepare">👨‍🍳 Bayar &amp; Sediakan</button>
      <button class="btn btn-primary btn-lg" data-pos-pay="done">${icon.check} Bayar &amp; Selesai</button>
    </div>
  </div>`;
}

async function charge(mode) {
  const lines = ticketLines();
  if (!lines.length) throw new Error('Tiket kosong.');
  const unavailable = lines.find((l) => !l.item.available);
  if (unavailable) throw new Error(`${unavailable.item.name} sudah sold out.`);
  const subtotal = ticketTotal();
  const disc = discountInfo(subtotal);
  if (disc.error) throw new Error(disc.error);
  const total = +(subtotal - disc.amount).toFixed(2);
  const cashNum = Number(pos.cash) || 0;
  const methods = availablePosPayments();
  const activeMethod = methods.find((m) => m.id === pos.method) || methods[0];
  const methodId = activeMethod.id;
  const methodLabel = activeMethod.label;
  const payRef = methodId === 'cash' || methodId === 'duitnow' ? '' : pos.payRef.trim();
  if (methodId === 'cash' && pos.cash && cashNum < total) throw new Error('Tunai diterima kurang daripada jumlah.');
  if (activeMethod.requireRef && !payRef) throw new Error(`Sila isi ${activeMethod.refLabel || 'nombor rujukan'}.`);
  const loyalty = loyaltyState();
  if (loyalty.cls === 'bad') throw new Error('No. telefon Demo Rewards tidak sah. Betulkan atau kosongkan.');
  const u = Store.user;
  const now = new Date();
  const id = orderId(now);
  const order = {
    id,
    source: 'pos',
    createdAt: now.getTime(),
    updatedAt: now.getTime(),
    customer: { uid: u.id, name: pos.name.trim() || (pos.orderType === 'dine-in' && pos.table ? `Meja ${pos.table}` : 'Walk-in'), phone: loyalty.phone, email: '' },
    loyaltyOptIn: !!loyalty.phone,
    items: lines.map((l) => ({ menuId: l.menuId, name: l.item.name, art: l.item.art || '', unitPrice: l.unitPrice, qty: l.qty, variant: l.variant, note: l.note || '' })),
    specialRequest: pos.note.trim(),
    subtotal,
    discount: disc.amount,
    promoCode: disc.amount ? disc.label : '',
    discountType: disc.amount ? pos.discType : '',
    total,
    pickupDate: todayStr(),
    pickupTime: now.toTimeString().slice(0, 5),
    location: Store.settings.locations?.[0]?.id || '',
    orderType: pos.orderType || 'walk-in',
    ...(pos.orderType === 'dine-in' && pos.table ? { table: String(pos.table) } : {}),
    payment: { method: methodId, methodLabel, ...(payRef ? { ref: payRef } : {}), status: 'Pending', receipt: '' },
    status: 'Pending Confirmation',
    history: [{ status: 'Pending Confirmation', at: now.getTime() }],
    pushSub: null,
    staff: { uid: u.id, name: u.name || u.email || '' },
  };
  await Store.createOrder(order, () => {});
  const paid = {
    ...order.payment,
    status: 'Verified',
    ...(methodId === 'cash' ? { cashReceived: pos.cash ? cashNum : total, change: pos.cash ? +(cashNum - total).toFixed(2) : 0 } : {}),
  };
  await Store.updateOrder(id, { status: mode === 'done' ? 'Completed' : 'Preparing', payment: paid });
  return { id, total, subtotal, discount: disc.amount, discountLabel: disc.label, change: paid.change || 0, method: methodId, methodLabel, payRef, mode, loyaltyPhone: loyalty.phone };
}

function openCheckout(refresh) {
  pos.method = defaultPosMethod();
  pos.payRef = '';
  const md = modal('', { title: 'Bayaran', wide: false });
  const draw = () => {
    if (!pos.lines.length) { md.close(); refresh(); return; }
    md.el.innerHTML = checkoutHTML();
    const demo = md.el.querySelector('[data-pos-demo-qr]');
    if (demo) renderQR(demo, `DUITNOW-DEMO|DEMO CAFE|${payable().toFixed(2)}`, 180);
  };
  draw();
  const updateSums = () => {
    const sub = ticketTotal();
    const d = discountInfo(sub);
    const sum = md.el.querySelector('.pos-sum');
    if (sum) sum.outerHTML = sumHTML(sub);
    const msg = md.el.querySelector('[data-disc-msg]');
    if (msg) {
      msg.className = `pos-disc-msg ${d.error ? 'danger' : 'ok'}`;
      msg.textContent = d.error || (d.amount ? `✓ Diskaun ${d.label} = −${money(d.amount)}` : '');
    }
    const total = payable();
    const box = md.el.querySelector('.pos-change');
    if (box) {
      const change = +((Number(pos.cash) || 0) - total).toFixed(2);
      box.classList.toggle('short', !!pos.cash && change < 0);
      box.innerHTML = `<span>${pos.cash && change < 0 ? 'Tidak cukup' : 'Baki'}</span><strong>${pos.cash ? money(Math.abs(change)) : '—'}</strong>`;
    }
    const cashIn = md.el.querySelector('.pos-cash-in');
    if (cashIn) cashIn.placeholder = total.toFixed(2);
    const amt = md.el.querySelector('.pos-qr-amt');
    if (amt) amt.textContent = money(total);
  };
  md.el.addEventListener('input', (e) => {
    const df = e.target.dataset.disc;
    if (df) {
      pos[df] = df === 'discValue' ? e.target.value.replace(/[^0-9.]/g, '') : e.target.value;
      if (df === 'discValue') updateSums();
      return;
    }
    const f = e.target.dataset.pf;
    if (!f) return;
    pos[f] = f === 'cash' ? e.target.value.replace(/[^0-9.]/g, '') : e.target.value;
    if (f === 'phone') {
      const st = loyaltyState();
      const box = md.el.querySelector('.pos-loyalty');
      if (box) box.className = `pos-loyalty ${st.cls}`;
      const hint = md.el.querySelector('[data-loyalty-hint]');
      if (hint) hint.innerHTML = st.hint;
      return;
    }
    if (f === 'cash') {
      const total = payable();
      const change = +((Number(pos.cash) || 0) - total).toFixed(2);
      const box = md.el.querySelector('.pos-change');
      if (box) {
        box.classList.toggle('short', !!pos.cash && change < 0);
        box.innerHTML = `<span>${pos.cash && change < 0 ? 'Tidak cukup' : 'Baki'}</span><strong>${pos.cash ? money(Math.abs(change)) : '—'}</strong>`;
      }
    }
  });
  md.el.addEventListener('click', (e) => {
    const li = e.target.closest('[data-key]');
    if (li && e.target.closest('[data-edit-line]')) {
      const l = pos.lines.find((x) => x.key === li.dataset.key);
      if (l) openVariantPicker(l.menuId, () => { draw(); refresh(); }, l.key);
      return;
    }
    if (li && e.target.closest('[data-inc]')) { const l = pos.lines.find((x) => x.key === li.dataset.key); setQty(li.dataset.key, l.qty + 1); draw(); refresh(); return; }
    if (li && e.target.closest('[data-dec]')) { const l = pos.lines.find((x) => x.key === li.dataset.key); setQty(li.dataset.key, l.qty - 1); draw(); refresh(); return; }
    const m = e.target.closest('[data-method]');
    if (m) { pos.method = m.dataset.method; pos.payRef = ''; draw(); return; }
    const dt = e.target.closest('[data-disc-type]');
    if (dt) { pos.discType = dt.dataset.discType; pos.discValue = ''; pos.discCode = ''; draw(); return; }
    const dq = e.target.closest('[data-disc-quick]');
    if (dq) { pos.discValue = dq.dataset.discQuick; draw(); return; }
    if (e.target.closest('[data-disc-apply]')) {
      const d = discountInfo(ticketTotal());
      if (d.error) toast(d.error, 'error');
      else if (d.amount) toast(`Kod ${d.label} digunakan`, 'success');
      draw();
      return;
    }
    const c = e.target.closest('[data-cash]');
    if (c) { pos.cash = String(c.dataset.cash); draw(); return; }
    const pay = e.target.closest('[data-pos-pay]');
    if (pay) {
      busy(pay, async () => {
        const r = await charge(pay.dataset.posPay);
        md.close();
        resetTicket();
        refresh();
        showDone(r);
      });
    }
  });
}

function showDone(r) {
  const cfg = posPrintConfig();
  const ps = printerState();
  const paidLabel = r.methodLabel || payLabel(r.method);
  const canAutoBT = cfg.autoPrintAfterPay && ps.supported && ps.paired;

  const md = modal(`<div class="pos-done">
      <div class="success-check">${icon.check}</div>
      <h2>Jualan berjaya</h2>
      <p class="oid">${esc(r.id)}</p>
      <div class="kv">
        ${r.discount ? `<div><span>Subtotal</span><strong>${money(r.subtotal)}</strong></div><div class="ok"><span>Diskaun (${esc(r.discountLabel)})</span><strong>−${money(r.discount)}</strong></div>` : ''}
        <div><span>Jumlah</span><strong>${money(r.total)}</strong></div>
        <div><span>Bayaran</span><strong>${esc(paidLabel)}</strong></div>
        ${r.payRef ? `<div><span>Rujukan</span><strong>${esc(r.payRef)}</strong></div>` : ''}
        ${r.method === 'cash' ? `<div class="pos-change-row"><span>Baki kepada pelanggan</span><strong>${money(r.change)}</strong></div>` : ''}
        <div><span>Status</span><strong>${r.mode === 'done' ? 'Selesai' : 'Sedang disediakan (dalam senarai To Do)'}</strong></div>
      </div>
      <div class="pos-bt-status" data-bt-status hidden></div>
      ${r.loyaltyPhone ? `<div class="pos-loyalty-done" data-loyalty-done>⭐ <span>${r.mode === 'done'
        ? `Simulasi: menambah point Demo Rewards ke <b>${esc(r.loyaltyPhone)}</b>…`
        : `1 cap + 10 point akan dimasukkan ke <b>${esc(r.loyaltyPhone)}</b> bila pesanan ditanda Selesai.`}</span></div>` : ''}
      <div class="btn-row wrap">
        ${ps.supported ? `<button class="btn btn-dark" data-print-bt>${icon.print} ${ps.paired ? 'Cetak Bluetooth' : 'Pair &amp; Cetak BT'}</button>` : ''}
        <button class="btn btn-ghost" data-print>${icon.print} Resit Browser</button>
        <button class="btn btn-primary" data-close>Jualan Baru</button>
      </div>
    </div>`, { title: 'Selesai' });

  const statusBox = md.el.querySelector('[data-bt-status]');
  const setStatus = (cls, html) => {
    if (!statusBox) return;
    statusBox.hidden = false;
    statusBox.className = `pos-bt-status ${cls}`;
    statusBox.innerHTML = html;
  };

  const runBluetoothPrint = async ({ pairIfNeeded = false } = {}) => {
    const o = Store.order(r.id);
    if (!o) return;
    try {
      if (!printerState().paired && pairIfNeeded) {
        setStatus('is-busy', '🔵 Memilih printer Bluetooth…');
        await connectPrinter();
      }
      setStatus('is-busy', `🖨️ Menghantar resit ${cfg.printCopies > 1 ? `(${cfg.printCopies} salinan) ` : ''}ke printer Bluetooth…`);
      await printPosCustomerReceipt(o);
      setStatus('is-ok', `✅ Resit pelanggan berjaya dicetak (${esc(printerState().name)} • ${cfg.paperWidth}mm).`);
    } catch (err) {
      setStatus('is-err', `⚠️ ${esc(err?.message || 'Printer Bluetooth tidak bersambung.')} Tekan <b>Cetak Bluetooth</b> untuk cuba semula.`);
    }
  };

  // Auto-print customer receipt via Bluetooth after POS payment completes
  if (canAutoBT) {
    runBluetoothPrint();
  } else if (cfg.autoPrintAfterPay && ps.supported && !ps.paired) {
    setStatus('is-hint', 'ℹ️ Auto-print aktif: tekan <b>Pair &amp; Cetak BT</b> atau sambung di <b>Admin → Setting POS</b>.');
  }

  $('[data-print-bt]', md.el)?.addEventListener('click', () => runBluetoothPrint({ pairIfNeeded: true }));
  $('[data-print]', md.el).addEventListener('click', () => {
    const o = Store.order(r.id);
    if (o) printReceipt(o);
  });
  if (r.loyaltyPhone && r.mode === 'done') {
    const show = (d) => {
      const box = md.el.querySelector('[data-loyalty-done]');
      if (!box) return;
      box.classList.add(d.ok ? 'ok' : 'bad');
      box.innerHTML = !d.ok
        ? `⚠️ <span>Point belum dimasukkan: ${esc(d.error || 'cuba lagi dari senarai pesanan')}</span>`
        : d.already
          ? `⭐ <span>Point untuk jualan ini sudah dimasukkan ke <b>${esc(d.phone || r.loyaltyPhone)}</b>.</span>`
          : `⭐ <span><b>+${d.points || 10} point</b> · Cap ${d.stamp || '?'}/10 → <b>${esc(d.phone || r.loyaltyPhone)}</b>${d.newMember ? ' (ahli baru)' : ''}${d.rewards?.length ? ` · 🎁 ${esc(d.rewards.join(', '))}` : ''}</span>`;
    };
    const ready = loyaltyResult(r.id);
    if (ready) show(ready);
    else {
      const onAward = (e) => {
        if (e.detail?.orderId !== r.id) return;
        window.removeEventListener('loyalty:result', onAward);
        show(e.detail);
      };
      window.addEventListener('loyalty:result', onAward);
    }
  }
}

// ---------------------------------------------------------------------------
// Pointer-based Drag & Drop (mouse + touch) into Ticket drop zone.
// Uses a floating ghost tile, live drop-target highlight, and generous hit-box.
// ---------------------------------------------------------------------------
let suppressClickUntil = 0;

function bindDragToCart(root, ctx) {
  const host = root.querySelector('[data-lpos]');
  if (!host) return;
  const dropZone = root.querySelector('[data-pos-dropzone]');
  if (!dropZone) return;

  let active = null; // { id, item, tile, pointerId, pointerType, startX, startY, dragging, ghost, holdTimer, overDrop, tileCls }

  const isInsideDrop = (x, y) => {
    const r = dropZone.getBoundingClientRect();
    const pad = 20;
    return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  };

  const cleanup = () => {
    if (!active) return;
    clearTimeout(active.holdTimer);
    if (active.ghost) active.ghost.remove();
    active.tile?.classList.remove('is-dragging');
    host.classList.remove('is-drag-active');
    dropZone.classList.remove('is-drop-ready', 'is-drop-hover');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    active = null;
  };

  const startDrag = (x, y) => {
    if (!active || active.dragging) return;
    active.dragging = true;
    const rect = active.tile.getBoundingClientRect();
    const ghost = document.createElement('div');
    ghost.className = `lpos-drag-ghost ${active.tileCls}`;
    ghost.innerHTML = `<span class="lpos-tile-name">${esc(active.item.name)}</span><span class="lpos-tile-price">${money(priceRange(active.item).min)}</span>`;
    ghost.style.width = `${Math.max(108, Math.min(156, rect.width))}px`;
    ghost.style.height = `${Math.max(92, Math.min(126, rect.height))}px`;
    ghost.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%) scale(1.06) rotate(-2deg)`;
    document.body.appendChild(ghost);
    active.ghost = ghost;
    active.tile.classList.add('is-dragging');
    host.classList.add('is-drag-active');
    dropZone.classList.add('is-drop-ready');
    if (navigator.vibrate) navigator.vibrate(20);
  };

  const onMove = (e) => {
    if (!active || e.pointerId !== active.pointerId) return;
    const dx = e.clientX - active.startX;
    const dy = e.clientY - active.startY;
    const dist = Math.hypot(dx, dy);

    if (!active.dragging) {
      if (active.pointerType === 'mouse' && dist >= 7) {
        startDrag(e.clientX, e.clientY);
      } else if (active.pointerType !== 'mouse' && dist > 14 && Math.abs(dy) > Math.abs(dx)) {
        // User is scrolling the menu grid vertically on touch → cancel hold timer.
        return cleanup();
      } else if (active.pointerType !== 'mouse' && dx > 22 && Math.abs(dx) > Math.abs(dy) * 1.15) {
        // Horizontal drag toward Ticket immediately enters drag mode on touch!
        startDrag(e.clientX, e.clientY);
      } else {
        return;
      }
    }

    e.preventDefault();
    const over = isInsideDrop(e.clientX, e.clientY);
    active.overDrop = over;
    active.ghost.style.transform = `translate3d(${e.clientX}px, ${e.clientY}px, 0) translate(-50%, -50%) scale(${over ? 1.12 : 1.05}) rotate(${over ? 0 : -2}deg)`;
    active.ghost.classList.toggle('over-drop', over);
    dropZone.classList.toggle('is-drop-hover', over);
  };

  const dropAdd = (id, m) => {
    suppressClickUntil = Date.now() + 260;
    if (hasChoices(m)) {
      return openVariantPicker(id, () => ctx.refresh());
    }
    addItem(id);
    toast(`${m.name} ditambah ke Ticket`, 'success', 1400);
    ctx.refresh();
  };

  const onUp = (e) => {
    if (!active || e.pointerId !== active.pointerId) return;
    const { id, item, dragging, overDrop, ghost } = active;
    if (dragging) {
      suppressClickUntil = Date.now() + 280;
      if (overDrop || isInsideDrop(e.clientX, e.clientY)) {
        if (ghost) {
          const r = dropZone.getBoundingClientRect();
          ghost.style.transition = 'transform .18s ease, opacity .18s ease';
          ghost.style.transform = `translate3d(${r.left + r.width / 2}px, ${r.top + Math.min(180, r.height / 2)}px, 0) translate(-50%, -50%) scale(.45)`;
          ghost.style.opacity = '0';
          setTimeout(() => ghost.remove(), 190);
          active.ghost = null;
        }
        cleanup();
        dropAdd(id, item);
        return;
      }
      if (ghost) {
        const tr = active.tile.getBoundingClientRect();
        ghost.style.transition = 'transform .18s ease, opacity .18s ease';
        ghost.style.transform = `translate3d(${tr.left + tr.width / 2}px, ${tr.top + tr.height / 2}px, 0) translate(-50%, -50%) scale(.85)`;
        ghost.style.opacity = '0';
        setTimeout(() => ghost.remove(), 190);
        active.ghost = null;
      }
    }
    cleanup();
  };

  const onCancel = () => cleanup();

  host.addEventListener('pointerdown', (e) => {
    const tile = e.target.closest('[data-pos-drag]');
    if (!tile || tile.disabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const id = tile.dataset.posDrag;
    const item = Store.menuItem(id);
    if (!item || !item.available) return;
    cleanup();
    active = {
      id,
      item,
      tile,
      tileCls: tileClassFor(item.category),
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      dragging: false,
      ghost: null,
      overDrop: false,
      holdTimer: e.pointerType !== 'mouse' ? setTimeout(() => {
        if (active && !active.dragging) startDrag(active.startX, active.startY);
      }, 170) : null,
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  });
}

// ---------------------------------------------------------------------------
export function bindPOS(root, ctx) {
  if (pos.justDropped) {
    setTimeout(() => {
      pos.justDropped = false;
      root.querySelector('[data-pos-dropzone]')?.classList.remove('dropped');
    }, 520);
  }
  const just = $('.pt-line.just', root);
  if (just) {
    const list = just.parentElement;
    if (list) list.scrollTop = Math.max(0, just.offsetTop - list.offsetTop - list.clientHeight + just.offsetHeight + 8);
  }

  bindDragToCart(root, ctx);

  const input = $('[data-pos-q]', root);
  input?.addEventListener('input', () => { pos.q = input.value; ctx.refresh({ keepFocus: '[data-pos-q]' }); });
  if (pos.searchOpen && input && !input.value) input.focus();

  const typeSel = $('[data-lpos-type]', root);
  typeSel?.addEventListener('change', () => {
    pos.orderType = typeSel.value;
    if (pos.orderType !== 'dine-in') pos.table = '';
    ctx.refresh();
  });

  const tableSel = $('[data-lpos-table]', root);
  tableSel?.addEventListener('change', () => { pos.table = tableSel.value; });

  root.addEventListener('click', async (e) => {
    const target = e.target;

    // Close open popovers when clicking outside them
    if (pos.catMenuOpen && !target.closest('.lpos-cat-drop')) { pos.catMenuOpen = false; ctx.refresh(); return; }
    if (pos.moreMenuOpen && !target.closest('.lpos-menu-anchor')) { pos.moreMenuOpen = false; ctx.refresh(); return; }

    if (target.closest('[data-lpos-catmenu]')) { pos.catMenuOpen = !pos.catMenuOpen; pos.moreMenuOpen = false; return ctx.refresh(); }
    if (target.closest('[data-lpos-more]')) { pos.moreMenuOpen = !pos.moreMenuOpen; pos.catMenuOpen = false; return ctx.refresh(); }
    if (target.closest('[data-lpos-search-open]')) { pos.searchOpen = true; return ctx.refresh({ keepFocus: '[data-pos-q]' }); }
    if (target.closest('[data-lpos-search-close]')) { pos.searchOpen = false; pos.q = ''; return ctx.refresh(); }

    if (target.closest('[data-lpos-cust]')) { pos.moreMenuOpen = false; return openCustomerModal(() => ctx.refresh()); }
    if (target.closest('[data-pos-disc-open]')) { pos.moreMenuOpen = false; return openDiscountModal(() => ctx.refresh()); }
    if (target.closest('[data-lpos-hold]')) {
      pos.moreMenuOpen = false;
      saveCurrentAsOpenTicket();
      return ctx.refresh();
    }
    if (target.closest('[data-lpos-open-tickets]')) return openTicketsModal(() => ctx.refresh());

    const add = target.closest('[data-pos-add]');
    if (add) {
      if (Date.now() < suppressClickUntil) return;
      const m = Store.menuItem(add.dataset.posAdd);
      if (m && m.available) {
        toast('Tarik & lepas ke Ticket → (atau tahan sekejap untuk seret)', 'info', 2100);
        add.classList.remove('nudge-drag');
        void add.offsetWidth;
        add.classList.add('nudge-drag');
      }
      return;
    }

    const cat = target.closest('[data-pos-cat]');
    if (cat) { pos.cat = cat.dataset.posCat; pos.catMenuOpen = false; return ctx.refresh(); }
    if (target.closest('[data-t-toggle]')) { pos.ticketOpen = !pos.ticketOpen; return ctx.refresh(); }

    const tl = target.closest('.pt-line');
    if (tl) {
      const line = pos.lines.find((x) => x.key === tl.dataset.key);
      if (!line) return;
      if (target.closest('[data-t-inc]')) { setQty(line.key, line.qty + 1); pos.lastKey = line.key; return ctx.refresh(); }
      if (target.closest('[data-t-dec]')) { setQty(line.key, line.qty - 1); pos.lastKey = ''; return ctx.refresh(); }
      if (target.closest('[data-t-edit]')) return openVariantPicker(line.menuId, () => ctx.refresh(), line.key);
      return;
    }

    if (target.closest('[data-pos-clear]')) {
      pos.moreMenuOpen = false;
      if (await confirmDialog('Kosongkan tiket semasa?', { ok: 'Kosongkan', danger: true })) { resetTicket(); ctx.refresh(); }
      return;
    }
    if (target.closest('[data-pos-checkout]')) openCheckout(() => ctx.refresh());
  });
}

export const posTicketCount = ticketCount;
