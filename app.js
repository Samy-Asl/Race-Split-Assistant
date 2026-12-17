"use strict";

const STORAGE_KEY = "raceSplitAssistant.courses.v1";
const ACTIVE_KEY = "raceSplitAssistant.activeRun.v1";
const AUT_2026_ID = "aut-2026-2h";
const AUT_2026_NAME = "AUT 2026 — Objectif 2h";
const ALGER_HALF_2026_ID = "semi-alger-2026-2h20";
const ALGER_HALF_2026_NAME = "Semi d’Alger 2026 · Objectif 2 h 20";

// Listes de référence utilisées par les formulaires et les imports JSON.
const zoneTypes = [
  "Départ",
  "Plat",
  "Montée",
  "Descente",
  "Ravito",
  "Zone difficile",
  "Relance",
  "Finish",
  "Autre"
];

const strategies = [
  "Course continue",
  "Marche rapide autorisée",
  "Course/marche",
  "Descente contrôlée",
  "Relance progressive",
  "Finish au mental",
  "Libre"
];

const courseTypes = ["Route", "Trail", "Urban Trail", "Entraînement", "Autre"];

const checkpointColors = [
  { key: "green", label: "Ravito / validé", value: "#1f8a4c" },
  { key: "orange", label: "Difficulté", value: "#d97818" },
  { key: "red", label: "Zone très dure", value: "#c8564f" },
  { key: "violet", label: "Stratégique", value: "#6d46a0" },
  { key: "cyan", label: "Relance", value: "#087f8c" },
  { key: "blue", label: "Repère", value: "#2563a8" },
  { key: "gold", label: "Finish", value: "#b88a12" },
  { key: "gray", label: "Neutre", value: "#727272" }
];

const DEFAULT_CHECKPOINT_COLOR = "#087f8c";

let courses = [];
let activeRun = null;
let liveTick = null;
let wakeLock = null;
let gpsWatch = null;
let gpsAnchor = null;
let gpsMessage = "";
let gpsGeneration = 0;
let gpsLastFix = 0;
let gpsLastMove = 0;
let gpsCourseRebased = false;
let gpsWindow = []; // Distance et heure seulement, sur le dernier kilomètre continu.
let deferredInstallPrompt = null;
let serviceWorkerRegistration = null;
let waitingServiceWorker = null;
let reloadingForUpdate = false;
let routeEditorDirty = false;

const app = document.querySelector("#app");
const screenTitle = document.querySelector("#screen-title");

document.addEventListener("DOMContentLoaded", init);
window.addEventListener("hashchange", renderRoute);
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  if ((location.hash || "#home") === "#home") renderHome();
});
window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  if ((location.hash || "#home") === "#home") renderHome();
});
window.addEventListener("beforeunload", (event) => {
  if (!routeEditorDirty) return;
  event.preventDefault();
  event.returnValue = "";
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopGps();
  } else if (location.hash === "#live") {
    updateLiveView();
    requestWakeLock();
  }
});
window.addEventListener("pagehide", () => stopGps());

function init() {
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  courses = loadCourses();
  activeRun = loadActiveRun();

  bindGlobalActions();
  registerServiceWorker();

  if (activeRun && activeRun.status !== "finished") {
    if (location.hash === "#resume") {
      renderRoute();
    } else {
      location.hash = "#resume";
    }
  } else if (!location.hash) {
    location.hash = "#home";
  } else {
    renderRoute();
  }
}

function bindGlobalActions() {
  document.body.addEventListener("click", (event) => {
    const routeButton = event.target.closest("[data-route]");
    if (routeButton) {
      if (shouldConfirmRouteLeave(routeButton.dataset.route)) {
        confirmDialog("Quitter sans sauvegarder le parcours ?", () => {
          routeEditorDirty = false;
          location.hash = routeButton.dataset.route;
        });
        return;
      }
      if (location.hash === "#live" && routeButton.dataset.route === "#home") {
        confirmLeaveLiveToMenu();
        return;
      }
      location.hash = routeButton.dataset.route;
      return;
    }

    const openActive = event.target.closest("[data-action='open-active']");
    if (openActive) {
      if (activeRun && activeRun.status !== "finished") {
        location.hash = "#live";
      } else {
        location.hash = "#home";
      }
    }
  });
}

function shouldConfirmRouteLeave(nextRoute) {
  return routeEditorDirty && location.hash.startsWith("#route/") && nextRoute !== location.hash;
}

function confirmLeaveLiveToMenu() {
  confirmDialog("Revenir au menu ? La course restera sauvegardée et pourra être reprise.", () => {
    location.hash = "#home";
  });
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("service-worker.js").then((registration) => {
      serviceWorkerRegistration = registration;
      if (registration.waiting) {
        showUpdateNotice(registration.waiting);
      }

      registration.addEventListener("updatefound", () => {
        const newWorker = registration.installing;
        if (!newWorker) return;
        newWorker.addEventListener("statechange", () => {
          if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
            showUpdateNotice(newWorker);
          }
        });
      });
    }).catch(() => {});

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloadingForUpdate) return;
      reloadingForUpdate = true;
      window.location.reload();
    });
  }
}

function showUpdateNotice(worker) {
  waitingServiceWorker = worker;
  const existing = document.querySelector("#update-notice");
  if (existing) return;

  const notice = document.createElement("div");
  notice.id = "update-notice";
  notice.className = "update-notice";
  notice.innerHTML = `
    <span>Nouvelle version disponible</span>
    <button class="button secondary" type="button" data-action="apply-update">Mettre à jour</button>
  `;
  notice.querySelector("[data-action='apply-update']").addEventListener("click", () => {
    if (waitingServiceWorker) {
      waitingServiceWorker.postMessage({ type: "SKIP_WAITING" });
    } else {
      window.location.reload();
    }
  });
  document.body.appendChild(notice);
}

async function requestWakeLock() {
  if (!("wakeLock" in navigator) || wakeLock || document.visibilityState !== "visible") return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => {
      wakeLock = null;
    });
  } catch (error) {
    wakeLock = null;
  }
}

function releaseWakeLock() {
  if (!wakeLock) return;
  wakeLock.release().catch(() => {});
  wakeLock = null;
}

function renderRoute() {
  stopLiveTick();
  releaseWakeLock();
  stopGps();
  document.body.classList.toggle("is-live", location.hash === "#live");
  document.querySelector(".app-header [data-route='#home']").hidden = (location.hash || "#home") === "#home";
  const activeButton = document.querySelector("[data-action='open-active']");
  activeButton.hidden = !activeRun || activeRun.status === "finished" || location.hash === "#live";
  activeButton.textContent = "Reprendre";
  app.className = "app-shell";

  // Routage volontairement simple : chaque écran est rendu depuis le hash.
  const route = location.hash || "#home";
  const parts = route.replace("#", "").split("/");
  const screen = parts[0];
  const id = parts[1];
  const mode = parts[2];
  if (screen !== "route") routeEditorDirty = false;

  if (screen === "course" && id === "new") {
    renderCourseForm();
  } else if (screen === "course" && id) {
    renderCourseForm(id);
  } else if (screen === "splits" && id) {
    renderSplits(id);
  } else if (screen === "summary" && id) {
    renderSummary(id);
  } else if (screen === "route" && id) {
    renderRouteEditor(id);
  } else if (screen === "live") {
    renderLive();
  } else if (screen === "resume") {
    renderResumeRun();
  } else if (screen === "install") {
    renderInstallHelp();
  } else if (screen === "report") {
    renderReport(id);
  } else {
    renderHome(mode);
  }

  resetScrollToTop();
  app.focus({ preventScroll: true });
}

function resetScrollToTop() {
  window.requestAnimationFrame(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
  });
}

function setTitle(title) {
  screenTitle.textContent = title;
  document.title = `${title} - Race Split Assistant`;
}

function renderHome() {
  setTitle("Accueil");

  const hasCourses = courses.length > 0;
  const aut = findAut2026TwoHours();
  const semi = findAlgerHalf2026();
  const otherCount = courses.filter(course => course !== aut && course !== semi).length;

  app.innerHTML = `
    <section class="stack home-screen">
      ${activeRun && activeRun.status !== "finished" ? `
        <section class="active-banner">
          <p class="section-kicker">${activeRun.status === "paused" ? "En pause" : "En course"}</p>
          <h2>${escapeHtml(getRunCourse()?.name)}</h2>
          <button class="button success" type="button" data-route="#live">Reprendre le live</button>
        </section>
      ` : ""}
      ${aut && semi ? "" : `
        <div class="actions two">
          ${aut ? "" : `<button class="button secondary" type="button" data-action="add-aut">Ajouter l’AUT 2026 · 2 h</button>`}
          ${semi ? "" : `<button class="button secondary" type="button" data-action="add-alger-half">Ajouter le Semi d’Alger 2026 · 2 h 20</button>`}
        </div>
      `}
      ${hasCourses ? `
        <section class="course-section">
          <div class="section-title">
            <h2>Tes courses</h2>
            <button class="button compact" type="button" data-route="#course/new">Nouvelle course</button>
          </div>
          <div class="course-grid">${courses.map(renderCourseCard).join("")}</div>
        </section>
      ` : `
        <div class="home-hero">
          <div class="hero-brand">
            <img class="app-logo large" src="assets/logo.png" alt="">
            <div>
              <p class="section-kicker">Course à pied · GPS facultatif</p>
              <h2>Prépare ta stratégie de course</h2>
            </div>
          </div>
          <p>De ton premier repère à la ligne d’arrivée, suis tes temps de passage et ton objectif chrono.</p>
          <button class="button" type="button" data-route="#course/new">Créer ma première course</button>
        </div>
        ${renderHomeSteps()}
      `}
      ${otherCount ? `
        <details class="course-options">
          <summary>Ranger mes courses</summary>
          <button class="button danger" type="button" data-action="keep-alger-plans">Garder seulement l’AUT 2 h et le Semi 2 h 20</button>
        </details>
      ` : ""}
      ${renderInstallCard()}
    </section>
  `;

  app.querySelector("[data-action='add-aut']")?.addEventListener("click", () => {
    const course = addAut2026TwoHours();
    location.hash = `#summary/${course.id}`;
    showToast("AUT 2026 ajouté à tes courses", "success");
  });
  app.querySelector("[data-action='add-alger-half']")?.addEventListener("click", () => {
    const course = addAlgerHalf2026();
    location.hash = `#summary/${course.id}`;
    showToast("Semi d’Alger ajouté à tes courses", "success");
  });
  app.querySelector("[data-action='keep-alger-plans']")?.addEventListener("click", () => {
    confirmDialog(`Supprimer les ${otherCount} autre${otherCount > 1 ? "s courses enregistrées" : " course enregistrée"} sur cet appareil ? Seuls l’AUT 2026 (2 h) et le Semi d’Alger (2 h 20) seront conservés ou ajoutés s’ils manquent.`, () => {
      if (!keepAlgerRacePlans()) {
        showModal("Une autre course est en cours. Termine-la ou abandonne-la avant de ranger la liste.");
        return;
      }
      renderHome();
      resetScrollToTop();
      showToast("Les deux courses sont prêtes", "success");
    });
  });
  const exportButton = app.querySelector("[data-action='export']");
  if (exportButton) exportButton.addEventListener("click", exportCourses);
  const importInput = app.querySelector("#import-json");
  if (importInput) importInput.addEventListener("change", importCourses);
  const installButton = app.querySelector("[data-action='install-app']");
  if (installButton) installButton.addEventListener("click", installApp);

  app.querySelectorAll("[data-action='delete-course']").forEach((button) => {
    button.addEventListener("click", () => confirmDeleteCourse(button.dataset.id));
  });

  app.querySelectorAll("[data-action='duplicate-course']").forEach((button) => {
    button.addEventListener("click", () => duplicateCourse(button.dataset.id));
  });

  app.querySelectorAll("[data-action='view-course']").forEach((button) => {
    button.addEventListener("click", () => {
      location.hash = `#summary/${button.dataset.id}`;
    });
  });

  app.querySelectorAll("[data-action='quick-start']").forEach((button) => {
    button.addEventListener("click", () => {
      const course = findCourse(button.dataset.id);
      confirmDialog(`Lancer le chrono de « ${course.name} » ?`, () => startRun(course.id), true, "Démarrer");
    });
  });
}

function findAut2026TwoHours() {
  return courses.find(course => course.targetSeconds === 7200 &&
    (course.id === AUT_2026_ID || /\baut\s+2026\b/i.test(course.name)));
}

function addAut2026TwoHours() {
  const existing = findAut2026TwoHours();
  if (existing) return existing;

  const checkpoints = [
    ["Départ", 0, 0, "Départ", "Course continue", "Départ calme. Ne gaspille pas d’énergie.", 0],
    ["Ravito 1", 4.3, 1515, "Ravito", "Course continue", "Eau rapide. Ne t’éternise pas.", 15],
    ["Ravito 2", 6.7, 2445, "Ravito", "Marche rapide autorisée", "Bois vite. Garde du jus pour la partie difficile.", 15],
    ["Ravito 3", 10, 3810, "Zone difficile", "Marche rapide autorisée", "Zone clé. Marche active dans les grosses montées.", 30],
    ["Ravito 4", 12.5, 4680, "Relance", "Descente contrôlée", "Relance progressive. Protège les jambes en descente.", 15],
    ["Ravito 5", 15.8, 5820, "Ravito", "Relance progressive", "Dernier vrai ravito. Bois, mais reste concentré.", 30],
    ["Ravito 6", 18.5, 6795, "Finish", "Finish au mental", "Une gorgée maximum. Tu repars directement.", 10],
    ["Arrivée", 19.7, 7200, "Finish", "Finish au mental", "Dernier bloc. Continue jusqu’à la ligne.", 0]
  ].map(([name, distanceKm, targetSeconds, zoneType, strategy, advice, aidSeconds]) => ({
    name, distanceKm, targetSeconds, zoneType, strategy, advice, aidSeconds
  }));
  const course = normalizeCourse({
    id: findCourse(AUT_2026_ID) ? uid() : AUT_2026_ID,
    name: AUT_2026_NAME,
    distanceKm: 19.7,
    targetSeconds: 7200,
    type: "Urban Trail",
    notes: "Marina des Sablettes → Maqam Echahid. Course sans GPS, gestion manuelle aux ravitos et checkpoints.",
    checkpoints
  });
  courses.unshift(course);
  saveCourses();
  return course;
}

function keepAlgerRacePlans() {
  const keptIds = [findAut2026TwoHours()?.id, findAlgerHalf2026()?.id];
  if (activeRun && !keptIds.includes(activeRun.courseId)) {
    if (activeRun.status !== "finished") return false;
    // Conserver le bilan même si le plan associé quitte la liste.
    getRunCourse();
    saveActiveRun();
  }
  const aut = addAut2026TwoHours();
  const semi = addAlgerHalf2026();
  courses = [semi, aut];
  saveCourses();
  return true;
}

function findAlgerHalf2026() {
  return courses.find(course => course.id === ALGER_HALF_2026_ID || course.name === ALGER_HALF_2026_NAME);
}

function addAlgerHalf2026() {
  const existing = findAlgerHalf2026();
  if (existing) return existing;

  // Temps cumulés depuis le franchissement de la ligne, ravitaillements inclus.
  const checkpoints = [
    ["Départ", 0, 0, "Départ", "Déclenche le chrono quand tu franchis la ligne, pas au coup de départ."],
    ["Place des Exilés", 4.5, 1810, "Ravito", "Eau. Départ calme : laisse le rythme s’installer."],
    ["Stade Ferhani", 10, 4005, "Ravito", "Liquide et solide. Reste régulier, même si tu te sens encore frais."],
    ["Parking ETUSA", 15, 6000, "Ravito", "Évalue tes jambes : il reste environ 40 minutes."],
    ["Jardin d’Essai", 17.5, 6990, "Ravito", "Eau. Encore 3,6 km : maintiens ton allure et relance doucement si tu es bien."],
    ["Rue Mohamed Belkacemi", 20, 7965, "Relance", "Point médical, pas un ravito. Il reste 1,1 km : augmente l’effort progressivement."],
    ["Arrivée · Sablettes, Marina", 21.0975, 8400, "Finish", "Garde le chrono en marche jusqu’à la ligne, puis valide l’arrivée."]
  ].map(([name, distanceKm, targetSeconds, zoneType, advice]) => ({
    name, distanceKm, targetSeconds, zoneType, advice, strategy: "Course continue"
  }));

  const course = normalizeCourse({
    id: ALGER_HALF_2026_ID,
    name: ALGER_HALF_2026_NAME,
    distanceKm: 21.0975,
    targetSeconds: 8400,
    type: "Route",
    notes: "Guide transmis : départ vendredi 18 décembre à 8 h 30. Fermeture des sas à 8 h 25 ; dernière navette à 7 h 30 ; pas de consigne. Sas 5 (Endurance), à vérifier sur le dossard. Meneurs : 2 h 15 et 2 h 30, aucun à 2 h 20. Les chronos incluent les ravitos : ne mets pas en pause. Profil de dénivelé non confirmé.",
    checkpoints
  });
  courses.unshift(course);
  saveCourses();
  return course;
}

function renderHomeSteps() {
  const steps = [
    {
      number: "1",
      title: "Crée ta course",
      text: "Nom, distance et objectif chrono clair."
    },
    {
      number: "2",
      title: "Dessine ton parcours",
      text: "Place les points importants sur une base visuelle simple."
    },
    {
      number: "3",
      title: "Prépare tes temps",
      text: "Ajoute ravitos, repères et temps de passage."
    }
  ];

  return `
    <div class="home-steps">
      ${steps.map((step) => `
        <article class="step-card">
          <span>${step.number}</span>
          <div>
            <h3>${escapeHtml(step.title)}</h3>
            <p>${escapeHtml(step.text)}</p>
          </div>
        </article>
      `).join("")}
    </div>
  `;
}

function detectInstallContext() {
  const userAgent = navigator.userAgent || "";
  const isIos = /iphone|ipad|ipod/i.test(userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isAndroid = /android/i.test(userAgent);
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;

  return {
    isIos,
    isAndroid,
    isStandalone,
    supportsPrompt: Boolean(deferredInstallPrompt)
  };
}

function renderInstallCard() {
  const context = detectInstallContext();

  if (context.isStandalone) {
    return `
      <div class="card install-card compact-installed">
        <h2>Application installée</h2>
        <p>Race Split Assistant est lancée comme une application.</p>
      </div>
    `;
  }

  if (context.supportsPrompt) {
    return `
      <div class="card install-card">
        <h2>Installer l’application</h2>
        <p>Ajoute Race Split Assistant à ton écran d’accueil pour l’utiliser comme une application, même hors connexion.</p>
        <div class="actions two">
          <button class="button" type="button" data-action="install-app">Installer l’application</button>
          <button class="button secondary" type="button" data-route="#install">Télécharger</button>
        </div>
      </div>
    `;
  }

  if (context.isIos) {
    return `
      <div class="card install-card">
        <h2>Installer l’application</h2>
        <p>Ajoute Race Split Assistant à ton écran d’accueil pour l’utiliser comme une application, même hors connexion.</p>
        <ol class="install-steps">
          <li>Ouvre le site dans Safari.</li>
          <li>Appuie sur Partager.</li>
          <li>Choisis Sur l’écran d’accueil.</li>
          <li>Appuie sur Ajouter.</li>
        </ol>
        <button class="button secondary" type="button" data-route="#install">Télécharger</button>
      </div>
    `;
  }

  return `
      <div class="card install-card">
        <h2>Installer l’application</h2>
        <p>Si ton navigateur le propose, utilise son menu puis Ajouter à l’écran d’accueil. L’app fonctionnera hors connexion après un premier chargement.</p>
        <button class="button secondary" type="button" data-route="#install">Télécharger</button>
      </div>
    `;
}

function renderInstallHelp() {
  setTitle("Installer");
  app.innerHTML = `
    <section class="stack">
      <div class="card install-card">
        <img class="app-logo" src="assets/logo.png" alt="Race Split Assistant">
        <h2>Installer Race Split Assistant</h2>
        <p>Race Split Assistant est une PWA. Elle s’ajoute à l’écran d’accueil depuis le navigateur et fonctionne hors connexion après un premier chargement.</p>
      </div>
      <div class="card">
        <h2>Android</h2>
        <ol class="install-steps">
          <li>Ouvre le lien GitHub Pages dans Chrome.</li>
          <li>Appuie sur Installer l’application si le bouton apparaît.</li>
          <li>Sinon, ouvre le menu Chrome puis Ajouter à l’écran d’accueil.</li>
        </ol>
      </div>
      <div class="card">
        <h2>iPhone</h2>
        <ol class="install-steps">
          <li>Ouvre le lien dans Safari.</li>
          <li>Appuie sur Partager.</li>
          <li>Choisis Sur l’écran d’accueil.</li>
          <li>Appuie sur Ajouter.</li>
        </ol>
      </div>
      <div class="card">
        <h2>À savoir</h2>
        <p>L’app ne tourne pas comme une application native en arrière-plan. Le chrono reste fiable car il est recalculé avec Date.now() quand tu reviens dans l’app.</p>
        <p>Les courses, l’historique live, les pauses et la distance estimée restent sauvegardés localement sur ce navigateur.</p>
      </div>
      <button class="button secondary" type="button" data-route="#home">Retour accueil</button>
    </section>
  `;
}

async function installApp() {
  if (!deferredInstallPrompt) return;
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  promptEvent.prompt();
  await promptEvent.userChoice.catch(() => null);
  if ((location.hash || "#home") === "#home") renderHome();
}

function renderResumeRun() {
  const course = getRunCourse();
  if (!activeRun || !course || activeRun.status === "finished") {
    return navigateHome();
  }

  setTitle("Course en cours");
  course.checkpoints.sort(sortByDistance);
  const current = course.checkpoints[activeRun.currentIndex] || null;

  app.innerHTML = `
    <section class="stack">
      <div class="card resume-card">
        <h2>Course en cours détectée</h2>
        <div class="meta-grid">
          <div class="metric"><span>Course</span><strong>${escapeHtml(course.name)}</strong></div>
          <div class="metric"><span>${activeRun.status === "paused" ? "En pause" : "Temps écoulé"}</span><strong id="resume-clock">${formatTime(getElapsedSeconds(activeRun))}</strong></div>
          <div class="metric"><span>Checkpoint à valider</span><strong>${current ? escapeHtml(current.name) : "Arrivée passée"}</strong></div>
          <div class="metric"><span>Déjà validés</span><strong>${activeRun.history.length}</strong></div>
          <div class="metric"><span>Distance estimée</span><strong>${formatKm(activeRun.currentDistanceKm || 0)}</strong></div>
        </div>
        <p class="muted-text">La course active est sauvegardée sur ce téléphone.</p>
      </div>
      <div class="actions two">
        <button class="button success" type="button" data-route="#live">Reprendre la course</button>
        <button class="button danger" type="button" data-action="abandon-run">Abandonner la course</button>
      </div>
    </section>
  `;

  liveTick = window.setInterval(() => {
    const clock = app.querySelector("#resume-clock");
    if (clock && activeRun) clock.textContent = formatTime(getElapsedSeconds(activeRun));
  }, 1000);
  app.querySelector("[data-action='abandon-run']").addEventListener("click", () => {
    confirmDialog("Abandonner la course active ? Les courses sauvegardées ne seront pas supprimées.", () => {
      activeRun = null;
      saveActiveRun();
      location.hash = "#home";
    });
  });
}

function renderCourseCard(course) {
  const routeStatus = getRouteDesignStatus(course);
  const splitStatus = getSplitPreparationStatus(course);
  const sessionActive = activeRun && activeRun.status !== "finished";
  const route = course.routeDesign;
  const id = escapeAttr(course.id);
  return `
    <article class="card course-card ${splitStatus.ready ? "is-ready" : ""}">
      <div class="card-header">
        <div>
          <p class="section-kicker">${escapeHtml(course.type)}</p>
          <h2>${escapeHtml(course.name)}</h2>
          <strong>${formatKm(course.distanceKm)} · ${formatTime(course.targetSeconds)}</strong>
        </div>
        ${routeStatus.ready ? `
          <svg class="course-sketch" viewBox="-4 -4 108 108" role="img" aria-label="Aperçu du parcours">
            ${route.segments.map(segment => renderRouteSegmentSvg(route, segment)).join("")}
            <circle cx="${route.points[0].x}" cy="${route.points[0].y}" r="6" fill="var(--green)"/>
          </svg>
        ` : ""}
      </div>
      <div class="tag-row">
        <span class="tag ${routeStatus.className}">${routeStatus.label}</span>
        <span class="tag ${splitStatus.className}">${splitStatus.ready ? `${course.checkpoints.length} passage${course.checkpoints.length > 1 ? "s" : ""}` : "Temps à préparer"}</span>
      </div>
      <div class="actions two course-actions">
        <button class="button" type="button" data-action="view-course" data-id="${id}">Ouvrir</button>
        ${splitStatus.ready && !sessionActive
          ? `<button class="button success" type="button" data-action="quick-start" data-id="${id}">Lancer le live</button>`
          : `<button class="button secondary" type="button" data-route="#splits/${id}">Temps de passage</button>`}
      </div>
      ${activeRun?.courseId === course.id && activeRun.status === "finished" ? `<button class="button secondary" type="button" data-route="#report/${activeRun.id}">Voir le dernier bilan</button>` : ""}
      <details class="course-options">
        <summary>Parcours et options</summary>
        <button class="button secondary" type="button" data-route="#route/${id}">${routeStatus.ready ? "Modifier" : "Dessiner"} le parcours</button>
        <div class="actions two">
          <button class="button ghost" type="button" data-action="duplicate-course" data-id="${id}">Dupliquer</button>
          <button class="button danger" type="button" data-action="delete-course" data-id="${id}" ${sessionActive && activeRun.courseId === course.id ? "disabled" : ""}>Supprimer</button>
        </div>
      </details>
    </article>
  `;
}

function getCourseCompletion(course) {
  const routeReady = getRouteDesignStatus(course).ready;
  const splitsReady = course.checkpoints.length > 0;
  const done = 1 + (routeReady ? 1 : 0) + (splitsReady ? 1 : 0);
  return {
    percent: Math.round((done / 3) * 100),
    readyForLive: splitsReady,
    routeReady,
    splitsReady
  };
}

function getRouteDesignStatus(course) {
  const routeDesign = normalizeRouteDesign(course.routeDesign);
  const ready = routeDesign.points.length >= 2 && routeDesign.segments.length >= 1;
  return ready
    ? { ready, label: "Parcours rempli", className: "status-good" }
    : { ready, label: "Parcours à remplir", className: "status-warning" };
}

function getSplitPreparationStatus(course) {
  return course.checkpoints.length
    ? { ready: true, label: "Temps de passage remplis", className: "status-good" }
    : { ready: false, label: "Temps de passage à remplir", className: "status-warning" };
}



function renderCourseForm(courseId = null) {
  const editing = Boolean(courseId);
  const course = editing ? findCourse(courseId) : createBlankCourse();

  if (!course) {
    return navigateHome();
  }

  setTitle(editing ? "Course" : "Nouvelle course");

  app.innerHTML = `
    ${editing ? renderScreenNav(course.id) : ""}
    <section class="card guided-form-card">
      <form class="form" id="course-form" novalidate>
        <div id="form-errors"></div>
        <div class="form-intro">
          <p class="section-kicker">${editing ? "Modifier" : "Assistant"}</p>
          <h2>${editing ? "Ajuster la course" : "Créer une course en 4 étapes"}</h2>
          <p>${editing ? "Modifie les informations principales sans toucher aux parcours ou temps de passage déjà préparés." : "Renseigne l’essentiel, puis choisis les sections que tu veux remplir tout de suite."}</p>
        </div>
        <div class="form-section section-course">
          <div>
            <p class="section-kicker">Étape 1</p>
            <h2>Informations principales</h2>
          </div>
          <div class="grid two">
            <div class="field">
              <label for="name">Nom de la course</label>
              <input id="name" name="name" required value="${escapeAttr(course.name)}">
            </div>
            <div class="field">
              <label for="distanceKm">Distance totale</label>
              <input id="distanceKm" name="distanceKm" inputmode="decimal" required value="${escapeAttr(course.distanceKm || "")}">
              <small>Exemple : 19.7</small>
            </div>
          </div>
        </div>

        <div class="form-section section-objective">
          <div>
            <p class="section-kicker">Étape 2</p>
            <h2>Objectif chrono</h2>
          </div>
          ${renderDurationPicker("target", course.targetSeconds, "Objectif")}
        </div>

        <div class="form-section section-course">
          <div>
            <p class="section-kicker">Détails</p>
            <h2>Contexte de course</h2>
          </div>
          <div class="field">
            <label for="type">Type de course</label>
            <select id="type" name="type">${options(courseTypes, course.type)}</select>
          </div>
          <div class="field">
            <label for="notes">Notes personnelles</label>
            <textarea id="notes" name="notes">${escapeHtml(course.notes || "")}</textarea>
          </div>
        </div>

        ${editing ? "" : `
          <div class="form-section section-route">
            <div>
              <p class="section-kicker">Étape 3</p>
              <h2>Parcours</h2>
              <p class="muted-text">Quand veux-tu dessiner le parcours ?</p>
            </div>
            <div class="choice-grid">
              <label class="choice-card">
                <input type="radio" name="routeTiming" value="later" checked>
                <span>
                  <strong>Parcours à remplir</strong>
                  <small>Créer la course et remplir le parcours depuis le tableau de bord.</small>
                </span>
              </label>
              <label class="choice-card">
                <input type="radio" name="routeTiming" value="now">
                <span>
                  <strong>Remplir le parcours</strong>
                  <small>Créer la course puis ouvrir directement l’éditeur de parcours.</small>
                </span>
              </label>
            </div>
          </div>
          <div class="form-section section-splits">
            <div>
              <p class="section-kicker">Étape 4</p>
              <h2>Temps de passage</h2>
              <p class="muted-text">Veux-tu préparer tes checkpoints tout de suite ?</p>
            </div>
            <div class="choice-grid">
              <label class="choice-card choice-card-splits">
                <input type="radio" name="splitTiming" value="later" checked>
                <span>
                  <strong>Temps à remplir</strong>
                  <small>Créer la course et remplir les temps de passage depuis le tableau de bord.</small>
                </span>
              </label>
              <label class="choice-card choice-card-splits">
                <input type="radio" name="splitTiming" value="now">
                <span>
                  <strong>Remplir les temps</strong>
                  <small>Créer la course puis ouvrir directement l’interface des temps de passage.</small>
                </span>
              </label>
            </div>
          </div>
        `}
        <div class="actions two">
          <button class="button" type="submit">Enregistrer</button>
          <button class="button secondary" type="button" data-route="${editing ? `#summary/${course.id}` : "#home"}">Annuler</button>
        </div>
      </form>
    </section>
  `;

  app.querySelector("#course-form").addEventListener("submit", (event) => {
    event.preventDefault();
    saveCourseFromForm(courseId);
  });
  bindDurationPicker("target", "Objectif");
  bindChoiceCards();
}

function bindChoiceCards() {
  const cards = Array.from(app.querySelectorAll(".choice-card"));
  if (!cards.length) return;

  const refresh = () => {
    cards.forEach((card) => {
      const input = card.querySelector("input");
      card.classList.toggle("is-selected", Boolean(input && input.checked));
    });
  };

  cards.forEach((card) => {
    const input = card.querySelector("input");
    if (input) input.addEventListener("change", refresh);
  });
  refresh();
}

function saveCourseFromForm(courseId) {
  const form = app.querySelector("#course-form");
  const formData = new FormData(form);
  const name = String(formData.get("name") || "").trim();
  const distanceKm = parseDecimal(formData.get("distanceKm"));
  const targetSeconds = readDurationFromForm(formData, "target");
  const type = String(formData.get("type") || "Autre");
  const notes = String(formData.get("notes") || "").trim();
  const routeTiming = String(formData.get("routeTiming") || "later");
  const splitTiming = String(formData.get("splitTiming") || "later");

  const errors = [];
  if (!name) errors.push("Le nom est obligatoire.");
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) errors.push("La distance doit être supérieure à 0.");
  if (targetSeconds === null || targetSeconds <= 0) errors.push("L’objectif chrono doit être valide.");

  if (errors.length) {
    showErrors(errors);
    return;
  }

  const now = new Date().toISOString();
  let course = courseId ? findCourse(courseId) : null;

  if (!course) {
    course = createBlankCourse();
    course.id = uid();
    course.createdAt = now;
    course.checkpoints = [];
    courses.push(course);
  }

  course.name = name;
  course.distanceKm = distanceKm;
  course.targetSeconds = targetSeconds;
  course.type = type;
  course.notes = notes;
  course.updatedAt = now;

  saveCourses();
  showToast(courseId ? "Course mise à jour" : "Course créée", "success");
  if (!courseId && splitTiming === "now") {
    location.hash = `#splits/${course.id}`;
  } else if (!courseId && routeTiming === "now") {
    location.hash = `#route/${course.id}`;
  } else {
    location.hash = `#summary/${course.id}`;
  }
}

function renderSplits(courseId) {
  const course = findCourse(courseId);
  if (!course) return navigateHome();

  setTitle("Temps de passage");
  course.checkpoints.sort(sortByDistance);
  const metrics = calculateCourseMetrics(course);
  const alert = getLastCheckpointAlert(course);

  app.innerHTML = `
    ${renderScreenNav(course.id)}
    <section class="stack checkpoints-screen">
      <div class="card split-hero section-splits">
        <div>
          <p class="section-kicker">Temps de passage</p>
          <h2>${escapeHtml(course.name)}</h2>
          <p class="muted-text">Ajoute les points importants de ta course : ravitos, grosses montées, changements de rythme ou repères personnels.</p>
        </div>
        <div class="meta-grid">
          <div class="metric"><span>Distance totale</span><strong>${formatKm(course.distanceKm)}</strong></div>
          <div class="metric"><span>Objectif</span><strong>${formatTime(course.targetSeconds)}</strong></div>
          <div class="metric"><span>Allure moyenne</span><strong>${formatPace(metrics.globalPace)}</strong></div>
          <div class="metric"><span>Temps de passage</span><strong>${course.checkpoints.length}</strong></div>
        </div>
        <button class="button add-checkpoint-button" type="button" data-action="focus-checkpoint-form">Ajouter un temps de passage</button>
      </div>
      ${renderCheckpointPlanningContext(course)}
      ${renderCheckpointProgressBars(course)}
      ${alert ? `<div class="notice warning">${escapeHtml(alert)}</div>` : ""}
      <div class="card checkpoint-editor is-hidden" id="checkpoint-editor"></div>
      <section class="split-list-section">
        <div class="section-title">
          <div>
            <p class="section-kicker">Plan actuel</p>
            <h2>Checkpoints</h2>
          </div>
          <span class="tag status-splits">${course.checkpoints.length} point${course.checkpoints.length > 1 ? "s" : ""}</span>
        </div>
        <div class="split-list">
          ${course.checkpoints.length ? course.checkpoints.map((checkpoint, index) => renderSplitCard(course, checkpoint, index)).join("") : `<div class="empty">Aucun temps de passage pour cette course. Commence par ajouter le départ, un ravito ou un repère important.</div>`}
        </div>
      </section>
      ${renderCheckpointPlanSummary(course)}
      <div class="actions two">
        <button class="button secondary" type="button" data-route="#course/${course.id}/edit">Modifier la course</button>
        <button class="button" type="button" data-route="#summary/${course.id}">Voir le résumé</button>
      </div>
    </section>
  `;

  app.querySelector("[data-action='focus-checkpoint-form']").addEventListener("click", () => {
    showCheckpointForm(course);
  });

  app.querySelectorAll("[data-action='edit-checkpoint']").forEach((button) => {
    button.addEventListener("click", () => showCheckpointForm(course, button.dataset.id));
  });

  app.querySelectorAll("[data-action='delete-checkpoint']").forEach((button) => {
    button.addEventListener("click", () => confirmDeleteCheckpoint(course.id, button.dataset.id));
  });

}

function getCheckpointPlanState(course) {
  const ordered = [...course.checkpoints].sort(sortByDistance);
  const last = ordered[ordered.length - 1] || null;
  const coveredDistance = last ? last.distanceKm : 0;
  const plannedSeconds = last ? last.targetSeconds : 0;
  return {
    ordered,
    last,
    coveredDistance,
    remainingDistance: Math.max(0, course.distanceKm - coveredDistance),
    plannedSeconds,
    remainingSeconds: course.targetSeconds - plannedSeconds,
    plannedPace: coveredDistance > 0 && plannedSeconds > 0 ? plannedSeconds / coveredDistance : null
  };
}

function getStoredSegmentSeconds(course, checkpoint) {
  const ordered = [...course.checkpoints].sort(sortByDistance);
  const index = ordered.findIndex((item) => item.id === checkpoint.id);
  const previous = index > 0 ? ordered[index - 1] : null;
  return Math.max(0, checkpoint.targetSeconds - (previous ? previous.targetSeconds : 0));
}

function normalizeCheckpointColor(value) {
  const raw = String(value || "").trim();
  const palette = checkpointColors.find((color) => color.value.toLowerCase() === raw.toLowerCase() || color.key === raw);
  if (palette) return palette.value;
  if (/^#[0-9a-f]{6}$/i.test(raw)) return raw;
  return DEFAULT_CHECKPOINT_COLOR;
}

function getDefaultCheckpointColor(checkpoint = {}) {
  if (checkpoint.color) return normalizeCheckpointColor(checkpoint.color);
  if (checkpoint.zoneType === "Ravito") return "#1f8a4c";
  if (checkpoint.zoneType === "Montée" || checkpoint.zoneType === "Zone difficile") return "#d97818";
  if (checkpoint.zoneType === "Finish") return "#b88a12";
  if (checkpoint.zoneType === "Relance") return "#087f8c";
  if (checkpoint.zoneType === "Départ") return "#727272";
  return DEFAULT_CHECKPOINT_COLOR;
}

function checkpointColorStyle(color) {
  const safeColor = normalizeCheckpointColor(color);
  return `--checkpoint-color: ${safeColor}; --checkpoint-soft: ${hexToRgba(safeColor, 0.1)}; --checkpoint-glow: ${hexToRgba(safeColor, 0.22)}`;
}

function hexToRgba(hex, alpha) {
  const safe = normalizeCheckpointColor(hex).replace("#", "");
  const red = parseInt(safe.slice(0, 2), 16);
  const green = parseInt(safe.slice(2, 4), 16);
  const blue = parseInt(safe.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function renderCheckpointPlanningContext(course) {
  const state = getCheckpointPlanState(course);
  return `
    <section class="card checkpoint-context section-splits">
      <div class="section-title compact-title">
        <div>
          <p class="section-kicker">Où en est le plan ?</p>
          <h2>Contexte de progression</h2>
        </div>
      </div>
      <div class="meta-grid">
        <div class="metric"><span>Distance totale</span><strong>${formatKm(course.distanceKm)}</strong></div>
        <div class="metric"><span>Objectif chrono</span><strong>${formatTime(course.targetSeconds)}</strong></div>
        <div class="metric"><span>Dernier point</span><strong>${state.last ? escapeHtml(state.last.name) : "Aucun"}</strong></div>
        <div class="metric"><span>Déjà couvert</span><strong>${formatKm(state.coveredDistance)}</strong></div>
        <div class="metric"><span>Encore à parcourir</span><strong>${formatKm(state.remainingDistance)}</strong></div>
        <div class="metric"><span>Temps planifié</span><strong>${formatTime(state.plannedSeconds)}</strong></div>
        <div class="metric"><span>Temps restant</span><strong>${formatSignedRemaining(state.remainingSeconds)}</strong></div>
        <div class="metric"><span>Checkpoints créés</span><strong>${course.checkpoints.length}</strong></div>
        <div class="metric"><span>Allure planifiée</span><strong>${formatPace(state.plannedPace)}</strong></div>
      </div>
      ${state.remainingDistance > 0.01 ? `<p class="context-hint">Il reste encore ${formatKm(state.remainingDistance)} à planifier.</p>` : `<p class="context-hint is-complete">La distance de course est couverte par tes checkpoints.</p>`}
    </section>
  `;
}

function renderCheckpointProgressBars(course) {
  const ordered = [...course.checkpoints].sort(sortByDistance);
  return `
    <section class="card checkpoint-bars section-splits">
      <div class="section-title compact-title">
        <div>
          <p class="section-kicker">Visualisation</p>
          <h2>Distance et temps</h2>
        </div>
      </div>
      ${renderPlanBar("Distance", "0 km", formatKm(course.distanceKm), ordered, (checkpoint) => checkpoint.distanceKm / course.distanceKm)}
      ${renderPlanBar("Temps", "00:00:00", formatTime(course.targetSeconds), ordered, (checkpoint) => checkpoint.targetSeconds / course.targetSeconds)}
      ${renderCheckpointColorLegend(ordered)}
    </section>
  `;
}

function renderCheckpointColorLegend(checkpoints) {
  if (!checkpoints.length) return "";
  return `
    <div class="color-legend">
      ${checkpoints.map((checkpoint, index) => `
        <span style="--checkpoint-color: ${normalizeCheckpointColor(checkpoint.color)}">
          <i></i>${index + 1}. ${escapeHtml(checkpoint.name)}
        </span>
      `).join("")}
    </div>
  `;
}

function renderPlanBar(label, startLabel, endLabel, checkpoints, getRatio) {
  return `
    <div class="plan-bar-group">
      <div class="plan-bar-label">
        <strong>${escapeHtml(label)}</strong>
        <span>${escapeHtml(startLabel)} → ${escapeHtml(endLabel)}</span>
      </div>
      <div class="plan-bar-track">
        ${checkpoints.map((checkpoint, index) => {
          const left = clampPercent(getRatio(checkpoint) * 100);
          const split = calculateSplit(checkpoints[index - 1] || null, checkpoint);
          const title = `${index + 1}. ${checkpoint.name} · ${formatKm(checkpoint.distanceKm)} · cumul ${formatTime(checkpoint.targetSeconds)} · segment ${formatTime(split.seconds)}`;
          return `<span class="plan-marker" style="left: ${left}%; --checkpoint-color: ${normalizeCheckpointColor(checkpoint.color)}" title="${escapeAttr(title)}"></span>`;
        }).join("")}
      </div>
    </div>
  `;
}

function renderCheckpointPlanSummary(course) {
  const state = getCheckpointPlanState(course);
  const metrics = calculateCourseMetrics(course);
  return `
    <section class="card plan-summary section-splits">
      <div>
        <p class="section-kicker">Résumé automatique</p>
        <h2>Plan actuel</h2>
      </div>
      <div class="meta-grid">
        <div class="metric"><span>Distance planifiée</span><strong>${formatKm(state.coveredDistance)} / ${formatKm(course.distanceKm)}</strong></div>
        <div class="metric"><span>Distance restante</span><strong>${formatKm(state.remainingDistance)}</strong></div>
        <div class="metric"><span>Temps utilisé</span><strong>${formatTime(state.plannedSeconds)} / ${formatTime(course.targetSeconds)}</strong></div>
        <div class="metric"><span>Temps restant</span><strong>${formatSignedRemaining(state.remainingSeconds)}</strong></div>
        <div class="metric"><span>Allure cible globale</span><strong>${formatPace(metrics.globalPace)}</strong></div>
        <div class="metric"><span>Nombre de checkpoints</span><strong>${course.checkpoints.length}</strong></div>
      </div>
    </section>
  `;
}

function renderCheckpointForm(course, checkpoint = null) {
  const initialSegmentSeconds = checkpoint ? getStoredSegmentSeconds(course, checkpoint) : 0;
  const item = checkpoint || {
    id: "",
    name: "",
    distanceKm: "",
    targetSeconds: null,
    zoneType: "Plat",
    strategy: "Course continue",
    advice: "",
    aidSeconds: ""
  };

  return `
    <form class="form" id="checkpoint-form" novalidate>
      <input type="hidden" name="checkpointId" id="checkpointId" value="${escapeAttr(item.id)}">
      <div id="form-errors"></div>
      <div class="form-intro split-form-intro">
        <p class="section-kicker">${checkpoint ? "Modification" : "Nouveau point"}</p>
        <h2>${checkpoint ? "Modifier ce temps de passage" : "Ajouter un temps de passage"}</h2>
        <p>La distance correspond à la position du point depuis le départ. Le temps de segment correspond à la durée prévue depuis le checkpoint précédent.</p>
      </div>
      <div class="grid two">
        <div class="field">
          <label for="checkpointName">Nom du point</label>
          <input id="checkpointName" name="checkpointName" required value="${escapeAttr(item.name)}">
        </div>
        <div class="field">
          <label for="checkpointDistance">Distance depuis le départ</label>
          <input id="checkpointDistance" name="checkpointDistance" inputmode="decimal" required value="${escapeAttr(item.distanceKm)}">
          <small>Exemple : 8.5 pour un point situé à 8,5 km du départ.</small>
        </div>
      </div>
      <div class="form-section compact">
        <div>
          <h3>Temps prévu pour ce segment</h3>
          <p class="muted-text">Durée prévue depuis le checkpoint précédent jusqu’à ce point.</p>
        </div>
        ${renderDurationPicker("segmentDuration", initialSegmentSeconds, "Temps segment")}
      </div>
      <div class="checkpoint-preview" id="checkpoint-preview"></div>
      <div class="field">
        <label>Couleur du checkpoint</label>
        ${renderCheckpointColorPicker(item.color || getDefaultCheckpointColor(item))}
        <small>Cette couleur sert de repère dans la carte, les badges et les barres de progression.</small>
      </div>
      <div class="grid two">
        <div class="field">
          <label for="zoneType">Type de zone</label>
          <select id="zoneType" name="zoneType">${options(zoneTypes, item.zoneType)}</select>
        </div>
        <div class="field">
          <label for="strategy">Stratégie</label>
          <select id="strategy" name="strategy">${options(strategies, item.strategy)}</select>
        </div>
      </div>
      <div class="field" id="aid-field">
        <label for="aidSeconds">Temps ravito max en secondes</label>
        <input id="aidSeconds" name="aidSeconds" inputmode="numeric" value="${escapeAttr(item.aidSeconds || "")}">
      </div>
      <div class="field">
        <label for="advice">Note optionnelle</label>
        <textarea id="advice" name="advice">${escapeHtml(item.advice || "")}</textarea>
      </div>
      <div class="actions two">
        <button class="button" type="submit">Enregistrer</button>
        <button class="button secondary" type="button" data-action="clear-checkpoint">Annuler</button>
      </div>
    </form>
  `;
}

function toggleAidField() {
  const zone = app.querySelector("#zoneType");
  const field = app.querySelector("#aid-field");
  const input = app.querySelector("#aidSeconds");
  if (!zone || !field) return;
  const hasValue = input && Number(input.value) > 0;
  field.style.display = zone.value === "Ravito" || hasValue ? "grid" : "none";
}

function saveCheckpointFromForm(courseId) {
  const course = findCourse(courseId);
  const form = app.querySelector("#checkpoint-form");
  const formData = new FormData(form);
  const checkpointId = String(formData.get("checkpointId") || "");
  const name = String(formData.get("checkpointName") || "").trim();
  const distanceKm = parseDecimal(formData.get("checkpointDistance"));
  const segmentSeconds = readDurationFromForm(formData, "segmentDuration");
  const zoneType = String(formData.get("zoneType") || "Autre");
  const strategy = String(formData.get("strategy") || "Libre");
  const advice = String(formData.get("advice") || "").trim();
  const aidSeconds = Math.max(0, Math.round(parseDecimal(formData.get("aidSeconds")) || 0));
  const color = normalizeCheckpointColor(formData.get("checkpointColor"));
  const previous = getPreviousCheckpointForDraft(course, { checkpointId, distanceKm });
  const previousSeconds = previous ? previous.targetSeconds : 0;
  const targetSeconds = Number.isFinite(segmentSeconds) ? previousSeconds + segmentSeconds : null;

  const errors = [];
  if (!name) errors.push("Le nom du temps de passage est obligatoire.");
  if (!Number.isFinite(distanceKm) || distanceKm < 0) errors.push("La distance doit être valide.");
  if (segmentSeconds === null) errors.push("Le temps du segment doit être valide.");
  if (distanceKm > course.distanceKm + 0.001) errors.push("La distance ne doit pas dépasser la distance totale.");

  const candidate = {
    id: checkpointId || uid(),
    name,
    distanceKm,
    targetSeconds,
    zoneType,
    strategy,
    advice,
    aidSeconds,
    color
  };

  const draftMessages = getCheckpointDraftMessages(course, { checkpointId, distanceKm, segmentSeconds, targetSeconds });
  draftMessages
    .filter((message) => message.level === "danger")
    .forEach((message) => errors.push(message.text));

  const otherCheckpoints = course.checkpoints.filter((item) => item.id !== checkpointId);
  const ordered = [...otherCheckpoints, candidate].sort(sortByDistance);
  // Les splits sont calculés sur l’ordre de distance : il doit rester strict.
  const orderErrors = validateCheckpointOrder(ordered);
  orderErrors.forEach((error) => {
    if (!errors.includes(error)) errors.push(error);
  });

  if (errors.length) {
    showErrors(errors);
    return;
  }

  const index = course.checkpoints.findIndex((item) => item.id === checkpointId);
  if (index >= 0) {
    course.checkpoints[index] = candidate;
  } else {
    course.checkpoints.push(candidate);
  }

  course.checkpoints.sort(sortByDistance);
  course.updatedAt = new Date().toISOString();
  saveCourses();
  showToast("Temps de passage enregistré", "success");
  renderSplits(courseId);
}

function showCheckpointForm(course, checkpointId = null) {
  const checkpoint = checkpointId ? course.checkpoints.find((item) => item.id === checkpointId) : null;
  if (checkpointId && !checkpoint) return;

  const card = app.querySelector("#checkpoint-editor");
  if (!card) return;

  card.classList.remove("is-hidden");
  card.innerHTML = renderCheckpointForm(course, checkpoint);
  card.querySelector("#checkpoint-form").addEventListener("submit", (event) => {
    event.preventDefault();
    saveCheckpointFromForm(course.id);
  });
  card.querySelector("[data-action='clear-checkpoint']").addEventListener("click", () => hideCheckpointForm(course.id));
  card.querySelector("#zoneType").addEventListener("change", toggleAidField);
  bindDurationPicker("segmentDuration", "Temps segment");
  bindCheckpointPreview(course);
  toggleAidField();
  card.scrollIntoView({ behavior: "smooth", block: "start" });
  card.querySelector("#checkpointName").focus();
}

function hideCheckpointForm(courseId) {
  const card = app.querySelector("#checkpoint-editor");
  if (!card) return renderSplits(courseId);

  card.classList.add("is-hidden");
  card.innerHTML = "";
}

function renderCheckpointColorPicker(selectedColor) {
  const selected = normalizeCheckpointColor(selectedColor);
  return `
    <div class="color-palette" role="radiogroup" aria-label="Couleur du checkpoint">
      ${checkpointColors.map((color) => `
        <label class="color-choice ${color.value === selected ? "is-selected" : ""}" style="--checkpoint-color: ${color.value}">
          <input type="radio" name="checkpointColor" value="${escapeAttr(color.value)}" ${color.value === selected ? "checked" : ""}>
          <span></span>
          <strong>${escapeHtml(color.label)}</strong>
        </label>
      `).join("")}
    </div>
  `;
}

function bindCheckpointPreview(course) {
  const form = app.querySelector("#checkpoint-form");
  const preview = app.querySelector("#checkpoint-preview");
  if (!form || !preview) return;

  const update = () => {
    preview.innerHTML = renderCheckpointPreview(course, readCheckpointDraft(form));
  };

  form.querySelectorAll("input, select, textarea").forEach((field) => {
    field.addEventListener("input", update);
    field.addEventListener("change", update);
  });
  form.querySelectorAll(".color-choice input").forEach((input) => {
    input.addEventListener("change", () => {
      form.querySelectorAll(".color-choice").forEach((choice) => choice.classList.toggle("is-selected", choice.querySelector("input").checked));
      update();
    });
  });
  update();
}

function readCheckpointDraft(form) {
  const formData = new FormData(form);
  return {
    checkpointId: String(formData.get("checkpointId") || ""),
    distanceKm: parseDecimal(formData.get("checkpointDistance")),
    segmentSeconds: readDurationFromForm(formData, "segmentDuration"),
    color: normalizeCheckpointColor(formData.get("checkpointColor"))
  };
}

function renderCheckpointPreview(course, draft) {
  const previous = getPreviousCheckpointForDraft(course, draft);
  const previousDistance = previous ? previous.distanceKm : 0;
  const previousSeconds = previous ? previous.targetSeconds : 0;
  const hasDistance = Number.isFinite(draft.distanceKm);
  const hasTime = Number.isFinite(draft.segmentSeconds);
  const segmentDistance = hasDistance ? draft.distanceKm - previousDistance : null;
  const segmentSeconds = hasTime ? draft.segmentSeconds : null;
  const cumulativeSeconds = hasTime ? previousSeconds + draft.segmentSeconds : null;
  const remainingDistance = hasDistance ? course.distanceKm - draft.distanceKm : null;
  const remainingSeconds = hasTime ? course.targetSeconds - cumulativeSeconds : null;
  const paceRemaining = Number.isFinite(remainingDistance) && Number.isFinite(remainingSeconds) && remainingDistance > 0 && remainingSeconds > 0
    ? remainingSeconds / remainingDistance
    : null;
  const warnings = getCheckpointDraftMessages(course, draft, previous);

  return `
    <div class="preview-header">
      <div>
        <p class="section-kicker">Aperçu automatique</p>
        <h3>Portion définie</h3>
      </div>
      <span class="tag ${warnings.some((item) => item.level === "danger") ? "status-danger" : warnings.length ? "status-warning" : "status-good"}">${warnings.length ? "À vérifier" : "Cohérent"}</span>
    </div>
    <div class="meta-grid">
      <div class="metric"><span>Depuis le point précédent</span><strong>${previous ? escapeHtml(previous.name) : "Départ de course"}</strong></div>
      <div class="metric"><span>Segment actuel</span><strong>${Number.isFinite(segmentDistance) ? formatKm(Math.max(0, segmentDistance)) : "N/A"}</strong></div>
      <div class="metric"><span>Temps segment</span><strong>${Number.isFinite(segmentSeconds) ? formatTime(Math.max(0, segmentSeconds)) : "N/A"}</strong></div>
      <div class="metric"><span>Allure segment</span><strong>${Number.isFinite(segmentDistance) && Number.isFinite(segmentSeconds) && segmentDistance > 0 ? formatPace(segmentSeconds / segmentDistance) : "N/A"}</strong></div>
      <div class="metric"><span>Chrono cumulé estimé</span><strong>${Number.isFinite(cumulativeSeconds) ? formatTime(cumulativeSeconds) : "N/A"}</strong></div>
      <div class="metric"><span>Distance restante</span><strong>${Number.isFinite(remainingDistance) ? formatKm(Math.max(0, remainingDistance)) : "N/A"}</strong></div>
      <div class="metric"><span>Temps restant</span><strong>${Number.isFinite(remainingSeconds) ? formatSignedRemaining(remainingSeconds) : "N/A"}</strong></div>
      <div class="metric"><span>Allure nécessaire ensuite</span><strong>${formatPace(paceRemaining)}</strong></div>
    </div>
    <div class="checkpoint-messages">
      ${warnings.length ? warnings.map((item) => `<p class="inline-message ${item.level}">${escapeHtml(item.text)}</p>`).join("") : `<p class="inline-message good">Ce temps de passage est cohérent avec le plan actuel.</p>`}
    </div>
  `;
}

function getPreviousCheckpointForDraft(course, draft) {
  const others = course.checkpoints
    .filter((checkpoint) => checkpoint.id !== draft.checkpointId)
    .sort(sortByDistance);
  if (!others.length) return null;
  if (!draft.checkpointId) return others[others.length - 1];
  if (!Number.isFinite(draft.distanceKm)) return others[others.length - 1];
  return [...others].reverse().find((checkpoint) => checkpoint.distanceKm < draft.distanceKm) || null;
}

function getNextCheckpointForDraft(course, draft) {
  if (!draft.checkpointId || !Number.isFinite(draft.distanceKm)) return null;
  return course.checkpoints
    .filter((checkpoint) => checkpoint.id !== draft.checkpointId)
    .sort(sortByDistance)
    .find((checkpoint) => checkpoint.distanceKm > draft.distanceKm) || null;
}

function getCheckpointDraftMessages(course, draft, previous = getPreviousCheckpointForDraft(course, draft)) {
  const messages = [];
  const next = getNextCheckpointForDraft(course, draft);
  const cumulativeSeconds = Number.isFinite(draft.targetSeconds)
    ? draft.targetSeconds
    : previous && Number.isFinite(draft.segmentSeconds)
      ? previous.targetSeconds + draft.segmentSeconds
      : Number.isFinite(draft.segmentSeconds)
        ? draft.segmentSeconds
        : null;

  if (!Number.isFinite(draft.distanceKm)) {
    messages.push({ level: "danger", text: "La distance doit être renseignée." });
    return messages;
  }
  if (draft.distanceKm < 0) messages.push({ level: "danger", text: "La distance ne peut pas être négative." });
  if (draft.distanceKm > course.distanceKm + 0.001) messages.push({ level: "danger", text: "Ce checkpoint dépasse la distance totale." });
  if (previous && draft.distanceKm <= previous.distanceKm) messages.push({ level: "danger", text: "La distance doit être supérieure au checkpoint précédent." });
  if (next && draft.distanceKm >= next.distanceKm) messages.push({ level: "danger", text: "La distance doit rester avant le checkpoint suivant." });

  if (!Number.isFinite(draft.segmentSeconds)) {
    messages.push({ level: "danger", text: "Le temps du segment doit être renseigné." });
    return messages;
  }
  const atStart = !previous && draft.distanceKm === 0;
  if (atStart && draft.segmentSeconds !== 0) {
    messages.push({ level: "danger", text: "À 0 km, le chrono de départ doit être à zéro." });
  } else if (!atStart && draft.segmentSeconds <= 0) {
    messages.push({ level: "danger", text: "Le temps du segment doit être supérieur à 0." });
  }
  if (next && Number.isFinite(cumulativeSeconds) && cumulativeSeconds >= next.targetSeconds) messages.push({ level: "danger", text: "Le chrono cumulé doit rester avant le checkpoint suivant." });
  if (Number.isFinite(cumulativeSeconds) && cumulativeSeconds > course.targetSeconds) messages.push({ level: "warning", text: "Le plan dépasse l’objectif chrono." });

  const remainingDistance = course.distanceKm - draft.distanceKm;
  if (remainingDistance > 0.01) messages.push({ level: "info", text: `Il reste encore ${formatKm(remainingDistance)} à planifier.` });
  return messages;
}

function renderSplitCard(course, checkpoint, index) {
  const previous = course.checkpoints[index - 1] || null;
  const split = calculateSplit(previous, checkpoint);
  const zoneClass = `zone-${slug(checkpoint.zoneType)}`;
  const remainingDistance = Math.max(0, course.distanceKm - checkpoint.distanceKm);
  const remainingSeconds = course.targetSeconds - checkpoint.targetSeconds;
  const checkpointColor = normalizeCheckpointColor(checkpoint.color);

  return `
    <article class="card split-card checkpoint-row ${zoneClass}" style="${checkpointColorStyle(checkpointColor)}">
      <div class="card-header">
        <div class="checkpoint-title">
          <span class="checkpoint-number">${index + 1}</span>
          <div>
            <h3>${escapeHtml(checkpoint.name)}</h3>
            <p>${formatKm(checkpoint.distanceKm)} · ${formatTime(checkpoint.targetSeconds)}</p>
          </div>
        </div>
        <div class="tag-row">
          <span class="tag ${zoneTagClass(checkpoint.zoneType)}">${escapeHtml(checkpoint.zoneType)}</span>
        </div>
      </div>
      <div class="checkpoint-segment">
        <p>
          <strong>Segment précédent :</strong>
          ${formatKm(split.distanceKm)} en ${formatTime(split.seconds)} · ${formatPace(split.pace)}
        </p>
        <p><strong>Chrono cumulé :</strong> ${formatTime(checkpoint.targetSeconds)} · Encore ${formatKm(remainingDistance)} à parcourir · ${formatSignedRemaining(remainingSeconds)} avant l’objectif.</p>
      </div>
      <div class="meta-grid">
        <div class="metric"><span>Distance depuis départ</span><strong>${formatKm(checkpoint.distanceKm)}</strong></div>
        <div class="metric"><span>Temps segment</span><strong>${formatTime(split.seconds)}</strong></div>
        <div class="metric"><span>Chrono cumulé</span><strong>${formatTime(checkpoint.targetSeconds)}</strong></div>
        <div class="metric"><span>Allure segment</span><strong>${formatPace(split.pace)}</strong></div>
        <div class="metric"><span>Distance restante</span><strong>${formatKm(remainingDistance)}</strong></div>
      </div>
      ${checkpoint.advice ? `<p class="checkpoint-note">${escapeHtml(checkpoint.advice)}</p>` : ""}
      ${checkpoint.aidSeconds ? `<p class="tag yellow">Ravito max ${checkpoint.aidSeconds} s</p>` : ""}
      <div class="actions two">
        <button class="button secondary" type="button" data-action="edit-checkpoint" data-id="${checkpoint.id}">Modifier</button>
        <button class="button danger" type="button" data-action="delete-checkpoint" data-id="${checkpoint.id}">Supprimer</button>
      </div>
    </article>
  `;
}

function renderSummary(courseId) {
  const course = findCourse(courseId);
  if (!course) return navigateHome();

  setTitle("Résumé");
  course.checkpoints.sort(sortByDistance);
  const metrics = calculateCourseMetrics(course);
  const alert = getLastCheckpointAlert(course);
  const importantZones = course.checkpoints.filter((checkpoint) => ["Ravito", "Zone difficile", "Finish"].includes(checkpoint.zoneType));
  const routeStatus = getRouteDesignStatus(course);
  const splitStatus = getSplitPreparationStatus(course);
  const routeDesign = normalizeRouteDesign(course.routeDesign);
  const completion = getCourseCompletion(course);

  app.innerHTML = `
    ${renderScreenNav(course.id)}
    <section class="stack dashboard-screen">
      <div class="card dashboard-hero">
        <div class="dashboard-title-row">
          <div>
            <p class="section-kicker">Tableau de bord</p>
            <h2>${escapeHtml(course.name)}</h2>
          </div>
          <span class="tag ${completion.readyForLive ? "status-good" : "status-neutral"}">${completion.readyForLive ? "Prêt pour le live" : "Préparation en cours"}</span>
        </div>
        <div class="meta-grid">
          <div class="metric"><span>Distance</span><strong>${formatKm(course.distanceKm)}</strong></div>
          <div class="metric"><span>Objectif</span><strong>${formatTime(course.targetSeconds)}</strong></div>
          <div class="metric"><span>Allure globale</span><strong>${formatPace(metrics.globalPace)}</strong></div>
          <div class="metric"><span>Type</span><strong>${escapeHtml(course.type)}</strong></div>
        </div>
        <div class="course-progress wide" aria-label="Progression de préparation">
          <span style="width: ${completion.percent}%"></span>
        </div>
        ${course.notes ? `<p>${escapeHtml(course.notes)}</p>` : ""}
      </div>
      ${alert ? `<div class="notice warning">${escapeHtml(alert)}</div>` : ""}
      ${renderPreparationChecklist(course, routeStatus, splitStatus)}
      <div class="dashboard-grid">
        <article class="card dashboard-card status-card">
          <div class="card-header">
            <div>
              <p class="section-kicker">Étape 1</p>
              <h2>Parcours</h2>
            </div>
            <span class="tag ${routeStatus.className}">${routeStatus.label}</span>
          </div>
          ${routeStatus.ready ? `
            <p>Parcours rempli · ${routeDesign.points.length} points · ${routeDesign.segments.length} segments.</p>
            <div class="meta-grid">
              <div class="metric"><span>Points</span><strong>${routeDesign.points.length}</strong></div>
              <div class="metric"><span>Segments</span><strong>${routeDesign.segments.length}</strong></div>
            </div>
            <button class="button secondary" type="button" data-route="#route/${course.id}">Modifier le parcours</button>
          ` : `
            <p class="muted-text">Parcours à remplir pour visualiser les repères importants.</p>
            <button class="button" type="button" data-route="#route/${course.id}">Remplir le parcours</button>
          `}
        </article>

        <article class="card dashboard-card status-card">
          <div class="card-header">
            <div>
              <p class="section-kicker">Étape 2</p>
              <h2>Temps de passage</h2>
            </div>
            <span class="tag ${splitStatus.className}">${splitStatus.label}</span>
          </div>
          ${course.checkpoints.length ? `
            <p>Temps de passage remplis · ${course.checkpoints.length} checkpoints.</p>
            <div class="meta-grid">
              <div class="metric"><span>Nombre</span><strong>${course.checkpoints.length}</strong></div>
              <div class="metric"><span>Ravitos prévus</span><strong>${formatShortDuration(metrics.totalAidSeconds)}</strong></div>
            </div>
            <button class="button secondary" type="button" data-route="#splits/${course.id}">Modifier les temps de passage</button>
          ` : `
            <p class="muted-text">Temps de passage à remplir avant le mode live.</p>
            <button class="button" type="button" data-route="#splits/${course.id}">Remplir les temps de passage</button>
          `}
        </article>

        <article class="card dashboard-card status-card">
          <div>
            <p class="section-kicker">Réglages</p>
            <h2>Objectif chrono</h2>
          </div>
          <div class="meta-grid">
            <div class="metric"><span>Chrono</span><strong>${formatTime(course.targetSeconds)}</strong></div>
            <div class="metric"><span>Allure moyenne</span><strong>${formatPace(metrics.globalPace)}</strong></div>
          </div>
          <button class="button secondary" type="button" data-route="#course/${course.id}/edit">Modifier la course</button>
        </article>

        <article class="card dashboard-card status-card live-card">
          <div>
            <p class="section-kicker">Étape 3</p>
            <h2>Course en direct</h2>
          </div>
          <p class="muted-text">${course.checkpoints.length ? "Lance le chrono manuel quand tu es au départ." : "Prépare au moins un temps de passage pour activer le live."}</p>
          <button class="button success" type="button" data-action="start-run" ${course.checkpoints.length ? "" : "disabled"}>Lancer le mode live</button>
        </article>
      </div>
      <div class="card">
        <h2>Zones importantes</h2>
        <div class="tag-row">
          ${importantZones.length ? importantZones.map((checkpoint) => `<span class="tag ${zoneTagClass(checkpoint.zoneType)}">${escapeHtml(checkpoint.name)} · ${escapeHtml(checkpoint.zoneType)}</span>`).join("") : `<span class="tag gray">Aucune zone particulière</span>`}
        </div>
      </div>
      <div class="split-list">
        ${course.checkpoints.length ? course.checkpoints.map((checkpoint, index) => renderSummaryCheckpoint(course, checkpoint, index)).join("") : `<div class="empty">Ajoute tes premiers temps de passage pour préparer la stratégie.</div>`}
      </div>
    </section>
  `;

  const startButton = app.querySelector("[data-action='start-run']");
  if (activeRun && activeRun.status !== "finished") {
    startButton.textContent = activeRun.courseId === course.id ? "Reprendre le live" : "Voir la session active";
    startButton.disabled = false;
    startButton.previousElementSibling.textContent = "Une session est déjà ouverte.";
  }
  startButton.addEventListener("click", () => startRun(course.id));
}

function renderPreparationChecklist(course, routeStatus, splitStatus) {
  const items = [
    {
      label: "Course créée",
      state: "done",
      text: `${formatKm(course.distanceKm)} · objectif ${formatTime(course.targetSeconds)}`
    },
    {
      label: "Parcours dessiné",
      state: routeStatus.ready ? "done" : "todo",
      text: routeStatus.ready ? "Base visuelle prête." : "À dessiner pour mieux visualiser la course."
    },
    {
      label: "Temps de passage préparés",
      state: splitStatus.ready ? "done" : "todo",
      text: splitStatus.ready ? `${course.checkpoints.length} point${course.checkpoints.length > 1 ? "s" : ""} prêt${course.checkpoints.length > 1 ? "s" : ""}.` : "À préparer avant le mode live."
    },
    {
      label: "Prêt pour le live",
      state: splitStatus.ready ? "done" : "locked",
      text: splitStatus.ready ? "Le chrono manuel peut être lancé." : "Disponible après les temps de passage."
    }
  ];

  return `
    <div class="card prep-checklist">
      <div class="section-title compact-title">
        <div>
          <p class="section-kicker">Préparation</p>
          <h2>Avancer dans le bon ordre</h2>
        </div>
      </div>
      <div class="checklist-grid">
        ${items.map(renderChecklistItem).join("")}
      </div>
    </div>
  `;
}

function renderChecklistItem(item) {
  const label = item.state === "done" ? "Terminé" : item.state === "locked" ? "Bloqué" : "À faire";
  return `
    <div class="checklist-item is-${item.state}">
      <span class="check-dot"></span>
      <div>
        <strong>${escapeHtml(item.label)}</strong>
        <small>${escapeHtml(label)} · ${escapeHtml(item.text)}</small>
      </div>
    </div>
  `;
}

function renderSummaryCheckpoint(course, checkpoint, index) {
  const split = calculateSplit(course.checkpoints[index - 1] || null, checkpoint);
  return `
    <article class="card split-card zone-${slug(checkpoint.zoneType)}" style="${checkpointColorStyle(checkpoint.color)}">
      <h3>${escapeHtml(checkpoint.name)}</h3>
      <div class="tag-row">
        <span class="tag">${formatKm(checkpoint.distanceKm)}</span>
        <span class="tag">Cumul ${formatTime(checkpoint.targetSeconds)}</span>
        <span class="tag">Segment ${formatTime(split.seconds)}</span>
        <span class="tag ${zoneTagClass(checkpoint.zoneType)}">${escapeHtml(checkpoint.zoneType)}</span>
        <span class="tag gray">${formatPace(split.pace)}</span>
      </div>
      ${checkpoint.advice ? `<p>${escapeHtml(checkpoint.advice)}</p>` : ""}
    </article>
  `;
}

function renderRouteEditor(courseId) {
  const course = findCourse(courseId);
  if (!course) return navigateHome();

  setTitle("Dessiner le parcours");
  course.routeDesign = normalizeRouteDesign(course.routeDesign);
  let draft = structuredCloneSafe(course.routeDesign);
  let segmentMode = "line";
  let draggedPointId = null;
  let didDragPoint = false;
  routeEditorDirty = false;

  app.innerHTML = `
    ${renderScreenNav(course.id)}
    <section class="stack route-editor">
      <div class="card route-editor-header">
        <div>
          <p class="section-kicker">Parcours</p>
          <h2>${escapeHtml(course.name)}</h2>
          <p class="muted-text">Clique sur la zone pour placer des points. Chaque nouveau point sera relié au précédent.</p>
        </div>
        <button class="button secondary" type="button" data-route="#summary/${course.id}">Retour vers la course</button>
      </div>
      <div class="card route-tools toolbar route-toolbar">
        <div class="route-status-row">
          <strong id="route-mode-label">Mode actuel : Ligne droite</strong>
          <span id="route-count" class="tag gray">0 point · 0 segment</span>
        </div>
        <div class="actions two">
          <button class="button" type="button" data-mode="line">Ligne droite</button>
          <button class="button secondary" type="button" data-mode="curve">Courbe</button>
        </div>
        <div class="actions three">
          <button class="button secondary" type="button" data-action="undo-route-point">Annuler le dernier point</button>
          <button class="button danger secondary-danger" type="button" data-action="reset-route">Réinitialiser le parcours</button>
          <button class="button success" type="button" data-action="save-route">Sauvegarder</button>
        </div>
        <p id="route-save-status" class="route-save-status">Tout est sauvegardé.</p>
      </div>
      <div class="route-canvas-wrap">
        <svg id="route-canvas" class="route-canvas" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Zone de dessin du parcours"></svg>
      </div>
    </section>
  `;

  const svg = app.querySelector("#route-canvas");
  const status = app.querySelector("#route-save-status");
  const modeLabel = app.querySelector("#route-mode-label");
  const countLabel = app.querySelector("#route-count");
  const modeButtons = Array.from(app.querySelectorAll("[data-mode]"));

  function setMode(mode) {
    segmentMode = mode;
    modeButtons.forEach((button) => {
      const active = button.dataset.mode === mode;
      button.classList.toggle("is-active", active);
      button.classList.toggle("secondary", !active);
    });
    modeLabel.textContent = `Mode actuel : ${mode === "curve" ? "Courbe" : "Ligne droite"}`;
  }

  function renderDraft() {
    countLabel.textContent = `${draft.points.length} ${draft.points.length > 1 ? "points" : "point"} · ${draft.segments.length} ${draft.segments.length > 1 ? "segments" : "segment"}`;
    const hint = getRouteEditorHint(draft);
    svg.innerHTML = `
      <defs>
        <pattern id="route-grid" width="5" height="5" patternUnits="userSpaceOnUse">
          <path d="M 5 0 L 0 0 0 5" fill="none" stroke="rgba(36,54,75,0.14)" stroke-width="0.22"/>
        </pattern>
      </defs>
      <rect width="100" height="100" fill="url(#route-grid)"></rect>
      ${hint ? `<text class="route-empty-hint" x="50" y="50">${hint}</text>` : ""}
      ${draft.segments.map((segment) => renderRouteSegmentSvg(draft, segment)).join("")}
      ${draft.points.map((point, index) => `
        <g class="route-point-group" data-point-id="${point.id}">
          <circle class="route-point ${index === 0 ? "is-start" : ""} ${index === draft.points.length - 1 ? "is-finish" : ""}" cx="${point.x}" cy="${point.y}" r="2.5"></circle>
          <text class="route-point-label" x="${point.x}" y="${Math.max(4, point.y - 4)}">${escapeHtml(getRoutePointLabel(index, draft.points.length))}</text>
        </g>
      `).join("")}
    `;

    svg.querySelectorAll("[data-point-id]").forEach((node) => {
      node.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        draggedPointId = node.dataset.pointId;
        didDragPoint = false;
        svg.setPointerCapture(event.pointerId);
      });
    });
  }

  function markRouteDirty(message = "Modifications non sauvegardées.") {
    routeEditorDirty = true;
    status.textContent = message;
    status.classList.add("is-dirty");
  }

  function addPoint(event) {
    if (didDragPoint) {
      didDragPoint = false;
      return;
    }
    if (draggedPointId || event.target.closest("[data-point-id]")) return;
    const position = getSvgPoint(svg, event);
    const point = {
      id: uid(),
      x: position.x,
      y: position.y
    };
    const previous = draft.points[draft.points.length - 1];
    draft.points.push(point);
    if (previous) {
      draft.segments.push(createRouteSegment(previous, point, segmentMode));
    }
    markRouteDirty();
    renderDraft();
  }

  svg.addEventListener("click", addPoint);
  svg.addEventListener("pointermove", (event) => {
    if (!draggedPointId) return;
    const point = draft.points.find((item) => item.id === draggedPointId);
    if (!point) return;
    const position = getSvgPoint(svg, event);
    point.x = position.x;
    point.y = position.y;
    didDragPoint = true;
    markRouteDirty();
    renderDraft();
  });
  svg.addEventListener("pointerup", () => {
    draggedPointId = null;
  });
  svg.addEventListener("pointercancel", () => {
    draggedPointId = null;
  });

  modeButtons.forEach((button) => button.addEventListener("click", () => setMode(button.dataset.mode)));
  app.querySelector("[data-action='undo-route-point']").addEventListener("click", () => {
    if (!draft.points.length) return;
    const removed = draft.points.pop();
    draft.segments = draft.segments.filter((segment) => segment.from !== removed.id && segment.to !== removed.id);
    markRouteDirty("Dernier point annulé. Pense à sauvegarder.");
    renderDraft();
  });
  app.querySelector("[data-action='reset-route']").addEventListener("click", () => {
    confirmDialog("Réinitialiser le dessin du parcours ?", () => {
      draft = createEmptyRouteDesign();
      markRouteDirty("Parcours réinitialisé. Pense à sauvegarder.");
      renderDraft();
    });
  });
  app.querySelector("[data-action='save-route']").addEventListener("click", () => {
    course.routeDesign = normalizeRouteDesign(draft);
    course.updatedAt = new Date().toISOString();
    saveCourses();
    draft = structuredCloneSafe(course.routeDesign);
    routeEditorDirty = false;
    status.textContent = "Parcours sauvegardé.";
    status.classList.remove("is-dirty");
    showToast("Parcours sauvegardé", "success");
    renderDraft();
    window.setTimeout(() => {
      if (!routeEditorDirty) status.textContent = "Tout est sauvegardé.";
    }, 1400);
  });

  setMode(segmentMode);
  renderDraft();
}

function getRouteEditorHint(draft) {
  if (!draft.points.length) return "Commence par cliquer ici pour placer le départ.";
  if (draft.points.length === 1) return "Ajoute un deuxième point pour créer ton premier segment.";
  return "";
}

function getRoutePointLabel(index, total) {
  if (index === 0) return "Départ";
  if (index === total - 1) return "Arrivée";
  return String(index + 1);
}

function renderRouteSegmentSvg(routeDesign, segment) {
  const from = routeDesign.points.find((point) => point.id === segment.from);
  const to = routeDesign.points.find((point) => point.id === segment.to);
  if (!from || !to) return "";

  if (segment.shape === "curve") {
    return `<path class="route-segment route-segment-curve" d="M ${from.x} ${from.y} Q ${segment.controlX} ${segment.controlY} ${to.x} ${to.y}"></path>`;
  }

  return `<line class="route-segment" x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}"></line>`;
}

function createRouteSegment(from, to, shape) {
  const segment = {
    id: uid(),
    from: from.id,
    to: to.id,
    shape: shape === "curve" ? "curve" : "line",
    controlX: null,
    controlY: null
  };

  if (segment.shape === "curve") {
    segment.controlX = clampRouteCoord((from.x + to.x) / 2);
    segment.controlY = clampRouteCoord(((from.y + to.y) / 2) - 10);
  }

  return segment;
}

function getSvgPoint(svg, event) {
  const rect = svg.getBoundingClientRect();
  return {
    x: clampRouteCoord(((event.clientX - rect.left) / rect.width) * 100),
    y: clampRouteCoord(((event.clientY - rect.top) / rect.height) * 100)
  };
}

// Le plan de la session reste stable même si la course est modifiée depuis le menu.
function getRunCourse() {
  if (!activeRun) return null;
  if (!activeRun.plan) {
    const course = findCourse(activeRun.courseId);
    if (!course) return null;
    const { name, distanceKm, targetSeconds } = course;
    const checkpoints = structuredCloneSafe(course.checkpoints).sort(sortByDistance);
    if (checkpoints.at(-1)?.distanceKm < distanceKm) {
      checkpoints.push({
        id: uid(), name: "Arrivée", distanceKm, targetSeconds,
        zoneType: "Finish", color: "#b88a12"
      });
    }
    activeRun.plan = { name, distanceKm, targetSeconds, checkpoints };
  }
  return activeRun.plan;
}

function startRun(courseId) {
  if (activeRun && activeRun.status !== "finished") {
    location.hash = activeRun.courseId === courseId ? "#live" : "#resume";
    return;
  }
  const course = findCourse(courseId);
  if (!course || course.checkpoints.length === 0) {
    showModal("Ajoutez au moins un temps de passage avant de lancer la course.");
    return;
  }

  course.checkpoints.sort(sortByDistance);
  const now = Date.now();
  const first = course.checkpoints[0];
  const hasAutomaticStart = isAutomaticStartCheckpoint(first);

  activeRun = {
    id: uid(),
    courseId,
    status: "running",
    startTimestamp: now,
    pausedDuration: 0,
    pauseStartedAt: null,
    currentIndex: hasAutomaticStart ? 1 : 0,
    currentDistanceKm: hasAutomaticStart ? first.distanceKm : 0,
    lastCheckpointIndex: hasAutomaticStart ? 0 : -1,
    history: hasAutomaticStart ? [createHistoryEntry(first, 0, now)] : [],
    finishedAt: null,
    finalElapsedSeconds: null
  };

  getRunCourse();
  saveActiveRun();
  location.hash = "#live";
}

function isAutomaticStartCheckpoint(checkpoint) {
  return Boolean(
    checkpoint &&
    Math.abs(Number(checkpoint.distanceKm) || 0) < 0.001 &&
    Number(checkpoint.targetSeconds) === 0
  );
}

function createHistoryEntry(checkpoint, actualSeconds, timestamp = Date.now()) {
  const diffSeconds = actualSeconds - checkpoint.targetSeconds;
  const status = getStatus(diffSeconds);

  return {
    checkpointId: checkpoint.id,
    name: checkpoint.name,
    distanceKm: checkpoint.distanceKm,
    targetSeconds: checkpoint.targetSeconds,
    actualSeconds,
    diffSeconds,
    statusClass: status.className,
    passedAt: new Date(timestamp).toISOString()
  };
}

function renderLive() {
  const course = getRunCourse();
  if (!course) return navigateHome();
  if (activeRun.status === "finished") {
    location.hash = `#report/${activeRun.id}`;
    return;
  }

  setTitle("Course en direct");
  document.querySelector("#toast-container")?.replaceChildren();
  app.innerHTML = `
    <section class="live-panel">
      <header class="race-clock">
        <div class="race-row">
          <h2>${escapeHtml(course.name)}</h2>
          <span id="run-state" class="run-state"></span>
        </div>
        <strong id="timer-value" class="timer-value" role="timer">00:00:00</strong>
        <div class="race-row race-progress">
          <span id="distance-readout"></span>
          <span id="goal-readout"></span>
        </div>
        <div class="race-track" aria-hidden="true">
          <div id="distance-fill"></div>
          ${course.checkpoints.map(point => `<i style="left:${clampPercent(100 * point.distanceKm / course.distanceKm)}%;background:${normalizeCheckpointColor(point.color)}"></i>`).join("")}
        </div>
      </header>

      <div id="aid-budget"></div>
      <div id="live-point"></div>
      <div class="race-actions">
        <button class="button success primary-live-button" type="button" data-action="pass-checkpoint">Point passé</button>
        <button class="button secondary" type="button" data-action="toggle-pause">Pause</button>
      </div>
      <div id="last-passage" role="status"></div>
      <section class="gps-controls" aria-label="Suivi GPS">
        <div class="race-row"><strong id="gps-status" role="status"></strong>
          <button class="button secondary" type="button" data-action="gps" aria-pressed="false">Activer le GPS</button>
        </div>
        <div class="gps-metrics" id="gps-metrics">
          <div><small>Distance GPS enregistrée</small><b id="gps-distance"></b></div>
          <div><small id="gps-pace-label"></small><b id="gps-pace"></b><small id="gps-comparison"></small></div>
        </div>
        <small>Écran actif uniquement. Les passages restent manuels.</small>
      </section>
      <details class="live-extra">
        <summary>Distance estimée <span id="manual-distance-value"></span></summary>
        <div class="actions four distance-actions">
          <button class="button secondary" type="button" data-action="adjust-distance" data-delta="0.1">+0,1 km</button>
          <button class="button secondary" type="button" data-action="adjust-distance" data-delta="0.5">+0,5 km</button>
          <button class="button secondary" type="button" data-action="edit-distance">Modifier</button>
          <button class="button secondary" type="button" data-action="snap-distance">Recaler</button>
        </div>
      </details>
      <details class="live-extra">
        <summary>Allures et objectif</summary>
        <div class="meta-grid">
          <div class="metric"><span>Allure jusqu’au point</span><strong id="point-pace"></strong></div>
          <div class="metric"><span>Allure jusqu’à l’arrivée</span><strong id="goal-pace"></strong></div>
          <div class="metric"><span>Distance restante</span><strong id="distance-left"></strong></div>
          <div class="metric"><span>Objectif</span><strong>${formatTime(course.targetSeconds)}</strong></div>
        </div>
        <p id="live-next"></p>
      </details>
      <details class="live-extra">
        <summary>Historique des passages</summary>
        <div id="live-history" class="history-list"></div>
      </details>
      <p class="wake-note">Si l’écran se verrouille, le chrono restera correct à la reprise.</p>
      <button class="button ghost reset-live" type="button" data-action="reset-run">Réinitialiser la session</button>
      <button class="button secondary" type="button" data-action="leave-live-menu">Revenir au menu</button>
    </section>
  `;

  const bind = (action, handler) => app.querySelector(`[data-action="${action}"]`).addEventListener("click", handler);
  bind("pass-checkpoint", passCheckpoint);
  bind("toggle-pause", togglePause);
  bind("reset-run", confirmResetRun);
  bind("leave-live-menu", confirmLeaveLiveToMenu);
  bind("edit-distance", editManualDistance);
  bind("snap-distance", snapDistanceToLastCheckpoint);
  bind("gps", toggleGps);
  app.querySelectorAll("[data-action='adjust-distance']").forEach(button => {
    button.addEventListener("click", () => adjustManualDistance(Number(button.dataset.delta)));
  });

  updateLiveView();
  liveTick = window.setInterval(updateLiveView, 500);
  requestWakeLock();
}

function renderLivePoint(course, point, last) {
  const mood = getSegmentMood(point);
  const next = course.checkpoints[activeRun.currentIndex + 1];
  const start = isAutomaticStartCheckpoint(course.checkpoints[0]) ? 1 : 0;
  const number = activeRun.currentIndex + 1 - start;
  const count = course.checkpoints.length - start;
  app.className = `app-shell live-${mood.className}`;
  const panel = app.querySelector("#live-point");
  panel.dataset.point = point.id;
  panel.innerHTML = `
    <article class="race-point" style="${checkpointColorStyle(point.color)}">
      <div class="race-row">
        <span class="point-number">${next ? "Passage" : "Arrivée"} ${number} / ${count}</span>
        <strong>${formatKm(point.distanceKm)}</strong>
      </div>
      <h2 aria-live="polite">${escapeHtml(point.name)}</h2>
      <div class="point-times">
        <div><span>Chrono cible</span><strong>${formatTime(point.targetSeconds)}</strong></div>
        <div id="point-budget"><span></span><strong></strong></div>
      </div>
      <div class="race-advice">
        <strong>${escapeHtml(point.zoneType || mood.label)}${point.aidSeconds ? ` · Arrêt max. ${point.aidSeconds} s` : ""}</strong>
        <p>${escapeHtml(point.advice || point.strategy || mood.message)}</p>
      </div>
    </article>
  `;
  app.querySelector("#live-next").textContent = next
    ? `Après ce point : ${next.name} à ${formatKm(next.distanceKm)}.` : "Dernier point avant le bilan.";
  const passage = app.querySelector("#last-passage");
  passage.innerHTML = last && number > 1 ? `
    <div>
      <strong>${escapeHtml(last.name)} · ${formatTime(last.actualSeconds)}</strong>
      <span class="diff ${diffClass(last.diffSeconds)}">${formatDiff(last.diffSeconds)}</span>
    </div>
    <button type="button" class="button ghost" data-action="undo-pass" aria-label="Annuler le dernier passage">Annuler</button>
  ` : "";
  passage.querySelector("button")?.addEventListener("click", () => {
    confirmDialog(`Annuler le passage « ${last.name} » ? Le chrono continue.`, undoLastPassage);
  });
  app.querySelector("#live-history").innerHTML = activeRun.history.length
    ? activeRun.history.slice().reverse().map(renderHistoryItem).join("")
    : "<p>Aucun passage enregistré.</p>";
}

function passageLocked(last) {
  return last?.distanceBeforeKm != null && Date.now() - Date.parse(last.passedAt) < 1500;
}

function updateLiveView() {
  const panel = app.querySelector("#live-point");
  const course = getRunCourse();
  if (!panel || !course || activeRun.status === "finished") return;
  const point = course.checkpoints[activeRun.currentIndex];
  if (!point) return;
  const last = activeRun.history.at(-1);
  // Conserver le focus et les boutons entre deux rafraîchissements du chrono.
  if (panel.dataset.point !== point.id) renderLivePoint(course, point, last);
  const elapsed = getElapsedSeconds(activeRun);
  const m = calculateLiveMetrics(course, activeRun, elapsed);
  const paused = activeRun.status === "paused";
  const put = (selector, value) => {
    const element = app.querySelector(selector);
    if (element.textContent !== value) element.textContent = value;
  };
  put("#timer-value", formatTime(elapsed));
  put("#aid-budget", m.aidRemaining === null ? "" : m.aidRemaining > 0
    ? `Ravito · encore ${m.aidRemaining} s` : "Ravito · temps prévu écoulé");
  app.querySelector("#timer-value").classList.toggle("long-time", elapsed >= 360000);
  put("#run-state", paused ? "En pause" : "En direct");
  app.querySelector(".race-clock").classList.toggle("paused", paused);
  put("#distance-readout", `${formatKm(m.currentDistanceKm)} / ${formatKm(course.distanceKm)}`);
  put("#goal-readout", `${m.targetRemaining < 0 ? "Dépassé de" : "Reste"} ${formatTime(Math.abs(m.targetRemaining))}`);
  app.querySelector("#distance-fill").style.width = `${clampPercent(100 * m.currentDistanceKm / course.distanceKm)}%`;
  put("#point-budget span", m.checkpointRemaining < 0 ? "Cible dépassée de" : "Temps disponible");
  put("#point-budget strong", formatTime(Math.abs(m.checkpointRemaining)));
  app.querySelector("#point-budget").className = m.checkpointRemaining < -180 ? "late" : m.checkpointRemaining < 0 ? "behind" : "";
  put("#point-pace", formatPace(m.paceToCheckpoint));
  put("#goal-pace", formatPace(m.paceRemaining));
  put("#distance-left", formatKm(m.distanceRemaining));
  put("#manual-distance-value", `${gpsWatch !== null ? "GPS" : "Manuel"} · ${formatKm(m.checkpointDistance)} avant le point`);

  const recent = passageLocked(last);
  const button = app.querySelector("[data-action='pass-checkpoint']");
  button.disabled = paused || recent;
  put("[data-action='pass-checkpoint']", recent ? "Point validé" : course.checkpoints.at(-1) === point ? "Valider l’arrivée" : "Point passé");
  put("[data-action='toggle-pause']", paused ? "Reprendre" : "Pause");
  const gpsButton = app.querySelector("[data-action='gps']");
  gpsButton.disabled = paused || !navigator.geolocation;
  gpsButton.setAttribute("aria-pressed", String(gpsWatch !== null));
  put("[data-action='gps']", gpsWatch !== null ? "Désactiver le GPS" : "Activer le GPS");
  const motion = gpsMotion();
  put("#gps-status", motion);
  app.querySelector(".gps-controls").classList.toggle("gps-moving", motion === "En mouvement");
  app.querySelector("#gps-metrics").hidden = gpsWatch === null && !activeRun.gpsMeters;
  put("#gps-distance", activeRun.gpsMeters < 1000 ? Math.floor(activeRun.gpsMeters) + " m" :
    (activeRun.gpsMeters / 1000).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " km");
  const pace = getGpsPace();
  put("#gps-pace-label", pace?.full ? "Dernier km GPS" : pace ? "Allure sur " + Math.floor(pace.meters) + " m" :
    activeRun.gpsLastKmSeconds ? "Dernier km mesuré" : "Allure GPS dès 100 m");
  put("#gps-pace", pace || activeRun.gpsLastKmSeconds ? formatPace(pace?.seconds ?? activeRun.gpsLastKmSeconds) : "—");
  const delta = pace ? Math.round(pace.seconds - course.targetSeconds / course.distanceKm) : null;
  put("#gps-comparison", delta === null ? "" : delta === 0 ? "À l’allure cible" :
    `${Math.abs(delta)} s/km ${delta < 0 ? "plus vite" : "plus lentement"} que l’objectif`);
}

function passCheckpoint() {
  if (activeRun?.status !== "running") return;
  const course = getRunCourse();
  const checkpoint = course?.checkpoints[activeRun.currentIndex];
  const last = activeRun.history.at(-1);
  const now = Date.now();
  if (!checkpoint || passageLocked(last)) return;

  const actualSeconds = getElapsedSeconds(activeRun);
  const entry = createHistoryEntry(checkpoint, actualSeconds, now);
  entry.distanceBeforeKm = activeRun.currentDistanceKm;
  activeRun.history.push(entry);
  gpsCourseRebased = true;
  activeRun.currentDistanceKm = checkpoint.distanceKm;
  activeRun.lastCheckpointIndex = activeRun.currentIndex;
  activeRun.currentIndex += 1;
  if (activeRun.currentIndex === course.checkpoints.length) {
    activeRun.finalElapsedSeconds = actualSeconds;
    activeRun.finishedAt = now;
    activeRun.status = "finished";
    stopGps();
  }
  saveActiveRun();
  if (activeRun.finishedAt) {
    location.hash = `#report/${activeRun.id}`;
  } else {
    updateLiveView();
    resetScrollToTop();
  }
}

function undoLastPassage() {
  const entry = activeRun?.history.at(-1);
  if (!entry || isAutomaticStartCheckpoint(entry)) return;
  activeRun.history.pop();
  activeRun.currentIndex -= 1;
  activeRun.lastCheckpointIndex = activeRun.currentIndex - 1;
  activeRun.currentDistanceKm = entry.distanceBeforeKm ?? activeRun.history.at(-1)?.distanceKm ?? 0;
  gpsCourseRebased = true;
  if (activeRun.status === "finished") {
    activeRun.status = "running";
    activeRun.finishedAt = null;
    activeRun.finalElapsedSeconds = null;
    location.hash = "#live";
  }
  saveActiveRun();
  updateLiveView();
}

function stopGps() {
  gpsGeneration++;
  if (gpsWatch !== null) {
    navigator.geolocation.clearWatch(gpsWatch);
    gpsMessage = "GPS arrêté. Distance manuelle.";
  }
  gpsWatch = null;
  gpsAnchor = null;
  gpsWindow = [];
  gpsLastFix = gpsLastMove = 0;
}

function gpsMotion() {
  if (!navigator.geolocation) return "GPS indisponible";
  if (gpsMessage) return gpsMessage;
  if (gpsWatch === null) return "GPS désactivé";
  if (!gpsLastFix) return "Recherche du signal…";
  if (Date.now() - gpsLastFix > 30000) return "Signal en attente";
  return gpsLastMove && Date.now() - gpsLastMove < 15000 ? "En mouvement" : "Pas de mouvement détecté";
}

// Interpole le début du dernier kilomètre au lieu de prendre la vitesse du dernier fix.
function getGpsPace() {
  if (gpsWindow.length < 2) return null;
  const last = gpsWindow.at(-1);
  const [first, next] = gpsWindow;
  const traveled = last.meters - first.meters;
  if (traveled < 100) return null;
  const meters = Math.min(1000, traveled);
  const fraction = (traveled - meters) / (next.meters - first.meters);
  const start = first.timestamp + fraction * (next.timestamp - first.timestamp);
  return { meters, seconds: (last.timestamp - start) / meters, full: traveled >= 1000 };
}

function toggleGps() {
  if (gpsWatch !== null) {
    stopGps();
  } else if (navigator.geolocation && activeRun?.status === "running") {
    const generation = ++gpsGeneration;
    gpsMessage = "Recherche du signal…";
    const failed = (error) => {
      if (generation !== gpsGeneration) return;
      if (error?.code === 2 || error?.code === 3) {
        gpsMessage = "Signal en attente";
        gpsAnchor = null;
      } else {
        stopGps();
        gpsMessage = "GPS indisponible. Distance manuelle.";
      }
      updateLiveView();
    };
    try {
      gpsWatch = navigator.geolocation.watchPosition(position => {
        if (generation !== gpsGeneration || activeRun?.status !== "running") return;
        trackDistance(position);
        updateLiveView();
      }, failed, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
    } catch {
      failed();
    }
  }
  updateLiveView();
}

// Distance locale approximative sur de très petits déplacements. Aucun tracé stocké.
function trackDistance({ coords, timestamp }) {
  const { latitude, longitude, accuracy } = coords;
  if (![latitude, longitude, accuracy, timestamp].every(Number.isFinite) ||
      accuracy <= 0 || accuracy > 25 || Math.abs(Date.now() - timestamp) > 10000) {
    gpsMessage = "Signal imprécis. Distance inchangée.";
    return;
  }
  const previous = gpsAnchor;
  const point = { latitude, longitude, accuracy, timestamp };
  if (timestamp <= gpsLastFix) return;
  gpsMessage = "";
  if (!previous || timestamp - gpsLastFix > 30000) {
    gpsAnchor = point;
    gpsCourseRebased = false;
    gpsLastFix = timestamp;
    gpsLastMove = 0;
    gpsWindow = [{ meters: activeRun.gpsMeters, timestamp }];
    return;
  }
  const seconds = (timestamp - previous.timestamp) / 1000;
  const east = (longitude - previous.longitude) * Math.cos(latitude * Math.PI / 180);
  const meters = Math.hypot(east, latitude - previous.latitude) * 111195;
  if (meters < Math.max(6, accuracy, previous.accuracy)) {
    gpsLastFix = timestamp;
    return;
  }
  if (meters / seconds > 10) {
    gpsMessage = "Signal instable. Distance inchangée.";
    return;
  }
  gpsAnchor = point;
  gpsLastFix = gpsLastMove = timestamp;
  activeRun.gpsMeters += meters;
  gpsWindow.push({ meters: activeRun.gpsMeters, timestamp });
  while (gpsWindow.length > 2 && gpsWindow[1].meters <= activeRun.gpsMeters - 1000) gpsWindow.shift();
  const pace = getGpsPace();
  if (pace?.full) activeRun.gpsLastKmSeconds = pace.seconds;
  // Un recalage manuel peut tomber entre deux mesures. Ne pas recompter cette portion.
  if (!gpsCourseRebased) {
    activeRun.currentDistanceKm = Math.min(getRunCourse().distanceKm, activeRun.currentDistanceKm + meters / 1000);
  }
  gpsCourseRebased = false;
  saveActiveRun();
}

function adjustManualDistance(deltaKm) {
  const course = getRunCourse();
  gpsCourseRebased = true;
  if (!activeRun || !course) return;

  activeRun.currentDistanceKm = clampManualDistance(
    course,
    (Number(activeRun.currentDistanceKm) || 0) + deltaKm
  );
  saveActiveRun();
  updateLiveView();
}

function editManualDistance() {
  const course = getRunCourse();
  if (!activeRun || !course || typeof window.prompt !== "function") return;

  const value = window.prompt("Distance estimée en km", String(activeRun.currentDistanceKm ?? 0));
  if (value === null) return;

  const parsed = parseDecimal(value);
  if (!Number.isFinite(parsed)) {
    showModal("Distance invalide.");
    return;
  }

  gpsCourseRebased = true;
  activeRun.currentDistanceKm = clampManualDistance(course, parsed);
  saveActiveRun();
  updateLiveView();
}

function snapDistanceToLastCheckpoint() {
  const course = getRunCourse();
  gpsCourseRebased = true;
  if (!activeRun || !course) return;

  activeRun.currentDistanceKm = getLastValidatedDistance(course, activeRun);
  saveActiveRun();
  updateLiveView();
}

function togglePause() {
  if (!activeRun || activeRun.status === "finished") return;

  if (activeRun.status === "paused") {
    activeRun.pausedDuration += Date.now() - activeRun.pauseStartedAt;
    activeRun.pauseStartedAt = null;
    activeRun.status = "running";
  } else {
    stopGps();
    activeRun.pauseStartedAt = Date.now();
    activeRun.status = "paused";
  }

  saveActiveRun();
  updateLiveView();
}



function confirmResetRun() {
  confirmDialog("Réinitialiser la course active ? L’historique live sera effacé.", () => {
    activeRun = null;
    saveActiveRun();
    location.hash = "#home";
  });
}

function renderReport() {
  const course = getRunCourse();
  if (activeRun && activeRun.status !== "finished") {
    location.hash = "#live";
    return;
  }
  if (!activeRun || !course) {
    return navigateHome();
  }

  stopLiveTick();
  setTitle("Bilan");

  const finalSeconds = activeRun.finalElapsedSeconds ?? getElapsedSeconds(activeRun);
  const finalDiff = finalSeconds - course.targetSeconds;
  const report = calculateReport(activeRun.history);

  app.innerHTML = `
    ${renderScreenNav(activeRun.courseId)}
    <section class="stack">
      <div class="card">
        <h2>${escapeHtml(course.name)}</h2>
        <div class="meta-grid">
          <div class="metric"><span>Temps final</span><strong>${formatTime(finalSeconds)}</strong></div>
          <div class="metric"><span>Objectif</span><strong>${formatTime(course.targetSeconds)}</strong></div>
          <div class="metric"><span>Écart final</span><strong>${formatDiff(finalDiff)}</strong></div>
          <div class="metric"><span>Distance totale</span><strong>${formatKm(course.distanceKm)}</strong></div>
          <div class="metric"><span>Passages</span><strong>${activeRun.history.length}</strong></div>
        </div>
      </div>
      <div class="card">
        <h2>Résumé</h2>
        <div class="meta-grid">
          <div class="metric"><span>Meilleur split</span><strong>${escapeHtml(report.bestSplit)}</strong></div>
          <div class="metric"><span>Plus gros retard</span><strong>${escapeHtml(report.biggestDelay)}</strong></div>
          <div class="metric"><span>Temps perdu</span><strong>${escapeHtml(report.hardestCheckpoint)}</strong></div>
          <div class="metric"><span>Régularité</span><strong>${escapeHtml(report.regularity)}</strong></div>
        </div>
      </div>
      <div class="history-list">
        ${activeRun.history.length ? activeRun.history.map(renderReportItem).join("") : `<div class="empty">Aucun temps de passage validé.</div>`}
      </div>
      <div class="actions two">
        <button class="button secondary" type="button" data-route="#home">Accueil</button>
        <button class="button danger" type="button" data-action="clear-report">Fermer le bilan</button>
      </div>
    </section>
  `;

  if (activeRun.history.at(-1)?.distanceBeforeKm != null) {
    const undo = document.createElement("button");
    undo.className = "button secondary";
    undo.textContent = "Annuler l’arrivée";
    undo.addEventListener("click", () => confirmDialog("Annuler le dernier passage et reprendre le chrono, temps écoulé inclus ?", undoLastPassage));
    app.querySelector(".card").after(undo);
  }
  app.querySelector("[data-action='clear-report']").addEventListener("click", () => {
    activeRun = null;
    saveActiveRun();
    location.hash = "#home";
  });
}

function renderHistoryItem(item) {
  return `
    <div class="history-item">
      <strong>${escapeHtml(item.name)}</strong>
      <span class="diff ${diffClass(item.diffSeconds)}">${formatDiff(item.diffSeconds)}</span>
      <span>${formatKm(item.distanceKm)} · cible ${formatTime(item.targetSeconds)}</span>
      <span>réel ${formatTime(item.actualSeconds)}</span>
    </div>
  `;
}



function renderReportItem(item) {
  return `
    <article class="card">
      <h3>${escapeHtml(item.name)}</h3>
      <div class="meta-grid">
        <div class="metric"><span>Distance</span><strong>${formatKm(item.distanceKm)}</strong></div>
        <div class="metric"><span>Cible</span><strong>${formatTime(item.targetSeconds)}</strong></div>
        <div class="metric"><span>Réel</span><strong>${formatTime(item.actualSeconds)}</strong></div>
        <div class="metric"><span>Écart</span><strong class="diff ${diffClass(item.diffSeconds)}">${formatDiff(item.diffSeconds)}</strong></div>
      </div>
    </article>
  `;
}

function renderScreenNav(courseId = null) {
  const items = [
      { label: "Accueil", route: "#home" }
  ];

  if (courseId) {
    items.push(
      { label: "Course", route: `#course/${courseId}/edit` },
      { label: "Passages", route: `#splits/${courseId}` },
      { label: "Résumé", route: `#summary/${courseId}` },
      { label: "Parcours", route: `#route/${courseId}` }
    );
  }

  if (activeRun && activeRun.status !== "finished") {
    items.push({ label: "Live", route: "#live" });
  }

  if (activeRun && activeRun.status === "finished") {
    items.push({ label: "Bilan", route: `#report/${activeRun.id}` });
  }

  return `
    <nav class="screen-nav" aria-label="Navigation de l’application">
      ${items.map((item) => `<button class="button secondary" type="button" data-route="${item.route}">${item.label}</button>`).join("")}
    </nav>
  `;
}

function duplicateCourse(courseId) {
  const original = findCourse(courseId);
  if (!original) return;

  const now = new Date().toISOString();
  const copy = structuredCloneSafe(original);
  copy.id = uid();
  copy.name = `${original.name} copie`;
  copy.createdAt = now;
  copy.updatedAt = now;
  copy.checkpoints = copy.checkpoints.map((checkpoint) => ({ ...checkpoint, id: uid() }));
  courses.push(copy);
  saveCourses();
  showToast("Course dupliquée", "success");
  renderHome();
}

function confirmDeleteCourse(courseId) {
  const course = findCourse(courseId);
  if (!course) return;

  confirmDialog(`Supprimer "${course.name}" ? Cette action est définitive.`, () => {
    courses = courses.filter((item) => item.id !== courseId);
    if (activeRun && activeRun.courseId === courseId) {
      activeRun = null;
      saveActiveRun();
    }
    saveCourses();
    showToast("Course supprimée", "success");
    renderHome();
  });
}

function confirmDeleteCheckpoint(courseId, checkpointId) {
  confirmDialog("Supprimer ce temps de passage ?", () => {
    const course = findCourse(courseId);
    if (!course) return;
    course.checkpoints = course.checkpoints.filter((item) => item.id !== checkpointId);
    course.updatedAt = new Date().toISOString();
    saveCourses();
    showToast("Temps de passage supprimé", "success");
    renderSplits(courseId);
  });
}

function exportCourses() {
  const payload = {
    app: "Race Split Assistant",
    version: 1,
    exportedAt: new Date().toISOString(),
    courses
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "race-split-assistant-export.json";
  link.click();
  URL.revokeObjectURL(url);
  showToast("Export JSON préparé", "success");
}

function importCourses(event) {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      const imported = Array.isArray(data) ? data : data.courses;
      if (!Array.isArray(imported)) {
        throw new Error("Format invalide");
      }

      const cleaned = imported.map(normalizeCourse).filter(Boolean);
      if (!cleaned.length) {
        throw new Error("Aucune course trouvée");
      }
      if (cleaned.some((course) => validateImportedCourse(course).length > 0)) {
        throw new Error("Course invalide");
      }

      courses = mergeCourses(courses, cleaned);
      saveCourses();
      showToast("Import terminé", "success");
      renderHome();
    } catch (error) {
      showToast("Import impossible", "danger");
      showModal("Import impossible. Vérifiez que le fichier JSON vient bien de Race Split Assistant.");
    }
  };
  reader.readAsText(file);
  event.target.value = "";
}

function calculateCourseMetrics(course) {
  return {
    globalPace: course.distanceKm > 0 ? course.targetSeconds / course.distanceKm : null,
    totalAidSeconds: course.checkpoints.reduce((sum, item) => sum + (Number(item.aidSeconds) || 0), 0)
  };
}

function calculateSplit(previous, checkpoint) {
  const startDistance = previous ? previous.distanceKm : 0;
  const startTime = previous ? previous.targetSeconds : 0;
  const distanceKm = Math.max(0, checkpoint.distanceKm - startDistance);
  const seconds = Math.max(0, checkpoint.targetSeconds - startTime);
  return {
    distanceKm,
    seconds,
    pace: distanceKm > 0 ? seconds / distanceKm : null
  };
}

function calculateLiveMetrics(course, run, elapsedSeconds) {
  const current = course.checkpoints[run.currentIndex] || null;
  const currentDistanceKm = clampManualDistance(course, run.currentDistanceKm ?? getLastValidatedDistance(course, run), run);
  const distanceRemaining = Math.max(0, course.distanceKm - currentDistanceKm);
  const targetRemaining = course.targetSeconds - elapsedSeconds;
  const checkpointDistance = current ? Math.max(0, current.distanceKm - currentDistanceKm) : 0;
  const checkpointRemaining = current ? current.targetSeconds - elapsedSeconds : targetRemaining;
  const last = run.history.at(-1);
  const aidSeconds = course.checkpoints[run.currentIndex - 1]?.aidSeconds;
  const aidLeft = last && aidSeconds > 0 ? aidSeconds - (elapsedSeconds - last.actualSeconds) : null;

  return {
    aidRemaining: aidLeft !== null && aidLeft >= -5 ? Math.max(0, aidLeft) : null,
    currentDistanceKm,
    distanceRemaining,
    targetRemaining,
    checkpointDistance,
    checkpointRemaining,
    paceRemaining: distanceRemaining > 0 && targetRemaining > 0 ? targetRemaining / distanceRemaining : null,
    paceToCheckpoint: checkpointDistance > 0 && checkpointRemaining > 0 ? checkpointRemaining / checkpointDistance : null
  };
}

function getSegmentMood(checkpoint) {
  if (!checkpoint) {
    return {
      className: "neutral",
      label: "Course terminée",
      message: "Respire, tu peux analyser ta course."
    };
  }

  const zone = checkpoint.zoneType;
  const strategy = checkpoint.strategy;

  if (zone === "Ravito") {
    return {
      className: "aid",
      label: "Ravito en approche",
      message: "Bois vite, repars simple."
    };
  }

  if (zone === "Zone difficile" || zone === "Montée" || strategy === "Marche rapide autorisée") {
    return {
      className: "hard",
      label: "Zone dure",
      message: "Calme, efficace, un pas après l’autre."
    };
  }

  if (zone === "Descente" || strategy === "Descente contrôlée") {
    return {
      className: "control",
      label: "Contrôle",
      message: "Relâche les épaules, protège les jambes."
    };
  }

  if (zone === "Relance" || strategy === "Relance progressive") {
    return {
      className: "push",
      label: "Relance",
      message: "Reprends du rythme sans te cramer."
    };
  }

  if (zone === "Finish" || strategy === "Finish au mental") {
    return {
      className: "finish",
      label: "Finish",
      message: "Reste engagé, va chercher la ligne."
    };
  }

  if (zone === "Départ") {
    return {
      className: "start",
      label: "Départ",
      message: "Pars calme, garde de l’énergie."
    };
  }

  return {
    className: "neutral",
    label: "Segment en cours",
    message: "Reste propre et régulier."
  };
}

function clampManualDistance(course, distanceKm, run = activeRun) {
  const lastDistance = getLastValidatedDistance(course, run);
  const safeDistance = Number.isFinite(distanceKm) ? distanceKm : lastDistance;
  return Math.min(course.distanceKm, Math.max(lastDistance, roundKm(safeDistance)));
}

function getLastValidatedDistance(course, run) {
  if (!course || !run) return 0;
  const lastHistory = run.history && run.history.length ? run.history[run.history.length - 1] : null;
  if (lastHistory && Number.isFinite(lastHistory.distanceKm)) return lastHistory.distanceKm;
  const checkpoint = course.checkpoints[run.lastCheckpointIndex] || null;
  return checkpoint ? checkpoint.distanceKm : 0;
}

function roundKm(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function calculateReport(history) {
  const realHistory = history.filter((item, index) => index > 0 || item.distanceKm > 0);

  if (!realHistory.length) {
    return {
      bestSplit: "Aucun",
      biggestDelay: "Aucun",
      hardestCheckpoint: "Aucun",
      regularity: "Non calculée"
    };
  }

  const enriched = realHistory.map((item, index) => {
    const previous = realHistory[index - 1];
    return {
      item,
      splitDelta: previous ? item.diffSeconds - previous.diffSeconds : item.diffSeconds
    };
  });

  let best = realHistory[0];
  let worst = realHistory[0];
  let hardest = enriched[0];
  const diffs = realHistory.map((item) => item.diffSeconds);

  enriched.forEach(({ item, splitDelta }) => {
    if (item.diffSeconds < best.diffSeconds) best = item;
    if (item.diffSeconds > worst.diffSeconds) worst = item;
    if (splitDelta > hardest.splitDelta) hardest = { item, splitDelta };
  });

  const average = diffs.reduce((sum, value) => sum + value, 0) / diffs.length;
  const variance = diffs.reduce((sum, value) => sum + Math.pow(value - average, 2), 0) / diffs.length;
  const spread = Math.round(Math.sqrt(variance));

  return {
    bestSplit: `${best.name} (${formatDiff(best.diffSeconds)})`,
    biggestDelay: `${worst.name} (${formatDiff(worst.diffSeconds)})`,
    hardestCheckpoint: `${hardest.item.name} (${formatDiff(hardest.splitDelta)})`,
    regularity: spread < 45 ? "Très régulière" : spread < 120 ? "Correcte" : "Irrégulière"
  };
}

function validateCheckpointOrder(ordered) {
  const errors = [];
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index].distanceKm <= ordered[index - 1].distanceKm) {
      errors.push("Les distances doivent être strictement croissantes.");
      break;
    }
    if (ordered[index].targetSeconds <= ordered[index - 1].targetSeconds) {
      errors.push("Les chronos cumulés doivent rester strictement croissants.");
      break;
    }
  }
  return errors;
}

function validateImportedCourse(course) {
  const errors = [];
  if (!course.name || course.distanceKm <= 0 || course.targetSeconds <= 0) {
    errors.push("Course invalide.");
  }
  if (course.checkpoints.some((item) => item.distanceKm > course.distanceKm + 0.001)) {
    errors.push("Temps de passage hors distance.");
  }
  errors.push(...validateCheckpointOrder(course.checkpoints));
  return errors;
}

function getLastCheckpointAlert(course) {
  const last = course.checkpoints[course.checkpoints.length - 1];
  if (!last) return "";
  if (Math.abs(last.distanceKm - course.distanceKm) > 0.01) {
    return "Le dernier temps de passage ne correspond pas à la distance totale de la course.";
  }
  return "";
}

function getElapsedSeconds(run) {
  // Date.now() garde un chrono cohérent même si setInterval est ralenti ou suspendu.
  if (Number.isFinite(run.finalElapsedSeconds)) return Math.max(0, Math.floor(run.finalElapsedSeconds));

  const now = run.finishedAt || Date.now();
  const startTimestamp = run.startTimestamp || run.startedAt || now;
  const pausedDuration = run.pausedDuration ?? run.pauseTotalMs ?? 0;
  const pauseStartedAt = run.pauseStartedAt || run.pausedAt || null;
  const pauseInProgress = run.status === "paused" && pauseStartedAt ? now - pauseStartedAt : 0;
  const elapsedMs = now - startTimestamp - pausedDuration - pauseInProgress;
  return Math.max(0, Math.floor(elapsedMs / 1000));
}

function getStatus(diffSeconds) {
  if (diffSeconds <= -30) return { label: "En avance", className: "status-good" };
  if (diffSeconds <= 60) return { label: "Dans le rythme", className: "status-neutral" };
  if (diffSeconds <= 180) return { label: "Retard léger", className: "status-warning" };
  return { label: "Gros retard", className: "status-danger" };
}

function diffClass(seconds) {
  if (seconds <= 60) return "good";
  if (seconds <= 180) return "warn";
  return "bad";
}

function parseTimeInput(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const parts = raw.split(":").map((part) => part.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((part) => /^\d+$/.test(part))) return null;

  const numbers = parts.map(Number);
  const [hours, minutes, seconds] = parts.length === 3 ? numbers : [0, numbers[0], numbers[1]];
  if (minutes > 59 || seconds > 59) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

function parseDecimal(value) {
  const normalized = String(value || "").replace(",", ".").trim();
  if (!normalized) return NaN;
  return Number(normalized);
}

function secondsToParts(seconds) {
  const safe = Math.max(0, Math.round(Number(seconds) || 0));
  return {
    hours: Math.floor(safe / 3600),
    minutes: Math.floor((safe % 3600) / 60),
    seconds: safe % 60
  };
}

function renderDurationPicker(prefix, totalSeconds, label) {
  const parts = secondsToParts(totalSeconds);
  const fields = [
    { key: "Hours", text: "Heures", short: "h", value: parts.hours, min: 0, max: "" },
    { key: "Minutes", text: "Minutes", short: "min", value: parts.minutes, min: 0, max: 59 },
    { key: "Seconds", text: "Secondes", short: "s", value: parts.seconds, min: 0, max: 59 }
  ];
  return `
    <div class="duration-picker" data-duration-picker="${prefix}">
      ${fields.map((field) => `
        <div class="duration-field">
          <label for="${prefix}${field.key}">${field.text}</label>
          <div class="duration-stepper">
            <button class="duration-adjust" type="button" data-duration-adjust="${prefix}${field.key}" data-delta="-1" aria-label="Diminuer ${field.text.toLowerCase()}">-</button>
            <input id="${prefix}${field.key}" name="${prefix}${field.key}" type="number" inputmode="numeric" min="${field.min}" ${field.max !== "" ? `max="${field.max}"` : ""} step="1" value="${field.value}">
            <button class="duration-adjust" type="button" data-duration-adjust="${prefix}${field.key}" data-delta="1" aria-label="Augmenter ${field.text.toLowerCase()}">+</button>
          </div>
          <small>${field.short}</small>
        </div>
      `).join("")}
      <p class="duration-preview" id="${prefix}-duration-preview">${escapeHtml(label)} : ${formatDurationLabel(totalSeconds)}</p>
    </div>
  `;
}

function bindDurationPicker(prefix, label) {
  const picker = app.querySelector(`[data-duration-picker="${prefix}"]`);
  if (!picker) return;

  const updatePreview = () => {
    const formData = new FormData(app.querySelector("form"));
    const seconds = readDurationFromForm(formData, prefix);
    const preview = app.querySelector(`#${prefix}-duration-preview`);
    if (preview) preview.textContent = `${label} : ${formatDurationLabel(seconds || 0)}`;
  };

  picker.querySelectorAll("input").forEach((input) => {
    input.addEventListener("input", updatePreview);
    input.addEventListener("blur", () => {
      normalizeDurationInput(input);
      updatePreview();
    });
  });
  picker.querySelectorAll("[data-duration-adjust]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = picker.querySelector(`#${button.dataset.durationAdjust}`);
      if (!input) return;
      input.value = String((Number(input.value) || 0) + Number(button.dataset.delta || 0));
      normalizeDurationInput(input);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      updatePreview();
    });
  });
  updatePreview();
}

function normalizeDurationInput(input) {
  const max = input.max ? Number(input.max) : null;
  let value = Math.max(Number(input.min || 0), Math.round(Number(input.value) || 0));
  if (max !== null && Number.isFinite(max)) value = Math.min(max, value);
  input.value = String(value);
}

function readDurationFromForm(formData, prefix) {
  const hours = Number(formData.get(`${prefix}Hours`));
  const minutes = Number(formData.get(`${prefix}Minutes`));
  const seconds = Number(formData.get(`${prefix}Seconds`));
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  if (hours < 0 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) return null;
  return Math.round(hours) * 3600 + Math.round(minutes) * 60 + Math.round(seconds);
}

function formatTime(seconds) {
  const safe = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return [hours, minutes, secs].map((part) => String(part).padStart(2, "0")).join(":");
}

function formatTimeInput(seconds) {
  if (seconds === null || seconds === undefined || seconds === "") return "";
  return formatTime(seconds);
}

function formatShortDuration(seconds) {
  const safe = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(safe / 60);
  const secs = safe % 60;
  return minutes ? `${minutes} min ${secs} s` : `${secs} s`;
}

function formatSignedRemaining(seconds) {
  const safe = Math.round(Number(seconds) || 0);
  if (safe < 0) return `Dépassé de ${formatTime(Math.abs(safe))}`;
  return formatTime(safe);
}

function formatDurationLabel(seconds) {
  const parts = secondsToParts(seconds);
  return `${parts.hours}h ${String(parts.minutes).padStart(2, "0")}min ${String(parts.seconds).padStart(2, "0")}s`;
}

function formatKm(value) {
  return `${Number(value || 0).toLocaleString("fr-FR", { maximumFractionDigits: 3 })} km`;
}

function formatPace(secondsPerKm) {
  if (!Number.isFinite(secondsPerKm) || secondsPerKm <= 0) return "N/A";
  const totalSeconds = Math.round(secondsPerKm + 0.000001);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")} /km`;
}

function formatRemainingTime(seconds) {
  const safe = Math.round(Number(seconds) || 0);
  if (safe < 0) return `Objectif dépassé de ${formatTime(Math.abs(safe))}`;
  return formatTime(safe);
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value * 100) / 100));
}

function formatDiff(seconds) {
  const safe = Math.round(Number(seconds) || 0);
  if (!safe) return "Dans le rythme";
  const label = formatTime(Math.abs(safe));
  return safe < 0 ? `Avance : ${label}` : `Retard : ${label}`;
}

function options(values, selected) {
  return values.map((value) => `<option value="${escapeAttr(value)}" ${value === selected ? "selected" : ""}>${escapeHtml(value)}</option>`).join("");
}

function showErrors(errors) {
  const box = app.querySelector("#form-errors");
  if (!box) return;
  box.innerHTML = `<div class="error-box">${errors.map(escapeHtml).join("<br>")}</div>`;
  box.scrollIntoView({ behavior: "smooth", block: "center" });
}

function showModal(message) {
  confirmDialog(message, null, false);
}

function showToast(message, type = "neutral") {
  let container = document.querySelector("#toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    container.className = "toast-container";
    container.setAttribute("aria-live", "polite");
    document.body.appendChild(container);
  }

  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  container.replaceChildren(toast);

  window.setTimeout(() => {
    toast.classList.add("is-leaving");
    window.setTimeout(() => toast.remove(), 220);
  }, 2600);
}

function confirmDialog(message, onConfirm, showCancel = true, action = "") {
  const template = document.querySelector("#confirm-template");
  const node = template.content.cloneNode(true);
  const backdrop = node.querySelector(".modal-backdrop");
  node.querySelector("#confirm-message").textContent = message;

  if (action) {
    const ok = node.querySelector("[data-confirm='ok']");
    ok.className = "button success";
    ok.textContent = action;
  }
  if (!showCancel) {
    node.querySelector("[data-confirm='cancel']").style.display = "none";
    node.querySelector("[data-confirm='ok']").textContent = "OK";
  }

  backdrop.addEventListener("click", (event) => {
    const button = event.target.closest("[data-confirm]");
    if (!button) return;
    const confirmed = button.dataset.confirm === "ok";
    backdrop.remove();
    if (confirmed && onConfirm) onConfirm();
  });

  document.body.appendChild(node);
}

function createBlankCourse() {
  return {
    id: "",
    name: "",
    distanceKm: "",
    targetSeconds: null,
    type: "Route",
    notes: "",
    checkpoints: [],
    routeDesign: createEmptyRouteDesign(),
    createdAt: "",
    updatedAt: ""
  };
}

function createEmptyRouteDesign() {
  return {
    points: [],
    segments: []
  };
}

function normalizeRouteDesign(routeDesign) {
  if (!routeDesign || typeof routeDesign !== "object") return createEmptyRouteDesign();

  const points = Array.isArray(routeDesign.points)
    ? routeDesign.points.map(normalizeRoutePoint).filter(Boolean)
    : [];
  const pointIds = new Set(points.map((point) => point.id));
  const segments = Array.isArray(routeDesign.segments)
    ? routeDesign.segments.map((segment) => normalizeRouteSegment(segment, pointIds)).filter(Boolean)
    : [];

  return { points, segments };
}

function normalizeRoutePoint(point) {
  if (!point || typeof point !== "object") return null;
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    id: point.id || uid(),
    x: clampRouteCoord(x),
    y: clampRouteCoord(y)
  };
}

function normalizeRouteSegment(segment, pointIds) {
  if (!segment || typeof segment !== "object") return null;
  if (!pointIds.has(segment.from) || !pointIds.has(segment.to)) return null;
  const shape = segment.shape === "curve" ? "curve" : "line";
  const normalized = {
    id: segment.id || uid(),
    from: segment.from,
    to: segment.to,
    shape,
    controlX: null,
    controlY: null
  };
  if (shape === "curve") {
    normalized.controlX = clampRouteCoord(Number(segment.controlX));
    normalized.controlY = clampRouteCoord(Number(segment.controlY));
  }
  return normalized;
}

function clampRouteCoord(value) {
  if (!Number.isFinite(value)) return 50;
  return Math.min(100, Math.max(0, Math.round(value * 1000) / 1000));
}

function normalizeCourse(course) {
  if (!course || typeof course !== "object") return null;
  const targetSeconds = Number(course.targetSeconds);
  const distanceKm = Number(course.distanceKm);
  if (!course.name || !Number.isFinite(distanceKm) || !Number.isFinite(targetSeconds)) return null;

  return {
    id: course.id || uid(),
    name: String(course.name),
    distanceKm,
    targetSeconds,
    type: course.type || "Autre",
    notes: course.notes || "",
    checkpoints: Array.isArray(course.checkpoints) ? course.checkpoints.map(normalizeCheckpoint).filter(Boolean).sort(sortByDistance) : [],
    routeDesign: normalizeRouteDesign(course.routeDesign),
    createdAt: course.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function normalizeCheckpoint(item) {
  if (!item || typeof item !== "object") return null;
  const distanceKm = Number(item.distanceKm);
  const targetSeconds = Number(item.targetSeconds);
  if (!item.name || !Number.isFinite(distanceKm) || !Number.isFinite(targetSeconds)) return null;

  return {
    id: item.id || uid(),
    name: String(item.name),
    distanceKm,
    targetSeconds,
    zoneType: zoneTypes.includes(item.zoneType) ? item.zoneType : "Autre",
    strategy: strategies.includes(item.strategy) ? item.strategy : "Libre",
    advice: item.advice || "",
    aidSeconds: Math.max(0, Number(item.aidSeconds) || 0),
    color: normalizeCheckpointColor(item.color || getDefaultCheckpointColor(item))
  };
}

function mergeCourses(existing, imported) {
  const ids = new Set(existing.map((course) => course.id));
  const prepared = imported.map((course) => {
    if (ids.has(course.id)) {
      course.id = uid();
      course.name = `${course.name} import`;
    }
    return course;
  });
  return [...existing, ...prepared];
}

function loadCourses() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.map(normalizeCourse).filter(Boolean) : [];
  } catch (error) {
    return [];
  }
}

function saveCourses() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(courses));
}

function loadActiveRun() {
  try {
    return normalizeActiveRun(JSON.parse(localStorage.getItem(ACTIVE_KEY) || "null"));
  } catch (error) {
    return null;
  }
}

function saveActiveRun() {
  if (activeRun) {
    activeRun = normalizeActiveRun(activeRun);
    localStorage.setItem(ACTIVE_KEY, JSON.stringify(activeRun));
  } else {
    localStorage.removeItem(ACTIVE_KEY);
  }
}

function normalizeActiveRun(run) {
  if (!run || typeof run !== "object" || !run.courseId) return null;

  const pauseStartedAt = run.pauseStartedAt ?? run.pausedAt ?? null;
  const status = run.status || (run.finishedAt ? "finished" : pauseStartedAt ? "paused" : "running");
  const history = Array.isArray(run.history) ? run.history : [];
  const lastHistory = history.length ? history[history.length - 1] : null;

  return {
    id: run.id || uid(),
    courseId: run.courseId,
    plan: run.plan || null,
    status,
    startTimestamp: run.startTimestamp || run.startedAt || Date.now(),
    pausedDuration: Number(run.pausedDuration ?? run.pauseTotalMs ?? 0),
    pauseStartedAt: status === "paused" ? pauseStartedAt : null,
    currentIndex: Number(run.currentIndex) || 0,
    gpsMeters: Number.isFinite(run.gpsMeters) && run.gpsMeters > 0 ? run.gpsMeters : 0,
    gpsLastKmSeconds: Number.isFinite(run.gpsLastKmSeconds) && run.gpsLastKmSeconds > 0 ? run.gpsLastKmSeconds : null,
    currentDistanceKm: Number.isFinite(run.currentDistanceKm) ? run.currentDistanceKm : Number(lastHistory?.distanceKm) || 0,
    lastCheckpointIndex: Number.isFinite(run.lastCheckpointIndex) ? run.lastCheckpointIndex : -1,
    history,
    finishedAt: run.finishedAt || null,
    finalElapsedSeconds: Number.isFinite(run.finalElapsedSeconds) ? run.finalElapsedSeconds : null
  };
}

function findCourse(courseId) {
  return courses.find((course) => course.id === courseId);
}

function sortByDistance(a, b) {
  if (a.distanceKm === b.distanceKm) return a.targetSeconds - b.targetSeconds;
  return a.distanceKm - b.distanceKm;
}

function zoneTagClass(zoneType) {
  if (zoneType === "Ravito") return "status-aid";
  if (zoneType === "Zone difficile") return "status-warning";
  if (zoneType === "Finish") return "status-good";
  return "gray";
}

function slug(value) {
  return String(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function uid() {
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function structuredCloneSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

function navigateHome() {
  location.hash = "#home";
}

function stopLiveTick() {
  if (liveTick) {
    window.clearInterval(liveTick);
    liveTick = null;
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeAttr(value) {
  return escapeHtml(value);
}
