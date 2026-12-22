// Módulo Vencimientos — cliente de /api/vencimientos, offline-first.
//
// - list(): pide la lista fresca al servidor (cambia con cada corrida de
//   Referencia y con cada validación de cualquier usuario). Cada respuesta buena
//   se guarda en el dispositivo; sin conexión se usa esa última copia. Lo que
//   este usuario validó/revirtió y todavía no llegó al servidor se superpone
//   encima (outbox.js) para que no "desaparezca" al recargar.
// - validate / clearValidation / updateObservacion: se guardan YA en la cola
//   local y se envían en segundo plano apenas hay conexión (ver outbox.js).

import { apiFetch } from '/shared/js/api.js';
import { loadBig, saveBig } from '/shared/js/idb-cache.js';
import * as outbox from './outbox.js';

const SNAPSHOT_KEY = 'gd.vencimientos.list.v1';
const todayKey = () => new Date().toLocaleDateString('en-CA');

// Sin red, o el servidor/proxy caído (5xx): se puede seguir con la copia local.
// Una sesión vencida (401) o sin permiso NO: eso se tiene que ver.
function isNetworkish(err) {
  const msg = String(err?.message || '');
  return err instanceof TypeError
    || (typeof navigator !== 'undefined' && navigator.onLine === false)
    || msg === 'SERVER_ERROR'
    || /^HTTP_(0|5\d\d)$/.test(msg);
}

// Lo validado es un estado del día (se reinicia a las 00:00): una copia de otro
// día no puede mostrar nada como validado.
function withoutValidations(item) {
  return { ...item, validated: false, motivo: null, motivoDetalle: null, fotoUrl: null, validatedBy: null, validatedAt: null };
}

// Superpone lo pendiente de enviar a la lista (que refleja al servidor).
function withPending(data) {
  const byKey = new Map(data.items.map((i) => [i.key, i]));
  for (const job of outbox.pendingJobs()) {
    const item = byKey.get(job.key);
    if (!item) continue;
    if (job.op === 'validate') {
      Object.assign(item, {
        validated: true,
        motivo: job.payload.motivo,
        motivoDetalle: job.payload.motivoDetalle || null,
        validatedAt: job.validatedAt,
        validatedBy: job.username,
        fotoUrl: job.payload.fotoBase64 || item.fotoUrl || null,
      });
    } else if (job.op === 'clear') {
      Object.assign(item, withoutValidations(item));
    } else if (job.op === 'obs') {
      item.motivoDetalle = job.payload.motivoDetalle;
    }
  }
  return data;
}

// Siempre ordenado por ubicación en el servidor; Pendiente/Validado es
// un filtro del cliente sobre esta misma lista (ver list-view.js).
// `offline: true` + `savedAt` cuando se muestra la copia local.
export async function list() {
  await outbox.whenReady();
  try {
    const { items, excludedLocations, windowDays, retirarDays } = await apiFetch('/api/vencimientos');
    const snapshot = { items, excludedLocations, windowDays, retirarDays, savedAt: Date.now(), day: todayKey() };
    saveBig(SNAPSHOT_KEY, snapshot); // en segundo plano, copia del SERVIDOR (sin lo pendiente)
    return withPending({ ...snapshot, items: items.map((i) => ({ ...i })), offline: false });
  } catch (err) {
    if (!isNetworkish(err)) throw err;
    const snapshot = await loadBig(SNAPSHOT_KEY);
    if (!snapshot) throw err; // nunca hubo una copia buena: no hay nada que mostrar
    const items = snapshot.day === todayKey() ? snapshot.items : snapshot.items.map(withoutValidations);
    return withPending({ ...snapshot, items: items.map((i) => ({ ...i })), offline: true });
  }
}

// saldo/pedprov/unidadmedida viajan tal cual estaban en `item` al validar
// — el servidor los CONGELA ahí (ver validateItem en vencimientos.store.js)
// para que la validación no cambie si después Referencia se actualiza.
// Resuelve apenas queda guardado en el dispositivo; el envío es en segundo plano.
export function validate(item, motivo, motivoDetalle, fotoBase64) {
  return outbox.enqueueValidate(item, motivo, motivoDetalle, fotoBase64);
}

export function clearValidation(item) {
  return outbox.enqueueClear(item);
}

// Edita solo la observación de un ítem ya validado; nunca toca motivo/foto.
export function updateObservacion(item, motivoDetalle) {
  return outbox.enqueueObs(item, motivoDetalle);
}

export async function getSettings() {
  const { excludedLocations } = await apiFetch('/api/vencimientos/settings');
  return excludedLocations;
}

export async function updateSettings(excludedLocations) {
  await apiFetch('/api/vencimientos/settings', { method: 'PUT', body: { excludedLocations } });
}
