// Módulo Vencimientos — cola de envío (offline-first).
//
// Validar, revertir o editar una observación se guarda PRIMERO en el dispositivo
// (IndexedDB) y se manda al servidor en segundo plano, apenas hay conexión. Así
// el operario sigue validando en un depósito sin señal y nada se pierde.
//
// Reglas para no saturar ni gastar datos de más:
//  - UN solo trabajo por ítem (clave bodega|caja|ean): lo último que hizo el
//    usuario reemplaza a lo anterior que todavía no se mandó. Validar y
//    revertir sin haber enviado nada = no se manda nada.
//  - Se manda de a uno y en orden; en cuanto uno falla por red/servidor se
//    PARA toda la tanda (no se insiste con el resto) y se espera con espera
//    creciente (5 s → 10 min, con jitter). Sin conexión no se intenta nada:
//    el evento 'online' lo reanuda.
//  - Solo se manda lo pendiente: lo ya confirmado se borra de la cola y no se
//    vuelve a enviar. El servidor además es idempotente (upsert por ítem), así
//    que un reintento tras un corte justo antes de la respuesta no duplica.
//  - La foto (faltante) viaja una única vez, dentro de su trabajo.
//  - Un error "de verdad" (datos inválidos, sin permiso, foto muy grande) no se
//    reintenta: se descarta y se avisa. Una sesión vencida (401) pausa la cola
//    hasta volver a iniciar sesión, sin perder nada.
//  - Cada trabajo recuerda de qué usuario es: solo se manda con esa sesión.
//  - Lo validado es un estado DEL DÍA (se reinicia a las 00:00): un trabajo de
//    un día anterior se descarta en vez de "validar" hoy algo que no se revisó hoy.

import { apiFetch } from '/shared/js/api.js';
import { currentUser } from '/shared/js/session.js';

const DB_NAME = 'gd-venc-outbox';
const STORE = 'jobs';
const BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000, 600_000];
// Errores del servidor que NO se arreglan reintentando.
const DEAD_ERRORS = new Set(['MISSING_KEY', 'INVALID_MOTIVO', 'PHOTO_REQUIRED', 'INVALID_PHOTO', 'FORBIDDEN', 'HTTP_400', 'HTTP_403', 'HTTP_413']);

const todayKey = () => new Date().toLocaleDateString('en-CA'); // fecha LOCAL YYYY-MM-DD

// ---------- almacenamiento (IndexedDB; en memoria si no hay) ----------
let db = null;
const jobs = new Map(); // key -> job

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('NO_IDB'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'key' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IDB_OPEN_FAILED'));
  });
}

function idbRun(mode, fn) {
  return new Promise((resolve, reject) => {
    if (!db) return resolve(null);
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result ?? null);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IDB_ABORTED'));
  });
}

function persist(job) {
  idbRun('readwrite', (s) => s.put(job)).catch((e) => console.error('[vencimientos/outbox] No se pudo guardar el trabajo:', e?.message));
}
function unpersist(key) {
  idbRun('readwrite', (s) => s.delete(key)).catch((e) => console.error('[vencimientos/outbox] No se pudo borrar el trabajo:', e?.message));
}

const ready = (async () => {
  try {
    db = await openDb();
    const all = await idbRun('readonly', (s) => s.getAll());
    (all || []).forEach((j) => jobs.set(j.key, j));
  } catch (e) {
    db = null; // sin IndexedDB: la cola vive en memoria (se pierde si se cierra la app)
    console.error('[vencimientos/outbox] Sin IndexedDB, la cola queda en memoria:', e?.message);
  }
  if (jobs.size) kick(1500);
})();

export function whenReady() {
  return ready;
}

// ---------- suscripciones ----------
const stateListeners = new Set();
const resultListeners = new Set();
let flushing = false;

export function getState() {
  const user = currentUser()?.username;
  const mine = [...jobs.values()].filter((j) => j.username === user);
  return { pending: mine.length, sending: flushing, offline: typeof navigator !== 'undefined' && navigator.onLine === false };
}
function emitState() {
  const st = getState();
  stateListeners.forEach((cb) => cb(st));
}
function emitResult(evt) {
  resultListeners.forEach((cb) => cb(evt));
}
export function onChange(cb) {
  stateListeners.add(cb);
  return () => stateListeners.delete(cb);
}
// evt: { type: 'failed', key, op, error } | { type: 'expired', count } | { type: 'synced', count, delayed }
export function onResult(cb) {
  resultListeners.add(cb);
  return () => resultListeners.delete(cb);
}

// Trabajos del usuario actual — store.js los superpone a la lista del servidor
// para que lo validado offline no "desaparezca" al recargar.
export function pendingJobs() {
  const user = currentUser()?.username;
  return [...jobs.values()].filter((j) => j.username === user);
}

// ---------- encolar ----------
function baseJob(prev, op, key, extra) {
  return {
    key,
    op,
    username: currentUser()?.username || null,
    day: todayKey(),
    createdAt: Date.now(),
    queuedOffline: typeof navigator !== 'undefined' && navigator.onLine === false,
    attempts: 0,
    nextAt: 0,
    rev: (prev?.rev || 0) + 1,
    ...extra,
  };
}

function put(job) {
  jobs.set(job.key, job);
  persist(job);
  emitState();
  kick(0);
}

function drop(key) {
  jobs.delete(key);
  unpersist(key);
  emitState();
}

// `fromServer`: si el servidor ya tiene (o tenía) ese ítem validado antes de
// este trabajo. Decide si "validar y revertir sin enviar" se puede anular sin
// mandar nada (fromServer=false) o si hay que avisarle al servidor.
export async function enqueueValidate(item, motivo, motivoDetalle, fotoBase64) {
  await ready;
  const prev = jobs.get(item.key);
  put(baseJob(prev, 'validate', item.key, {
    fromServer: prev ? (prev.op === 'validate' ? prev.fromServer : true) : false,
    validatedAt: new Date().toISOString(),
    payload: {
      bodega: item.bodega,
      caja: item.caja,
      ean: item.ean,
      referencia: item.referencia,
      ubicacion: item.ubicacion,
      descripcion: item.descripcion,
      fv: item.fv,
      saldo: item.saldo,
      pedprov: item.pedprov,
      unidadmedida: item.unidadmedida,
      motivo,
      motivoDetalle,
      fotoBase64: fotoBase64 || null,
    },
  }));
}

export async function enqueueClear(item) {
  await ready;
  const prev = jobs.get(item.key);
  if (prev?.op === 'validate' && !prev.fromServer) {
    drop(item.key); // se validó y se revirtió sin llegar a enviar: no hay nada que decirle al servidor
    return;
  }
  put(baseJob(prev, 'clear', item.key, { fromServer: true, payload: { bodega: item.bodega, caja: item.caja, ean: item.ean } }));
}

export async function enqueueObs(item, motivoDetalle) {
  await ready;
  const prev = jobs.get(item.key);
  if (prev?.op === 'clear') return; // ya se está revirtiendo: la observación no aplica
  if (prev?.op === 'validate') {
    // Todavía no se envió la validación: la observación nueva viaja adentro.
    put({ ...prev, rev: prev.rev + 1, attempts: 0, nextAt: 0, payload: { ...prev.payload, motivoDetalle } });
    return;
  }
  put(baseJob(prev, 'obs', item.key, { fromServer: true, payload: { bodega: item.bodega, caja: item.caja, ean: item.ean, motivoDetalle } }));
}

// ---------- envío ----------
let timer = null;
function kick(delay) {
  clearTimeout(timer);
  timer = setTimeout(flush, delay);
}

function backoff(attempts) {
  const base = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
  return Math.round(base * (0.8 + Math.random() * 0.4)); // ±20% para que varios dispositivos no golpeen a la vez
}

function request(job) {
  const body = job.op === 'validate' ? { ...job.payload, validatedAt: job.validatedAt } : job.payload;
  const method = { validate: 'POST', clear: 'DELETE', obs: 'PATCH' }[job.op];
  return apiFetch('/api/vencimientos/validate', { method, body });
}

function classify(err) {
  const msg = String(err?.message || '');
  if (err instanceof TypeError) return 'retry'; // sin red / servidor inalcanzable
  if (msg === 'UNAUTHORIZED' || msg === 'HTTP_401') return 'auth';
  if (DEAD_ERRORS.has(msg)) return 'dead';
  return 'retry'; // 5xx y cualquier cosa rara: más vale reintentar con espera
}

async function flush() {
  await ready;
  if (flushing || !jobs.size) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return; // 'online' lo reanuda
  const user = currentUser()?.username;
  if (!user) return; // sin sesión: 'gd-session-ready' lo reanuda

  flushing = true;
  emitState();
  let sent = 0;
  let delayed = false;
  let expired = 0;
  let authBlocked = false;

  try {
    const queue = [...jobs.values()].filter((j) => j.username === user).sort((a, b) => a.createdAt - b.createdAt);
    for (const job of queue) {
      if (job.day !== todayKey()) { // el reinicio de las 00:00 ya borró ese día en el servidor
        drop(job.key);
        expired += 1;
        continue;
      }
      if (job.nextAt > Date.now()) break; // el primero sigue en espera: no se salta la fila ni se insiste con el resto

      let outcome = 'ok';
      let failure = null;
      try {
        await request(job);
      } catch (err) {
        outcome = classify(err);
        failure = err;
      }

      const live = jobs.get(job.key);
      if (outcome === 'ok') {
        sent += 1;
        if (job.queuedOffline || job.attempts > 0) delayed = true;
        // Si el usuario lo cambió mientras se enviaba (rev distinta) se conserva
        // el trabajo nuevo; reenviar el viejo no pasa nada (el servidor es idempotente).
        if (live && live.rev === job.rev) drop(job.key);
        continue;
      }
      if (outcome === 'dead') {
        if (live && live.rev === job.rev) drop(job.key);
        emitResult({ type: 'failed', key: job.key, op: job.op, error: String(failure?.message || '') });
        continue;
      }
      if (outcome === 'auth') { authBlocked = true; break; } // sesión vencida: SIN reintento automático, se retoma al volver a iniciar sesión
      // 'retry': red o servidor caído → no se insiste con el resto de la cola.
      if (live) {
        live.attempts = (live.attempts || 0) + 1;
        live.nextAt = Date.now() + backoff(live.attempts);
        persist(live);
      }
      break;
    }
  } finally {
    flushing = false;
    emitState();
  }

  if (expired) emitResult({ type: 'expired', count: expired });
  if (sent) emitResult({ type: 'synced', count: sent, delayed });

  // Quedan pendientes (esperando backoff o más trabajos): volver cuando toque.
  const mine = [...jobs.values()].filter((j) => j.username === user);
  if (mine.length && !authBlocked) {
    const next = Math.min(...mine.map((j) => j.nextAt || 0));
    kick(Math.max(1500, next - Date.now()));
  }
}

export function flushNow() {
  kick(0);
}

// ---------- disparadores (sin sondeo: solo eventos reales) ----------
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { emitState(); kick(800); });
  window.addEventListener('offline', emitState);
  window.addEventListener('gd-session-ready', () => kick(800));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') kick(800);
  });
}
