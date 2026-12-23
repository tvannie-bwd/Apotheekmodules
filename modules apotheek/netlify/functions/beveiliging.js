import { getStore } from "@netlify/blobs";
import {
  apotheekVanToken, clientIp, ipVertrouwd, ipBeperkingActief, codeKlopt, hashCode, maakSalt, slotStatus, registreerFout, wisFouten, minutenTot, nieuwTotpGeheim, controleerTotp, nieuweHerstelcodes, normaliseerHerstelcode, sha256Hex, json,
} from "./_auth.js";

// Instellingen voor tweestapsverificatie van de eigen apotheek (vereist een geldige sessie).
//   GET                        -> { tweeStap, herstelcodesOver }
//   POST { actie: "start" }    -> { geheim, otpauth } (nog niet actief)
//   POST { actie: "bevestig", code } -> activeert en geeft eenmalig de herstelcodes
//   POST { actie: "uit", code }      -> schakelt uit (code uit de app of een herstelcode vereist)
//   POST { actie: "ip-toevoegen" }   -> vertrouwt het huidige IP-adres (tweede stap wordt daar overgeslagen)
//   POST { actie: "ip-verwijderen", ip }
//   POST { actie: "ip-beperking", aan }  -> aanmelden enkel nog vanaf de vertrouwde adressen
//   POST { actie: "code-wijzigen", huidigeCode, nieuweCode } -> nieuwe inlogcode (8 tot 12 cijfers)
const ACCOUNTS_STORE = "apotheek-accounts";

export default async (req) => {
  const apotheekId = await apotheekVanToken(req);
  if (!apotheekId) return json({ error: "Niet ingelogd of sessie verlopen." }, 401);

  const store = getStore({ name: ACCOUNTS_STORE, consistency: "strong" });
  const account = await store.get(apotheekId, { type: "json" });
  if (!account) return json({ error: "Account niet gevonden." }, 404);

  if (req.method === "GET") {
    return json({ tweeStap: !!account.tweeStap, herstelcodesOver: (account.herstelcodes || []).length, jouwIp: clientIp(req), ipVertrouwd: ipVertrouwd(req, account), vertrouwdeIps: account.vertrouwdeIps || [], ipBeperking: !!account.ipBeperking, ipBeperkingActief: ipBeperkingActief(account), noodUit: process.env.IP_BEPERKING_UIT === "ja" });
  }
  if (req.method !== "POST") return json({ error: "Methode niet toegestaan." }, 405);

  let body;
  try { body = await req.json(); } catch { return json({ error: "Ongeldige JSON in request body." }, 400); }

  if (body.actie === "code-wijzigen") {
    const slot = await slotStatus(store, apotheekId);
    if (slot.tot > Date.now()) return json({ error: `Te veel foute pogingen. Probeer opnieuw over ${minutenTot(slot.tot)} minuten.` }, 429);
    const nieuw = String(body.nieuweCode || "");
    if (!(await codeKlopt(account, String(body.huidigeCode || "")))) {
      const r = await registreerFout(store, apotheekId);
      if (r.geblokkeerd) return json({ error: "Te veel foute pogingen. Aanmelden is 15 minuten geblokkeerd." }, 429);
      return json({ error: `De huidige code klopt niet. Nog ${r.over} ${r.over === 1 ? "poging" : "pogingen"} over.` }, 401);
    }
    if (!/^\d{8,12}$/.test(nieuw)) return json({ error: "De nieuwe code moet uit 8 tot 12 cijfers bestaan." }, 400);
    if (/^(\d)\1+$/.test(nieuw) || "0123456789012345678901234567890".includes(nieuw) || "9876543210987654321098765432109".includes(nieuw)) {
      return json({ error: "Deze code is te makkelijk te raden (zoals 11111111 of 12345678). Kies een andere." }, 400);
    }
    if (nieuw === String(body.huidigeCode)) return json({ error: "De nieuwe code is dezelfde als de huidige." }, 400);
    const salt = maakSalt();
    account.salt = salt;
    account.hash = await hashCode(nieuw, salt);
    delete account.codeHash;
    await store.setJSON(apotheekId, account);
    await wisFouten(store, apotheekId);
    return json({ ok: true });
  }

  if (body.actie === "ip-toevoegen") {
    const ip = clientIp(req);
    if (!ip) return json({ error: "Het IP-adres kon niet bepaald worden." }, 400);
    account.vertrouwdeIps = [...new Set([...(account.vertrouwdeIps || []), ip])].slice(-5);
    await store.setJSON(apotheekId, account);
    return json({ vertrouwdeIps: account.vertrouwdeIps });
  }

  if (body.actie === "ip-beperking") {
    const aan = !!body.aan;
    if (aan) {
      if (!ipVertrouwd(req, account)) return json({ error: "Voeg eerst het IP-adres van deze computer toe als vertrouwd netwerk. Anders zou je jezelf buitensluiten." }, 400);
    }
    account.ipBeperking = aan;
    await store.setJSON(apotheekId, account);
    return json({ ipBeperking: aan });
  }

  if (body.actie === "ip-verwijderen") {
    const rest = (account.vertrouwdeIps || []).filter((x) => x !== String(body.ip || ""));
    if (account.ipBeperking && !rest.includes(clientIp(req))) {
      return json({ error: "Zet eerst 'Inloggen alleen vanaf vertrouwde netwerken' uit, of verwijder niet het adres van de computer waarop je nu zit." }, 400);
    }
    account.vertrouwdeIps = (account.vertrouwdeIps || []).filter((x) => x !== String(body.ip || ""));
    await store.setJSON(apotheekId, account);
    return json({ vertrouwdeIps: account.vertrouwdeIps });
  }

  if (body.actie === "start") {
    if (account.tweeStap) return json({ error: "Tweestapsverificatie staat al aan." }, 409);
    const geheim = nieuwTotpGeheim();
    account.totpInAfwachting = geheim;
    await store.setJSON(apotheekId, account);
    const label = encodeURIComponent(`Apotheek:${account.naam || apotheekId}`);
    return json({ geheim, otpauth: `otpauth://totp/${label}?secret=${geheim}&issuer=${encodeURIComponent("Apotheekprogramma")}&digits=6&period=30` });
  }

  if (body.actie === "bevestig") {
    if (!account.totpInAfwachting) return json({ error: "Start eerst de installatie." }, 400);
    const stap = await controleerTotp(account.totpInAfwachting, body.code);
    if (stap === null) return json({ error: "Deze code klopt niet. Controleer de klok van je telefoon en probeer opnieuw." }, 401);
    const codes = nieuweHerstelcodes(8);
    account.totpGeheim = account.totpInAfwachting;
    account.tweeStap = true;
    account.laatsteTotpStap = stap;
    account.herstelcodes = await Promise.all(codes.map((c) => sha256Hex(normaliseerHerstelcode(c))));
    delete account.totpInAfwachting;
    await store.setJSON(apotheekId, account);
    return json({ tweeStap: true, herstelcodes: codes });
  }

  if (body.actie === "uit") {
    if (!account.tweeStap) return json({ tweeStap: false });
    let ok = false;
    const stap = await controleerTotp(account.totpGeheim, body.code);
    if (stap !== null && stap > (account.laatsteTotpStap || 0)) ok = true;
    else if (stap === null) {
      const norm = normaliseerHerstelcode(body.code);
      ok = norm.length === 8 && (account.herstelcodes || []).includes(await sha256Hex(norm));
    }
    if (!ok) return json({ error: "Foute code." }, 401);
    for (const k of ["tweeStap", "totpGeheim", "laatsteTotpStap", "herstelcodes", "totpInAfwachting"]) delete account[k];
    await store.setJSON(apotheekId, account);
    return json({ tweeStap: false });
  }

  return json({ error: "Onbekende actie." }, 400);
};

export const config = {
  path: "/api/beveiliging",
};
