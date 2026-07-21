/* =====================================================================
   Débit du lien — moteur de mesure
   ---------------------------------------------------------------------
   LE POINT CRITIQUE
   Un test de débit ne mesure QUE le chemin entre le navigateur et le
   serveur interrogé. Si ce serveur tourne sur la même machine, on mesure
   la boucle locale — c'est-à-dire la mémoire de la machine, pas la
   connexion Internet. C'est ainsi qu'on obtient 1000 Mb/s sur un lien 3G.
   D'où le sélecteur de cible, et la vérification via /api/whoami.

   CALIBRAGE
   Un jeu de réglages unique ne peut pas convenir à la fois à un lien 3G
   à 0,1 Mb/s et à une fibre à 1 Gb/s. Une sonde courte estime d'abord le
   débit, puis TOUS les paramètres en découlent : nombre de flux, taille
   des requêtes, durée du warm-up. Sur lien lent on utilise 1 seul flux et
   des blocs de quelques dizaines de Ko ; ouvrir 6 flux saturerait le CPU
   et fausserait jusqu'à la latence.
   ===================================================================== */

(() => {
  "use strict";

  // ---------------- Cibles ----------------
  // Chaque cible expose la même interface : trois URL. Le moteur de mesure
  // ignore totalement à qui il parle.

  const TARGETS = {
    // Points de mesure publics de Cloudflare (ceux de speed.cloudflare.com).
    // Répartis mondialement, donc mesurent bien le lien Internet réel.
    internet: {
      label: "Internet",
      ping: () => `https://speed.cloudflare.com/__down?bytes=0&t=${Date.now()}`,
      down: (b) => `https://speed.cloudflare.com/__down?bytes=${b}&t=${Date.now()}`,
      up: () => `https://speed.cloudflare.com/__up`,
      remote: true,
    },
    // Le serveur Flask de ce projet. Utile pour qualifier un lien Wi-Fi ou
    // un câblage LAN — inutile pour mesurer Internet s'il tourne en local.
    local: {
      label: "Serveur local",
      ping: () => `/api/ping?t=${Date.now()}`,
      down: (b) => `/api/download?mb=${(b / 1048576).toFixed(4)}&t=${Date.now()}`,
      up: () => `/api/upload`,
      remote: false,
    },
  };

  let target = TARGETS.internet;

  // ---------------- Réglages fixes ----------------
  const MIN_MEASURE = 3000, MAX_MEASURE = 11000;
  const STABLE_COV = 0.055, STABLE_N = 8, TICK_MS = 180;
  const PING_N = 12, PING_SKIP = 2;
  const REQ_TIMEOUT = 25000;   // aucune requête ne bloque le test indéfiniment

  // Bornes de sécurité du calibrage
  const MIN_REQ = 32 * 1024, MAX_REQ = 100 * 1024 * 1024;
  const MIN_BLOCK = 16 * 1024, MAX_BLOCK = 16 * 1024 * 1024;

  // Profil déduit du calibrage
  let plan = { streams: 4, reqBytes: 8e6, blockBytes: 1e6, warmup: 1600, gap: 180 };

  // ---------------- DOM ----------------
  const $ = (id) => document.getElementById(id);
  const goBtn = $("go"), rdNum = $("rdNum"), rdPhase = $("rdPhase");
  const lamp = $("lamp"), lampText = $("lampText");
  const axisMax = $("axisMax"), verdict = $("verdict"), note = $("note"), alertBox = $("alert");
  const cellLoad = $("cellLoad");
  const out = { ping: $("mPing"), jit: $("mJit"), load: $("mLoad"), down: $("mDown"), up: $("mUp") };
  const unit = { live: $("rdUnit"), down: $("unitDown"), up: $("unitUp") };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

  // ================= Statistiques =================

  const median = (a) => {
    if (!a.length) return 0;
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  // Gigue au sens RFC 3550 : moyenne des écarts CONSÉCUTIFS. Ce qui gêne
  // une visio, c'est que la latence saute d'une trame à l'autre.
  const jitter = (a) => {
    if (a.length < 2) return 0;
    let s = 0;
    for (let i = 1; i < a.length; i++) s += Math.abs(a[i] - a[i - 1]);
    return s / (a.length - 1);
  };

  const cov = (a) => {
    if (a.length < 2) return 1;
    const m = a.reduce((s, x) => s + x, 0) / a.length;
    if (m <= 0) return 1;
    return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length) / m;
  };

  // Un débit se lit dans l'unité qui lui convient. 0,082 Mb/s ne veut rien
  // dire pour personne ; 82 kb/s se comprend immédiatement. On bascule donc
  // kb/s → Mb/s → Gb/s selon l'ordre de grandeur, et on garde toujours
  // 3 chiffres significatifs : ni bruit décimal, ni précision perdue.
  function fmtRate(mbps) {
    if (!isFinite(mbps) || mbps < 0) mbps = 0;
    let v, u;
    if (mbps >= 1000)        { v = mbps / 1000; u = "Gb/s"; }
    else if (mbps >= 0.9995) { v = mbps;        u = "Mb/s"; }
    else                     { v = mbps * 1000; u = "kb/s"; }
    // 3 chiffres significatifs : 942 / 94.2 / 9.42 / 0.94
    const d = v >= 100 ? 0 : v >= 10 ? 1 : 2;
    return { s: v.toFixed(d), u };
  }

  // ================= Traceur =================

  const chart = (() => {
    const cv = $("trace"), ctx = cv.getContext("2d");
    let pts = [], yMax = 0, tMax = 6000, w = 0, h = 0, peak = 0;

    function resize() {
      const dpr = Math.min(devicePixelRatio || 1, 2), r = cv.getBoundingClientRect();
      w = r.width; h = r.height;
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw();
    }

    // Échelle ronde (1 / 2 / 5 × 10ⁿ) : un axe qui tombe juste se lit sans effort.
    function niceCeil(v) {
      if (v <= 0) return 1;
      const e = Math.pow(10, Math.floor(Math.log10(v))), m = v / e;
      return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * e;
    }

    const X = (t) => (t / tMax) * (w - 8) + 4;
    const Y = (v) => h - 6 - (v / yMax) * (h - 20);

    function draw() {
      ctx.clearRect(0, 0, w, h);
      if (!pts.length) return;
      let i = 0;
      while (i < pts.length) {
        const pen = pts[i].pen;
        let j = i;
        while (j < pts.length && pts[j].pen === pen) j++;
        const seg = pts.slice(i, j);
        if (seg.length > 1) {
          ctx.beginPath(); ctx.moveTo(X(seg[0].t), Y(0));
          seg.forEach((p) => ctx.lineTo(X(p.t), Y(p.v)));
          ctx.lineTo(X(seg[seg.length - 1].t), Y(0)); ctx.closePath();
          ctx.fillStyle = pen; ctx.globalAlpha = .10; ctx.fill(); ctx.globalAlpha = 1;
          ctx.beginPath();
          seg.forEach((p, k) => k ? ctx.lineTo(X(p.t), Y(p.v)) : ctx.moveTo(X(p.t), Y(p.v)));
          ctx.strokeStyle = pen; ctx.lineWidth = 1.8;
          ctx.lineJoin = ctx.lineCap = "round";
          ctx.shadowColor = pen; ctx.shadowBlur = 9;   // halo de l'encre
          ctx.stroke();
          ctx.shadowBlur = 0;
        }
        i = j;
      }
      const last = pts[pts.length - 1];
      // La plume : point vif, halo appuyé
      ctx.beginPath(); ctx.arc(X(last.t), Y(last.v), 3, 0, 6.284);
      ctx.fillStyle = last.pen;
      ctx.shadowColor = last.pen; ctx.shadowBlur = 14;
      ctx.fill();
      ctx.shadowBlur = 0;
    }

    return {
      init() { resize(); addEventListener("resize", resize); },
      reset() { pts = []; yMax = 0; peak = 0; tMax = 6000; axisMax.textContent = ""; draw(); },
      push(t, v, pen) {
        pts.push({ t, v, pen });
        peak = Math.max(peak, v);
        // Échelle recalculée dans les DEUX sens : sur un lien à 80 kb/s, un
        // axe bloqué à 1 Mb/s aplatirait toute la courbe contre l'abscisse.
        const want = niceCeil(Math.max(peak * 1.25, 1e-4));
        if (want !== yMax) {
          yMax = want;
          const r = fmtRate(yMax);
          axisMax.textContent = `${r.s} ${r.u}`;
        }
        if (t > tMax * .95) tMax = t * 1.15;
        draw();
      },
    };
  })();

  // ================= Affichage =================

  function setPhase(label, state, penVar) {
    rdPhase.textContent = label;
    lamp.dataset.state = state || "";
    lampText.textContent = label;
    if (penVar) rdNum.style.color = css(penVar);
  }
  function live(v) {
    const r = fmtRate(v);
    rdNum.textContent = r.s;
    unit.live.textContent = r.u;
  }

  // Pose une valeur et son unité sur une ligne de résultat
  function setResult(valEl, unitEl, mbps) {
    const r = fmtRate(mbps);
    valEl.textContent = r.s;
    unitEl.textContent = r.u;
  }

  function showAlert(html) { alertBox.innerHTML = html; alertBox.hidden = false; }
  function hideAlert() { alertBox.hidden = true; }

  // ================= Requêtes =================

  function timedFetch(url, opts = {}) {
    const c = new AbortController();
    const timer = setTimeout(() => c.abort(), REQ_TIMEOUT);
    const signal = opts.signal
      ? (AbortSignal.any ? AbortSignal.any([opts.signal, c.signal]) : c.signal)
      : c.signal;
    return fetch(url, { ...opts, signal, cache: "no-store" })
      .finally(() => clearTimeout(timer));
  }

  async function probe() {
    const t0 = performance.now();
    const r = await timedFetch(target.ping());
    await r.arrayBuffer();          // il faut vider le corps pour clore l'échange
    return performance.now() - t0;
  }

  // ================= Calibrage =================
  // Une sonde courte suffit à choisir le bon régime. Sans elle, un lien
  // lent se voit imposer 6 flux et des blocs de 8 Mo : le test met des
  // minutes et sature le processeur.

  async function calibrate() {
    setPhase("Calibrage", "lat", "--pen-lat");
    const probeBytes = 256 * 1024;
    let est = 1;

    try {
      const t0 = performance.now();
      const r = await timedFetch(target.down(probeBytes));
      const buf = await r.arrayBuffer();
      const secs = (performance.now() - t0) / 1000;
      if (secs > 0) est = (buf.byteLength * 8) / secs / 1e6;
    } catch { est = 1; }

    // Nombre de flux : sur lien lent, un seul suffit à le saturer, et
    // en ouvrir plus ne fait qu'ajouter de la contention CPU.
    const streams = est < 3 ? 1 : est < 20 ? 2 : est < 150 ? 4 : 6;

    // On vise ~3 s de données par requête et par flux.
    const bytesPerSec = (est * 1e6) / 8;
    const reqBytes = clamp((bytesPerSec * 3) / streams, MIN_REQ, MAX_REQ);

    // Le slow start TCP se termine d'autant plus vite que le lien est lent
    // (la fenêtre de congestion atteint sa cible en peu d'octets).
    const warmup = est < 10 ? 600 : 1600;

    // Sur lien lent, les sondes de latence prennent une part réelle de la
    // bande passante : on les espace pour ne pas fausser le débit.
    const gap = est < 5 ? 500 : 180;

    plan = { streams, reqBytes: Math.round(reqBytes), blockBytes: 0, warmup, gap, est };
    return est;
  }

  // ================= Latence =================

  async function measureIdleLatency() {
    setPhase("Latence", "lat", "--pen-lat");
    const s = [];
    for (let i = 0; i < PING_N; i++) {
      let rtt;
      try { rtt = await probe(); } catch { continue; }
      if (i >= PING_SKIP) { s.push(rtt); rdNum.textContent = median(s).toFixed(0); }
      await sleep(60);
    }
    if (!s.length) throw new Error("cible injoignable");
    out.ping.textContent = median(s).toFixed(0);
    out.jit.textContent = jitter(s).toFixed(1);
    return { rtt: median(s), jit: jitter(s) };
  }

  function probeUnderLoad(stop, sink) {
    (async () => {
      while (!stop.done) {
        try { sink.push(await probe()); } catch { /* fin de phase */ }
        await sleep(plan.gap);
      }
    })();
  }

  // ================= Noyau de mesure =================
  // Les deux sens partagent exactement la même logique statistique :
  // aucune divergence possible entre réception et émission.

  async function measureThroughput({ pen, label, state, pump }) {
    setPhase(label, state, pen);
    const penColor = css(pen);
    const counter = { bytes: 0 }, stop = { done: false }, loaded = [];
    probeUnderLoad(stop, loaded);

    const t0 = performance.now();
    const streams = pump(counter, stop);

    let warmBytes = null, warmTime = null, lastT = t0, lastB = 0;
    const samples = [];

    while (true) {
      await sleep(TICK_MS);
      const now = performance.now(), el = now - t0, dt = now - lastT;

      if (dt > 0) {
        const inst = ((counter.bytes - lastB) * 8) / (dt / 1000) / 1e6;
        chart.push(el, inst, penColor);
        live(inst);
        lastT = now; lastB = counter.bytes;
        if (warmTime !== null) samples.push(inst);
      }

      if (warmTime === null && el >= plan.warmup) { warmTime = now; warmBytes = counter.bytes; continue; }
      if (warmTime === null) continue;

      const measured = now - warmTime;
      if (measured >= MAX_MEASURE) break;
      if (measured >= MIN_MEASURE && samples.length >= STABLE_N
          && cov(samples.slice(-STABLE_N)) < STABLE_COV) break;
    }

    const end = performance.now();
    stop.done = true;
    await Promise.allSettled(streams);

    // Octets réellement transférés en régime établi ÷ durée de ce régime.
    const secs = (end - warmTime) / 1000;
    const mbps = secs > 0 ? ((counter.bytes - warmBytes) * 8) / secs / 1e6 : 0;
    live(mbps);
    return { mbps, loadedRtt: loaded.length ? median(loaded) : null };
  }

  // ---------------- Réception ----------------
  function pumpDownload(counter, stop) {
    const ctrl = new AbortController();
    const watch = (async () => { while (!stop.done) await sleep(60); ctrl.abort(); })();

    // On boucle sur des requêtes calibrées plutôt qu'un unique flux géant :
    // la même logique sert un lien 3G et une fibre.
    const one = async () => {
      while (!stop.done) {
        try {
          const res = await timedFetch(target.down(plan.reqBytes), { signal: ctrl.signal });
          const rd = res.body.getReader();
          while (true) {
            const { done, value } = await rd.read();
            if (done) break;
            counter.bytes += value.length;
            if (stop.done) { rd.cancel().catch(() => {}); break; }
          }
        } catch (e) { if (e.name !== "AbortError") return; }
      }
    };

    const all = [];
    for (let i = 0; i < plan.streams; i++) all.push(one());
    all.push(watch);
    return all;
  }

  // ---------------- Émission ----------------
  let UP_BUF = null;
  const blobCache = new Map();

  function upBlob(bytes) {
    const k = Math.round(bytes);
    if (!blobCache.has(k)) blobCache.set(k, new Blob([UP_BUF.subarray(0, k)]));
    return blobCache.get(k);
  }

  function buildUploadBuffer() {
    const b = new Uint8Array(MAX_BLOCK);
    for (let o = 0; o < b.length; o += 65536) {
      crypto.getRandomValues(b.subarray(o, Math.min(o + 65536, b.length)));
    }
    UP_BUF = b;
  }

  function pumpUpload(counter, stop) {
    const ctrl = new AbortController();
    const watch = (async () => { while (!stop.done) await sleep(60); ctrl.abort(); })();

    // L'émission est souvent bien plus lente que la réception (ADSL, 3G).
    // On part petit et on ajuste : cible ~800 ms par bloc.
    let size = clamp(plan.reqBytes / 4, MIN_BLOCK, MAX_BLOCK);

    const one = async () => {
      while (!stop.done) {
        const n = Math.round(size), t0 = performance.now();
        try {
          // Le chrono s'arrête à la RÉPONSE du serveur, pas aux événements
          // de progression : ceux-ci comptent les octets remis au tampon
          // socket du système et surévaluent systématiquement l'émission.
          const r = await timedFetch(target.up(), {
            method: "POST", body: upBlob(n), signal: ctrl.signal,
            headers: { "Content-Type": "application/octet-stream" },
          });
          await r.arrayBuffer();
        } catch (e) { if (e.name !== "AbortError") return; continue; }

        counter.bytes += n;
        const took = performance.now() - t0;
        if (took < 400) size = Math.min(size * 2, MAX_BLOCK);
        else if (took > 1600) size = Math.max(size / 2, MIN_BLOCK);
      }
    };

    const all = [];
    for (let i = 0; i < plan.streams; i++) all.push(one());
    all.push(watch);
    return all;
  }

  // ================= Bufferbloat =================

  function reportBufferbloat(idle, loadedRtt) {
    if (loadedRtt === null) return;
    out.load.textContent = loadedRtt.toFixed(0);
    const d = loadedRtt - idle;
    verdict.hidden = false;
    if (d < 30) {
      cellLoad.classList.remove("warn");
      verdict.className = "verdict ok";
      verdict.textContent = `La latence ne monte que de ${d.toFixed(0)} ms quand le lien est saturé. Visio et jeu restent utilisables pendant un téléchargement.`;
    } else {
      cellLoad.classList.add("warn");
      verdict.className = "verdict";
      verdict.textContent = `La latence passe de ${idle.toFixed(0)} à ${loadedRtt.toFixed(0)} ms sous charge (+${d.toFixed(0)} ms). Les tampons du lien se remplissent : visio et jeu deviendront saccadés dès qu'un transfert tourne en arrière-plan.`;
    }
  }

  // ================= Vérification de la cible =================
  // Sans ce garde-fou, l'appli affiche joyeusement 1000 Mb/s sur un lien 3G.

  async function checkTarget() {
    if (target.remote) { hideAlert(); return true; }
    try {
      const r = await timedFetch("/api/whoami");
      const info = await r.json();
      if (info.scope === "remote") { hideAlert(); return true; }
      showAlert(
        info.scope === "loopback"
          ? `<b>Ceci ne mesure pas Internet.</b> Le serveur tourne sur cette machine : le test parcourt la boucle locale et donnera des centaines de Mb/s quelle que soit ta connexion. Choisis <b>Internet</b> pour mesurer ton lien réel.`
          : `<b>Ceci mesure ton réseau local.</b> Le serveur est sur le même réseau (${info.ip}) : tu mesures ton Wi-Fi ou ton câblage, pas ta connexion Internet. Choisis <b>Internet</b> pour mesurer ton lien réel.`
      );
      return true;
    } catch { hideAlert(); return true; }
  }

  // ================= Enchaînement =================

  async function run() {
    goBtn.disabled = true;
    goBtn.textContent = "Mesure en cours";
    verdict.hidden = true;
    cellLoad.classList.remove("warn");
    Object.values(out).forEach((n) => (n.textContent = "—"));
    chart.reset();
    rdNum.textContent = "—";

    try {
      if (!UP_BUF) buildUploadBuffer();
      await checkTarget();

      const est = await calibrate();
      note.textContent = `Profil : ${plan.streams} flux, blocs de ${(plan.reqBytes / 1024).toFixed(0)} Ko.`;

      const idle = await measureIdleLatency();

      const rx = await measureThroughput({ pen: "--pen-rx", label: "Réception", state: "rx", pump: pumpDownload });
      setResult(out.down, unit.down, rx.mbps);
      reportBufferbloat(idle.rtt, rx.loadedRtt);

      await sleep(500);

      const tx = await measureThroughput({ pen: "--pen-tx", label: "Émission", state: "tx", pump: pumpUpload });
      setResult(out.up, unit.up, tx.mbps);

      setPhase("Terminé", "done");
      rdNum.style.color = css("--ink");
      live(rx.mbps);
      note.textContent = `Mesuré vers ${target.label}. Le tracé montre la stabilité du lien, pas seulement sa vitesse.`;
    } catch (err) {
      console.error(err);
      setPhase("Échec", "");
      rdNum.textContent = "—";
      note.textContent = target.remote
        ? "Cible Internet injoignable. Vérifie ta connexion, ou bascule sur Serveur local."
        : "Serveur injoignable. Vérifie qu'il tourne, puis relance.";
    } finally {
      goBtn.disabled = false;
      goBtn.textContent = "Relancer le test";
    }
  }

  // ---------------- Commutateur de cible ----------------
  document.querySelectorAll(".target__opt").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".target__opt").forEach((b) => b.classList.remove("is-on"));
      btn.classList.add("is-on");
      target = TARGETS[btn.dataset.target];
      hideAlert();
      note.textContent = `Cible : ${target.label}.`;
      if (!target.remote) checkTarget();
    });
  });

  chart.init();
  goBtn.addEventListener("click", run);
})();
