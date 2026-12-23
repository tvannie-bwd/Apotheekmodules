import { getStore } from "@netlify/blobs";
import { apotheekVanToken } from "./_auth.js";

// Module "Attesten uitlezen": enkel het geleerde geneesmiddel-geheugen (merknaam, dosering,
// aantal, notitie per bestanddeel) wordt per apotheek bewaard. De PDF's en de patiëntgegevens
// blijven in de browser en komen nooit op de server.
// GET (alles) · POST (toevoegen) · PUT ?id= (wijzigen) · DELETE ?id= (verwijderen)
// Zelfde login/sessie als de andere modules (token = "<apotheekId>.<hmac>").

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

const veiligId = (v) => String(v ?? "").replace(/[^\w.-]/g, "-").slice(0, 80);

export default async (req) => {
  const apotheekId = await apotheekVanToken(req);
  if (!apotheekId) return json({ error: "Niet ingelogd of sessie verlopen." }, 401);

  const store = getStore(`attestenuitlezen-${apotheekId}`);
  const url = new URL(req.url);
  const id = veiligId(url.searchParams.get("id"));

  try {
    if (req.method === "GET") {
      const { blobs } = await store.list();
      const items = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
      return json(items.filter(Boolean));
    }
    if (req.method === "POST") {
      let data;
      try { data = await req.json(); } catch { return json({ error: "Ongeldige JSON in request body." }, 400); }
      const nieuwId = veiligId(data && data.id);
      if (!nieuwId) return json({ error: "id ontbreekt" }, 400);
      const record = { ...data, id: nieuwId };
      await store.setJSON(nieuwId, record);
      return json(record, 201);
    }
    if (req.method === "PUT") {
      if (!id) return json({ error: "id ontbreekt" }, 400);
      let data;
      try { data = await req.json(); } catch { return json({ error: "Ongeldige JSON in request body." }, 400); }
      const record = { ...data, id };
      await store.setJSON(id, record);
      return json(record);
    }
    if (req.method === "DELETE") {
      if (!id) return json({ error: "id ontbreekt" }, 400);
      await store.delete(id);
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    return json({ error: "Methode niet toegestaan" }, 405);
  } catch (e) {
    return json({ error: "Serverfout" }, 500);
  }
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
  path: "/api/attestenuitlezen",
};
