// Module Campagnes : ajoute l'onglet « Campagnes » dans l'app VA (barre du bas) et dans Ads (barre du haut).
// Script autonome chargé par la page Sirenmy (src/main.ts) : il n'entre pas dans le code de l'interface,
// il se greffe sur l'affichage et ouvre la page /ads-hub dans un cadre, avec la même session.
(() => {
  if (window.__adhInject) return; window.__adhInject = 1;
  const ICON = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4v16h16"/><path d="M8 14l3.5-3.5 3 3L20 8"/></svg>';
  const frame = (src) => { const f = document.createElement("iframe"); f.src = src; f.title = "Campagnes"; f.setAttribute("allow", "clipboard-write"); f.style.cssText = "border:0;width:100%;height:100%;display:block;background:transparent"; return f; };
  const scrollBox = (el) => { for (let p = el.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowY; if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p; } return null; };

  // ---------- App VA (téléphone) : 5e onglet ----------
  function vaSize(root, panel) {
    const hd = root.querySelector(":scope > .cm-top"), nav = root.querySelector(":scope > nav.cm-isle");
    const box = scrollBox(root);
    const h = (box ? box.clientHeight : window.innerHeight) - (hd ? hd.offsetHeight : 0) - (nav ? nav.offsetHeight : 0) - 18;
    panel.style.height = Math.max(320, h) + "px";
  }
  function vaClose(root) {
    const p = root.querySelector(":scope > .adh-panel"); if (!p) return;
    p.remove();
    const m = root.querySelector(":scope > .cm-main"); if (m) m.style.display = "";
    root.querySelectorAll("nav.cm-isle [data-adh-was]").forEach((b) => { b.classList.add("on"); b.removeAttribute("data-adh-was"); });
    const me = root.querySelector("nav.cm-isle [data-adh]"); if (me) me.classList.remove("on");
  }
  function vaOpen(root, btn) {
    if (root.querySelector(":scope > .adh-panel")) return;
    root.querySelectorAll("nav.cm-isle button.on").forEach((b) => { if (b !== btn) { b.classList.remove("on"); b.setAttribute("data-adh-was", "1"); } });
    btn.classList.add("on");
    const m = root.querySelector(":scope > .cm-main"); if (m) m.style.display = "none";
    const p = document.createElement("div"); p.className = "adh-panel"; p.style.cssText = "flex:1 0 auto;margin:0 -16px;min-height:320px";
    p.appendChild(frame("/ads-hub?embed=va"));
    root.insertBefore(p, root.querySelector(":scope > nav.cm-isle"));
    vaSize(root, p);
  }
  function vaNav(nav) {
    if (nav.querySelector("[data-adh]")) return;
    const root = nav.closest(".cm"); if (!root) return;
    const b = document.createElement("button"); b.type = "button"; b.dataset.adh = "1"; b.setAttribute("aria-label", "Campagnes"); b.innerHTML = ICON + "<span>Campagnes</span>";
    nav.appendChild(b);
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); vaOpen(root, b); });
    if (!nav.__adhCap) { nav.__adhCap = 1; nav.addEventListener("click", (e) => { const t = e.target.closest("button"); if (t && !t.dataset.adh) vaClose(root); }, true); }
  }

  // ---------- Ads (administrateur) : onglet dans la barre du haut ----------
  function adsClose(body) {
    const p = body.querySelector(":scope > .adh-panel"); if (!p) return;
    p.remove();
    const bd = body.querySelector(":scope > .bd"); if (bd) bd.style.display = "";
    body.querySelectorAll(".pg-tabs [data-adh-was]").forEach((b) => { b.classList.add("on"); b.setAttribute("aria-selected", "true"); b.removeAttribute("data-adh-was"); });
    const me = body.querySelector(".pg-tabs [data-adh]"); if (me) { me.classList.remove("on"); me.setAttribute("aria-selected", "false"); }
  }
  function adsOpen(body, btn) {
    if (body.querySelector(":scope > .adh-panel")) return;
    body.querySelectorAll(".pg-tabs .pg-tab.on").forEach((b) => { if (b !== btn) { b.classList.remove("on"); b.setAttribute("aria-selected", "false"); b.setAttribute("data-adh-was", "1"); } });
    btn.classList.add("on"); btn.setAttribute("aria-selected", "true");
    const bd = body.querySelector(":scope > .bd"); if (bd) bd.style.display = "none";
    const p = document.createElement("div"); p.className = "adh-panel"; p.style.cssText = "flex:1;min-height:0;display:flex";
    p.appendChild(frame("/ads-hub?embed=1"));
    body.appendChild(p);
  }
  function adsTabs(tabs) {
    const hd = tabs.closest(".pg-hd"); const body = hd && hd.parentElement;
    if (!body || !/^\s*Ads/.test(hd.textContent || "")) return;
    if (tabs.querySelector("[data-adh]")) return;
    const b = document.createElement("button"); b.type = "button"; b.className = "pg-tab"; b.setAttribute("role", "tab"); b.setAttribute("aria-selected", "false"); b.dataset.adh = "1"; b.textContent = "Campagnes";
    const after = [...tabs.children].find((x) => x.textContent.trim() === "Suivi");
    tabs.insertBefore(b, after ? after.nextSibling : null);
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); adsOpen(body, b); });
    if (!tabs.__adhCap) { tabs.__adhCap = 1; tabs.addEventListener("click", (e) => { const t = e.target.closest(".pg-tab"); if (t && !t.dataset.adh) adsClose(body); }, true); }
  }

  // ---------- surveillance de l'affichage (l'interface se redessine souvent) ----------
  let raf = 0;
  function scan() {
    raf = 0;
    document.querySelectorAll("nav.cm-isle").forEach((nav) => { if (/app VA/i.test(nav.getAttribute("aria-label") || "")) vaNav(nav); });
    document.querySelectorAll(".pg-tabs").forEach(adsTabs);
    // un cadre resté ouvert alors qu'on a quitté la page Ads est retiré
    document.querySelectorAll(".body > .adh-panel").forEach((p) => { const hd = p.parentElement.querySelector(":scope > .pg-hd"); if (!hd || !/^\s*Ads/.test(hd.textContent || "") || !hd.querySelector("[data-adh].on")) adsClose(p.parentElement); });
    document.querySelectorAll(".cm > .adh-panel").forEach((p) => vaSize(p.parentElement, p));
  }
  new MutationObserver(() => { if (!raf) raf = requestAnimationFrame(scan); }).observe(document.documentElement, { childList: true, subtree: true });
  addEventListener("resize", () => { if (!raf) raf = requestAnimationFrame(scan); });
  addEventListener("hashchange", () => document.querySelectorAll(".body > .adh-panel").forEach((p) => adsClose(p.parentElement)));
  scan();
})();
