import { getStore } from "@netlify/blobs";
import {
  maakToken, maakToestelToken, ipVertrouwd, ipToegestaan, toestelGeldig, codeKlopt, hashCode, maakSalt, controleerTotp,
  normaliseerHerstelcode, sha256Hex, slotStatus, registreerFout, wisFouten, minutenTot, json,
} from "./_auth.js";

const ACCOUNTS_STORE = "apotheek-accounts";

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Methode niet toegestaan." }, 405);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Ongeldige JSON in request body." }, 400);
  }

  const { apotheeknaam, code } = body;
  if (!apotheeknaam || !code) {
    return json({ error: "Naam van de apotheek en code zijn verplicht." }, 400);
  }

  const apotheekId = slugify(apotheeknaam);
  const store = getStore({ name: ACCOUNTS_STORE, consistency: "strong" });
  const account = await store.get(apotheekId, { type: "json" });

  if (!account) {
    return json(
      { error: "Geen apotheek gevonden met deze naam. Nog geen account? Gebruik 'Nieuwe apotheek'." },
      404
    );
  }

  // Alleen aanmelden vanaf de vertrouwde netwerken van de apotheek (indien ingeschakeld)
  if (!ipToegestaan(req, account)) {
    return json({ error: "Aanmelden is enkel mogelijk vanaf de vertrouwde netwerken van de apotheek.", ipGeweigerd: true }, 403);
  }

  // Geblokkeerd na te veel foute pogingen?
  const slot = await slotStatus(store, apotheekId);
  if (slot.tot > Date.now()) {
    return json({ error: `Te veel foute pogingen. Probeer opnieuw over ${minutenTot(slot.tot)} minuten.` }, 429);
  }

  const fout = async (melding, extra = {}) => {
    const r = await registreerFout(store, apotheekId);
    if (r.geblokkeerd) return json({ error: "Te veel foute pogingen. Aanmelden is 15 minuten geblokkeerd." }, 429);
    return json({ error: `${melding} Nog ${r.over} ${r.over === 1 ? "poging" : "pogingen"} over.`, ...extra }, 401);
  };

  if (!(await codeKlopt(account, code))) return fout("Foute code.");

  // Tweede stap (alleen als de apotheek die activeerde en dit toestel niet vertrouwd is)
  let toestelToken = null;
  // Noodknop: staat de omgevingsvariabele TWEESTAP_UITGESCHAKELD op "ja" (Netlify > Site settings > Environment variables),
  // dan wordt de tweede stap overgeslagen. Handig als telefoon én herstelcodes weg zijn.
  if (account.tweeStap && account.totpGeheim && process.env.TWEESTAP_UITGESCHAKELD !== "ja") {
    const vertrouwd = ipVertrouwd(req, account) || (await toestelGeldig(apotheekId, body.toestel));
    if (!vertrouwd) {
      const code2 = String(body.code2fa || "").trim();
      if (!code2) {
        return json({ error: "Voer de code uit je authenticator-app in.", tweeStap: true }, 401);
      }
      let geslaagd = false;
      const stap = await controleerTotp(account.totpGeheim, code2);
      if (stap !== null && stap > (account.laatsteTotpStap || 0)) {
        geslaagd = true;
        account.laatsteTotpStap = stap; // dezelfde code kan niet twee keer gebruikt worden
      } else if (stap === null) {
        // herstelcode?
        const norm = normaliseerHerstelcode(code2);
        if (norm.length === 8) {
          const h = await sha256Hex(norm);
          const idx = (account.herstelcodes || []).indexOf(h);
          if (idx >= 0) { geslaagd = true; account.herstelcodes.splice(idx, 1); }
        }
      }
      if (!geslaagd) return fout("Foute of verlopen code uit de authenticator-app.", { tweeStap: true });
      if (body.toestelOnthouden) toestelToken = await maakToestelToken(apotheekId);
    }
  }

  // Gelukt: teller wissen, oude SHA-256-code omzetten naar PBKDF2
  await wisFouten(store, apotheekId);
  if (!account.salt) {
    account.salt = maakSalt();
    account.hash = await hashCode(code, account.salt);
    delete account.codeHash;
  }
  await store.setJSON(apotheekId, account);

  const token = await maakToken(apotheekId);
  return json({ token, apotheekId, apotheeknaam: account.naam, ...(toestelToken ? { toestel: toestelToken } : {}) });
};

function slugify(naam) {
  return naam
    .toLowerCase()
    .trim()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+|-+$)/g, "");
}

export const config = {
  path: "/api/login",
};
