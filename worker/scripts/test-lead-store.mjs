#!/usr/bin/env node
/**
 * Tests du store de leads (aucun réseau, aucun secret).
 * Écrit dans un fichier temporaire, vérifié puis supprimé.
 *
 * Usage :
 *   node scripts/test-lead-store.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STORE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "leadstore-")), "leads.json");
process.env.LEAD_STORE_PATH = STORE;

const { loadLeadStore, putLead, getLead, leadCount } = await import("../src/lead-store.js");
const { hashEmailHex } = await import("../src/data-manager.js");

let ok = 0;
let ko = 0;
function check(label, cond) {
  if (cond) {
    ok++;
    console.log(`  ✅ ${label}`);
  } else {
    ko++;
    console.error(`  ❌ ${label}`);
  }
}

const GCLID = "Cj0KCQjw-TEST-gclid-abcdef123456";
const OTHER = "EAIaIQobChM-TEST-other-987654321";
const sandy = hashEmailHex("svigouroux@laposte.net");
const anon = hashEmailHex("sans-clic@example.com");

console.log("\n— stockage et relecture —");
loadLeadStore();
check("un hash valide est accepté", putLead(sandy, { gclid: GCLID, submissionId: "je024KJ" }) === true);
check("le gclid est relu", getLead(sandy)?.gclid === GCLID);
check("le submissionId est conservé", getLead(sandy)?.submissionId === "je024KJ");
check("un email inconnu ne rend rien", getLead(hashEmailHex("inconnu@example.com")) === undefined);

console.log("\n— validation des entrées —");
check("un hash malformé est refusé", putLead("pas-un-hash", { gclid: GCLID }) === false);
check("un hash vide est refusé", putLead("", { gclid: GCLID }) === false);
check("getLead sur un hash malformé rend undefined", getLead("nope") === undefined);
check("un gclid trop court est ignoré", (putLead(hashEmailHex("court@example.com"), { gclid: "abc" }), getLead(hashEmailHex("court@example.com"))?.gclid === undefined));

console.log("\n— lead sans clic publicitaire —");
check("un lead sans gclid est stocké quand même", putLead(anon, { submissionId: "dbK6ZlA" }) === true);
check("il est relu sans gclid", getLead(anon) !== undefined && getLead(anon).gclid === undefined);

console.log("\n— premier-touch —");
putLead(sandy, { gclid: OTHER, submissionId: "later" });
check("un 2e devis n'écrase pas le clic d'origine", getLead(sandy).gclid === GCLID);
check("ni son submissionId", getLead(sandy).submissionId === "je024KJ");

console.log("\n— amélioration email-only → gclid —");
putLead(anon, { gclid: OTHER, submissionId: "avec-clic" });
check("une entrée sans clic est enrichie par un clic", getLead(anon).gclid === OTHER);
check("le submissionId d'origine est conservé si absent", getLead(anon).submissionId === "avec-clic");

console.log("\n— expiration (TTL) —");
const raw = JSON.parse(fs.readFileSync(STORE, "utf8"));
const aged = raw.map(([k, v]) => [k, { ...v, ts: Date.now() - 91 * 24 * 3600 * 1000 }]);
fs.writeFileSync(STORE, JSON.stringify(aged), "utf8");

const fresh = await import(`../src/lead-store.js?ttl=${Date.now()}`);
fresh.loadLeadStore();
check("les leads de plus de 90 jours sont purgés au chargement", fresh.leadCount() === 0);
check("et ne sont plus relisibles", fresh.getLead(sandy) === undefined);

console.log("\n— persistance sur disque —");
const fresh2 = await import(`../src/lead-store.js?p=${Date.now()}`);
fresh2.loadLeadStore();
fresh2.putLead(sandy, { gclid: GCLID, submissionId: "persist" });
const fresh3 = await import(`../src/lead-store.js?p2=${Date.now()}`);
fresh3.loadLeadStore();
check("une entrée survit à un redémarrage", fresh3.getLead(sandy)?.gclid === GCLID);
check("leadCount reflète le contenu", fresh3.leadCount() === 1);

fs.rmSync(path.dirname(STORE), { recursive: true, force: true });
console.log(`\n${ko === 0 ? "✅" : "❌"} ${ok} test(s) OK, ${ko} échec(s)\n`);
process.exit(ko === 0 ? 0 : 1);
