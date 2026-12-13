import test from "node:test";
import assert from "node:assert/strict";
import { tourKey, putCheckout, matchCheckout, _resetCheckouts } from "../src/checkout-store.js";

const G1 = "Cj0KCQiAy6vMBhDCARIsAK8rOgk-ad-click-one";
const G2 = "Cj0KCQiAy6vMBhDCARIsAK8rOgk-ad-click-two";
const t = (iso) => Date.parse(iso);

test("tourKey maps page paths and Stripe descriptions to the same key", () => {
  assert.equal(tourKey("OR-RR British Museum £"), "british-museum");
  assert.equal(tourKey("/visite-guidee-british-museum-londres-pierre-de-rosette/"), "british-museum");
  assert.equal(tourKey("OR-R8 Relève de la Garde Londres £"), "releve");
  assert.equal(tourKey("/releve-de-la-garde-londres-reservez-votre-visite-guidee-en-francais/"), "releve");
  assert.equal(tourKey("OR-S1 Saint-Paul à Tower Bridge £"), "saint-paul");
  assert.equal(tourKey("/visite-guidee-de-la-cathedrale-saint-paul-a-tower-bridge-londres/"), "saint-paul");
  assert.equal(tourKey("OR-QP City of London"), "city");
  assert.equal(tourKey("OR-QJ Marchés de Noël et Illuminations à Londres"), "noel");
  assert.equal(tourKey("/visites-guidees/"), "");
});

test("OR-RR case: /success seen 3 s after the charge → matched", () => {
  _resetCheckouts();
  putCheckout({ cid: "rr-session-0001", step: "/payment", tour: "/visite-guidee-british-museum/", gclid: G1 }, t("2026-12-06T21:44:20Z"));
  putCheckout({ cid: "rr-session-0001", step: "/success", tour: "/visite-guidee-british-museum/", gclid: G1 }, t("2026-12-06T21:44:38Z"));
  const m = matchCheckout({ tour: "british-museum", saleTs: t("2026-12-06T21:44:35Z") });
  assert.equal(m.gclid, G1);
  assert.equal(m.step, "/success");
  // used once only
  assert.equal(matchCheckout({ tour: "british-museum", saleTs: t("2026-12-06T21:44:35Z") }), undefined);
});

test("OR-QP case: only /customer seen, charge 3 min later → matched", () => {
  _resetCheckouts();
  putCheckout({ cid: "qp-session-0001", step: "/customer", tour: "/visite-guidee-city-of-london/", gclid: G1 }, t("2026-11-26T06:24:31Z"));
  const m = matchCheckout({ tour: "city", saleTs: t("2026-11-26T06:27:00Z") });
  assert.equal(m.gclid, G1);
});

test("other tour, or too old → no match", () => {
  _resetCheckouts();
  putCheckout({ cid: "other-tour-001", step: "/success", tour: "/releve-de-la-garde-londres/", gclid: G1 }, t("2026-12-06T21:44:38Z"));
  assert.equal(matchCheckout({ tour: "british-museum", saleTs: t("2026-12-06T21:44:35Z") }), undefined);
  putCheckout({ cid: "old-checkout-01", step: "/customer", tour: "/visite-guidee-british-museum/", gclid: G2 }, t("2026-12-06T20:00:00Z"));
  assert.equal(matchCheckout({ tour: "british-museum", saleTs: t("2026-12-06T21:44:35Z") }), undefined);
});

test("two different ad visitors in the window → ambiguous, nothing attributed", () => {
  _resetCheckouts();
  putCheckout({ cid: "buyer-a-000001", step: "/payment", tour: "/releve-de-la-garde/", gclid: G1 }, t("2026-12-01T21:39:00Z"));
  putCheckout({ cid: "buyer-b-000001", step: "/customer", tour: "/releve-de-la-garde/", gclid: G2 }, t("2026-12-01T21:30:00Z"));
  const m = matchCheckout({ tour: "releve", saleTs: t("2026-12-01T21:41:00Z") });
  assert.deepEqual(m, { ambiguous: 2 });
});

test("same buyer in two tabs (same click) → one candidate, matched", () => {
  _resetCheckouts();
  putCheckout({ cid: "tab-one-000001", step: "/customer", tour: "/releve-de-la-garde/", gclid: G1 }, t("2026-12-01T21:38:00Z"));
  putCheckout({ cid: "tab-two-000001", step: "/payment", tour: "/releve-de-la-garde/", gclid: G1 }, t("2026-12-01T21:39:27Z"));
  assert.equal(matchCheckout({ tour: "releve", saleTs: t("2026-12-01T21:41:00Z") }).gclid, G1);
});

test("no click id, bad step or bad cid → not stored", () => {
  _resetCheckouts();
  assert.equal(putCheckout({ cid: "no-click-00001", step: "/success", tour: "/releve/" }), false);
  assert.equal(putCheckout({ cid: "bad-step-00001", step: "/calendar", tour: "/releve/", gclid: G1 }), false);
  assert.equal(putCheckout({ cid: "x", step: "/success", tour: "/releve/", gclid: G1 }), false);
});

test("a later, earlier screen does not overwrite the furthest one", () => {
  _resetCheckouts();
  putCheckout({ cid: "back-button-001", step: "/success", tour: "/releve/", gclid: G1 }, t("2026-12-01T21:41:00Z"));
  putCheckout({ cid: "back-button-001", step: "/customer", tour: "/releve/", gclid: G1 }, t("2026-12-01T21:55:00Z"));
  // /success window is 10 min before the sale: a sale at 21:41 still matches the original time
  assert.equal(matchCheckout({ tour: "releve", saleTs: t("2026-12-01T21:41:05Z") }).step, "/success");
});
