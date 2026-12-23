import { getStore } from "@netlify/blobs";
import { maakToken, maakSalt, hashCode, json } from "./_auth.js";

// Eén gedeelde store met apotheek-accounts (naam + gehashte code).
// Elke apotheek krijgt hierdoor haar eigen login en haar eigen afgescheiden
// data (zie magistraal.js, die per apotheek een aparte store gebruikt).
const ACCOUNTS_STORE = "apotheek-accounts";

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Methode niet toegestaan." }, 405);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Ongeldige JSON in request body." }, 400);
  }

  const { uitnodigingscode, apotheeknaam, code } = body;
  if (!apotheeknaam || !code) {
    return json({ error: "Naam van de apotheek en code zijn verplicht." }, 400);
  }

  // De uitnodigingscode is een geheim dat JIJ bepaalt en doorgeeft aan een
  // nieuwe apotheek. Zolang MASTER_UITNODIGINGSCODE niet is ingesteld
  // (dev-modus), wordt deze controle overgeslagen.
  const verwachteUitnodigingscode = process.env.MASTER_UITNODIGINGSCODE;
  if (verwachteUitnodigingscode && uitnodigingscode !== verwachteUitnodigingscode) {
    return json({ error: "Ongeldige uitnodigingscode." }, 401);
  }

  if (!/^\d{8,12}$/.test(String(code))) {
    return json({ error: "Kies een code van 8 tot 12 cijfers." }, 400);
  }

  const apotheekId = slugify(apotheeknaam);
  if (!apotheekId) return json({ error: "Ongeldige apotheeknaam." }, 400);

  const store = getStore({ name: ACCOUNTS_STORE, consistency: "strong" });
  const bestaand = await store.get(apotheekId, { type: "json" });
  if (bestaand) {
    return json(
      { error: "Er bestaat al een apotheek met deze naam. Gebruik 'Inloggen' in plaats van 'Nieuwe apotheek'." },
      409
    );
  }

  const salt = maakSalt();
  await store.setJSON(apotheekId, {
    naam: apotheeknaam,
    salt,
    hash: await hashCode(code, salt),
    aangemaakt: new Date().toISOString(),
  });

  const token = await maakToken(apotheekId);

  return json({ token, apotheekId, apotheeknaam }, 201);
};

function slugify(naam) {
  return naam
    .toLowerCase()
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+|-+$)/g, "");
}

export const config = {
  path: "/api/register",
};
