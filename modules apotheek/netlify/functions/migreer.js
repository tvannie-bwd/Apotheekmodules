import { getStore } from "@netlify/blobs";
import { apotheekVanToken } from "./_auth.js";

// EENMALIG GEBRUIK. Vóór de beveiligingsupdate stond TOKEN_SECRET niet in Netlify; alle gegevens van de apotheek
// werden toen bewaard in de "dev"-stores (bv. bestellingen-dev). Deze functie KOPIEERT die naar de stores van het
// echte account (bv. bestellingen-loma-pharma-bv). Er wordt niets verwijderd en niets overschreven.
// Na het gebruik mag dit bestand (en public/migreer.html) uit GitHub verwijderd worden.
const DOEL_APOTHEEK = "loma-pharma-bv";
const MODULES = [
  "magistraal", "bestellingen", "contact-arts", "huisbereidingen", "leveranciers",
  "titularis", "voorraadplaatsen", "bandagisterie", "attestenuitlezen",
];

export default async (req) => {
  const apotheekId = await apotheekVanToken(req);
  if (!apotheekId) return json({ error: "Niet ingelogd of sessie verlopen." }, 401);
  if (apotheekId !== DOEL_APOTHEEK) return json({ error: "Niet toegestaan voor deze apotheek." }, 403);
  if (req.method !== "POST") return json({ error: "Methode niet toegestaan." }, 405);

  let body = {};
  try { body = await req.json(); } catch { /* leeg is ok */ }
  const uitvoeren = body.uitvoeren === true;

  const resultaat = [];
  for (const m of MODULES) {
    const bron = getStore(`${m}-dev`);
    const doel = getStore(`${m}-${apotheekId}`);
    const { blobs } = await bron.list();
    let nieuw = 0, bestaatAl = 0, fouten = 0;
    for (const b of blobs) {
      try {
        if (await doel.getMetadata(b.key)) { bestaatAl++; continue; }
        if (uitvoeren) {
          const item = await bron.getWithMetadata(b.key, { type: "arrayBuffer" });
          if (!item) continue;
          await doel.set(b.key, item.data, { metadata: item.metadata || {} });
        }
        nieuw++;
      } catch (e) {
        fouten++;
      }
    }
    resultaat.push({ module: m, inDev: blobs.length, gekopieerd: nieuw, bestondAl: bestaatAl, fouten });
  }
  return json({ uitgevoerd: uitvoeren, resultaat });
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const config = {
  path: "/api/migreer",
};
