import http from "node:http";
import { verifyAndParse, extractConversion, fetchEmailFromStripe } from "./stripe-handler.js";
import { verifyTallySignature, extractLead } from "./tally-handler.js";
import { uploadConversionEvent, hashEmailHex } from "./data-manager.js";
import { loadStore, putClickId, getClickId } from "./attribution-store.js";
import { loadCheckouts, putCheckout, matchCheckout } from "./checkout-store.js";
import { loadLeadStore, putLead, getLead, leadCount } from "./lead-store.js";
import {
  loadPendingStore,
  putPending,
  duePending,
  dropPending,
  bumpAttempt,
  pendingCount,
} from "./pending-store.js";

const PORT = Number(process.env.PORT || 3020);
const MAX_BODY = 1_000_000; // 1 MB — Stripe events are small

// Where the thank-you page beacons are allowed to come from (comma-separated).
const ALLOWED_ORIGINS = (process.env.ATTRIBUTION_ALLOWED_ORIGIN || "https://francaisalondres.com")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// A queued sale is uploaded once it's this old — long enough that the browser
// beacon carrying the gclid has certainly arrived (it trails the Stripe webhook
// by seconds, because TicketingHub finalises the order after the payment).
// Google credits offline conversions within 24-48h anyway, so waiting minutes
// costs nothing and removes the race entirely.
const READY_MS = Number(process.env.PENDING_READY_MS || 3 * 60 * 1000); // 3 min
const FLUSH_INTERVAL_MS = Number(process.env.PENDING_FLUSH_INTERVAL_MS || 30 * 1000);
// How long to keep re-trying a sale we can't identify at all before dropping it.
const GIVE_UP_MS = Number(process.env.PENDING_GIVE_UP_MS || 60 * 60 * 1000); // 1h

// A sale with no TicketingHub reference ("OR-xx") wasn't booked through the widget:
// it's a private tour quoted via Tally and paid through a Stripe payment link. It
// gets its own conversion action so real private-tour revenue is never mixed into
// tour_purchase. Unset → legacy behaviour (everything lands on the default action).
const PRIVATE_WON_ACTION = process.env.GOOGLE_ADS_PRIVATE_WON_CONVERSION_ACTION || "";
// Floor below which an unreferenced charge is noise, not a tour (the visites
// account gets card-testing residue: 91 micro-charges, £0.31-0.95).
const PRIVATE_MIN_AMOUNT = Number(process.env.PRIVATE_TOUR_MIN_AMOUNT || 20);

loadStore();
loadLeadStore();
loadPendingStore();
loadCheckouts();

/** CORS headers for the /attribution/link endpoint (echo allowed origin only). */
function corsHeaders(req) {
  const h = { "Content-Type": "application/json" };
  const origin = req.headers.origin || "";
  if (ALLOWED_ORIGINS.includes(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type";
    h["Access-Control-Max-Age"] = "86400";
  }
  return h;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

/**
 * Upload every queued sale that's had time to be matched with its gclid.
 *
 * Runs every FLUSH_INTERVAL_MS, single-flight. For each due sale: attach the ad
 * click id + hashed email the booking page beaconed for this order reference,
 * fall back to re-reading the buyer's email from Stripe (TicketingHub attaches
 * it to the charge only after the webhook fires), then upload.
 *
 * Uploading organic sales is safe by construction: Google only credits a
 * conversion it can tie to a real ad click, so an email-only upload for a sale
 * that never saw an ad simply doesn't count.
 */
let flushing = false;
async function flushPending() {
  if (flushing) return;
  flushing = true;
  try {
    for (const entry of duePending(READY_MS)) {
      const conv = { ...entry };
      const isPrivateTour = !conv.orderRef && Boolean(PRIVATE_WON_ACTION);
      let leadMatched = false;

      const identified = () =>
        Boolean(conv.email || conv.emailHash || conv.gclid || conv.gbraid || conv.wbraid);

      if (isPrivateTour && Number(conv.amount) < PRIVATE_MIN_AMOUNT) {
        console.log(
          `[queue] drop order=${conv.orderId}: below private-tour floor (${conv.amount} ${conv.currency})`
        );
        dropPending(conv.orderId);
        continue;
      }

      if (isPrivateTour) {
        // Quoted through Tally, paid weeks later by payment link: there's no order
        // reference to join on, so match the buyer against the leads we recorded at
        // quote time and reuse the gclid of that original click.
        if (!identified()) {
          conv.email = await fetchEmailFromStripe({ chargeId: conv.chargeId, customerId: conv.customerId });
        }
        const emailHex = conv.emailHash || (conv.email ? hashEmailHex(conv.email) : undefined);
        const lead = emailHex ? getLead(emailHex) : undefined;
        if (lead) {
          leadMatched = true;
          conv.gclid = lead.gclid;
          conv.gbraid = lead.gbraid;
          conv.wbraid = lead.wbraid;
        }
        conv.conversionActionId = PRIVATE_WON_ACTION;
      } else {
        const hit = conv.orderRef ? getClickId(conv.orderRef) : undefined;
        if (hit) {
          conv.gclid = hit.gclid;
          conv.gbraid = hit.gbraid;
          conv.wbraid = hit.wbraid;
          conv.emailHash = conv.emailHash || hit.emailHash;
        }

        // No click from the thank-you beacon (often lost: the widget redirects
        // before posting the order reference). Fall back to the ad checkout of
        // the same tour that reached the payment screens just before the charge.
        if (!conv.gclid && !conv.gbraid && !conv.wbraid) {
          const saleTs = Date.parse(conv.eventTimestamp || "");
          const m = matchCheckout({ tour: conv.tour, saleTs });
          if (m && !m.ambiguous) {
            conv.gclid = m.gclid;
            conv.gbraid = m.gbraid;
            conv.wbraid = m.wbraid;
            console.log(`[checkout] matched ref=${conv.orderRef || "-"} tour=${conv.tour} step=${m.step}`);
          } else if (m?.ambiguous) {
            console.log(`[checkout] ambiguous ref=${conv.orderRef || "-"} tour=${conv.tour} candidates=${m.ambiguous}: not attributed`);
          }
        }

        if (!identified()) {
          conv.email = await fetchEmailFromStripe({ chargeId: conv.chargeId, customerId: conv.customerId });
        }
      }

      if (!identified()) {
        const age = Date.now() - entry.firstSeen;
        if (age >= GIVE_UP_MS) {
          console.log(
            `[queue] drop order=${conv.orderId} ref=${conv.orderRef || "-"}: no_identifier after ${Math.round(age / 60000)}min`
          );
          dropPending(conv.orderId);
        } else {
          bumpAttempt(conv.orderId);
        }
        continue;
      }

      const result = await uploadConversionEvent(conv);
      if (result.ok) {
        const what = isPrivateTour
          ? `private_won order=${conv.orderId} lead_match=${leadMatched ? "y" : "n"}`
          : `order=${conv.orderId} ref=${conv.orderRef || "-"}`;
        console.log(
          `[data-manager] uploaded ${what} gclid=${conv.gclid ? "y" : "n"} email=${(conv.email || conv.emailHash) ? "y" : "n"} ${conv.amount} ${conv.currency} (${(entry.sources || []).join("+") || "-"}) requestId=${result.requestId || "-"}`
        );
        dropPending(conv.orderId);
        continue;
      }

      if (result.retryable) {
        // Transient (5xx/429/network/oauth): keep it queued and try again next
        // tick. transactionId keeps the eventual upload idempotent; the store TTL
        // drops it after 24h if the upstream never recovers.
        console.warn(
          `[data-manager] upload retry order=${conv.orderId} attempt=${entry.attempts + 1} status=${result.status || "-"}: ${result.error}`
        );
        bumpAttempt(conv.orderId);
        continue;
      }

      console.error(
        `[data-manager] upload FAILED order=${conv.orderId} status=${result.status || "-"}: ${result.error}`
      );
      dropPending(conv.orderId);
    }
  } catch (err) {
    console.error("[queue] flush error:", err.message);
  } finally {
    flushing = false;
  }
}

const server = http.createServer(async (req, res) => {
  // Health (cx43 healthcheck hits http://127.0.0.1:PORT/health)
  if (req.method === "GET" && (req.url === "/health" || req.url === "/healthz")) {
    return send(res, 200, { status: "ok", pending: pendingCount(), leads: leadCount() });
  }

  if (req.method === "POST" && req.url === "/webhook/stripe") {
    let event;
    try {
      const raw = await readRawBody(req);
      event = verifyAndParse(raw, req.headers["stripe-signature"]);
    } catch (err) {
      console.warn("[webhook] rejected:", err.message);
      return send(res, 400, { error: "invalid signature" });
    }

    const conv = extractConversion(event);
    if (conv.skip) {
      console.log(`[webhook] skip ${event.id} (${event.type}): ${conv.skip}`);
      return send(res, 200, { received: true, skipped: conv.skip });
    }

    // Queue it and ack straight away. The upload happens in flushPending() a few
    // minutes later, once the gclid beacon for this order has had time to land —
    // trying to join them inside this request is what silently dropped real
    // ad-driven sales (see pending-store.js).
    const status = putPending(conv, event.type);
    console.log(
      `[queue] ${status || "rejected"} order=${conv.orderId} ref=${conv.orderRef || "-"} ${conv.amount} ${conv.currency} (${event.type})`
    );
    return send(res, 200, { received: true, queued: Boolean(status) });
  }

  // Thank-you page beacon: {orderRef, gclid, gbraid?, wbraid?} captured
  // first-party on the booking flow. Stored so the Stripe webhook can join it.
  if (req.url === "/attribution/link") {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req));
      return res.end();
    }
    if (req.method === "POST") {
      const origin = req.headers.origin || "";
      // sendBeacon includes Origin on cross-origin POSTs; reject anything not
      // from the site. (Low-stakes data, but this blocks casual spoofing.)
      if (origin && !ALLOWED_ORIGINS.includes(origin)) {
        console.warn(`[attribution] rejected origin: ${origin}`);
        return send(res, 403, { error: "forbidden origin" });
      }
      let data;
      try {
        const raw = await readRawBody(req); // text/plain blob from sendBeacon
        data = JSON.parse(raw.toString("utf8"));
      } catch {
        return send(res, 400, { error: "bad body" });
      }
      // hash the email immediately (never store/log the plaintext) — it's the
      // second identifier since TicketingHub charges carry no inline email.
      const emailHash = data?.email ? hashEmailHex(String(data.email)) : undefined;
      const stored = putClickId(data?.orderRef, {
        gclid: data?.gclid,
        gbraid: data?.gbraid,
        wbraid: data?.wbraid,
        emailHash,
      });
      console.log(`[attribution] link ref=${data?.orderRef || "-"} gclid=${data?.gclid ? "y" : "n"} email=${emailHash ? "y" : "n"} stored=${stored}`);
      res.writeHead(stored ? 204 : 202, corsHeaders(req));
      return res.end();
    }
  }

  // Checkout-progress beacon: an ad visitor reached a payment screen of the
  // widget. Only kept when it carries a click id (see checkout-store.js).
  if (req.url === "/attribution/checkout") {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req));
      return res.end();
    }
    if (req.method === "POST") {
      const origin = req.headers.origin || "";
      if (origin && !ALLOWED_ORIGINS.includes(origin)) {
        console.warn(`[checkout] rejected origin: ${origin}`);
        return send(res, 403, { error: "forbidden origin" });
      }
      let data;
      try {
        const raw = await readRawBody(req);
        data = JSON.parse(raw.toString("utf8"));
      } catch {
        return send(res, 400, { error: "bad body" });
      }
      const stored = putCheckout({
        cid: data?.cid,
        step: data?.step,
        tour: data?.tour,
        gclid: data?.gclid,
        gbraid: data?.gbraid,
        wbraid: data?.wbraid,
      });
      if (stored) console.log(`[checkout] seen step=${data?.step} tour=${data?.tour ? "y" : "n"}`);
      res.writeHead(stored ? 204 : 202, corsHeaders(req));
      return res.end();
    }
  }

  // Tally lead form (Tours Privés) → private_tour_lead conversion.
  if (req.method === "POST" && req.url === "/webhook/tally") {
    let payload;
    try {
      const raw = await readRawBody(req);
      verifyTallySignature(raw, req.headers["tally-signature"], process.env.TALLY_SIGNING_SECRET);
      payload = JSON.parse(raw.toString("utf8"));
    } catch (err) {
      console.warn("[tally] rejected:", err.message);
      return send(res, 400, { error: "invalid signature or body" });
    }

    const lead = extractLead(payload);
    if (lead.skip) {
      console.log(`[tally] skip ${payload?.eventId || "-"}: ${lead.skip}`);
      return send(res, 200, { received: true, skipped: lead.skip });
    }

    const result = await uploadConversionEvent({
      ...lead,
      conversionActionId: process.env.GOOGLE_ADS_LEAD_CONVERSION_ACTION,
    });
    if (result.ok) {
      // Remember the click behind this quote: the tour is paid later by payment
      // link, and that charge carries no order reference to join on — the hashed
      // email is the only bridge back to this gclid.
      putLead(hashEmailHex(lead.email), {
        gclid: lead.gclid,
        gbraid: lead.gbraid,
        wbraid: lead.wbraid,
        submissionId: lead.orderId,
      });
      console.log(
        `[data-manager] uploaded lead=${lead.orderId} ${lead.value ?? "-"} ${lead.currency} gclid=${lead.gclid ? "y" : "n"} requestId=${result.requestId || "-"}`
      );
      return send(res, 200, { received: true, uploaded: true });
    }

    console.error(
      `[data-manager] lead upload FAILED lead=${lead.orderId} status=${result.status || "-"} retryable=${result.retryable}: ${result.error}`
    );
    if (result.retryable) return send(res, 500, { error: "upstream error, will retry" });
    return send(res, 200, { received: true, uploaded: false, error: result.error });
  }

  return send(res, 404, { error: "not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  const present = (k) => (process.env[k] ? "✓" : "✗ MISSING");
  console.log(`[fal-tracking] listening on :${PORT} — Data Manager API v1` +
    (String(process.env.GOOGLE_ADS_VALIDATE_ONLY) === "true" ? " (VALIDATE_ONLY)" : ""));
  console.log("[fal-tracking] env:", {
    STRIPE_WEBHOOK_SECRET: present("STRIPE_WEBHOOK_SECRET"),
    TALLY_SIGNING_SECRET: present("TALLY_SIGNING_SECRET"),
    GOOGLE_ADS_CONVERSION_ACTION: present("GOOGLE_ADS_CONVERSION_ACTION"),
    GOOGLE_ADS_LEAD_CONVERSION_ACTION: present("GOOGLE_ADS_LEAD_CONVERSION_ACTION"),
    GOOGLE_ADS_PRIVATE_WON_CONVERSION_ACTION: PRIVATE_WON_ACTION
      ? "✓"
      : "✗ unset (private tours fall back to tour_purchase)",
    GOOGLE_ADS_CUSTOMER_ID: present("GOOGLE_ADS_CUSTOMER_ID"),
    GOOGLE_CLIENT_ID: present("GOOGLE_CLIENT_ID"),
    GOOGLE_REFRESH_TOKEN: present("GOOGLE_REFRESH_TOKEN"),
    ATTRIBUTION_ALLOWED_ORIGIN: ALLOWED_ORIGINS.join(","),
    ATTRIBUTION_STORE_PATH: process.env.ATTRIBUTION_STORE_PATH || "(memory)",
  });
  console.log(
    `[queue] flushing every ${FLUSH_INTERVAL_MS / 1000}s, uploading sales older than ${READY_MS / 1000}s`
  );
  // One pass at boot picks up anything queued before a restart/redeploy.
  flushPending();
  setInterval(flushPending, FLUSH_INTERVAL_MS);
});
