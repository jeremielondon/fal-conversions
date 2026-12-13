import fs from "node:fs";

/**
 * File-backed queue of sales waiting to be uploaded to Google Ads, keyed on the
 * Stripe PaymentIntent id.
 *
 * WHY this exists: the gclid for a booking reaches us from the browser (the
 * TicketingHub widget posts the confirmed order to the parent page, which
 * beacons it to /attribution/link) while the sale itself reaches us from
 * Stripe's `charge.succeeded` webhook. TicketingHub finalises the order *after*
 * the payment, so the beacon lands a few seconds AFTER the webhook — the two
 * arrive in an unpredictable order, seconds apart.
 *
 * The previous design tried to join them live, holding the webhook request open
 * for 5s. It lost real sales both ways: OR-F2 (19/07) beaconed 6.6s after the
 * upload, and OR-F4 (21/07) had its gclid sitting in the attribution store 3s
 * *before* the upload fired — the code had simply stopped looking. Both were
 * genuine ad-driven bookings Google Ads never counted.
 *
 * So: don't join live. Queue the sale, ack Stripe immediately, and upload a few
 * minutes later when both halves have certainly arrived. Whoever is late, the
 * other waited. Same shape as attribution-store.js (Map + atomic tmp+rename
 * persist, TTL, best-effort): at ~10 bookings/day one JSON file is plenty.
 */

const TTL_MS = Number(process.env.PENDING_MAX_AGE_MS || 24 * 60 * 60 * 1000); // 24h

/** Default next to the attribution store so it inherits the same mounted volume. */
function defaultStorePath() {
  const sibling = process.env.ATTRIBUTION_STORE_PATH || "";
  if (!sibling) return "";
  const slash = sibling.lastIndexOf("/");
  return slash >= 0 ? sibling.slice(0, slash + 1) + "pending.json" : "pending.json";
}

const STORE_PATH = process.env.PENDING_STORE_PATH || defaultStorePath();

/**
 * @typedef {{orderId:string, orderRef?:string, amount?:number, currency?:string,
 *            email?:string, chargeId?:string, customerId?:string,
 *            eventTimestamp:string, sources:string[], firstSeen:number, attempts:number}} Pending
 */
/** @type {Map<string, Pending>} */
const map = new Map();

function prune() {
  const cutoff = Date.now() - TTL_MS;
  for (const [k, v] of map) if (!v || v.firstSeen < cutoff) map.delete(k);
}

function persist() {
  if (!STORE_PATH) return;
  try {
    prune();
    const tmp = STORE_PATH + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify([...map]), "utf8");
    fs.renameSync(tmp, STORE_PATH);
  } catch (err) {
    console.warn("[queue] persist failed:", err.message);
  }
}

/** Load persisted entries on boot (best-effort). Call once at startup. */
export function loadPendingStore() {
  if (!STORE_PATH) {
    console.log("[queue] in-memory only (PENDING_STORE_PATH / ATTRIBUTION_STORE_PATH unset)");
    return;
  }
  try {
    if (fs.existsSync(STORE_PATH)) {
      for (const [k, v] of JSON.parse(fs.readFileSync(STORE_PATH, "utf8"))) map.set(k, v);
      prune();
    }
    console.log(`[queue] store ${STORE_PATH} — ${map.size} pending sale(s)`);
  } catch (err) {
    console.warn("[queue] load failed:", err.message);
  }
}

/**
 * Queue a sale, or enrich the one already queued for this PaymentIntent.
 *
 * Stripe sends us the same sale twice (`charge.succeeded` and, on some flows,
 * `checkout.session.completed`). Keying on the PaymentIntent collapses them into
 * one entry — each event filling in whatever the other lacked (the charge event
 * carries chargeId, the session event often carries the email) — so one sale
 * yields exactly one upload. The old code uploaded such sales twice.
 *
 * @param {Partial<Pending> & {orderId?:string}} conv
 * @param {string} [eventType] Stripe event type, kept for log context.
 * @returns {"new"|"merged"|false} false when the payload has no usable order id.
 */
export function putPending(conv, eventType) {
  const orderId = String(conv?.orderId || "").trim();
  if (!orderId) return false;

  const existing = map.get(orderId);
  if (existing) {
    // First value wins for anything already known; later events only fill gaps.
    for (const k of ["orderRef", "tour", "amount", "currency", "email", "chargeId", "customerId"]) {
      if (existing[k] === undefined && conv[k] !== undefined) existing[k] = conv[k];
    }
    if (eventType && !existing.sources.includes(eventType)) existing.sources.push(eventType);
    persist();
    return "merged";
  }

  map.set(orderId, {
    orderId,
    orderRef: conv.orderRef || undefined,
    tour: conv.tour || undefined,
    amount: conv.amount,
    currency: conv.currency,
    email: conv.email,
    chargeId: conv.chargeId,
    customerId: conv.customerId,
    eventTimestamp: conv.eventTimestamp,
    sources: eventType ? [eventType] : [],
    firstSeen: Date.now(),
    attempts: 0,
  });
  persist();
  return "new";
}

/**
 * Sales queued at least `readyMs` ago — old enough that the browser beacon has
 * certainly landed (or never will). Oldest first.
 * @returns {Pending[]}
 */
export function duePending(readyMs) {
  const cutoff = Date.now() - Math.max(0, readyMs);
  const due = [];
  for (const v of map.values()) if (v && v.firstSeen <= cutoff) due.push(v);
  return due.sort((a, b) => a.firstSeen - b.firstSeen);
}

/** Remove a sale from the queue (uploaded, or permanently given up on). */
export function dropPending(orderId) {
  if (!map.delete(String(orderId || ""))) return false;
  persist();
  return true;
}

/** Record a failed/incomplete attempt so retries are visible and the TTL applies. */
export function bumpAttempt(orderId) {
  const entry = map.get(String(orderId || ""));
  if (!entry) return false;
  entry.attempts += 1;
  entry.lastAttempt = Date.now();
  persist();
  return true;
}

/** Number of sales currently queued (diagnostics). */
export function pendingCount() {
  return map.size;
}
