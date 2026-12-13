import fs from "node:fs";
import path from "node:path";

/**
 * Fallback join between a public-tour sale and the ad click that led to it, for
 * the sales whose thank-you beacon never arrives.
 *
 * WHY (2026-12-13): the gclid beacon fires on TicketingHub's
 * ["checkout_analytics","purchase",{reference}] message. On many sales the
 * widget shows its /success screen and redirects the page ~0.2 s later, before
 * that message is handled, so no beacon is sent. That hit 3 of the 9 ad-driven
 * sales between 15/11 and 12/12 (OR-QP, OR-R8, OR-RR): Google never received
 * the click, so Smart Bidding learned from a third fewer sales.
 *
 * The page does see the earlier widget screens (/customer, /summary, /payment,
 * /success) while it still has the gclid in localStorage. It beacons those, and
 * here we keep the latest screen per checkout. When a sale arrives with no
 * linked click, we look for ONE checkout of the same tour that reached the
 * payment screens shortly before the charge, and reuse its click id.
 *
 * Safety: only checkouts carrying a click id are stored; the match needs the
 * same tour, a tight time window and a single candidate (ambiguous → nothing).
 * Each checkout is used once. Google still only credits a real ad click.
 */

const TTL_MS = 3 * 60 * 60 * 1000; // 3h
// Next to the attribution store (same persistent volume) unless set explicitly.
const STORE_PATH =
  process.env.CHECKOUT_STORE_PATH ||
  (process.env.ATTRIBUTION_STORE_PATH
    ? path.join(path.dirname(process.env.ATTRIBUTION_STORE_PATH), "checkouts.json")
    : "");

// How far before the charge the checkout may have been seen, per screen reached.
// /success and /payment are within seconds of the charge; /customer can precede
// it by a few minutes (form + 3-D Secure), so it gets a wider but bounded window.
const WINDOW_BEFORE_MS = {
  "/success": 10 * 60 * 1000,
  "/payment": 20 * 60 * 1000,
  "/summary": 20 * 60 * 1000,
  "/customer": 30 * 60 * 1000,
};
const WINDOW_AFTER_MS = 5 * 60 * 1000; // clock skew, webhook before beacon
const STEPS = Object.keys(WINDOW_BEFORE_MS);
const RANK = { "/customer": 1, "/summary": 2, "/payment": 3, "/success": 4 };

const CID_RE = /^[A-Za-z0-9-]{8,64}$/;
const CLICKID_RE = /^[A-Za-z0-9._-]{6,1024}$/;

/** @type {Map<string, {gclid?:string,gbraid?:string,wbraid?:string,tour:string,step:string,ts:number,used?:boolean}>} */
const map = new Map();

/**
 * Normalise a tour name, page path or Stripe description to one key, so a
 * checkout on /visite-guidee-british-museum-… matches "OR-RR British Museum £".
 * @returns {string} tour key, or "" when unknown
 */
export function tourKey(text) {
  const s = String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
  if (/releve/.test(s)) return "releve";
  if (/saint-?\s?paul|st-?\s?paul|tower bridge|tower-bridge/.test(s)) return "saint-paul";
  if (/british/.test(s)) return "british-museum";
  if (/noel|illumination/.test(s)) return "noel";
  if (/jack|eventreur/.test(s)) return "jack";
  if (/city/.test(s)) return "city";
  return "";
}

function validClickId(raw) {
  return raw && CLICKID_RE.test(String(raw)) ? String(raw) : undefined;
}

function prune(now = Date.now()) {
  for (const [k, v] of map) if (!v || v.ts < now - TTL_MS) map.delete(k);
}

function persist() {
  if (!STORE_PATH) return;
  try {
    prune();
    const tmp = STORE_PATH + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify([...map]), "utf8");
    fs.renameSync(tmp, STORE_PATH);
  } catch (err) {
    console.warn("[checkout] persist failed:", err.message);
  }
}

/** Load persisted entries on boot (best-effort). */
export function loadCheckouts() {
  if (!STORE_PATH) return;
  try {
    if (fs.existsSync(STORE_PATH)) {
      for (const [k, v] of JSON.parse(fs.readFileSync(STORE_PATH, "utf8"))) map.set(k, v);
      prune();
    }
    console.log(`[checkout] store ${STORE_PATH} — ${map.size} live entries`);
  } catch (err) {
    console.warn("[checkout] load failed:", err.message);
  }
}

/**
 * Record that a checkout carrying an ad click reached a payment screen.
 * Keeps the furthest screen reached and the time it was reached.
 * @returns {boolean} stored
 */
export function putCheckout({ cid, step, tour, gclid, gbraid, wbraid } = {}, now = Date.now()) {
  if (!CID_RE.test(String(cid || ""))) return false;
  if (!STEPS.includes(step)) return false;
  const click = { gclid: validClickId(gclid), gbraid: validClickId(gbraid), wbraid: validClickId(wbraid) };
  if (!click.gclid && !click.gbraid && !click.wbraid) return false;
  const key = tourKey(tour);
  const existing = map.get(cid);
  if (existing && (existing.used || RANK[existing.step] > RANK[step])) return true;
  map.set(cid, { ...click, tour: key, step, ts: now });
  persist();
  return true;
}

/**
 * Find the single ad checkout that most plausibly produced a sale.
 * @param {{tour:string, saleTs:number}} sale  tour key + charge time (ms)
 * @returns {{gclid?:string,gbraid?:string,wbraid?:string,step:string,cid:string} | {ambiguous:number} | undefined}
 */
export function matchCheckout({ tour, saleTs }) {
  if (!tour || !Number.isFinite(saleTs)) return undefined;
  const hits = [];
  for (const [cid, v] of map) {
    if (v.used || v.tour !== tour) continue;
    const before = WINDOW_BEFORE_MS[v.step] || 0;
    if (v.ts < saleTs - before || v.ts > saleTs + WINDOW_AFTER_MS) continue;
    hits.push([cid, v]);
  }
  if (!hits.length) return undefined;
  // Two tabs of the same buyer share the click id: that's still one candidate.
  const ids = new Set(hits.map(([, v]) => v.gclid || v.gbraid || v.wbraid));
  if (ids.size > 1) return { ambiguous: ids.size };
  hits.sort((a, b) => RANK[b[1].step] - RANK[a[1].step] || b[1].ts - a[1].ts);
  const [cid, v] = hits[0];
  for (const [, h] of hits) h.used = true;
  persist();
  return { gclid: v.gclid, gbraid: v.gbraid, wbraid: v.wbraid, step: v.step, cid };
}

/** Test helper. */
export function _resetCheckouts() {
  map.clear();
}
