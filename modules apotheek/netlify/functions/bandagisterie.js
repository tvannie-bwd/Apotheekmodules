import { getStore } from "@netlify/blobs";
import { apotheekVanToken } from "./_auth.js";

// Hergebruikt hetzelfde login-systeem als de andere modules. Eigen store
// per apotheek: dagboeken (KEY_PREFIX "dagboek-") + één vaste key
// "tarieven" met de RIZIV-naslagtabel (aanpasbaar).
const KEY_PREFIX = "dagboek-";
const TARIEVEN_KEY = "tarieven";
const TARIEVEN_2025_KEY = "tarieven-2025";
// Bijlagen 93 (medische voorschriften): één record per voorschrift ("b93-<id>")
// en het ingescande bestand apart ("b93bestand-<id>"). Een voorschrift geldt
// per patiënt, over meerdere trimesters heen.
const B93_PREFIX = "b93-";
const B93_BESTAND_PREFIX = "b93bestand-";
const MAX_BESTAND = 5 * 1024 * 1024; // Netlify Functions aanvaarden max. ~6 MB per aanvraag
const TOEGELATEN_TYPES = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };

// Standaardtarieven o.b.v. de "virtuele portefeuille" (RIZIV), stand
// 1 januari 2026. Blijft aanpasbaar per apotheek via de tarieven-editor,
// voor als deze bedragen wijzigen.
const STANDAARD_TARIEVEN = [
  { stomaType: "colostoma", categorie: "basis", fase: "eerste3maanden", rizivCode: "655336", bedrag: 944.72 },
  { stomaType: "colostoma", categorie: "basis", fase: "vanaf4demaand", rizivCode: "655351", bedrag: 769.53 },
  { stomaType: "ileostoma", categorie: "basis", fase: "eerste3maanden", rizivCode: "655373", bedrag: 825.97 },
  { stomaType: "ileostoma", categorie: "basis", fase: "vanaf4demaand", rizivCode: "655432", bedrag: 650.78 },
  { stomaType: "urostoma", categorie: "basis", fase: "eerste3maanden", rizivCode: "655454", bedrag: 917.81 },
  { stomaType: "urostoma", categorie: "basis", fase: "vanaf4demaand", rizivCode: "655476", bedrag: 742.62 },
  { stomaType: "colostoma", categorie: "convexconcaaf", fase: "eerste3maanden", rizivCode: "655491", bedrag: 1169.70 },
  { stomaType: "colostoma", categorie: "convexconcaaf", fase: "vanaf4demaand", rizivCode: "655550", bedrag: 994.49 },
  { stomaType: "ileostoma", categorie: "convexconcaaf", fase: "eerste3maanden", rizivCode: "655572", bedrag: 1050.95 },
  { stomaType: "ileostoma", categorie: "convexconcaaf", fase: "vanaf4demaand", rizivCode: "655594", bedrag: 875.76 },
  { stomaType: "urostoma", categorie: "convexconcaaf", fase: "eerste3maanden", rizivCode: "655631", bedrag: 1142.77 },
  { stomaType: "urostoma", categorie: "convexconcaaf", fase: "vanaf4demaand", rizivCode: "655653", bedrag: 967.58 },
  { stomaType: "colostoma", categorie: "uitzonderlijk", fase: "vanaf4demaand", rizivCode: "655675", bedrag: 1076.50 },
  { stomaType: "ileostoma", categorie: "uitzonderlijk", fase: "vanaf4demaand", rizivCode: "655896", bedrag: 957.76 },
  { stomaType: "urostoma", categorie: "uitzonderlijk", fase: "vanaf4demaand", rizivCode: "655911", bedrag: 1049.59 },
  { stomaType: "colostoma", categorie: "uitzonderlijk_convex", fase: "vanaf4demaand", rizivCode: "655933", bedrag: 1301.47 },
  { stomaType: "ileostoma", categorie: "uitzonderlijk_convex", fase: "vanaf4demaand", rizivCode: "655955", bedrag: 1182.74 },
  { stomaType: "urostoma", categorie: "uitzonderlijk_convex", fase: "vanaf4demaand", rizivCode: "655970", bedrag: 1274.56 },
];

// Bedragen "vanaf 1 januari 2025" (RIZIV, virtuele portefeuille), geldig t.e.m. 31 december 2025.
// Dezelfde RIZIV-codes als hierboven, enkel andere bedragen.
const BEDRAGEN_2025 = {
  655336: 922.21, 655351: 751.20, 655373: 806.30, 655432: 635.28, 655454: 895.94, 655476: 724.93,
  655491: 1141.83, 655550: 970.81, 655572: 1025.92, 655594: 854.90, 655631: 1115.56, 655653: 944.54,
  655675: 1050.86, 655896: 934.95, 655911: 1024.59, 655933: 1270.47, 655955: 1154.56, 655970: 1244.20,
};
const STANDAARD_TARIEVEN_2025 = STANDAARD_TARIEVEN.map((t) => ({ ...t, bedrag: BEDRAGEN_2025[t.rizivCode] ?? t.bedrag }));

async function hmacHex(bericht, geheim) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(geheim),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(bericht));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function getalOf(v, standaard = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : standaard;
}

function geldigeDatum(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
}

// Laatste geldige dag: startdatum + n maanden - 1 dag (17/09/2025 + 12 maanden = t.e.m. 16/09/2026).
function laatsteDag(iso, maanden) {
  const [j, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(j, m - 1 + maanden, d));
  if (dt.getUTCDate() !== d) dt.setUTCDate(0); // bv. 31 jan + 1 maand -> eind februari
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

function kijkBestandType(buf, type) {
  const b = new Uint8Array(buf.slice(0, 8));
  if (type === "application/pdf") return b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;
  if (type === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8;
  if (type === "image/png") return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  return false;
}

function normaliseerAflevering(a) {
  return {
    id: a.id || crypto.randomUUID(),
    datum: a.datum ?? "",
    product: a.product ?? "",
    cnk: a.cnk ?? "",
    bedrag: getalOf(a.bedrag),
  };
}

function controleerB93(b) {
  if (!String(b.patient ?? "").trim()) return "Naam van de patiënt is verplicht.";
  if (!geldigeDatum(b.geldigVanaf)) return "Geef een geldige begindatum op.";
  const duur = Number(b.duurMaanden ?? 12);
  if (!Number.isInteger(duur) || duur < 1 || duur > 60) return "De duur moet een geheel aantal maanden zijn (1 tot 60).";
  return null;
}

function b93Velden(b) {
  const duur = Number(b.duurMaanden ?? 12);
  const geldigVanaf = b.geldigVanaf;
  return {
    patient: String(b.patient).trim().slice(0, 120),
    insz: String(b.insz ?? "").replace(/[^0-9.\-\s]/g, "").slice(0, 20),
    geldigVanaf,
    duurMaanden: duur,
    geldigTot: laatsteDag(geldigVanaf, duur),
    opmerking: String(b.opmerking ?? "").slice(0, 300),
  };
}

export default async (req) => {
  const apotheekId = await apotheekVanToken(req);
  if (!apotheekId) return json({ error: "Niet ingelogd of sessie verlopen." }, 401);

  const store = getStore({ name: `bandagisterie-${apotheekId}`, consistency: "strong" });
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  const resource = url.searchParams.get("resource"); // "tarieven", "bijlage93" of niets (dagboeken)

  // ---------------- Tarieventabel ----------------
  if (resource === "tarieven") {
    if (req.method === "GET") {
      const tarieven = (await store.get(TARIEVEN_KEY, { type: "json" })) || STANDAARD_TARIEVEN;
      const tarieven2025 = (await store.get(TARIEVEN_2025_KEY, { type: "json" })) || STANDAARD_TARIEVEN_2025;
      return json({ tarieven, tarieven2025 });
    }
    if (req.method === "PUT") {
      let body;
      try {
        body = await req.json();
      } catch {
        return json({ error: "Ongeldige JSON in request body." }, 400);
      }
      if (!Array.isArray(body.tarieven)) return json({ error: "Ongeldige tarievenlijst." }, 400);
      const genormaliseerd = body.tarieven.map((t) => ({
        stomaType: t.stomaType ?? "",
        categorie: t.categorie ?? "",
        fase: t.fase ?? "",
        rizivCode: t.rizivCode ?? "",
        bedrag: getalOf(t.bedrag),
      }));
      await store.setJSON(body.jaar === 2025 ? TARIEVEN_2025_KEY : TARIEVEN_KEY, genormaliseerd);
      return json({ ok: true, tarieven: genormaliseerd });
    }
    return json({ error: "Methode niet toegestaan." }, 405);
  }

  // ---------------- Bijlagen 93 (voorschriften) ----------------
  if (resource === "bijlage93") {
    const sleutel = id ? B93_PREFIX + id : null;
    const metBestand = url.searchParams.get("bestand") === "1";

    if (req.method === "GET") {
      if (id && metBestand) {
        const rec = await store.get(sleutel, { type: "json" });
        if (!rec || !rec.bestandType) return json({ error: "Geen bestand gevonden." }, 404);
        const data = await store.get(B93_BESTAND_PREFIX + id, { type: "arrayBuffer" });
        if (!data) return json({ error: "Geen bestand gevonden." }, 404);
        return new Response(data, {
          status: 200,
          headers: {
            "Content-Type": rec.bestandType,
            "Content-Disposition": `inline; filename="bijlage93.${TOEGELATEN_TYPES[rec.bestandType] || "bin"}"`,
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (id) {
        const rec = await store.get(sleutel, { type: "json" });
        return rec ? json(rec) : json({ error: "Niet gevonden." }, 404);
      }
      const { blobs } = await store.list({ prefix: B93_PREFIX });
      const alles = (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))).filter(Boolean);
      alles.sort((a, b) => (a.patient ?? "").localeCompare(b.patient ?? "") || (b.geldigVanaf ?? "").localeCompare(a.geldigVanaf ?? ""));
      return json({ bijlagen: alles });
    }

    if (req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ error: "Ongeldige JSON in request body." }, 400); }
      const fout = controleerB93(body);
      if (fout) return json({ error: fout }, 400);
      const nu = new Date().toISOString();
      const rec = {
        id: crypto.randomUUID(),
        ...b93Velden(body),
        bestandType: "", bestandGrootte: 0, bestandOp: null,
        aangemaakt: nu, bijgewerkt: nu,
      };
      await store.setJSON(B93_PREFIX + rec.id, rec);
      return json(rec, 201);
    }

    if (req.method === "PUT") {
      if (!id) return json({ error: "Parameter 'id' is verplicht." }, 400);
      const bestaand = await store.get(sleutel, { type: "json" });
      if (!bestaand) return json({ error: "Niet gevonden." }, 404);

      if (metBestand) {
        const type = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (!TOEGELATEN_TYPES[type]) return json({ error: "Enkel PDF-, JPG- of PNG-bestanden zijn toegelaten." }, 400);
        const buf = await req.arrayBuffer();
        if (buf.byteLength === 0) return json({ error: "Leeg bestand." }, 400);
        if (buf.byteLength > MAX_BESTAND) return json({ error: "Bestand is te groot (max. 5 MB). Scan met een lagere resolutie." }, 413);
        if (!kijkBestandType(buf, type)) return json({ error: "De inhoud van het bestand komt niet overeen met het type." }, 400);
        await store.set(B93_BESTAND_PREFIX + id, buf);
        const bijgewerkt = { ...bestaand, bestandType: type, bestandGrootte: buf.byteLength, bestandOp: new Date().toISOString(), bijgewerkt: new Date().toISOString() };
        await store.setJSON(sleutel, bijgewerkt);
        return json(bijgewerkt);
      }

      let body;
      try { body = await req.json(); } catch { return json({ error: "Ongeldige JSON in request body." }, 400); }
      const samen = { ...bestaand, ...body };
      const fout = controleerB93(samen);
      if (fout) return json({ error: fout }, 400);
      const bijgewerkt = { ...bestaand, ...b93Velden(samen), bijgewerkt: new Date().toISOString() };
      await store.setJSON(sleutel, bijgewerkt);
      return json(bijgewerkt);
    }

    if (req.method === "DELETE") {
      if (!id) return json({ error: "Parameter 'id' is verplicht." }, 400);
      if (url.searchParams.get("bestand") === "1") {
        const rec = await store.get(sleutel, { type: "json" });
        if (!rec) return json({ error: "Niet gevonden." }, 404);
        await store.delete(B93_BESTAND_PREFIX + id);
        const bijgewerkt = { ...rec, bestandType: "", bestandGrootte: 0, bestandOp: null, bijgewerkt: new Date().toISOString() };
        await store.setJSON(sleutel, bijgewerkt);
        return json(bijgewerkt);
      }
      await store.delete(sleutel);
      await store.delete(B93_BESTAND_PREFIX + id);
      return json({ id, deleted: true });
    }
    return json({ error: "Methode niet toegestaan." }, 405);
  }

  // ---------------- Dagboeken ----------------
  if (req.method === "GET") {
    if (id) {
      const dagboek = await store.get(KEY_PREFIX + id, { type: "json" });
      if (!dagboek) return json({ error: "Niet gevonden." }, 404);
      return json(dagboek);
    }
    const { blobs } = await store.list({ prefix: KEY_PREFIX });
    const opgehaald = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
    const alles = opgehaald.filter(Boolean);

    const openstaand = alles
      .filter((d) => !d.klaar)
      .sort((a, b) => (a.periodeVan ?? "").localeCompare(b.periodeVan ?? ""));
    const geschiedenis = alles
      .filter((d) => d.klaar)
      .sort((a, b) => (b.klaarOp ?? "").localeCompare(a.klaarOp ?? ""));

    return json({ openstaand, geschiedenis });
  }

  if (req.method === "POST") {
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Ongeldige JSON in request body." }, 400);
    }
    if (!body.patient || !body.periodeVan || !body.periodeTot) {
      return json({ error: "Naam patiënt en periode (van/tot) zijn verplicht." }, 400);
    }
    const now = new Date().toISOString();
    const dagboek = {
      id: crypto.randomUUID(),
      patient: body.patient,
      insz: body.insz ?? "",
      periodeVan: body.periodeVan,
      periodeTot: body.periodeTot,
      stomaType: body.stomaType ?? "",
      categorie: body.categorie ?? "",
      fase: body.fase ?? "",
      rizivCode: body.rizivCode ?? "",
      maxBudget: getalOf(body.maxBudget),
      bijlage93: body.bijlage93 ?? "nog_niet",
      afleveringen: Array.isArray(body.afleveringen) ? body.afleveringen.map(normaliseerAflevering) : [],
      klaar: false,
      klaarOp: null,
      aangemaakt: now,
      bijgewerkt: now,
    };
    await store.setJSON(KEY_PREFIX + dagboek.id, dagboek);
    return json(dagboek, 201);
  }

  if (req.method === "PUT") {
    if (!id) return json({ error: "Parameter 'id' is verplicht." }, 400);
    const existing = await store.get(KEY_PREFIX + id, { type: "json" });
    if (!existing) return json({ error: "Niet gevonden." }, 404);
    let body;
    try {
      body = await req.json();
    } catch {
      return json({ error: "Ongeldige JSON in request body." }, 400);
    }

    const wordtNuKlaarGemeld = body.klaar === true && !existing.klaar;
    const wordtHeropend = body.klaar === false && existing.klaar;

    const updated = {
      ...existing,
      patient: body.patient ?? existing.patient,
      insz: body.insz ?? existing.insz,
      periodeVan: body.periodeVan ?? existing.periodeVan,
      periodeTot: body.periodeTot ?? existing.periodeTot,
      stomaType: body.stomaType ?? existing.stomaType,
      categorie: body.categorie ?? existing.categorie,
      fase: body.fase ?? existing.fase,
      rizivCode: body.rizivCode ?? existing.rizivCode,
      maxBudget: body.maxBudget !== undefined ? getalOf(body.maxBudget) : existing.maxBudget,
      bijlage93: body.bijlage93 ?? existing.bijlage93,
      afleveringen: Array.isArray(body.afleveringen)
        ? body.afleveringen.map(normaliseerAflevering)
        : existing.afleveringen,
      klaar: body.klaar ?? existing.klaar,
      klaarOp: wordtNuKlaarGemeld ? new Date().toISOString() : wordtHeropend ? null : existing.klaarOp,
      bijgewerkt: new Date().toISOString(),
    };
    await store.setJSON(KEY_PREFIX + id, updated);
    return json(updated);
  }

  if (req.method === "DELETE") {
    if (!id) return json({ error: "Parameter 'id' is verplicht." }, 400);
    await store.delete(KEY_PREFIX + id);
    return json({ id, deleted: true });
  }

  return json({ error: "Methode niet toegestaan." }, 405);
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate",
    },
  });
}

export const config = {
  path: "/api/bandagisterie",
};
