// Tweede inlogstap (authenticator-app) voor alle modules. Dit script onderschept enkel de aanvraag naar
// /api/login: vraagt de server een code uit de authenticator-app, dan verschijnt een venster om die in te geven
// en wordt de login automatisch herhaald. De pagina zelf merkt daar niets van. Voeg het toe met
// <script src="/tweestap.js"></script> vóór de andere scripts van een pagina.
(function () {
  if (window.__tweestapActief) return;
  window.__tweestapActief = true;
  var TOESTEL_KEY = "magistraal-toestel";
  var echteFetch = window.fetch.bind(window);

  function leesToestel() { try { return localStorage.getItem(TOESTEL_KEY) || ""; } catch (e) { return ""; } }
  function bewaarToestel(t) { try { localStorage.setItem(TOESTEL_KEY, t); } catch (e) {} }

  function vraagCode(melding) {
    return new Promise(function (klaar) {
      var o = document.createElement("div");
      o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true");
      o.style.cssText = "position:fixed;inset:0;background:rgba(20,24,28,.72);display:flex;align-items:center;justify-content:center;z-index:100000;padding:16px;font-family:system-ui,sans-serif;";
      o.innerHTML =
        '<form style="background:#fff;color:#1c2227;border-radius:12px;padding:22px;max-width:340px;width:100%;box-shadow:0 10px 40px rgba(0,0,0,.3);">' +
        '<h2 style="margin:0 0 8px;font-size:1.1rem;">Tweede stap</h2>' +
        '<p style="margin:0 0 10px;font-size:.88rem;color:#444;">Open je authenticator-app en geef de code van 6 cijfers in. Geen toegang tot je telefoon? Gebruik een herstelcode.</p>' +
        '<input id="tweestap-code" type="text" inputmode="numeric" autocomplete="one-time-code" autofocus style="width:100%;box-sizing:border-box;padding:10px;font-size:1.2rem;letter-spacing:.15em;text-align:center;border:1px solid #b9c0c7;border-radius:6px;" />' +
        '<label style="display:flex;gap:8px;align-items:center;margin-top:10px;font-size:.85rem;"><input id="tweestap-onthoud" type="checkbox" checked /> Dit toestel 30 dagen onthouden</label>' +
        '<div id="tweestap-fout" style="color:#b3261e;font-size:.85rem;min-height:1.2em;margin-top:8px;"></div>' +
        '<div style="display:flex;gap:8px;margin-top:8px;"><button type="submit" style="flex:1;padding:10px;border:0;border-radius:6px;background:#2b6cb0;color:#fff;font-size:1rem;cursor:pointer;">Bevestigen</button>' +
        '<button type="button" id="tweestap-annuleer" style="padding:10px 14px;border:1px solid #b9c0c7;border-radius:6px;background:#fff;cursor:pointer;">Annuleren</button></div></form>';
      document.body.appendChild(o);
      var inp = o.querySelector("#tweestap-code");
      if (melding) o.querySelector("#tweestap-fout").textContent = melding;
      inp.focus();
      o.querySelector("form").addEventListener("submit", function (e) {
        e.preventDefault();
        var v = inp.value.trim();
        if (!v) return;
        var onthoud = o.querySelector("#tweestap-onthoud").checked;
        o.remove(); klaar({ code: v, onthoud: onthoud });
      });
      o.querySelector("#tweestap-annuleer").addEventListener("click", function () { o.remove(); klaar(null); });
    });
  }

  window.fetch = async function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var isLogin = /\/api\/login(\?|$)/.test(url) && init && String(init.method || "GET").toUpperCase() === "POST" && typeof init.body === "string";
    if (!isLogin) return echteFetch(input, init);

    var basis;
    try { basis = JSON.parse(init.body); } catch (e) { return echteFetch(input, init); }
    var toestel = leesToestel();
    if (toestel) basis.toestel = toestel;
    var res = await echteFetch(input, Object.assign({}, init, { body: JSON.stringify(basis) }));
    var melding = "";
    for (var poging = 0; poging < 6; poging++) {
      if (res.status === 401) {
        var data = null;
        try { data = await res.clone().json(); } catch (e) {}
        if (data && data.tweeStap) {
          var antwoord = await vraagCode(poging ? data.error : "");
          if (!antwoord) return res; // geannuleerd: de pagina toont de melding van de server
          basis.code2fa = antwoord.code; basis.toestelOnthouden = antwoord.onthoud;
          res = await echteFetch(input, Object.assign({}, init, { body: JSON.stringify(basis) }));
          continue;
        }
      }
      break;
    }
    if (res.ok) {
      try { var ok = await res.clone().json(); if (ok && ok.toestel) bewaarToestel(ok.toestel); } catch (e) {}
    }
    return res;
  };
})();
