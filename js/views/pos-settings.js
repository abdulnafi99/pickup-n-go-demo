// ---------------------------------------------------------------------------
// Admin Panel → Setting POS:
//   • Payment Settings (built-in toggles, default POS method, custom methods)
//   • Bluetooth Thermal Printer (optimised BLE connection & live status)
//   • Auto-print receipt after POS payment & thermal safe-area optimisation
//   • Live receipt safe-area preview
// ---------------------------------------------------------------------------
import { Store } from '../store.js';
import { $, esc, uid, fmtTime } from '../utils.js';
import { icon, toast, confirmDialog, busy } from '../ui.js';
import {
  printerState,
  connectPrinter,
  disconnectPrinter,
  forgetPrinter,
  testPrint,
  posPrintConfig,
  receiptPreviewLines,
} from '../printer.js';

const ICON_CHOICES = ['💳', '📲', '🏦', '🎫', '🪙', '🧧', '🎁', '🧾', '💎', '⚡'];

export function clonePosSettings() {
  const s = Store.settings;
  return JSON.parse(JSON.stringify({
    payments: { cash: true, duitnow: true, online: true, ...(s.payments || {}) },
    customPayments: Array.isArray(s.customPayments) ? s.customPayments : [],
    posSettings: posPrintConfig(s.posSettings),
  }));
}

function defaultMethodOptions(draft) {
  const list = [];
  if (draft.payments.cash) list.push(['cash', '💵 Tunai (Cash)']);
  if (draft.payments.duitnow) list.push(['duitnow', '📱 DuitNow QR']);
  if (draft.payments.online) list.push(['online', '🌐 Online (FPX/Kad)']);
  draft.customPayments.filter((p) => p.enabled && p.name.trim()).forEach((p) => {
    list.push([p.id, `${p.icon || '💳'} ${p.name}`]);
  });
  return list;
}

function printerStatusCard(cfg) {
  const p = printerState();
  const statusCls = !p.supported
    ? 'is-unavail'
    : p.connected
      ? 'is-online'
      : p.connecting
        ? 'is-busy'
        : p.paired
          ? 'is-offline'
          : 'is-idle';
  const statusLabel = !p.supported
    ? 'Tidak disokong di pelayar ini'
    : p.connected
      ? 'Disambungkan'
      : p.connecting
        ? 'Menyambung…'
        : p.paired
          ? 'Terputus (Siap sambung semula)'
          : 'Belum dipair';

  return `<div class="card pos-set-card" data-bt-card>
    <div class="card-head">
      <h3>${icon.print} Printer Bluetooth Thermal</h3>
      <span class="bt-pill ${statusCls}"><i class="bt-dot"></i>${statusLabel}</span>
    </div>

    <div class="bt-info">
      <div class="bt-meta">
        <strong>${esc(p.paired ? p.name : 'Tiada printer dipair')}</strong>
        <small class="muted">
          ${!p.supported
            ? 'Sila guna Chrome di tablet/telefon Android atau desktop dengan Bluetooth LE (BLE).'
            : p.connected
              ? `Saluran BLE aktif${p.canWriteNoResp ? ' • Fast Write' : ''}${p.lastConnectedAt ? ` • ${fmtTime(new Date(p.lastConnectedAt).toTimeString().slice(0, 5))}` : ''}`
              : p.paired
                ? 'Tekan Sambung semula untuk aktifkan cetakan resit automatik.'
                : 'Tekan Pair Printer untuk memilih printer 58mm atau 80mm BLE anda.'}
        </small>
        ${p.waiting ? `<small class="bt-warn">⏳ ${p.waiting} resit sedang menunggu printer bersambung…</small>` : ''}
        ${p.lastError ? `<small class="bt-err">⚠️ ${esc(p.lastError)}</small>` : ''}
      </div>
      <div class="bt-actions">
        ${p.connected
          ? `<button type="button" class="btn btn-ghost btn-sm" data-bt-disconnect>Putuskan</button>`
          : `<button type="button" class="btn btn-primary btn-sm" data-bt-connect ${p.supported ? '' : 'disabled'}>${p.paired ? 'Sambung semula' : 'Pair Printer'}</button>`}
        <button type="button" class="btn btn-accent btn-sm" data-bt-test ${p.supported && p.paired ? '' : 'disabled'}>${icon.receipt} Test Print</button>
        ${p.paired ? `<button type="button" class="btn btn-ghost btn-sm danger-txt" data-bt-forget>Lupa</button>` : ''}
      </div>
    </div>

    <div class="pos-set-divider"></div>
    <p class="side-label pos-set-sub">Pengoptimuman Sambungan BLE</p>

    <label class="check">
      <input type="checkbox" data-psb="autoReconnect" ${cfg.autoReconnect ? 'checked' : ''}>
      Auto-sambung semula bila printer terputus atau skrin bangun
    </label>

    <div class="pos-set-2col">
      <div>
        <label class="label" for="ps-wmode">Mod tulis BLE</label>
        <select id="ps-wmode" class="input sm" data-ps="writeMode">
          <option value="auto" ${cfg.writeMode === 'auto' ? 'selected' : ''}>Auto (Disyorkan)</option>
          <option value="no-response" ${cfg.writeMode === 'no-response' ? 'selected' : ''}>Without Response (Pantas)</option>
          <option value="with-response" ${cfg.writeMode === 'with-response' ? 'selected' : ''}>With Response (Paling stabil)</option>
        </select>
      </div>
      <div>
        <label class="label" for="ps-chunk">Saiz paket (MTU Chunk)</label>
        <select id="ps-chunk" class="input sm" data-ps-num="chunkSize">
          <option value="20" ${cfg.chunkSize === 20 ? 'selected' : ''}>20 bytes (Paling serasi)</option>
          <option value="64" ${cfg.chunkSize === 64 ? 'selected' : ''}>64 bytes (Seimbang)</option>
          <option value="128" ${cfg.chunkSize === 128 ? 'selected' : ''}>128 bytes (Laju)</option>
          <option value="180" ${cfg.chunkSize === 180 ? 'selected' : ''}>180 bytes (Maksimum)</option>
        </select>
      </div>
    </div>

    <div class="pos-set-range">
      <label class="label" for="ps-delay">Sela paket (Delay): <b data-ps-delay-val>${cfg.chunkDelayMs}ms</b></label>
      <input id="ps-delay" type="range" min="4" max="40" step="2" value="${cfg.chunkDelayMs}" data-ps-num="chunkDelayMs">
      <div class="pos-range-hints"><span>4ms (Laju)</span><span>12ms (Optimal)</span><span>40ms (Printer lama)</span></div>
    </div>

    <p class="pos-tip">💡 Jika cetakan terpotong atau aksara bercelaru, tukar kepada <b>20 bytes</b>, mod <b>With Response</b>, dan sela <b>20–30ms</b>. Jika printer gagal bersambung, pastikan Bluetooth printer menyokong <b>BLE</b> (bukan classic sahaja).</p>
  </div>`;
}

function receiptPreviewHTML(cfg) {
  const { cfg: norm, lines } = receiptPreviewLines(cfg);
  const topLines = Array.from({ length: norm.feedTop }, () => '').join('\n');
  const botLines = Array.from({ length: Math.min(norm.feedBottom, 6) }, () => '').join('\n');
  return `<div class="rcp-preview-wrap" data-rcp-preview>
    <div class="rcp-paper ${norm.paperWidth === '80' ? 'w80' : 'w58'}">
      <div class="rcp-zone rcp-zone-top" title="Ruang atas selamat (Top Feed)">
        <span>▲ Safe Area Atas (${norm.feedTop} baris)</span>
        ${norm.feedTop ? `<pre>${topLines || ' '}</pre>` : ''}
      </div>
      <div class="rcp-body">
        <div class="rcp-margin-tag" aria-hidden="true"><span>Pad ${norm.marginCols}</span><span>${norm.innerCols} col</span><span>Pad ${norm.marginCols}</span></div>
        <pre class="rcp-text">${esc(lines.join('\n'))}</pre>
      </div>
      <div class="rcp-zone rcp-zone-bot" title="Ruang bawah sebelum koyak / potong">
        ${norm.feedBottom ? `<pre>${botLines || ' '}</pre>` : ''}
        <span>▼ Zon Koyak / Potong (${norm.feedBottom} baris)${norm.autoCut ? ' ✂️' : ''}</span>
      </div>
    </div>
    <p class="muted small center">Kertas <b>${norm.paperWidth}mm</b> • Jumlah <b>${norm.totalCols} aksara</b> • Selamat cetak <b>${norm.innerCols} aksara</b></p>
  </div>`;
}

export function posSettingsTabHTML(draft) {
  const cfg = posPrintConfig(draft.posSettings);
  const defOpts = defaultMethodOptions(draft);
  const defVal = defOpts.some(([k]) => k === draft.posSettings.defaultMethod)
    ? draft.posSettings.defaultMethod
    : (defOpts[0]?.[0] || 'cash');

  return `<div class="pos-set-grid">
    <!-- 1. Payment Settings & Custom Payments -->
    <div class="card pos-set-card wide">
      <div class="card-head">
        <div>
          <h3>${icon.wallet} Tetapan Bayaran POS</h3>
          <small class="muted">Aktifkan kaedah bayaran asas dan tambah kaedah bayaran custom untuk kaunter POS.</small>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-cp-add>${icon.plus} Tambah Payment Custom</button>
      </div>

      <div class="pos-pay-builtins">
        <label class="pos-pay-chip ${draft.payments.cash ? 'on' : ''}">
          <input type="checkbox" data-pos-pm="cash" ${draft.payments.cash ? 'checked' : ''}>
          <span><b>💵 Tunai (Cash)</b><small>Kira baki automatik</small></span>
        </label>
        <label class="pos-pay-chip ${draft.payments.duitnow ? 'on' : ''}">
          <input type="checkbox" data-pos-pm="duitnow" ${draft.payments.duitnow ? 'checked' : ''}>
          <span><b>📱 DuitNow QR</b><small>Papar QR di skrin bayaran</small></span>
        </label>
        <label class="pos-pay-chip ${draft.payments.online ? 'on' : ''}">
          <input type="checkbox" data-pos-pm="online" ${draft.payments.online ? 'checked' : ''}>
          <span><b>🌐 Online (FPX/Kad)</b><small>Guna untuk pesanan online &amp; POS</small></span>
        </label>
      </div>

      <div class="pos-set-def">
        <label class="label" for="ps-def-method">Kaedah bayaran lalai (default) di POS</label>
        <select id="ps-def-method" class="input sm" data-ps="defaultMethod">
          ${defOpts.length
            ? defOpts.map(([k, l]) => `<option value="${esc(k)}" ${defVal === k ? 'selected' : ''}>${esc(l)}</option>`).join('')
            : '<option value="cash">Tiada kaedah aktif</option>'}
        </select>
      </div>

      <div class="pos-set-divider"></div>
      <p class="side-label pos-set-sub">Kaedah Bayaran Custom (${draft.customPayments.length})</p>

      ${draft.customPayments.length ? `<div class="cp-list">
        ${draft.customPayments.map((cp, i) => `<div class="cp-row ${cp.enabled ? '' : 'is-off'}" data-cp-idx="${i}">
          <select class="input sm cp-ico" data-cp="${i}" data-k="icon" aria-label="Ikon bayaran">
            ${ICON_CHOICES.map((em) => `<option value="${em}" ${cp.icon === em ? 'selected' : ''}>${em}</option>`).join('')}
          </select>
          <div class="cp-fields">
            <input class="input sm" data-cp="${i}" data-k="name" value="${esc(cp.name)}" placeholder="Nama bayaran (cth: GrabPay, Boost, Kad)" maxlength="32">
            <input class="input sm cp-ref-in" data-cp="${i}" data-k="refLabel" value="${esc(cp.refLabel || '')}" placeholder="Label rujukan (cth: 4 digit akhir kad)" maxlength="32" ${cp.requireRef ? '' : 'disabled'}>
          </div>
          <label class="check cp-req" title="Minta staf isi nombor rujukan sebelum bayar">
            <input type="checkbox" data-cp="${i}" data-k="requireRef" ${cp.requireRef ? 'checked' : ''}>
            <span>Wajib rujukan</span>
          </label>
          <label class="switch sm" title="${cp.enabled ? 'Aktif' : 'Dinyahaktif'}">
            <input type="checkbox" data-cp="${i}" data-k="enabled" ${cp.enabled ? 'checked' : ''}>
            <span></span>
          </label>
          <button type="button" class="icon-btn danger" data-cp-del="${i}" aria-label="Padam ${esc(cp.name || 'kaedah')}">${icon.trash}</button>
        </div>`).join('')}
      </div>` : `<div class="cp-empty">
        <p class="muted small">Belum ada payment custom. Tekan <b>Tambah Payment Custom</b> untuk tambah seperti Kad Kredit/Debit, TNG eWallet, GrabPay, atau Baucar.</p>
      </div>`}
    </div>

    <!-- 2. Bluetooth Printer Connection & BLE Optimisation -->
    ${printerStatusCard(cfg)}

    <!-- 3. Auto-print & Receipt Safe Area -->
    <div class="card pos-set-card">
      <div class="card-head">
        <h3>${icon.receipt} Auto-Print &amp; Safe Area Resit</h3>
      </div>

      <label class="check pos-highlight-check">
        <input type="checkbox" data-psb="autoPrintAfterPay" ${cfg.autoPrintAfterPay ? 'checked' : ''}>
        <span><b>Cetak resit pelanggan automatik</b> selepas bayaran POS berjaya</span>
      </label>

      <div class="pos-set-2col">
        <div>
          <label class="label" for="ps-width">Saiz kertas thermal</label>
          <select id="ps-width" class="input sm" data-ps="paperWidth">
            <option value="58" ${cfg.paperWidth === '58' ? 'selected' : ''}>58mm (32 aksara)</option>
            <option value="80" ${cfg.paperWidth === '80' ? 'selected' : ''}>80mm (48 aksara)</option>
          </select>
        </div>
        <div>
          <label class="label" for="ps-copies">Salinan resit</label>
          <select id="ps-copies" class="input sm" data-ps-num="printCopies">
            <option value="1" ${cfg.printCopies === 1 ? 'selected' : ''}>1 Salinan (Pelanggan)</option>
            <option value="2" ${cfg.printCopies === 2 ? 'selected' : ''}>2 Salinan (Pelanggan + Kedai)</option>
          </select>
        </div>
      </div>

      <div class="pos-set-3col">
        <div>
          <label class="label" for="ps-margin">Margin kiri/kanan: <b data-ps-margin-val>${cfg.marginCols}</b></label>
          <input id="ps-margin" type="range" min="0" max="4" step="1" value="${cfg.marginCols}" data-ps-num="marginCols">
        </div>
        <div>
          <label class="label" for="ps-ftop">Safe atas: <b data-ps-ftop-val>${cfg.feedTop}</b></label>
          <input id="ps-ftop" type="range" min="0" max="4" step="1" value="${cfg.feedTop}" data-ps-num="feedTop">
        </div>
        <div>
          <label class="label" for="ps-fbot">Safe bawah: <b data-ps-fbot-val>${cfg.feedBottom}</b></label>
          <input id="ps-fbot" type="range" min="2" max="8" step="1" value="${cfg.feedBottom}" data-ps-num="feedBottom">
        </div>
      </div>

      <div class="pos-set-checks">
        <label class="check"><input type="checkbox" data-psb="autoCut" ${cfg.autoCut ? 'checked' : ''}> Auto-potong kertas (ESC/POS Cutter)</label>
        <label class="check"><input type="checkbox" data-psb="openDrawer" ${cfg.openDrawer ? 'checked' : ''}> Buka laci tunai automatik (Cash Drawer)</label>
        <label class="check"><input type="checkbox" data-psb="showCashDetails" ${cfg.showCashDetails ? 'checked' : ''}> Papar tunai diterima &amp; baki</label>
        <label class="check"><input type="checkbox" data-psb="showQR" ${cfg.showQR ? 'checked' : ''}> Papar QR Demo Rewards pada resit</label>
      </div>

      <label class="label" for="ps-headnote">Nota atas / alamat ringkas (bawah nama kedai)</label>
      <input id="ps-headnote" class="input sm" data-ps="headerNote" value="${esc(cfg.headerNote)}" placeholder="cth: No. 12 Jalan Demo, KL • Tel: 010-000 0000" maxlength="80">

      <label class="label" for="ps-footnote">Mesej kaki resit (Footer)</label>
      <textarea id="ps-footnote" class="input sm" rows="2" data-ps="footerNote" maxlength="160" placeholder="Terima kasih! Sila datang lagi.">${esc(cfg.footerNote)}</textarea>
    </div>

    <!-- 4. Live Safe-Area Receipt Preview -->
    <div class="card pos-set-card wide">
      <div class="card-head">
        <div>
          <h3>Pratonton Safe Area Resit Thermal</h3>
          <small class="muted">Garisan putus-putus menunjukkan kawasan selamat supaya teks tidak terpotong oleh tepi atau pisau printer.</small>
        </div>
      </div>
      ${receiptPreviewHTML(cfg)}
    </div>
  </div>
  <div class="save-bar">
    <button type="button" class="btn btn-ghost" data-ps-reset>Buang perubahan</button>
    <button type="button" class="btn btn-primary" data-ps-save>Simpan Setting POS</button>
  </div>`;
}

let btListener = null;

export function mountPosSettings(root, rerender) {
  if (btListener) window.removeEventListener('printer:change', btListener);
  btListener = () => {
    if (!root.isConnected || !root.querySelector('[data-bt-card]')) {
      window.removeEventListener('printer:change', btListener);
      btListener = null;
      return;
    }
    rerender();
  };
  window.addEventListener('printer:change', btListener);
}

function updateLivePreview(root, draft) {
  const wrap = $('[data-rcp-preview]', root);
  if (!wrap) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = receiptPreviewHTML(draft.posSettings);
  wrap.replaceWith(tmp.firstElementChild);
}

export async function posSettingsClick(t, st, rerender) {
  const d = st.posSet;
  if (!d) return false;

  // Custom payments
  if (t.closest('[data-cp-add]')) {
    d.customPayments.push({
      id: uid('cp_'),
      name: '',
      icon: '💳',
      enabled: true,
      requireRef: false,
      refLabel: 'No. rujukan',
    });
    rerender();
    const last = document.querySelector(`[data-cp="${d.customPayments.length - 1}"][data-k="name"]`);
    last?.focus();
    return true;
  }
  const del = t.closest('[data-cp-del]');
  if (del) {
    const idx = Number(del.dataset.cpDel);
    const name = d.customPayments[idx]?.name || 'kaedah bayaran ini';
    if (await confirmDialog(`Padam “${name}”?`, { title: 'Padam Payment Custom', ok: 'Padam', danger: true })) {
      const removedId = d.customPayments[idx]?.id;
      d.customPayments.splice(idx, 1);
      if (d.posSettings.defaultMethod === removedId) d.posSettings.defaultMethod = 'cash';
      rerender();
    }
    return true;
  }

  // Bluetooth controls
  const btConn = t.closest('[data-bt-connect]');
  if (btConn) {
    busy(btConn, async () => {
      const p = await connectPrinter();
      toast(`🖨️ ${p.name} disambungkan`, 'success');
      rerender();
    });
    return true;
  }
  if (t.closest('[data-bt-disconnect]')) {
    disconnectPrinter();
    toast('Printer diputuskan buat sementara');
    rerender();
    return true;
  }
  const btTest = t.closest('[data-bt-test]');
  if (btTest) {
    busy(btTest, async () => {
      await testPrint(d.posSettings);
      toast('Resit ujian Safe Area dihantar ke printer', 'success');
    });
    return true;
  }
  if (t.closest('[data-bt-forget]')) {
    if (await confirmDialog('Putuskan dan lupakan printer ini dari peranti?', { title: 'Lupa Printer', ok: 'Lupa', danger: true })) {
      forgetPrinter();
      toast('Printer telah dibuang');
      rerender();
    }
    return true;
  }

  // Save / Reset
  if (t.closest('[data-ps-reset]')) {
    st.posSet = clonePosSettings();
    rerender();
    return true;
  }
  const save = t.closest('[data-ps-save]');
  if (save) {
    const cleanedCustom = d.customPayments
      .map((cp) => ({
        ...cp,
        name: String(cp.name || '').trim(),
        refLabel: String(cp.refLabel || '').trim() || 'No. rujukan',
        icon: cp.icon || '💳',
      }))
      .filter((cp) => cp.name);

    const anyEnabled = Object.values(d.payments).some(Boolean) || cleanedCustom.some((cp) => cp.enabled);
    if (!anyEnabled) {
      toast('Aktifkan sekurang-kurangnya satu kaedah bayaran', 'error');
      return true;
    }

    const payload = {
      payments: d.payments,
      customPayments: cleanedCustom,
      posSettings: posPrintConfig(d.posSettings),
    };
    const validIds = [
      ...(payload.payments.cash ? ['cash'] : []),
      ...(payload.payments.duitnow ? ['duitnow'] : []),
      ...(payload.payments.online ? ['online'] : []),
      ...cleanedCustom.filter((cp) => cp.enabled).map((cp) => cp.id),
    ];
    if (!validIds.includes(d.posSettings.defaultMethod)) {
      payload.posSettings.defaultMethod = validIds[0] || 'cash';
    } else {
      payload.posSettings.defaultMethod = d.posSettings.defaultMethod;
    }

    busy(save, async () => {
      await Store.saveSettings(JSON.parse(JSON.stringify(payload)));
      st.posSet = clonePosSettings();
      if (st.shop) st.shop.payments = JSON.parse(JSON.stringify(payload.payments));
      toast('Setting POS disimpan', 'success');
      rerender();
    });
    return true;
  }
  return false;
}

export function posSettingsInput(t, st, root) {
  const d = st.posSet;
  if (!d) return false;

  if (t.matches('[data-cp]') && t.type !== 'checkbox' && t.tagName !== 'SELECT') {
    d.customPayments[Number(t.dataset.cp)][t.dataset.k] = t.value;
    updateLivePreview(root, d);
    return true;
  }
  if (t.matches('[data-ps]')) {
    d.posSettings[t.dataset.ps] = t.value;
    updateLivePreview(root, d);
    return true;
  }
  if (t.matches('[data-ps-num]')) {
    const key = t.dataset.psNum;
    const val = Number(t.value);
    d.posSettings[key] = val;
    if (key === 'chunkDelayMs') { const el = $('[data-ps-delay-val]', root); if (el) el.textContent = `${val}ms`; }
    if (key === 'marginCols') { const el = $('[data-ps-margin-val]', root); if (el) el.textContent = String(val); }
    if (key === 'feedTop') { const el = $('[data-ps-ftop-val]', root); if (el) el.textContent = String(val); }
    if (key === 'feedBottom') { const el = $('[data-ps-fbot-val]', root); if (el) el.textContent = String(val); }
    updateLivePreview(root, d);
    return true;
  }
  return false;
}

export function posSettingsChange(t, st, rerender) {
  const d = st.posSet;
  if (!d) return false;

  if (t.matches('[data-pos-pm]')) {
    d.payments[t.dataset.posPm] = t.checked;
    rerender();
    return true;
  }
  if (t.matches('[data-cp]')) {
    const cp = d.customPayments[Number(t.dataset.cp)];
    if (t.type === 'checkbox') cp[t.dataset.k] = t.checked;
    else cp[t.dataset.k] = t.value;
    rerender();
    return true;
  }
  if (t.matches('[data-psb]')) {
    d.posSettings[t.dataset.psb] = t.checked;
    rerender();
    return true;
  }
  if (t.matches('[data-ps]')) {
    d.posSettings[t.dataset.ps] = t.value;
    rerender();
    return true;
  }
  if (t.matches('[data-ps-num]')) {
    d.posSettings[t.dataset.psNum] = Number(t.value);
    rerender();
    return true;
  }
  return false;
}
