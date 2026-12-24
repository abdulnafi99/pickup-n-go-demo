// ---------------------------------------------------------------------------
// Data layer. One API, two backends:
//   • LocalBackend    — LocalStorage (demo mode, live cross-tab sync)
//   • FirebaseBackend — Firebase Auth + Firestore + Storage
// Views only talk to `Store`, never to a backend directly.
// ---------------------------------------------------------------------------
import { FIREBASE_CONFIG, FIREBASE_SDK_VERSION, OWNER_UIDS, ADMIN_EMAIL } from './config.js';
import { SAMPLE_MENU, DEFAULT_SETTINGS, DEMO_USERS } from './sample-data.js';
import { uid, todayStr, addDays, orderId, loadScript, dataUrlToBlob } from './utils.js';

export const ORDER_STATUSES = [
  'Pending Confirmation',
  'Order Accepted',
  'Preparing',
  'Ready for Pickup',
  'Completed',
  'Cancelled',
];
export const ACTIVE_STATUSES = ORDER_STATUSES.slice(0, 4);
export const PAYMENT_STATUSES = ['Pending', 'Verified', 'Rejected'];

const listeners = new Set();
function emit(topic) {
  listeners.forEach((fn) => {
    try { fn(topic); } catch (e) { console.error(e); }
  });
}

const PROFILE_KEY = 'png_profile';
const GUEST_KEY = 'png_guest_id';

function readJSON(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}
function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    throw new Error(
      e && e.name === 'QuotaExceededError'
        ? 'Device storage is full. Try a smaller image or clear old demo data.'
        : 'Could not save data on this device.'
    );
  }
}

const mergeSettings = (s) => ({
  ...DEFAULT_SETTINGS,
  ...(s || {}),
  businessHours: { ...DEFAULT_SETTINGS.businessHours, ...(s?.businessHours || {}) },
  payments: { ...DEFAULT_SETTINGS.payments, ...(s?.payments || {}) },
});

// ---------------------------------------------------------------------------
// Demo seed orders so the admin dashboard has something to show.
// ---------------------------------------------------------------------------
function seedOrders(menu) {
  const names = [
    ['Aisyah Rahman', '0123456701'], ['Daniel Lim', '0167788990'], ['Siti Nurhaliza', '0139988776'],
    ['Ravi Kumar', '0172233445'], ['Farah Aziz', '0145566778'], ['Hafiz Ismail', '0191122334'],
    ['Mei Ling', '0118899001'], ['Amirul Hakim', '0126677889'],
  ];
  const slots = ['09:30', '10:00', '11:00', '11:30', '12:00', '12:30', '13:00', '14:00', '15:30', '16:00'];
  const orders = [];
  let seed = 7;
  const rand = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const avail = menu.filter((m) => m.available);

  for (let day = -6; day <= 1; day++) {
    const date = addDays(todayStr(), day);
    const n = day === 0 ? 7 : day === 1 ? 3 : 3 + Math.floor(rand() * 5);
    for (let i = 0; i < n; i++) {
      const [name, phone] = pick(names);
      const items = [];
      const count = 1 + Math.floor(rand() * 3);
      for (let k = 0; k < count; k++) {
        const m = pick(avail);
        const qty = 1 + Math.floor(rand() * 2);
        const variant = {};
        (m.variants || []).forEach((g) => (variant[g.name] = g.options[0].label));
        items.push({ menuId: m.id, name: m.name, art: m.art, unitPrice: m.price, qty, variant, note: '' });
      }
      const subtotal = items.reduce((s, it) => s + it.unitPrice * it.qty, 0);
      let status = 'Completed';
      if (day === 0) status = ['Pending Confirmation', 'Order Accepted', 'Preparing', 'Ready for Pickup', 'Completed', 'Preparing', 'Pending Confirmation'][i];
      if (day === 1) status = 'Order Accepted';
      if (day < 0 && rand() < 0.08) status = 'Cancelled';
      const method = rand() < 0.5 ? 'cash' : 'duitnow';
      const paid = status === 'Completed' || (method === 'duitnow' && status !== 'Pending Confirmation');
      const created = Math.min(new Date(date + 'T08:00:00').getTime() - 3600 * 1000 * (2 + rand() * 10), Date.now() - 60000 * (5 + i * 7));
      const time = slots[(i * 3 + day + 20) % slots.length];
      orders.push({
        id: orderId(new Date(created)),
        createdAt: created,
        updatedAt: created,
        customer: { uid: 'seed_' + phone, name, phone, email: '' },
        items,
        specialRequest: rand() < 0.2 ? 'Please pack sambal separately' : '',
        subtotal: +subtotal.toFixed(2),
        discount: 0,
        promoCode: '',
        total: +subtotal.toFixed(2),
        pickupDate: date,
        pickupTime: time,
        location: 'main',
        orderType: 'scheduled',
        payment: { method, status: paid ? 'Verified' : 'Pending', receipt: '' },
        status,
        history: [{ status: 'Pending Confirmation', at: created }],
      });
    }
  }
  return orders.sort((a, b) => b.createdAt - a.createdAt);
}

// ---------------------------------------------------------------------------
// LocalStorage backend (demo mode)
// ---------------------------------------------------------------------------
const DB_KEY = 'png_db_v1';
const SESSION_KEY = 'png_session';

class LocalBackend {
  constructor() {
    this.mode = 'demo';
  }

  async init(state) {
    this.state = state;
    this.load();
    window.addEventListener('storage', (e) => {
      if (e.key === DB_KEY || e.key === SESSION_KEY || e.key === PROFILE_KEY) {
        this.load();
        emit('sync');
      }
    });
  }

  load() {
    let db = readJSON(DB_KEY, null);
    if (!db || !Array.isArray(db.menu)) {
      db = { menu: SAMPLE_MENU, orders: seedOrders(SAMPLE_MENU), settings: DEFAULT_SETTINGS, users: DEMO_USERS };
      writeJSON(DB_KEY, db);
    }
    this.db = db;
    this.state.menu = db.menu;
    this.state.orders = db.orders;
    this.state.settings = mergeSettings(db.settings);
    this.state.user = this.resolveUser();
  }

  persist() {
    writeJSON(DB_KEY, this.db);
  }

  resolveUser() {
    const session = readJSON(SESSION_KEY, null);
    if (session) {
      const u = this.db.users.find((x) => x.id === session.id);
      if (u) {
        const { password, ...safe } = u;
        void password;
        return { ...safe, favourites: readJSON(PROFILE_KEY, {}).favourites || [] };
      }
    }
    let gid = localStorage.getItem(GUEST_KEY);
    if (!gid) {
      gid = uid('guest_');
      localStorage.setItem(GUEST_KEY, gid);
    }
    const p = readJSON(PROFILE_KEY, {});
    return { id: gid, role: 'customer', name: p.name || '', phone: p.phone || '', email: p.email || '', favourites: p.favourites || [], guest: true };
  }

  async login(email, password) {
    const u = this.db.users.find((x) => x.email.toLowerCase() === email.trim().toLowerCase() && x.password === password);
    if (!u) throw new Error('Incorrect email or password.');
    writeJSON(SESSION_KEY, { id: u.id });
    this.state.user = this.resolveUser();
  }

  async loginWithGoogle() {
    throw Object.assign(new Error('Google Sign-In memerlukan mod Firebase. Aktifkan Google provider di Firebase Console.'), { expected: true });
  }

  async resetPassword() {
    throw Object.assign(new Error('Tetapan semula kata laluan memerlukan mod Firebase.'), { expected: true });
  }

  async logout() {
    localStorage.removeItem(SESSION_KEY);
    this.state.user = this.resolveUser();
  }

  async saveProfile(patch) {
    const p = { ...readJSON(PROFILE_KEY, {}), ...patch };
    writeJSON(PROFILE_KEY, p);
    this.state.user = this.resolveUser();
  }

  async saveMenuItem(item) {
    const i = this.db.menu.findIndex((m) => m.id === item.id);
    if (i >= 0) this.db.menu[i] = item;
    else this.db.menu.unshift(item);
    this.persist();
  }

  async deleteMenuItem(id) {
    this.db.menu = this.db.menu.filter((m) => m.id !== id);
    this.state.menu = this.db.menu;
    this.persist();
  }

  async createOrder(order, check) {
    // Re-read the latest data to avoid two tabs over-booking a slot.
    this.load();
    check();
    this.db.orders.unshift(order);
    this.state.orders = this.db.orders;
    this.persist();
    return order;
  }

  async updateOrder(id, patch) {
    const i = this.db.orders.findIndex((o) => o.id === id);
    if (i < 0) throw new Error('Order not found.');
    this.db.orders[i] = { ...this.db.orders[i], ...patch, updatedAt: Date.now() };
    this.persist();
    return this.db.orders[i];
  }

  async saveSettings(settings) {
    this.db.settings = settings;
    this.state.settings = mergeSettings(settings);
    this.persist();
  }

  async uploadImage(dataUrl) {
    return dataUrl; // stored inline (already compressed)
  }

  slotCount(date, time) {
    return this.state.orders.filter((o) => o.pickupDate === date && o.pickupTime === time && o.status !== 'Cancelled' && !['pos', 'table'].includes(o.source)).length;
  }

  async resetDemo() {
    localStorage.removeItem(DB_KEY);
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem('png_cart');
    this.load();
  }

  async seedMenu() {}
}

function withTimeout(promise, ms, code) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms); }),
  ]).finally(() => clearTimeout(t));
}

/** Fast check that Firestore exists, is enabled and has our rules deployed. */
async function probeFirestore(config) {
  if (!navigator.onLine) return;
  const url = `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/(default)/documents/settings/main?key=${config.apiKey}`;
  let res;
  try {
    res = await withTimeout(fetch(url, { cache: 'no-store' }), 6000, 'probe-timeout');
  } catch {
    return; // offline / flaky network: let the SDK and its cache handle it
  }
  if (res.ok) return;
  const body = await res.json().catch(() => ({}));
  const msg = body?.error?.message || '';
  // A missing *document* (settings not seeded yet) is fine; only a missing *database* is fatal.
  // Note: "Document \"projects/.../databases/(default)/documents/...\" not found." contains the word
  // "databases", so match the specific "database ... does not exist" wording only.
  if (res.status === 404 && !/does not exist/i.test(msg)) return;
  let text = `Firestore error ${res.status}: ${msg}`;
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(msg)) text = 'Cloud Firestore belum diaktifkan. Firebase Console → Firestore Database → Create database.';
  else if (res.status === 404 && /does not exist/i.test(msg)) text = 'Pangkalan data Firestore (default) belum dicipta. Firebase Console → Firestore Database → Create database.';
  else if (res.status === 403) text = 'Firestore menolak akses — security rules app ini belum dipasang. Firebase Console → Firestore → Rules → tampal kandungan firestore.rules → Publish.';
  throw Object.assign(new Error(text), { code: `firestore/${res.status}` });
}

/** Turn Firebase setup errors into actionable messages for the shop owner. */
function friendlyFirebaseError(e, stage) {
  const code = String(e?.code || '');
  const msg = String(e?.message || '');
  let text;
  if (code === 'auth/configuration-not-found' || msg.includes('CONFIGURATION_NOT_FOUND')) {
    text = 'Firebase Authentication belum disediakan. Buka Firebase Console → Authentication → Get started, kemudian aktifkan Anonymous dan Email/Password.';
  } else if (code === 'auth/admin-restricted-operation' || code === 'auth/operation-not-allowed') {
    text = 'Log masuk Anonymous belum diaktifkan. Firebase Console → Authentication → Sign-in method → Anonymous → Enable.';
  } else if (code === 'auth/unauthorized-domain') {
    text = 'Domain ini belum dibenarkan. Firebase Console → Authentication → Settings → Authorized domains → tambah domain app.';
  } else if (stage === 'firestore' && (code === 'permission-denied' || /has not been used|disabled|not found|NOT_FOUND/i.test(msg))) {
    text = /permission/i.test(code) && !/disabled|not been used/i.test(msg)
      ? 'Firestore menolak akses. Deploy firestore.rules dari repo ini (Firebase Console → Firestore → Rules).'
      : 'Cloud Firestore belum diaktifkan. Firebase Console → Firestore Database → Create database.';
  } else if (/timeout/.test(code) || code === 'unavailable') {
    text = stage === 'firestore'
      ? 'Tidak dapat menghubungi Cloud Firestore (belum diaktifkan atau tiada internet).'
      : 'Tidak dapat log masuk ke Firebase (tiada internet atau Authentication belum diaktifkan).';
  } else {
    text = `Firebase error: ${code || msg}`;
  }
  const err = new Error(text);
  err.code = code;
  err.cause = e;
  return err;
}

// ---------------------------------------------------------------------------
// Firebase backend (Auth + Firestore + Storage, compat SDK, loaded on demand)
// ---------------------------------------------------------------------------
class FirebaseBackend {
  constructor(config) {
    this.mode = 'firebase';
    this.config = config;
    this.unsubs = [];
    this.subGen = 0;
    this.subUid = null;
    this.slotCounts = {};
  }

  async init(state) {
    this.state = state;
    // Firebase compat SDK v${FIREBASE_SDK_VERSION}, bundled locally (Apache-2.0) so the app
    // works offline and doesn't depend on a third-party CDN.
    const base = 'js/vendor/firebase';
    void FIREBASE_SDK_VERSION;
    await loadScript(`${base}/firebase-app-compat.js`);
    await Promise.all([
      loadScript(`${base}/firebase-auth-compat.js`),
      loadScript(`${base}/firebase-firestore-compat.js`),
      loadScript(`${base}/firebase-storage-compat.js`),
    ]);
    const fb = window.firebase;
    if (!fb.apps.length) fb.initializeApp(this.config);
    this.fb = fb;
    this.auth = fb.auth();
    this.db = fb.firestore();
    this.storage = fb.storage();

    // Local development against the Firebase Emulator Suite:
    //   localStorage.setItem('png_emulator', '1') on http://localhost, then reload.
    //   Start emulators with: firebase emulators:start --only auth,firestore
    this.emulator = ['localhost', '127.0.0.1'].includes(location.hostname) && localStorage.getItem('png_emulator') === '1';
    if (this.emulator) {
      this.auth.useEmulator('http://127.0.0.1:9099', { disableWarnings: true });
      this.db.useEmulator('127.0.0.1', 8085);
      this.storage.useEmulator('127.0.0.1', 9199);
    }
    try {
      await withTimeout(this.db.enablePersistence({ synchronizeTabs: true }), 2500, 'persist-timeout');
    } catch { /* offline persistence unavailable or slow — continue */ }

    // 1) Is Cloud Firestore ready? Quick REST probe of the public settings doc.
    //    Network failures are ignored (offline launch uses the Firestore cache).
    if (!this.emulator) await probeFirestore(this.config);

    // 2) Gracefully close active streams before a controlled reload or page unload
    if (!this._unloadBound) {
      this._unloadBound = true;
      window.addEventListener('png:before-reload', () => { this.shutdown(); });
      window.addEventListener('beforeunload', () => { this.unsubscribe(); });
    }

    // 3) Sign in (anonymous for customers) and load the profile
    await withTimeout(new Promise((resolve, reject) => {
      let first = true;
      this.auth.onAuthStateChanged(async (u) => {
        if (this.dead || this.shuttingDown) return; // init failed or page is reloading
        try {
          if (!u) {
            this.unsubscribe();
            this.state.orders = [];
            await this.auth.signInAnonymously();
            return;
          }
          if (this.subUid && this.subUid !== u.uid) {
            this.unsubscribe();
            this.state.orders = [];
          }
          await this.loadUser(u);
          if (this.dead || this.shuttingDown) return;
          this.subscribe();
          if (first) { first = false; resolve(); } else emit('auth');
        } catch (e) {
          if (this.shuttingDown) return;
          if (first) reject(friendlyFirebaseError(e, 'auth'));
          else console.error(e);
        }
      });
    }), 15000, 'auth-timeout');
  }

  async loadUser(u, opts = {}) {
    const ref = this.db.collection('users').doc(u.uid);
    const local = readJSON(PROFILE_KEY, {});
    const isTransient = (e) => (
      e?.code === 'unavailable' ||
      e?.code === 'user-timeout' ||
      e?.code === 'write-timeout' ||
      /offline/i.test(e?.message || '')
    );
    let snap = null;
    let offline = false;
    try {
      snap = opts.background
        ? await ref.get({ source: 'server' })
        : await withTimeout(ref.get(), 4000, 'user-timeout');
    } catch (e) {
      if (isTransient(e)) {
        if (opts.background) return;
        offline = true;
        console.warn('Firestore slow/unavailable while loading profile, using local cache');
        snap = await ref.get({ source: 'cache' }).catch(() => null);
      } else {
        throw e;
      }
    }
    let data = snap?.exists ? snap.data() : null;
    const owner = !u.isAnonymous && (
      OWNER_UIDS.includes(u.uid) ||
      (u.emailVerified && String(u.email || '').toLowerCase() === ADMIN_EMAIL.toLowerCase())
    );
    this.ownerRulesMissing = false;
    const canWrite = !offline && navigator.onLine;
    if (!data) {
      data = { name: u.displayName || '', phone: '', email: u.email || '', role: 'customer', favourites: [], createdAt: Date.now() };
      if (canWrite && snap) {
        if (owner) {
          // Only become admin if the published rules agree (server-verified).
          try {
            await withTimeout(ref.set({ ...data, role: 'admin' }), 4000, 'write-timeout');
            data.role = 'admin';
          } catch (e) {
            if (isTransient(e)) {
              console.warn('Firestore slow/unavailable while saving owner profile');
            } else {
              console.warn('Owner UID not recognised by the published firestore.rules', e.code);
              this.ownerRulesMissing = true;
              await withTimeout(ref.set(data), 4000, 'write-timeout').catch(() => {});
            }
          }
        } else {
          await withTimeout(ref.set(data), 4000, 'write-timeout').catch((e) => {
            if (isTransient(e)) console.warn('Firestore slow/unavailable while saving profile');
            else throw e;
          });
        }
      }
    } else if (owner && data.role !== 'admin' && canWrite) {
      try {
        await withTimeout(ref.set({ role: 'admin' }, { merge: true }), 4000, 'write-timeout');
        data.role = 'admin';
      } catch (e) {
        if (isTransient(e)) {
          console.warn('Firestore slow/unavailable while promoting owner profile');
        } else {
          console.warn('Owner UID not recognised by the published firestore.rules', e.code);
          this.ownerRulesMissing = true;
        }
      }
    }
    const prevRole = this.state.user?.id === u.uid ? this.state.user.role : null;
    this.state.user = {
      ownerRulesMissing: this.ownerRulesMissing,
      id: u.uid,
      role: data.role || 'customer',
      name: data.name || u.displayName || local.name || '',
      phone: data.phone || local.phone || '',
      email: data.email || u.email || '',
      favourites: data.favourites || [],
      guest: u.isAnonymous,
    };
    if (opts.background) {
      if (this.dead || this.shuttingDown || this.auth.currentUser?.uid !== u.uid) return;
      if (prevRole !== this.state.user.role) this.subscribe();
      emit('auth');
    } else if (offline && navigator.onLine && !this.dead && !this.shuttingDown) {
      // Refresh profile from server once the connection settles without blocking startup.
      this.loadUser(u, { background: true }).catch(() => {});
    }
  }

  unsubscribe() {
    this.subGen++;
    this.subUid = null;
    this.unsubs.forEach((fn) => fn());
    this.unsubs = [];
  }

  shutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.unsubscribe();
    try { this.db?.disableNetwork?.().catch(() => {}); } catch { /* ignore */ }
  }

  subscribeOrders(staff, uid, gen) {
    const ordersQuery = staff
      ? this.db.collection('orders').orderBy('createdAt', 'desc').limit(1000)
      : this.db.collection('orders').where('customer.uid', '==', uid);
    const unsub = ordersQuery.onSnapshot((s) => {
      if (this.dead || gen !== this.subGen) return;
      this.state.orders = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => b.createdAt - a.createdAt);
      emit('orders');
    }, (e) => {
      if (this.dead || gen !== this.subGen || this.auth.currentUser?.uid !== uid) return;
      if (e?.code === 'permission-denied' && staff) {
        console.warn('Staff orders access denied — falling back to own orders', e.message);
        unsub();
        this.state.orders = [];
        emit('orders');
        this.subscribeOrders(false, uid, gen);
        return;
      }
      if (e?.code === 'permission-denied') {
        console.warn('Orders read skipped (no permission for current session)', e.message);
        return;
      }
      console.error('orders', e);
    });
    this.unsubs.push(unsub);
  }

  subscribe() {
    this.unsubscribe();
    const uid = this.state.user?.id;
    if (!uid || this.auth.currentUser?.uid !== uid) return;
    const gen = this.subGen;
    this.subUid = uid;
    const staff = ['staff', 'admin'].includes(this.state.user.role);

    this.unsubs.push(
      this.db.collection('menu').onSnapshot((s) => {
        if (this.dead || gen !== this.subGen) return;
        this.state.menu = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        emit('menu');
      }, (e) => { if (!this.dead && gen === this.subGen) console.error('menu', e); })
    );
    this.unsubs.push(
      this.db.collection('settings').doc('main').onSnapshot((d) => {
        if (this.dead || gen !== this.subGen) return;
        this.state.settings = mergeSettings(d.exists ? d.data() : null);
        emit('settings');
      }, (e) => { if (!this.dead && gen === this.subGen) console.error('settings', e); })
    );
    this.subscribeOrders(staff, uid, gen);
    const FieldPath = this.fb.firestore.FieldPath;
    this.unsubs.push(
      this.db.collection('slotCounts').where(FieldPath.documentId(), '>=', todayStr()).onSnapshot((s) => {
        if (this.dead || gen !== this.subGen) return;
        this.slotCounts = {};
        s.docs.forEach((d) => (this.slotCounts[d.id] = d.data()));
        emit('slots');
      }, (e) => { if (!this.dead && gen === this.subGen) console.error('slots', e); })
    );
  }

  async login(email, password) {
    try {
      await this.auth.signInWithEmailAndPassword(email.trim(), password);
    } catch (e) {
      if (e.code === 'auth/invalid-credential' || e.code === 'auth/wrong-password' || e.code === 'auth/user-not-found') {
        throw Object.assign(
          new Error('Emel atau kata laluan tidak tepat. Jika akaun ini guna Google, tekan "Log masuk dengan Google" atau guna "Lupa kata laluan?".'),
          { expected: true, code: e.code }
        );
      }
      if (e.code === 'auth/too-many-requests') {
        throw Object.assign(new Error('Terlalu banyak percubaan gagal. Sila tunggu sebentar atau guna "Lupa kata laluan?".'), { expected: true, code: e.code });
      }
      throw new Error(e.message);
    }
    await this.loadUser(this.auth.currentUser);
    this.subscribe();
  }

  async resetPassword(email) {
    const clean = String(email || '').trim();
    if (!clean) throw Object.assign(new Error('Sila masukkan emel dahulu.'), { expected: true });
    try {
      await this.auth.sendPasswordResetEmail(clean);
    } catch (e) {
      if (e.code === 'auth/invalid-email') {
        throw Object.assign(new Error('Format emel tidak sah.'), { expected: true });
      }
      if (e.code === 'auth/too-many-requests') {
        throw Object.assign(new Error('Terlalu banyak permintaan. Sila cuba sebentar lagi.'), { expected: true });
      }
      throw new Error(e.message || 'Gagal menghantar emel tetapan semula.');
    }
  }

  async loginWithGoogle() {
    const provider = new this.fb.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      const cred = await this.auth.signInWithPopup(provider);
      await this.loadUser(cred.user);
      this.subscribe();
    } catch (e) {
      if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') {
        throw Object.assign(new Error('Log masuk Google dibatalkan.'), { expected: true });
      }
      if (e.code === 'auth/popup-blocked') {
        throw Object.assign(new Error('Pop-up disekat oleh pelayar. Benarkan pop-up dan cuba lagi.'), { expected: true });
      }
      if (e.code === 'auth/operation-not-allowed') {
        throw Object.assign(new Error('Google Sign-In belum diaktifkan. Firebase Console → Authentication → Sign-in method → Google → Enable.'), { expected: true });
      }
      if (e.code === 'auth/unauthorized-domain') {
        throw Object.assign(new Error('Domain ini belum dibenarkan. Firebase Console → Authentication → Settings → Authorized domains → tambah domain app.'), { expected: true });
      }
      if (e.code === 'auth/account-exists-with-different-credential') {
        throw Object.assign(new Error('Emel ini telah didaftarkan menggunakan kaedah log masuk lain (kata laluan).'), { expected: true });
      }
      throw new Error(e.message || 'Log masuk Google gagal.');
    }
  }

  async logout() {
    this.unsubscribe();
    this.state.orders = [];
    await this.auth.signOut(); // onAuthStateChanged signs in anonymously again
  }

  async saveProfile(patch) {
    const local = { ...readJSON(PROFILE_KEY, {}), ...patch };
    writeJSON(PROFILE_KEY, local);
    await this.db.collection('users').doc(this.state.user.id).set(patch, { merge: true });
    Object.assign(this.state.user, patch);
  }

  async saveMenuItem(item) {
    const { id, ...data } = item;
    await this.db.collection('menu').doc(id).set(data);
  }

  async deleteMenuItem(id) {
    await this.db.collection('menu').doc(id).delete();
  }

  async createOrder(order, check) {
    const orderRef = this.db.collection('orders').doc(order.id);
    if (order.source === 'pos' || order.source === 'table') {
      // Walk-in counter sale / dine-in table order: no pickup slot is booked.
      const { id, ...data } = order;
      void id;
      await orderRef.set(data);
      return order;
    }
    const countRef = this.db.collection('slotCounts').doc(order.pickupDate);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(countRef);
      const counts = snap.exists ? snap.data() : {};
      this.slotCounts[order.pickupDate] = counts;
      check();
      tx.set(countRef, { [order.pickupTime]: (counts[order.pickupTime] || 0) + 1 }, { merge: true });
      const { id, ...data } = order;
      void id;
      tx.set(orderRef, data);
    });
    return order;
  }

  async updateOrder(id, patch) {
    const ref = this.db.collection('orders').doc(id);
    let before = this.state.orders.find((o) => o.id === id);
    if (!before) {
      // Not in the local snapshot yet (e.g. just created) — read it directly.
      const snap = await ref.get().catch(() => null);
      if (snap?.exists) before = { id, ...snap.data() };
    }
    await ref.update({ ...patch, updatedAt: Date.now() });
    if (before && !['pos', 'table'].includes(before.source) && patch.status === 'Cancelled' && before.status !== 'Cancelled') {
      const countRef = this.db.collection('slotCounts').doc(before.pickupDate);
      await countRef.set({ [before.pickupTime]: this.fb.firestore.FieldValue.increment(-1) }, { merge: true })
        .catch((e) => console.warn('Could not release pickup slot', e.code || e.message));
    }
    return { ...before, ...patch };
  }

  async saveSettings(settings) {
    await this.db.collection('settings').doc('main').set(settings);
  }

  async uploadImage(dataUrl, path) {
    const inline = () => {
      // Storage not set up (or not on the Blaze plan): keep the compressed image
      // inline in Firestore instead, as long as it fits well under the 1 MB doc limit.
      if (dataUrl.length < 700000) return dataUrl;
      throw new Error('Image is too large to save. Please use a smaller photo.');
    };
    // After a failed upload, skip Storage for a day so customers are not kept waiting.
    const OFF = 'png_storage_off';
    let off = 0;
    try { off = Number(localStorage.getItem(OFF)) || 0; } catch { /* ignore */ }
    if (off && Date.now() - off < 24 * 3600 * 1000) return inline();
    try {
      const ref = this.storage.ref().child(path);
      await withTimeout(ref.put(dataUrlToBlob(dataUrl), { contentType: 'image/jpeg' }), 15000, 'storage-timeout');
      return await ref.getDownloadURL();
    } catch (e) {
      console.warn('Firebase Storage upload failed, storing image inline:', e.code || e.message);
      try { localStorage.setItem(OFF, String(Date.now())); } catch { /* ignore */ }
      return inline();
    }
  }

  slotCount(date, time) {
    if (['staff', 'admin'].includes(this.state.user.role)) {
      return this.state.orders.filter((o) => o.pickupDate === date && o.pickupTime === time && o.status !== 'Cancelled' && !['pos', 'table'].includes(o.source)).length;
    }
    return (this.slotCounts[date] || {})[time] || 0;
  }

  async resetDemo() {
    localStorage.removeItem('png_cart');
  }

  /** Admin helper: seed sample menu + default settings into an empty project. */
  async seedMenu() {
    const batch = this.db.batch();
    // Sample items use fixed ids (m01…m24): re-seeding updates them and never touches
    // menu items the shop added itself.
    SAMPLE_MENU.forEach(({ id, ...m }) => batch.set(this.db.collection('menu').doc(id), m));
    // Only create default settings if none exist yet — never overwrite the shop's own.
    const settingsRef = this.db.collection('settings').doc('main');
    const existing = await settingsRef.get().catch(() => null);
    if (!existing?.exists) batch.set(settingsRef, DEFAULT_SETTINGS);
    await batch.commit();
  }
}

// ---------------------------------------------------------------------------
// Public Store facade
// ---------------------------------------------------------------------------
export const Store = {
  state: { menu: [], orders: [], settings: mergeSettings(null), user: null },
  backend: null,

  get mode() {
    return this.backend?.mode || 'demo';
  },

  async init() {
    this.backend = FIREBASE_CONFIG ? new FirebaseBackend(FIREBASE_CONFIG) : new LocalBackend();
    try {
      await this.backend.init(this.state);
    } catch (e) {
      console.error('Backend init failed, falling back to demo mode', e);
      this.backend.dead = true;
      this.backend.unsubs?.forEach((fn) => fn());
      this.backend = new LocalBackend();
      await this.backend.init(this.state);
      this.initError = e;
    }
  },

  on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  get user() { return this.state.user; },
  get settings() { return this.state.settings; },
  get menu() { return this.state.menu; },
  get orders() { return this.state.orders; },

  isStaff() { return ['staff', 'admin'].includes(this.state.user?.role); },
  isAdmin() { return this.state.user?.role === 'admin'; },

  menuItem(id) { return this.state.menu.find((m) => m.id === id); },
  order(id) { return this.state.orders.find((o) => o.id === id); },

  async login(email, password) { await this.backend.login(email, password); emit('auth'); },
  async loginWithGoogle() { await this.backend.loginWithGoogle(); emit('auth'); },
  async resetPassword(email) { await this.backend.resetPassword(email); },
  async logout() { await this.backend.logout(); emit('auth'); },

  /**
   * Customer log out: forget this device's customer identity and data
   * (profile, favourites, cart, list of my orders, push subscription) and start
   * a fresh guest session. Orders already placed stay with the shop.
   */
  async logoutCustomer() {
    ['png_welcomed', 'png_profile', 'png_guest_id', 'png_my_orders', 'png_push_sub', 'png_cart', 'png_promo', 'png_special']
      .forEach((k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } });
    try { sessionStorage.removeItem('png_checkout'); } catch { /* ignore */ }
    await this.backend.logout();
    emit('auth');
  },
  async saveProfile(patch) { await this.backend.saveProfile(patch); emit('profile'); },

  async toggleFavourite(menuId) {
    const fav = new Set(this.state.user.favourites || []);
    fav.has(menuId) ? fav.delete(menuId) : fav.add(menuId);
    await this.saveProfile({ favourites: [...fav] });
    return fav.has(menuId);
  },

  async saveMenuItem(item) { await this.backend.saveMenuItem(item); emit('menu'); },
  async deleteMenuItem(id) { await this.backend.deleteMenuItem(id); emit('menu'); },

  async createOrder(order, check) {
    const saved = await this.backend.createOrder(order, check);
    emit('orders');
    return saved;
  },

  async updateOrder(id, patch) {
    const o = this.order(id);
    if (patch.status && o && patch.status !== o.status) {
      patch.history = [...(o.history || []), { status: patch.status, at: Date.now() }];
    }
    const prevStatus = o?.status;
    const res = await this.backend.updateOrder(id, patch);
    emit('orders');
    if (patch.status && patch.status !== prevStatus) {
      try { this.onStatusChanged?.(res, prevStatus); } catch (e) { console.error(e); }
    }
    return res;
  },

  async saveSettings(patch) {
    const next = { ...this.state.settings, ...patch };
    await this.backend.saveSettings(next);
    emit('settings');
  },

  uploadImage(dataUrl, path) { return this.backend.uploadImage(dataUrl, path); },
  slotCount(date, time) { return this.backend.slotCount(date, time); },
  async resetDemo() { await this.backend.resetDemo(); emit('reset'); },
  async seedMenu() { await this.backend.seedMenu(); emit('menu'); },
};
