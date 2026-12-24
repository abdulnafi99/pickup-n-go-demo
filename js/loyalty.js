// ---------------------------------------------------------------------------
// Demo Rewards: when staff complete an order, simulate adding 1 stamp +
// 10 points to the customer's demo loyalty account (matched by phone).
// ---------------------------------------------------------------------------
import { Store } from './store.js';
import { toast } from './ui.js';

/** Demo Rewards URL (local in demo mode). Admin can override with settings.loyaltyUrl. */
export const loyaltyUrl = () => Store.settings?.loyaltyUrl || '#/home';

/** '012-345 6789' / '+60123456789' → '0123456789', '' if not a Malaysian mobile. */
export function normalizeLoyaltyPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('60')) d = '0' + d.slice(2);
  return /^01\d{8,9}$/.test(d) ? d : '';
}

/** Latest award result per order, so a screen opened just after the sale can still show it. */
const results = new Map();
export const loyaltyResult = (orderId) => results.get(orderId) || null;
const announce = (detail) => {
  results.set(detail.orderId, detail);
  if (results.size > 30) results.delete(results.keys().next().value);
  try { window.dispatchEvent(new CustomEvent('loyalty:result', { detail })); } catch {}
};

const escHTML = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** "Demo Rewards" card for the order page (QR is drawn into [data-loyalty-qr]). */
export function loyaltyCardHTML(o) {
  if (!o || o.status === 'Cancelled' || o.source === 'pos') return '';
  const phone = String(o.customer?.phone || '').trim();
  const url = loyaltyUrl();
  const status = o.loyalty?.awarded
    ? `<p class="lc-earned">✓ <b>+${o.loyalty.points || 10} pts</b> and 1 stamp added to <b>${escHTML(o.loyalty.phone || phone)}</b> (Demo)</p>`
    : phone
      ? `<p>Earn <b>1 stamp + 10 pts</b> (demo simulation) when this order is completed for <b>${escHTML(phone)}</b>.</p>`
      : '<p>Add a demo phone number at checkout to simulate earning <b>1 stamp + 10 pts</b> per order.</p>';
  return `<div class="card loyalty-card">
    <div class="lc-body">
      <span class="lc-chip">☕ Demo Rewards</span>
      <h3>Collect stamps, get free coffee</h3>
      ${status}
      <p class="lc-perks">5th stamp: <b>RM3 off</b> · 10th stamp: <b>1 free coffee</b></p>
      <a class="btn btn-accent btn-sm" href="${escHTML(url)}">Back to Demo Home</a>
    </div>
    <div class="lc-qr"><div data-loyalty-qr></div><small>Demo QR</small></div>
  </div>`;
}

export async function awardLoyalty(order) {
  if (!order || order.status !== 'Completed') return null;
  if (order.source === 'pos' && !order.loyaltyOptIn) return null;
  if (!order.customer?.phone) return null;
  if (Store.mode !== 'firebase') {
    const phone = normalizeLoyaltyPhone(order.customer.phone) || order.customer.phone;
    const sim = {
      orderId: order.id,
      ok: true,
      demo: true,
      phone,
      points: 10,
      stamp: 1,
      newMember: false,
      rewards: [],
    };
    announce(sim);
    toast(`⭐ Demo Rewards: +10 pts · Stamp 1/10 (${phone})`, 'success', 4000);
    return sim;
  }
  try {
    const res = await fetch('/api/loyalty', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: order.id }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 503) {
      announce({ orderId: order.id, ok: false, error: 'loyalty server disabled in demo mode' });
      return null;
    }
    if (!res.ok) throw new Error(data.error || `Loyalty failed (${res.status})`);
    announce({ orderId: order.id, ...data, ok: !!data.ok, error: data.ok ? '' : (data.reason || '') });
    if (data.ok && !data.already && data.points) {
      const reward = data.rewards?.length ? ` 🎁 ${data.rewards.join(', ')} unlocked!` : '';
      const who = data.newMember ? 'New loyalty member' : 'Loyalty';
      toast(`⭐ ${who}: +${data.points} pts · Stamp ${data.stamp}/10 (${data.phone})${reward}`, 'success', 5000);
    }
    return data;
  } catch (e) {
    console.warn('loyalty', e.message);
    announce({ orderId: order.id, ok: false, error: e.message });
    toast(`Loyalty points not added: ${e.message}`, 'error', 5000);
    return null;
  }
}
