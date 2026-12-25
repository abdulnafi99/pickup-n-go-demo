// ---------------------------------------------------------------------------
// Bluetooth thermal printer (58mm / 80mm, ESC/POS) — Web Bluetooth (BLE)
//
// • Optimised BLE connection:
//   - Prioritised GATT thermal-printer service discovery
//   - Configurable chunk size (20–180 bytes), delay, and write mode
//   - Packet-level retry with automatic fallback to 20-byte chunks
//   - Smart exponential backoff reconnect & clean manual disconnect
// • Optimised Receipt Safe Area:
//   - Supports 58mm (32 cols) and 80mm (48 cols)
//   - Software left/right safe margin padding (works on all printers)
//   - Configurable top & bottom feed lines so tear bar never clips text
//   - Auto-print customer receipt after POS payment + 1 or 2 copies
// ---------------------------------------------------------------------------
import { Store } from './store.js';
import { toast } from './ui.js';
import { variantText } from './cart.js';
import { money, fmtDate, fmtTime } from './utils.js';
import { payLabel } from './whatsapp.js';
import { loyaltyUrl } from './loyalty.js';

const SETTINGS_KEY = 'png_printer';      // { id, name, auto, serviceUuid, lastConnectedAt }
const PRINTED_KEY = 'png_printed';       // order ids already printed on this device

// Common BLE GATT services used by 58mm / 80mm thermal receipt printers (in priority order).
const SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb', // Standard POS / Xprinter / Rongta
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Star / Munbyn / generic BLE thermal
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip ISSC transparent UART
  'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f', // Bixolon / ESC-POS BLE
  '0000ff00-0000-1000-8000-00805f9b34fb', // Common Chinese 58mm BLE
  '0000ffe0-0000-1000-8000-00805f9b34fb', // HM-10 / transparent BLE
  '0000fee7-0000-1000-8000-00805f9b34fb', // WeChat / printer BLE
  '0000ae30-0000-1000-8000-00805f9b34fb', // Mini thermal BLE
  '0000af30-0000-1000-8000-00805f9b34fb', // Mini thermal BLE alt
  '0000ffb0-0000-1000-8000-00805f9b34fb', // POS thermal alt
];

const readJSON = (k, f) => { try { return JSON.parse(localStorage.getItem(k)) ?? f; } catch { return f; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, min, max, f) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : f;
};

let device = null;
let characteristic = null;
let activeServiceUuid = '';
let connecting = false;
let manualDisconnect = false;
let retryTimer = null;
let retries = 0;
let lastError = '';
let pending = []; // { id, opts } waiting for printer to reconnect

const settings = () => readJSON(SETTINGS_KEY, {});
const emit = () => window.dispatchEvent(new CustomEvent('printer:change'));

export function posPrintConfig(override = null) {
  const base = Store.settings?.posSettings || {};
  const c = override ? { ...base, ...override } : base;
  const paperWidth = String(c.paperWidth) === '80' ? '80' : '58';
  const totalCols = paperWidth === '80' ? 48 : 32;
  const marginCols = clamp(c.marginCols, 0, 4, 1);
  return {
    autoPrintAfterPay: c.autoPrintAfterPay !== false,
    printCopies: clamp(c.printCopies, 1, 2, 1),
    paperWidth,
    totalCols,
    marginCols,
    innerCols: Math.max(20, totalCols - marginCols * 2),
    feedTop: clamp(c.feedTop, 0, 4, 1),
    feedBottom: clamp(c.feedBottom, 2, 8, 4),
    autoCut: c.autoCut !== false,
    openDrawer: !!c.openDrawer,
    showQR: c.showQR !== false,
    showCashDetails: c.showCashDetails !== false,
    headerNote: String(c.headerNote ?? '').trim(),
    footerNote: String(c.footerNote ?? 'Terima kasih! Sila datang lagi.').trim(),
    chunkSize: [20, 64, 128, 180].includes(Number(c.chunkSize)) ? Number(c.chunkSize) : 20,
    chunkDelayMs: clamp(c.chunkDelayMs, 4, 40, 12),
    writeMode: ['auto', 'no-response', 'with-response'].includes(c.writeMode) ? c.writeMode : 'auto',
    autoReconnect: c.autoReconnect !== false,
  };
}

export const printerSupported = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

export function printerState() {
  const s = settings();
  const cfg = posPrintConfig();
  return {
    supported: printerSupported(),
    paired: !!s.id,
    connected: !!characteristic,
    connecting,
    name: s.name || device?.name || 'Printer Bluetooth',
    auto: s.auto !== false,
    waiting: pending.length,
    serviceUuid: activeServiceUuid || s.serviceUuid || '',
    lastConnectedAt: s.lastConnectedAt || 0,
    lastError,
    writeMode: cfg.writeMode,
    paperWidth: cfg.paperWidth,
    canWriteNoResp: !!characteristic?.properties?.writeWithoutResponse,
    canWriteResp: !!characteristic?.properties?.write,
  };
}

// ---------------------------------------------------------------------------
// Connect / reconnect / disconnect
// ---------------------------------------------------------------------------
async function findWritable(server) {
  const services = await server.getPrimaryServices();
  // Prefer known printer services in priority order
  const rank = (uuid) => {
    const idx = SERVICES.indexOf(String(uuid).toLowerCase());
    return idx >= 0 ? idx : SERVICES.length + 1;
  };
  const sorted = [...services].sort((a, b) => rank(a.uuid) - rank(b.uuid));
  for (const svc of sorted) {
    let chars = [];
    try { chars = await svc.getCharacteristics(); } catch { continue; }
    // Prefer writable characteristic supporting both or writeWithoutResponse
    const best = chars.find((ch) => ch.properties.writeWithoutResponse && ch.properties.write)
      || chars.find((ch) => ch.properties.writeWithoutResponse)
      || chars.find((ch) => ch.properties.write);
    if (best) return { char: best, serviceUuid: svc.uuid };
  }
  return null;
}

function onDisconnected() {
  characteristic = null;
  activeServiceUuid = '';
  emit();
  if (!manualDisconnect && posPrintConfig().autoReconnect) {
    scheduleReconnect();
  }
}

async function attach(dev) {
  if (device !== dev) {
    device?.removeEventListener('gattserverdisconnected', onDisconnected);
    device = dev;
    device.addEventListener('gattserverdisconnected', onDisconnected);
  }
  manualDisconnect = false;
  connecting = true;
  lastError = '';
  emit();
  try {
    const server = device.gatt.connected ? device.gatt : await device.gatt.connect();
    await sleep(120); // brief settle time helps many Android BLE printers
    const found = await findWritable(server);
    if (!found) {
      try { device.gatt.disconnect(); } catch { /* ignore */ }
      throw new Error('Printer ini tidak mempunyai saluran Bluetooth LE. Pastikan ia menyokong BLE (bukan classic sahaja).');
    }
    characteristic = found.char;
    activeServiceUuid = found.serviceUuid;
    retries = 0;
    clearTimeout(retryTimer);
    retryTimer = null;
    const prev = settings();
    writeJSON(SETTINGS_KEY, {
      ...prev,
      id: dev.id,
      name: dev.name || prev.name || 'Printer Bluetooth',
      serviceUuid: activeServiceUuid,
      lastConnectedAt: Date.now(),
      auto: prev.auto !== false,
    });
    flushPending();
  } catch (e) {
    lastError = e?.message || 'Gagal menyambung ke printer Bluetooth.';
    throw e;
  } finally {
    connecting = false;
    emit();
  }
}

function scheduleReconnect() {
  if (!device || retryTimer || manualDisconnect || !posPrintConfig().autoReconnect) return;
  const delay = Math.min(30000, 1800 * 2 ** Math.min(retries, 4)); // 1.8s, 3.6s, 7.2s, 14.4s, 30s
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    if (manualDisconnect || !device || characteristic) return;
    retries++;
    try {
      await attach(device);
    } catch {
      scheduleReconnect();
    }
  }, delay);
}

/** Pair or reconnect a printer — must be called from a user tap for first pairing. */
export async function connectPrinter() {
  if (!printerSupported()) {
    throw new Error('Cetakan Bluetooth memerlukan Chrome di peranti Android / desktop yang menyokong Web Bluetooth.');
  }
  manualDisconnect = false;
  if (device && !characteristic) {
    try { await attach(device); return printerState(); } catch { /* fall back to picker */ }
  }
  let dev;
  try {
    dev = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: SERVICES,
    });
  } catch (e) {
    if (e.name === 'NotFoundError') throw new Error('Tiada printer dipilih.');
    lastError = e.message;
    emit();
    throw e;
  }
  await attach(dev);
  return printerState();
}

/** Disconnect temporarily without forgetting the paired printer. */
export function disconnectPrinter() {
  manualDisconnect = true;
  clearTimeout(retryTimer);
  retryTimer = null;
  try { device?.gatt?.disconnect(); } catch { /* ignore */ }
  characteristic = null;
  activeServiceUuid = '';
  emit();
}

/** After reload or tab wake, reconnect quietly where Chrome allows it. */
export async function reconnectSaved() {
  const s = settings();
  if (!s.id || characteristic || connecting || manualDisconnect || !printerSupported()) return false;
  if (device) {
    try { await attach(device); return true; } catch { scheduleReconnect(); return false; }
  }
  if (typeof navigator.bluetooth.getDevices !== 'function') return false;
  try {
    const devices = await navigator.bluetooth.getDevices();
    const dev = devices.find((d) => d.id === s.id);
    if (!dev) return false;
    await attach(dev);
    return true;
  } catch {
    return false;
  }
}

export function forgetPrinter() {
  manualDisconnect = true;
  clearTimeout(retryTimer);
  retryTimer = null;
  retries = 0;
  lastError = '';
  try { device?.gatt?.disconnect(); } catch { /* ignore */ }
  device?.removeEventListener('gattserverdisconnected', onDisconnected);
  device = null;
  characteristic = null;
  activeServiceUuid = '';
  pending = [];
  localStorage.removeItem(SETTINGS_KEY);
  emit();
}

export function setAutoPrint(on) {
  writeJSON(SETTINGS_KEY, { ...settings(), auto: !!on });
  emit();
}

// ---------------------------------------------------------------------------
// ESC/POS receipt builder with safe-area padding & 58mm/80mm support
// ---------------------------------------------------------------------------
const ESC = 0x1b;
const GS = 0x1d;

/** Printers only understand plain ASCII: swap common symbols & drop emoji. */
function ascii(s) {
  return String(s ?? '')
    .replace(/[×✕]/g, 'x').replace(/[•·]/g, '-').replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, '...')
    .replace(/[−]/g, '-')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\t/g, ' ')
    .replace(/[^\x20-\x7e\n]/g, '');
}

function wrap(text, width) {
  const safeW = Math.max(8, width);
  const out = [];
  ascii(text).split('\n').forEach((para) => {
    let line = '';
    para.trim().split(' ').filter(Boolean).forEach((word) => {
      while (word.length > safeW) {
        if (line) { out.push(line); line = ''; }
        out.push(word.slice(0, safeW));
        word = word.slice(safeW);
      }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= safeW) line += ' ' + word;
      else { out.push(line); line = word; }
    });
    if (line) out.push(line);
  });
  return out.length ? out : [''];
}

class Receipt {
  constructor(cfg) {
    this.cfg = cfg;
    this.width = cfg.innerCols;
    this.padL = ' '.repeat(cfg.marginCols);
    this.alignMode = 0;
    this.bytes = [ESC, 0x40]; // initialise
  }
  raw(...b) { this.bytes.push(...b); return this; }
  text(s) { for (const ch of ascii(s)) this.bytes.push(ch.charCodeAt(0)); return this; }
  line(s = '', { raw = false } = {}) {
    if (!raw && this.padL && this.alignMode === 0) {
      return this.text(this.padL + s).raw(0x0a);
    }
    return this.text(s).raw(0x0a);
  }
  align(n) { this.alignMode = n; return this.raw(ESC, 0x61, n); } // 0 left, 1 centre, 2 right
  bold(on) { return this.raw(ESC, 0x45, on ? 1 : 0); }
  size(n) { return this.raw(GS, 0x21, n); } // 0 normal, 0x01 tall, 0x11 big
  hr(ch = '-') {
    const prev = this.alignMode;
    this.align(0).line(ch.repeat(this.width));
    if (prev !== 0) this.align(prev);
    return this;
  }
  feed(n = 1) { return n > 0 ? this.raw(ESC, 0x64, n) : this; }
  cols(left, right = '') {
    const w = this.width;
    const r = ascii(right).trim();
    const prev = this.alignMode;
    if (prev !== 0) this.align(0);
    if (r.length > w - 9) {
      wrap(left, w).forEach((l) => this.line(l));
      wrap(r, w).forEach((l) => this.line(l.padStart(w)));
    } else {
      const lines = wrap(left, Math.max(8, w - r.length - 1));
      const last = lines.pop();
      lines.forEach((l) => this.line(l));
      this.line(last + ' '.repeat(Math.max(1, w - last.length - r.length)) + r);
    }
    if (prev !== 0) this.align(prev);
    return this;
  }
  qr(text, size = 5) {
    const data = Array.from(ascii(text)).map((c) => c.charCodeAt(0));
    const len = data.length + 3;
    this.raw(GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00); // model 2
    this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, size);       // module size
    this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31);       // error correction M
    this.raw(GS, 0x28, 0x6b, len & 0xff, len >> 8, 0x31, 0x50, 0x30, ...data);
    return this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30);
  }
  para(s, indent = '') {
    const lines = wrap(s, this.width - indent.length);
    lines.forEach((l) => this.line(indent + l));
    return this;
  }
  cut() {
    this.feed(this.cfg.feedBottom);
    if (this.cfg.autoCut) this.raw(GS, 0x56, 0x42, 0x00); // feed & partial cut
    return this;
  }
  cashDrawer() {
    if (this.cfg.openDrawer) this.raw(ESC, 0x70, 0x00, 0x19, 0xfa); // kick pin 2
    return this;
  }
}

function buildSingleCopy(o, cfg, { reprint = false, copyLabel = '', kickDrawer = false } = {}) {
  const r = new Receipt(cfg);
  const shop = Store.settings?.shopName || 'DEMO CAFE';
  const created = new Date(o.createdAt || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const isPOS = o.source === 'pos';

  if (kickDrawer) r.cashDrawer();
  r.feed(cfg.feedTop);

  r.align(1).bold(true).size(0x11);
  wrap(shop, Math.max(8, Math.floor(cfg.innerCols / 2))).forEach((l) => r.line(l));
  r.size(0).bold(false);
  if (cfg.headerNote) r.para(cfg.headerNote);
  if (copyLabel) r.bold(true).line(`-- ${copyLabel} --`).bold(false);
  if (reprint) r.bold(true).line('-- CETAKAN SEMULA --').bold(false);
  else if (!isPOS) r.bold(true).line('*** PESANAN BARU ***').bold(false);
  else r.line('RESIT PELANGGAN');
  r.feed(1);

  if (o.table) {
    r.bold(true).size(0x11).line(`MEJA ${o.table}`).size(0).bold(false).line('Dine-in');
  } else if (isPOS) {
    const tLabel = o.orderType === 'takeaway' ? 'Take away' : o.orderType === 'dine-in' ? 'Dine in' : 'Walk-in POS';
    r.bold(true).line(tLabel.toUpperCase()).bold(false);
  } else {
    r.bold(true).size(0x01).line(`PICKUP ${fmtTime(o.pickupTime)}`).size(0).bold(false)
      .line(fmtDate(o.pickupDate, false));
  }

  r.align(0).hr();
  r.cols('Order', o.id);
  r.cols('Masa', `${pad(created.getHours())}:${pad(created.getMinutes())} ${pad(created.getDate())}/${pad(created.getMonth() + 1)}/${created.getFullYear()}`);
  r.cols('Nama', o.customer?.name || 'Walk-in');
  if (o.customer?.phone) r.cols('Tel', o.customer.phone);
  r.hr();

  (o.items || []).forEach((it) => {
    r.bold(true).cols(`${it.qty}x ${it.name}`, money((it.unitPrice || 0) * (it.qty || 1))).bold(false);
    const v = variantText(it.variant);
    if (v) r.para(v, '  ');
    if (it.note) r.para(`Nota: ${it.note}`, '  ');
  });
  if (o.specialRequest) {
    r.hr();
    r.bold(true).line('Nota:').bold(false).para(o.specialRequest);
  }

  r.hr();
  if (o.discount > 0) {
    r.cols('Subtotal', money(o.subtotal));
    r.cols(`Diskaun${o.promoCode ? ` (${o.promoCode})` : ''}`, `-${money(o.discount)}`);
  }
  r.bold(true).size(0x01).cols('JUMLAH', money(o.total)).size(0).bold(false);

  const method = o.table && o.payment?.method === 'cash'
    ? 'Bayar di Kaunter'
    : (o.payment?.methodLabel || payLabel(o.payment?.method));
  r.cols('Bayaran', method);
  if (o.payment?.ref) r.cols('Rujukan', o.payment.ref);
  if (cfg.showCashDetails && o.payment?.method === 'cash' && o.payment?.cashReceived != null) {
    r.cols('Tunai', money(o.payment.cashReceived));
    r.cols('Baki', money(o.payment.change || 0));
  }
  r.cols('Status', o.payment?.status || '-');

  if (cfg.showQR) {
    r.hr().align(1).bold(true).line('DEMO REWARDS').bold(false);
    r.para(isPOS
      ? (o.loyaltyOptIn && o.customer?.phone
        ? `+1 cap & 10 pts ditambah ke ${o.customer.phone}. Imbas untuk semak:`
        : 'Kumpul 1 cap & 10 pts setiap pembelian. Imbas untuk sertai:')
      : (o.customer?.phone
        ? `+1 cap & 10 pts untuk ${o.customer.phone}. Imbas untuk semak:`
        : 'Kumpul 1 cap & 10 pts setiap pesanan. Imbas untuk sertai:'));
    r.feed(1).qr(loyaltyUrl(), cfg.paperWidth === '80' ? 6 : 5).feed(1);
    r.para(loyaltyUrl().replace(/^https?:\/\//, ''));
  }

  r.hr().align(1);
  if (cfg.footerNote) r.para(cfg.footerNote);
  else r.line('Terima kasih!');
  r.cut();
  return r.bytes;
}

function orderReceipt(o, { reprint = false, copies = null, isPosCheckout = false } = {}) {
  const cfg = posPrintConfig();
  const totalCopies = copies ?? (isPosCheckout ? cfg.printCopies : 1);
  const all = [];
  for (let i = 0; i < totalCopies; i++) {
    const label = totalCopies > 1 ? (i === 0 ? 'SALINAN PELANGGAN' : 'SALINAN KEDAI') : '';
    const kick = i === 0 && isPosCheckout && o.payment?.method === 'cash' && cfg.openDrawer;
    all.push(...buildSingleCopy(o, cfg, { reprint, copyLabel: label, kickDrawer: kick }));
  }
  return Uint8Array.from(all);
}

function testReceipt(overrideCfg = null) {
  const cfg = posPrintConfig(overrideCfg);
  const r = new Receipt(cfg);
  const ps = printerState();
  const ruler = Array.from({ length: cfg.innerCols }, (_, i) => (i + 1) % 10).join('');
  r.feed(cfg.feedTop)
    .align(1).bold(true).size(0x11).line('TEST PRINT').size(0).bold(false)
    .line(Store.settings?.shopName || 'DEMO CAFE');
  if (cfg.headerNote) r.para(cfg.headerNote);
  r.feed(1).align(0).hr()
    .cols('Printer', ps.name)
    .cols('Kertas', `${cfg.paperWidth}mm (${cfg.totalCols} col)`)
    .cols('Safe Area', `${cfg.innerCols} col (pad ${cfg.marginCols})`)
    .cols('Feed A/B', `${cfg.feedTop} / ${cfg.feedBottom} baris`)
    .cols('BLE Chunk', `${cfg.chunkSize}B / ${cfg.chunkDelayMs}ms`)
    .cols('Masa', new Date().toLocaleTimeString('en-MY'))
    .hr()
    .line('|' + ruler.slice(1, -1) + '|')
    .align(1).line('Safe Area OK!').hr();
  if (cfg.footerNote) r.para(cfg.footerNote);
  r.cut();
  return Uint8Array.from(r.bytes);
}

/** Generate visual line preview for Admin POS Settings (safe-area box). */
export function receiptPreviewLines(overrideCfg = null) {
  const cfg = posPrintConfig(overrideCfg);
  const w = cfg.innerCols;
  const shop = ascii(Store.settings?.shopName || 'DEMO CAFE');
  const dash = '-'.repeat(w);
  const padLR = (s) => ' '.repeat(cfg.marginCols) + s + ' '.repeat(cfg.marginCols);
  const center = (s) => {
    const t = ascii(s).slice(0, w);
    const l = Math.max(0, Math.floor((w - t.length) / 2));
    return padLR(' '.repeat(l) + t + ' '.repeat(Math.max(0, w - t.length - l)));
  };
  const cols = (l, r) => {
    const rs = ascii(r);
    const ls = ascii(l).slice(0, Math.max(6, w - rs.length - 1));
    return padLR(ls + ' '.repeat(Math.max(1, w - ls.length - rs.length)) + rs);
  };
  const customSample = (Store.settings?.customPayments || []).find((p) => p.enabled);
  const lines = [
    ...wrap(shop, w).map((l) => center(l)),
    ...(cfg.headerNote ? wrap(cfg.headerNote, w).map((l) => center(l)) : []),
    center(cfg.printCopies > 1 ? '-- SALINAN PELANGGAN --' : 'RESIT PELANGGAN'),
    padLR(dash),
    cols('Order', 'DEMO-0128'),
    cols('Masa', '10:35 25/12/2026'),
    cols('Nama', 'Walk-in'),
    padLR(dash),
    cols('1x Latte Ais', 'RM9.50'),
    padLR('  Kurang Manis'),
    cols('1x Karipap (4 pcs)', 'RM4.00'),
    padLR(dash),
    cols('JUMLAH', 'RM13.50'),
    cols('Bayaran', customSample ? customSample.name : 'Tunai'),
    ...(cfg.showCashDetails && !customSample ? [cols('Tunai', 'RM20.00'), cols('Baki', 'RM6.50')] : []),
    cols('Status', 'Verified'),
    ...(cfg.showQR ? [padLR(dash), center('DEMO REWARDS'), center('[ QR CODE ]')] : []),
    padLR(dash),
    ...wrap(cfg.footerNote || 'Terima kasih!', w).map((l) => center(l)),
  ];
  return { cfg, lines };
}

// ---------------------------------------------------------------------------
// Sending queue (serialised, chunk-adaptive, retry-safe)
// ---------------------------------------------------------------------------
let queue = Promise.resolve();

async function writePacket(ch, part, useNoResp) {
  if (useNoResp && typeof ch.writeValueWithoutResponse === 'function') {
    await ch.writeValueWithoutResponse(part);
  } else if (typeof ch.writeValueWithResponse === 'function') {
    await ch.writeValueWithResponse(part);
  } else {
    await ch.writeValue(part);
  }
}

async function send(bytes) {
  if (!characteristic) {
    await reconnectSaved();
    if (!characteristic) {
      throw Object.assign(new Error('Printer Bluetooth tidak bersambung.'), { offline: true });
    }
  }
  const ch = characteristic;
  const cfg = posPrintConfig();
  let useNoResp = cfg.writeMode === 'no-response'
    ? !!ch.properties.writeWithoutResponse
    : cfg.writeMode === 'with-response'
      ? false
      : (!!ch.properties.writeWithoutResponse && typeof ch.writeValueWithoutResponse === 'function');
  let chunk = cfg.chunkSize;
  let delay = cfg.chunkDelayMs;

  let i = 0;
  while (i < bytes.length) {
    const part = bytes.slice(i, i + chunk);
    try {
      await writePacket(ch, part, useNoResp);
      i += part.length;
      if (useNoResp && i < bytes.length) await sleep(delay);
    } catch (err) {
      // Adaptive downgrade on GATT busy / MTU mismatch
      if (chunk > 20 || useNoResp) {
        chunk = 20;
        delay = Math.max(16, delay);
        useNoResp = false;
        await sleep(35);
        const retryPart = bytes.slice(i, i + chunk);
        try {
          await writePacket(ch, retryPart, false);
          i += retryPart.length;
          await sleep(10);
          continue;
        } catch (retryErr) {
          lastError = retryErr?.message || err?.message || 'Gagal hantar data ke printer.';
          emit();
          throw retryErr;
        }
      }
      lastError = err?.message || 'Gagal hantar data ke printer.';
      emit();
      throw err;
    }
  }
}

function enqueue(job) {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

export function printOrder(order, opts = {}) {
  return enqueue(() => send(orderReceipt(order, opts)));
}

/** Print customer receipt after a POS sale completes (honors safe area & copies). */
export function printPosCustomerReceipt(order) {
  return printOrder(order, { isPosCheckout: true });
}

export function testPrint(overrideCfg = null) {
  return enqueue(() => send(testReceipt(overrideCfg)));
}

function flushPending() {
  const jobs = pending;
  pending = [];
  jobs.forEach((job) => {
    const o = Store.order(job.id);
    if (o) printOrder(o, job.opts).catch(() => { pending.push(job); emit(); });
  });
  emit();
}

// ---------------------------------------------------------------------------
// Auto-print incoming online/table orders (staff devices with a paired printer)
// ---------------------------------------------------------------------------
const printed = () => readJSON(PRINTED_KEY, []);
function markPrinted(id) {
  const ids = printed();
  if (!ids.includes(id)) { ids.unshift(id); writeJSON(PRINTED_KEY, ids.slice(0, 300)); }
}

let known = null;

export function startAutoPrint() {
  if (!printerSupported()) return;
  known = new Set(Store.orders.map((o) => o.id));
  if (Store.isStaff() && posPrintConfig().autoReconnect) reconnectSaved();

  Store.on((topic) => {
    if (topic === 'auth') {
      known = null;
      if (Store.isStaff() && posPrintConfig().autoReconnect) reconnectSaved();
      return;
    }
    if (!['orders', 'sync'].includes(topic)) return;
    const s = settings();
    if (known && Store.isStaff() && s.id && s.auto !== false) {
      Store.orders.forEach((o) => {
        if (known.has(o.id)) return;
        const recent = Date.now() - (o.createdAt || 0) < 10 * 60 * 1000;
        if (!recent || o.source === 'pos' || o.status !== 'Pending Confirmation') return;
        if (printed().includes(o.id)) return;
        markPrinted(o.id);
        printOrder(o).then(
          () => toast(`🖨️ Dicetak: ${o.id}`, 'success', 2500),
          (e) => {
            pending.push({ id: o.id, opts: {} });
            emit();
            toast(e.offline ? `Printer offline — ${o.id} akan dicetak bila bersambung` : `Gagal cetak: ${e.message}`, 'error', 5000);
            if (e.offline) scheduleReconnect();
          }
        );
      });
    }
    known = new Set(Store.orders.map((o) => o.id));
  });

  // Tablet woke up / tab back in front: make sure the printer is still connected.
  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      Store.isStaff() &&
      settings().id &&
      !characteristic &&
      !manualDisconnect &&
      posPrintConfig().autoReconnect
    ) {
      reconnectSaved();
    }
  });
}
