// Gedeelde beveiligingsfuncties voor alle modules: sessietokens met vervaldatum,
// gehashte codes (PBKDF2), tweestapsverificatie (TOTP, werkt met Google/Microsoft Authenticator)
// en blokkering na foute pogingen. Wordt geïmporteerd door login.js, register.js, beveiliging.js
// en door elke module-functie via apotheekVanToken().

const encoder = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");

export const SESSIE_UREN = Number(process.env.SESSIE_UREN) > 0 ? Number(process.env.SESSIE_UREN) : 12;
export const TOESTEL_DAGEN = 30;
export const MAX_FOUTEN = 3;
export const BLOKKEER_MINUTEN = 15;

export async function hmacHex(bericht, geheim) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(geheim), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(bericht)));
}

// vergelijking waarbij de duur niet afhangt van waar het verschil zit
export function gelijk(a, b) {
  a = String(a); b = String(b);
  let verschil = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) verschil |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return verschil === 0;
}

// ---- Sessietokens: "<apotheek>.<verloopt (ms)>.<handtekening>" ----
export async function maakToken(apotheekId, uren = SESSIE_UREN) {
  const geheim = process.env.TOKEN_SECRET;
  const exp = Date.now() + uren * 3600 * 1000;
  if (!geheim) return `${apotheekId}.${exp}.dev`;
  return `${apotheekId}.${exp}.${await hmacHex(`${apotheekId}.${exp}`, geheim)}`;
}

// Geeft de apotheek-id bij een geldig, niet-verlopen token, anders null.
export async function apotheekVanToken(req) {
  const geheim = process.env.TOKEN_SECRET;
  if (!geheim) return "dev"; // dev-modus: iedereen deelt dezelfde ontwikkel-store
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const delen = token.split(".");
  if (delen.length !== 3) return null;
  const [id, exp, handtekening] = delen;
  if (!id || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return null;
  return gelijk(handtekening, await hmacHex(`${id}.${exp}`, geheim)) ? id : null;
}

// ---- Vertrouwd netwerk: vanaf het vaste IP-adres van de apotheek is de tweede stap niet nodig ----
// De adressen worden per apotheek bewaard (account.vertrouwdeIps) en gelden dus enkel voor die apotheek.
export function clientIp(req) {
  return (req.headers.get("x-nf-client-connection-ip") || "").trim(); // door Netlify zelf ingevuld, niet door de bezoeker
}
export function ipVertrouwd(req, account) {
  const ip = clientIp(req);
  return !!ip && Array.isArray(account && account.vertrouwdeIps) && account.vertrouwdeIps.includes(ip);
}

// Inloggen beperkt tot de vertrouwde adressen (account.ipBeperking). Noodweg: omgevingsvariabele IP_BEPERKING_UIT=ja in Netlify.
export function ipBeperkingActief(account) {
  return !!(account && account.ipBeperking) && process.env.IP_BEPERKING_UIT !== "ja";
}
export function ipToegestaan(req, account) {
  return !ipBeperkingActief(account) || ipVertrouwd(req, account);
}

// ---- Vertrouwd toestel: slaat de tweede stap 30 dagen over op dezelfde browser ----
export async function maakToestelToken(apotheekId) {
  const geheim = process.env.TOKEN_SECRET || "dev";
  const exp = Date.now() + TOESTEL_DAGEN * 86400 * 1000;
  return `${apotheekId}.${exp}.${await hmacHex(`toestel:${apotheekId}.${exp}`, geheim)}`;
}
export async function toestelGeldig(apotheekId, token) {
  const geheim = process.env.TOKEN_SECRET || "dev";
  const delen = String(token || "").split(".");
  if (delen.length !== 3) return false;
  const [id, exp, handtekening] = delen;
  if (id !== apotheekId || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  return gelijk(handtekening, await hmacHex(`toestel:${id}.${exp}`, geheim));
}

// ---- Codes opslaan: PBKDF2 met eigen salt (oudere accounts met een kale SHA-256 worden bij de eerstvolgende login omgezet) ----
export async function sha256Hex(tekst) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(tekst)));
}
export function maakSalt() {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}
export async function hashCode(code, saltHex) {
  const sleutel = await crypto.subtle.importKey("raw", encoder.encode(String(code)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: encoder.encode(saltHex), iterations: 100000, hash: "SHA-256" }, sleutel, 256);
  return hex(bits);
}
export async function codeKlopt(account, code) {
  if (account.salt && account.hash) return gelijk(await hashCode(code, account.salt), account.hash);
  return !!account.codeHash && gelijk(await sha256Hex(String(code)), account.codeHash);
}

// ---- TOTP (RFC 6238): 6 cijfers, stap van 30 s ----
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function nieuwTotpGeheim() {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let bits = "", uit = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  for (let i = 0; i < bits.length; i += 5) uit += BASE32[parseInt(bits.slice(i, i + 5), 2)];
  return uit;
}
function base32Naarbytes(s) {
  let bits = "";
  for (const c of String(s).replace(/=+$/, "").toUpperCase()) {
    const v = BASE32.indexOf(c);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return new Uint8Array(bytes);
}
export async function totpCode(geheimBase32, tellerStap, cijfers = 6) {
  const sleutel = await crypto.subtle.importKey("raw", base32Naarbytes(geheimBase32), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const teller = new Uint8Array(8);
  let t = tellerStap;
  for (let i = 7; i >= 0; i--) { teller[i] = t & 0xff; t = Math.floor(t / 256); }
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", sleutel, teller));
  const o = h[h.length - 1] & 0x0f;
  const getal = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(getal % 10 ** cijfers).padStart(cijfers, "0");
}
// Geeft het tijdsstap-nummer van een geldige code (±1 stap speling voor klokverschil), anders null.
export async function controleerTotp(geheimBase32, code, nu = Date.now()) {
  const ingevoerd = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(ingevoerd)) return null;
  const stap = Math.floor(nu / 30000);
  for (const d of [0, -1, 1]) {
    if (gelijk(await totpCode(geheimBase32, stap + d), ingevoerd)) return stap + d;
  }
  return null;
}

// ---- Herstelcodes (eenmalig te gebruiken) ----
export function nieuweHerstelcodes(aantal = 8) {
  return Array.from({ length: aantal }, () => {
    const h = hex(crypto.getRandomValues(new Uint8Array(4))).toUpperCase();
    return `${h.slice(0, 4)}-${h.slice(4)}`;
  });
}
export const normaliseerHerstelcode = (c) => String(c || "").toUpperCase().replace(/[^0-9A-F]/g, "");

// ---- Blokkering na foute pogingen (per apotheek) ----
const lockSleutel = (id) => `~lock~${id}`; // "~" komt niet voor in een apotheek-id, dus geen botsing met accounts
export async function slotStatus(store, id, nu = Date.now()) {
  let lock = (await store.get(lockSleutel(id), { type: "json" })) || { fouten: 0, tot: 0, laatste: 0 };
  if (lock.tot && lock.tot <= nu) lock = { fouten: 0, tot: 0, laatste: 0 };
  if (lock.fouten && nu - lock.laatste > 30 * 60000) lock = { fouten: 0, tot: 0, laatste: 0 }; // oude fouten tellen niet meer mee
  return lock;
}
export async function registreerFout(store, id, nu = Date.now()) {
  const lock = await slotStatus(store, id, nu);
  lock.fouten += 1; lock.laatste = nu;
  let geblokkeerd = false;
  if (lock.fouten >= MAX_FOUTEN) { lock.tot = nu + BLOKKEER_MINUTEN * 60000; lock.fouten = 0; geblokkeerd = true; }
  await store.setJSON(lockSleutel(id), lock);
  return { geblokkeerd, over: MAX_FOUTEN - lock.fouten };
}
export async function wisFouten(store, id) {
  await store.delete(lockSleutel(id));
}
export const minutenTot = (tot, nu = Date.now()) => Math.max(1, Math.ceil((tot - nu) / 60000));

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
