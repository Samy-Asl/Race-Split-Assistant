const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

// Le chrono, la géolocalisation et le stockage sont isolés du téléphone.
function session() {
  const storage = new Map();
  const ui = { addEventListener() {}, requestAnimationFrame() {}, querySelector() { return ui; } };
  const ctx = vm.createContext({
    window: ui, document: ui, location: {}, navigator: {},
    localStorage: { setItem: (k, v) => storage.set(k, v), getItem: k => storage.get(k) },
    now: 1700000000000
  });
  const run = code => vm.runInContext(code, ctx);
  run(readFileSync(require.resolve("../app.js"), "utf8"));
  run(`
    Date.now = () => now;
    updateLiveView = () => {};
    courses = [normalizeCourse({
      id: "race", name: "Test", distanceKm: 10, targetSeconds: 3600,
      checkpoints: [
        {id:"a", name:"Départ", distanceKm:0, targetSeconds:0},
        {id:"b", name:"Eau", distanceKm:4, targetSeconds:1440},
        {id:"c", name:"Pont", distanceKm:7, targetSeconds:2520}
      ]
    })];
    startRun("race");
  `);
  return run;
}

test("le Semi d’Alger est enregistré une fois, avec les chronos du guide", () => {
  const run = session();
  assert.equal(run("typeof addAlgerHalf2026"), "function");
  run("addAlgerHalf2026(); addAlgerHalf2026(); courses = loadCourses()");
  assert.equal(run("courses.length"), 2);
  assert.equal(run("loadActiveRun().courseId"), "race");
  assert.equal(run("findCourse('race').name"), "Test");
  assert.equal(run("findAlgerHalf2026().distanceKm"), 21.0975);
  assert.equal(run("findAlgerHalf2026().targetSeconds"), 8400);
  assert.equal(run("JSON.stringify(findAlgerHalf2026().checkpoints.map(p => [p.distanceKm, p.targetSeconds]))"),
    JSON.stringify([[0, 0], [4.5, 1810], [10, 4005], [15, 6000], [17.5, 6990], [20, 7965], [21.0975, 8400]]));
  run("activeRun = null; startRun(findAlgerHalf2026().id)");
  assert.equal(run("getRunCourse().checkpoints[activeRun.currentIndex].name"), "Place des Exilés");
  assert.equal(run("getRunCourse().checkpoints.length"), 7);
  run("for (const ms of [1810000, 2195000, 1995000, 990000, 975000, 435000]) { now += ms; passCheckpoint(); }");
  assert.equal(run("loadActiveRun().status"), "finished");
  assert.equal(run("loadActiveRun().finalElapsedSeconds"), 8400);
});

test("la sélection AUT et semi conserve le plan AUT personnalisé", () => {
  const run = session();
  run(`
    activeRun = null;
    courses.push(normalizeCourse({id:"aut-perso",name:"AUT 2026 – Objectif 2h",distanceKm:19.7,targetSeconds:7200,
      checkpoints:[{name:"Mon arrivée",distanceKm:19.7,targetSeconds:7200}]}));
    courses.push(normalizeCourse({name:"AUT 2026 — Sœur Finish 3h",distanceKm:19.7,targetSeconds:10800}));
  `);
  assert.equal(run("typeof keepAlgerRacePlans"), "function");
  run("keepAlgerRacePlans(); keepAlgerRacePlans(); courses = loadCourses()");
  assert.equal(run("courses.length"), 2);
  assert.equal(run("findAut2026TwoHours().id"), "aut-perso");
  assert.equal(run("findAut2026TwoHours().checkpoints[0].name"), "Mon arrivée");
  assert.equal(run("findAlgerHalf2026().targetSeconds"), 8400);
});

test("l’AUT restauré commence au Ravito 1 et vise 2 h", () => {
  const run = session();
  run("activeRun = null; keepAlgerRacePlans(); startRun(findAut2026TwoHours().id)");
  assert.equal(run("getRunCourse().checkpoints[activeRun.currentIndex].name"), "Ravito 1");
  assert.equal(run("getRunCourse().checkpoints.at(-1).distanceKm"), 19.7);
  assert.equal(run("getRunCourse().checkpoints.at(-1).targetSeconds"), 7200);
});

test("le rangement protège une session en cours hors des deux plans", () => {
  const run = session();
  assert.equal(run("typeof keepAlgerRacePlans"), "function");
  assert.equal(run("keepAlgerRacePlans()"), false);
  assert.equal(run("courses[0].name"), "Test");
  assert.equal(run("loadActiveRun().courseId"), "race");
});

test("un double appui ne valide qu’un seul passage", () => {
  const run = session();
  assert.equal(run("activeRun.currentIndex"), 1);
  run("now += 1450000; passCheckpoint(); passCheckpoint()");
  assert.equal(run("loadActiveRun().currentIndex"), 2);
  assert.equal(run("activeRun.history.at(-1).diffSeconds"), 10);
});

test("un plan partiel ne termine pas le chrono avant l’arrivée", () => {
  const run = session();
  run("now += 1450000; passCheckpoint(); now += 1100000; passCheckpoint()");
  assert.equal(run("activeRun.status"), "running");
  assert.equal(run("courses[0].checkpoints.length"), 3);
  run("now += 1050000; passCheckpoint()");
  assert.equal(run("loadActiveRun().finalElapsedSeconds"), 3600);
  assert.equal(run("activeRun.history.at(-1).distanceKm"), 10);
});

test("annuler après reprise restaure la distance et conserve le départ", () => {
  const run = session();
  run("adjustManualDistance(0.5); passCheckpoint(); activeRun = loadActiveRun()");
  assert.equal(run("typeof undoLastPassage"), "function");
  run("undoLastPassage(); undoLastPassage()");
  assert.equal(run("loadActiveRun().currentDistanceKm"), 0.5);
  assert.equal(run("activeRun.currentIndex"), 1);
  assert.equal(run("activeRun.history.length"), 1);
});

test("pause et reprise après fermeture excluent la pause", () => {
  const run = session();
  run("now += 31000; togglePause(); now += 60000; activeRun = loadActiveRun(); passCheckpoint()");
  assert.equal(run("getElapsedSeconds(activeRun)"), 31);
  assert.equal(run("activeRun.currentIndex"), 1);
  run("togglePause(); now += 4000");
  assert.equal(run("getElapsedSeconds(activeRun)"), 35);
});

test("le temps de ravito se décompte depuis le passage réel, hors pause", () => {
  const run = session();
  run("activeRun.plan.checkpoints[1].aidSeconds = 20; now += 1340000; passCheckpoint(); now += 5000; togglePause(); now += 30000");
  const remaining = "calculateLiveMetrics(getRunCourse(), activeRun, getElapsedSeconds(activeRun)).aidRemaining";
  assert.equal(run(remaining), 15);
  run("togglePause(); now += 15000");
  assert.equal(run(remaining), 0);
  run("now += 15000");
  assert.equal(run(remaining), null);
});

test("relancer le live ne remplace pas une course active", () => {
  const run = session();
  run("now += 32000; startRun('race')");
  assert.equal(run("getElapsedSeconds(loadActiveRun())"), 32);
});

test("le plan de départ reste utilisable après modification et rechargement", () => {
  const run = session();
  run("courses[0].checkpoints = []; activeRun = loadActiveRun(); passCheckpoint()");
  assert.equal(run("activeRun.history.at(-1).name"), "Eau");
});

test("une arrivée déjà planifiée n’est pas doublée et reste annulable", () => {
  const run = session();
  run("activeRun = null; courses[0].distanceKm = 7; startRun('race'); passCheckpoint(); now += 3000; passCheckpoint()");
  assert.equal(run("activeRun.status"), "finished");
  run("now += 10000; undoLastPassage()");
  assert.equal(run("loadActiveRun().status"), "running");
  assert.equal(run("getElapsedSeconds(activeRun)"), 13);
  assert.equal(run("activeRun.currentIndex"), 2);
});

test("après une erreur de localisation, les points manuels restent disponibles", () => {
  const run = session();
  run(`
    navigator.geolocation = {
      watchPosition(success, fail) { this.fail = fail; return 1; },
      clearWatch() {}
    };
    toggleGps(); navigator.geolocation.fail();
    adjustManualDistance(0.5);
  `);
  assert.equal(run("gpsWatch"), null);
  assert.equal(run("activeRun.currentDistanceKm"), 0.5);
  run("passCheckpoint()");
  assert.equal(run("activeRun.currentDistanceKm"), 4);
});

test("un ancien départ à zéro reste modifiable, pas de segment nul ailleurs", () => {
  const run = session();
  assert.equal(run("getCheckpointDraftMessages(courses[0], {checkpointId:'a', distanceKm:0, segmentSeconds:0}).some(m=>m.level==='danger')"), false);
  assert.equal(run("getCheckpointDraftMessages(courses[0], {checkpointId:'b', distanceKm:4, segmentSeconds:0}).some(m=>m.level==='danger')"), true);
});

test("GPS : bruit, saut et interruption ne rajoutent pas de distance", () => {
  const run = session();
  assert.equal(run("typeof toggleGps"), "function");
  run(`
    navigator.geolocation = {
      watchPosition(callback) { this.send = callback; return 0; },
      clearWatch() {}
    };
    function position(lat, accuracy = 5, ms = 5000) {
      now += ms;
      navigator.geolocation.send({ timestamp:now, coords:{latitude:lat,longitude:2,accuracy} });
    }
    toggleGps();
    position(48); position(48.00001); position(48.00012, 100); position(48.01);
  `);
  assert.equal(run("activeRun.currentDistanceKm"), 0);
  run("position(48.001,5,60000)");
  assert.equal(run("activeRun.currentDistanceKm"), 0);
  run("position(48.0011)");
  assert.equal(run("roundKm(loadActiveRun().currentDistanceKm)"), 0.011);
  assert.equal(run("JSON.stringify(loadActiveRun()).includes('48.001')"), false);
  run("togglePause(); position(48.0012)");
  assert.equal(run("roundKm(activeRun.currentDistanceKm)"), 0.011);
});

function gpsSession() {
  const run = session();
  run(`
    navigator.geolocation = {
      watchPosition(send, fail) { this.send = send; this.fail = fail; return 1; }, clearWatch() {}
    };
    function fix(meters, ms = 5000) {
      now += ms;
      navigator.geolocation.send({timestamp:now, coords:{latitude:meters/111195, longitude:0, accuracy:4}});
    }
    toggleGps(); fix(0);
  `);
  return run;
}

test("allure mesurée sur le dernier kilomètre, indépendante des recalages", () => {
  const run = gpsSession();
  run("fix(20)");
  assert.equal(run("getGpsPace()"), null);
  assert.equal(run("gpsMotion()"), "En mouvement");
  run("for (let m = 40; m <= 800; m += 20) fix(m); adjustManualDistance(0.5)");
  assert.equal(run("Math.round(getGpsPace().seconds)"), 250);
  run("for (let m = 820; m <= 1200; m += 20) fix(m, 10000); fix(1210, 5000)");
  // De 210 à 800 m à 250 s/km, puis 410 m à 500 s/km.
  assert.equal(run("getGpsPace().meters"), 1000);
  assert.equal(run("Math.round(getGpsPace().seconds)"), 353);
  assert.equal(run("Math.round(loadActiveRun().gpsMeters)"), 1210);
  run("passCheckpoint(); togglePause()");
  assert.equal(run("Math.round(loadActiveRun().gpsLastKmSeconds)"), 353);
  assert.equal(run("getGpsPace()"), null);
});

test("arrêt, signal perdu et reprise ne simulent pas de déplacement", () => {
  const run = gpsSession();
  run("fix(20); for (let i=0; i<8; i++) fix(20)");
  assert.equal(run("gpsMotion()"), "Pas de mouvement détecté");
  run("fix(40); fix(100, 10000)");
  assert.equal(run("Math.round(getGpsPace().seconds)"), 600);
  run("navigator.geolocation.fail({code:3}); fix(800, 60000)");
  assert.equal(run("Math.round(activeRun.gpsMeters)"), 100);
  assert.equal(run("getGpsPace()"), null);
  run("fix(820)");
  assert.equal(run("Math.round(loadActiveRun().gpsMeters)"), 120);
});
