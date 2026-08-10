import fs from "node:fs";

/**
 * File-backed store mapping a hashed buyer email to the ad click id captured
 * when that person asked for a private-tour quote (Tally form 3l8vMk).
 *
 * WHY this exists: a private tour is quoted, then paid days or weeks later
 * through a Stripe payment link. That payment carries no TicketingHub order
 * reference ("OR-xx"), so attribution-store.js — which is keyed on the order
 * reference — can never match it. Without this store the sale reaches Google
 * with no gclid, and the click that produced £180 of real revenue (Sandy
 * Vigouroux, lead + payment on 20/07) stays invisible.
 *
 * So we remember the lead by hashed email at quote time, and join on it at
 * payment time. Same shape as attribution-store.js (Map + atomic tmp+rename
 * persist, TTL, best-effort): a handful of leads a month is one small JSON file.
 *
 * The key is a SHA-256 HEX digest — plaintext emails are never written to disk.
 */

// 90 days = Google's maximum click-through conversion window. Past that a lead
// can no longer be credited to its click, so keeping it would only grow the file.
const TTL_MS = Number(process.env.LEAD_STORE_TTL_MS || 90 * 24 * 60 * 60 * 1000);

/** Default next to the attribution store so it inherits the same mounted volume. */
function defaultStorePath() {
  const sibling = process.env.ATTRIBUTION_STORE_PATH || "";
  if (!sibling) return "";
  const slash = sibling.lastIndexOf("/");
  return slash >= 0 ? sibling.slice(0, slash + 1) + "leads.json" : "leads.json";
}

const STORE_PATH = process.env.LEAD_STORE_PATH || defaultStorePath();

/** @type {Map<string, {gclid?:string, gbraid?:string, wbraid?:string, submissionId?:string, ts:number}>} */
const map = new Map();

const EMAILHASH_RE = /^[a-f0-9]{64}$/;
const CLICKID_RE = /^[A-Za-z0-9._-]{6,1024}$/;

function validEmailHash(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return EMAILHASH_RE.test(s) ? s : "";
}

function validClickId(raw) {
  return raw && CLICKID_RE.test(String(raw)) ? String(raw) : undefined;
}

function prune() {
  const cutoff = Date.now() - TTL_MS;
  for (const [k, v] of map) if (!v || v.ts < cutoff) map.delete(k);
}

function persist() {
  if (!STORE_PATH) return;
  try {
    prune();
    const tmp = STORE_PATH + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify([...map]), "utf8");
    fs.renameSync(tmp, STORE_PATH);
  } catch (err) {
    console.warn("[leads] persist failed:", err.message);
  }
}

/** Load persisted entries on boot (best-effort). Call once at startup. */
export function loadLeadStore() {
  if (!STORE_PATH) {
    console.log("[leads] in-memory only (LEAD_STORE_PATH / ATTRIBUTION_STORE_PATH unset)");
    return;
  }
  try {
    if (fs.existsSync(STORE_PATH)) {
      for (const [k, v] of JSON.parse(fs.readFileSync(STORE_PATH, "utf8"))) map.set(k, v);
      prune();
    }
    console.log(`[leads] store ${STORE_PATH} — ${map.size} live entries`);
  } catch (err) {
    console.warn("[leads] load failed:", err.message);
  }
}

/**
 * Remember a quote request. Leads with no click id are stored too: knowing the
 * email belongs to a known lead is what lets us label the eventual payment as a
 * private tour, even when Google can't credit it to a click.
 *
 * First-touch wins, with one exception (same rule as attribution-store.js): an
 * entry with no click id may be upgraded by a later quote that carries one —
 * never the reverse, so a second request can't clobber the original ad click.
 *
 * @returns {boolean} true if a valid hash was stored or kept.
 */
export function putLead(emailHash, { gclid, gbraid, wbraid, submissionId } = {}) {
  const key = validEmailHash(emailHash);
  if (!key) return false;

  const entry = {
    gclid: validClickId(gclid),
    gbraid: validClickId(gbraid),
    wbraid: validClickId(wbraid),
    submissionId: submissionId ? String(submissionId) : undefined,
    ts: Date.now(),
  };
  const hasClickId = Boolean(entry.gclid || entry.gbraid || entry.wbraid);

  const existing = map.get(key);
  if (existing) {
    const existingHasClickId = Boolean(existing.gclid || existing.gbraid || existing.wbraid);
    if (existingHasClickId || !hasClickId) return true; // first-touch — keep the original
    // upgrade: the stored lead had no click id, this one does
    entry.submissionId = entry.submissionId || existing.submissionId;
  }
  map.set(key, entry);
  persist();
  return true;
}

/** Look up the lead recorded for a hashed email (undefined if none/expired). */
export function getLead(emailHash) {
  const key = validEmailHash(emailHash);
  if (!key) return undefined;
  const v = map.get(key);
  if (!v) return undefined;
  if (v.ts < Date.now() - TTL_MS) {
    map.delete(key);
    return undefined;
  }
  return v;
}

/** Number of live leads currently tracked (exposed on /health). */
export function leadCount() {
  prune();
  return map.size;
}
