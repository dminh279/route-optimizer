/* ============================================================================
   FILE: public/js/main.js                  LAYER: Screen (browser code). Start here!

   IN PLAIN ENGLISH
   The conductor of the web page. It remembers what you are doing (start
   and end points, which route is selected, whether you are picking a point
   or placing a report, how much traffic to show) and connects the pieces:

     your clicks ──► main.js ──► api.js (asks our server)
                        │
                        ├──► mapView.js (draws on the map)
                        ├──► panel.js   (updates the sidebar)
                        └──► drive.js   (the pretend drive)

   It also reloads traffic every 2 minutes (not while the tab is hidden: a
   forgotten tab would otherwise keep the server downloading ~2.8 MB from
   DataMall every 5 minutes), re-plans your trip when traffic changes, (in
   "Nearby only" mode) keeps the traffic area centred on the car, and shows
   the simulated traffic-light countdowns your settings ask for.
   ============================================================================ */

import { $, escapeHtml, distanceM } from './util.js';
import { api } from './api.js';
import { createMapView } from './mapView.js';
import { createDriveSimulator } from './drive.js';
import { signalState } from '../../shared/signalTiming.js';
import * as panel from './panel.js';

const TRAFFIC_REFRESH_MS = 2 * 60_000;
const NEARBY_KM = 3;
const NEARBY_MOVE_REFRESH_M = 1500;   // re-centre the nearby area when the car is 1.5 km from its centre
const NEARBY_MIN_GAP_MS = 4000;       // ...but not more often than every 4 s

// What the user is doing right now.
const state = {
  from: null,          // start point { lat, lon, label }
  to: null,            // end point { lat, lon, label }
  routes: [],          // route choices from the server, fastest first
  trafficVersion: null, // which traffic picture those routes were planned with (handed to the drive)
  selected: 0,         // which route is selected
  pickMode: null,      // 'from' | 'to' while picking a point on the map
  reportMode: null,    // 'jam' | 'flood' while placing a report
  area: 'island',      // 'island' | 'nearby': how much traffic to download and draw
  areaCenter: null,    // centre of the last nearby download
  areaFetchedAt: 0,
  trafficAt: 0,        // when traffic was last loaded
  driving: false,      // the drive controls are showing (stays true until the screen is tidied up)
  carPos: null,        // the pretend car's position while driving
  noWayThrough: false, // every route found runs into a closed road
};

const mapView = createMapView('map', {
  onMapClick,
  // Dragging the map while driving pauses "Follow car" (tick it again to jump back to the car).
  onUserMove: () => { if (drive.isDriving() && $('followCar').checked) $('followCar').checked = false; },
});

// ---------------------------------------------------------------------------
// PART 1: Traffic data: load it, draw it, keep it fresh.
// ---------------------------------------------------------------------------
/** The middle of the "Nearby only" area: the car if driving, else the start point, else the map centre. */
const nearbyCenter = () => state.carPos || state.from || mapView.center();

async function refreshTraffic({ replan = true } = {}) {
  const near = state.area === 'nearby' ? nearbyCenter() : null;
  try {
    const t = await api.traffic(near ? { near, radiusKm: NEARBY_KM } : {});
    mapView.drawTraffic(t);
    showReports(t.reports);
    mapView.drawArea(near, NEARBY_KM * 1000);
    state.areaCenter = near;
    state.areaFetchedAt = state.trafficAt = Date.now();
    panel.showStatus(t);
    panel.showReportScope(t.reportsArePrivate);
  } catch (e) {
    return panel.showStatusError(`Could not load traffic: ${e.message}`);
  }
  if (!replan) return;
  // New traffic may change which route is best.
  if (drive.isDriving()) drive.recheckNow();
  else if (state.from && state.to) planRoutes({ fit: false });
}

for (const radio of document.querySelectorAll('input[name="area"]')) {
  radio.onchange = () => { state.area = radio.value; refreshTraffic({ replan: false }); };
}

// ---------------------------------------------------------------------------
// PART 2: Choosing the start (A) and end (B).
// Three ways: search by name/postal code, 📍 then click the map, or drag a pin.
// ---------------------------------------------------------------------------
async function setPoint(which, point) {
  state[which] = point;
  showTripPoints();
  if (state.from && state.to) planRoutes();
  if (which === 'from' && state.area === 'nearby' && !drive.isDriving()) refreshTraffic({ replan: false });

  // No name yet (picked or dragged on the map)? Ask the server for the nearest road's name.
  if (!point.label) {
    try {
      const place = await api.place(point.lat, point.lon);
      if (state[which] === point) { point.label = place.label; showTripPoints(); }
    } catch { /* the coordinates stay as the label */ }
  }
}

function showTripPoints() {
  panel.showTrip(state.from, state.to);
  mapView.drawTrip(state.from, state.to, { locked: drive.isDriving(), onDragEnd: (which, lat, lon) => setPoint(which, { lat, lon }) });
}

// Search: runs when you press Enter in a field (Nominatim allows no search-as-you-type).
async function searchPlace(which) {
  const text = panel.typedText(which);
  if (text.length < 2) return panel.showResultsMessage(which, 'Type at least 2 characters.');
  panel.showResultsMessage(which, 'Searching…');
  try {
    const { results } = await api.search(text);
    panel.showResults(which, results, place => {
      panel.hideResults(which);
      mapView.focus(place.lat, place.lon);
      setPoint(which, { lat: place.lat, lon: place.lon, label: place.name });
    });
  } catch (e) {
    panel.showResultsMessage(which, `Search failed: ${e.message}`);
  }
}

for (const which of ['from', 'to']) {
  $(`${which}Form`).onsubmit = e => { e.preventDefault(); searchPlace(which); };
  $(`${which}Input`).onkeydown = e => { if (e.key === 'Escape') panel.hideResults(which); };
  $(`${which}Pick`).onclick = () => setPickMode(which);
}

// 📍 mode: the next map click sets that point.
function setPickMode(which) {
  state.pickMode = state.pickMode === which ? null : which;
  if (state.pickMode) setReportMode(null);
  panel.showPickMode(state.pickMode);
  mapView.setCrosshair(Boolean(state.pickMode || state.reportMode));
}

// Map clicks: place a report, set a picked point, or fill in A then B.
async function onMapClick(lat, lon) {
  panel.hideResults('from');
  panel.hideResults('to');

  if (state.reportMode) {
    const kind = state.reportMode;
    setReportMode(null);
    try {
      await api.addReport(kind, lat, lon);
      showReports((await api.reports()).reports);
      if (drive.isDriving()) drive.recheckNow(); else planRoutes({ fit: false });
    } catch (e) { panel.showBanner(`Could not add report: ${e.message}`, { autoHideMs: 5000 }); }
    return;
  }
  if (state.pickMode) {
    const which = state.pickMode;
    setPickMode(null);
    return setPoint(which, { lat, lon });
  }
  if (drive.isDriving()) return;
  if (!state.from) setPoint('from', { lat, lon });
  else if (!state.to) setPoint('to', { lat, lon });
  // Both set: change them with 📍 or by dragging the pins.
}

$('swapTrip').onclick = () => {
  if (drive.isDriving()) return;
  [state.from, state.to] = [state.to, state.from];
  showTripPoints();
  if (state.from && state.to) planRoutes();
};

$('preset').onchange = e => {
  const option = e.target.selectedOptions[0];
  if (!option.value) return;
  const [[aLat, aLon], [bLat, bLon]] = option.value.split('|').map(p => p.split(',').map(Number));
  const [aName, bName] = option.textContent.split('→').map(s => s.trim());
  clearTrip();
  state.from = { lat: aLat, lon: aLon, label: aName };
  setPoint('to', { lat: bLat, lon: bLon, label: bName });
  if (state.area === 'nearby') refreshTraffic({ replan: false });
};

function clearTrip() {
  stopDrive();
  state.from = state.to = null;
  state.routes = [];
  showTripPoints();
  panel.hideRoutes();
  mapView.clearRoutes();
}
$('clearTrip').onclick = () => { clearTrip(); $('preset').value = ''; };

// ---------------------------------------------------------------------------
// PART 3: Planning routes.
// Several plans can be on their way at once (you drag a pin twice, traffic refreshes…).
// Only the newest one's answer is shown, even if an older one arrives later.
// ---------------------------------------------------------------------------
let latestPlan = 0;
async function planRoutes({ fit = true } = {}) {
  if (!state.from || !state.to) return;
  const myPlan = ++latestPlan;
  if (!state.routes.length) panel.showRoutesMessage('Finding routes…');
  try {
    const { routes, noWayThrough, searchIncomplete, trafficVersion } = await api.routes(state.from, state.to);
    if (myPlan !== latestPlan) return; // a newer plan was asked for meanwhile
    if (drive.isDriving()) return;     // a drive started while we waited
    state.routes = routes;
    state.trafficVersion = trafficVersion;
    state.noWayThrough = noWayThrough; // every route found runs into a closed road
    state.searchIncomplete = searchIncomplete;
    state.selected = 0;
    showRouteChoices({ fit });
  } catch (e) {
    if (myPlan !== latestPlan) return;
    panel.showRoutesMessage(`<span class="err">Could not get routes: ${escapeHtml(e.message)}</span>`);
  }
}

function showRouteChoices({ fit = false } = {}) {
  const select = i => { state.selected = i; showRouteChoices(); };
  panel.showRoutes(state.routes, state.selected, select, { noWayThrough: state.noWayThrough, searchIncomplete: state.searchIncomplete });
  mapView.drawRoutes(state.routes, state.selected, { onSelect: select, fit });
}

// Driver reports on the map; each has a button to remove it ("Lift this closure").
function showReports(list) {
  mapView.drawReports(list, { onRemove: removeReport });
}
async function removeReport(id) {
  try {
    await api.removeReport(id);
    showReports((await api.reports()).reports);
    panel.showBanner('Report removed. Rechecking routes…', { autoHideMs: 3000 });
    // A reopened road may give a waiting car a way through (or a better route).
    if (drive.isDriving()) drive.recheckNow(); else planRoutes({ fit: false });
  } catch (e) { panel.showBanner(`Could not remove it: ${e.message}`, { autoHideMs: 5000 }); }
}

// ---------------------------------------------------------------------------
// PART 4: The pretend drive (see drive.js).
// ---------------------------------------------------------------------------
const drive = createDriveSimulator({
  api,
  onMove: (pos, info) => {
    state.carPos = pos;
    mapView.moveCar(pos.lat, pos.lon, { follow: $('followCar').checked });
    const left = Number.isFinite(info.leftS)
      ? `about ${Math.round(info.leftS / 60)} min to go`
      : `closed road ${info.barrier?.distanceM ? `in ${Math.round(info.barrier.distanceM)} m` : 'here'}: waiting for a way through`;
    panel.setDriveInfo(`${info.speedup}× playback · driven ${Math.round(info.elapsedS / 60)} min · ${left}`);
    panel.showSpeedo(pos.speedKmh, Number($('topSpeed').value), pos.reason);
    showDrivingLights(info.light, info.lightsAhead);
    // "Nearby only": keep the traffic area centred on the car.
    const movedFar = state.areaCenter && distanceM(pos, state.areaCenter) > NEARBY_MOVE_REFRESH_M;
    if (state.area === 'nearby' && movedFar && Date.now() - state.areaFetchedAt > NEARBY_MIN_GAP_MS) {
      state.areaFetchedAt = Date.now();
      refreshTraffic({ replan: false });
    }
  },
  onRouteChanged: (route, fromSegment) => mapView.drawRoutes([route], 0, { fromSegment, fit: false }),
  onArrive: ({ elapsedS, switches, stopsMade, waitedS }) => {
    stopDrive();
    panel.setDriveInfo(`Arrived in ${Math.round(elapsedS / 60)} min (simulated) · stopped at ${stopsMade} red light${stopsMade === 1 ? '' : 's'} `
      + `(${Math.round(waitedS / 60)} min waiting) · ${switches} reroute${switches === 1 ? '' : 's'}.`);
  },
  onMessage: text => panel.showBanner(text, { autoHideMs: text.startsWith('⛔') ? 12000 : 6000 }),
  autoSwitch: () => $('autoReroute').checked,
  offerSwitch: (text, accept) => panel.showBanner(text, { onAccept: accept }),
});

function startDrive() {
  const route = state.routes[state.selected];
  if (!route) return;
  setPickMode(null);
  state.driving = true;
  panel.setDriving(true);
  panel.setDriveInfo('');
  // The selected route is the planner's best for that traffic picture only if it is the first one.
  drive.start(route, state.to, state.selected === 0 ? state.trafficVersion : null);
  showTripPoints(); // locks the pins
}

// Also called when the car ARRIVES: the simulator has already stopped itself then,
// so check our own flag (not drive.isDriving()) or the screen would never be tidied up.
function stopDrive() {
  if (!state.driving) return;
  state.driving = false;
  drive.stop();
  state.carPos = null;
  mapView.removeCar();
  mapView.showLightCountdowns([]);
  panel.showLightHud(null);
  panel.showSpeedo(null);
  panel.setDriving(false);
  panel.hideBanner();
  showTripPoints(); // unlocks the pins
  if (state.routes.length) showRouteChoices();
  if (state.area === 'nearby') refreshTraffic({ replan: false });
}

$('driveBtn').onclick = () => (drive.isDriving() ? stopDrive() : startDrive());

// Playback speed: can be changed before or during a drive.
drive.setSpeedup($('simSpeed').value);
$('simSpeed').onchange = e => drive.setSpeedup(e.target.value);

// Ticking "Follow car" again jumps straight back to the car.
$('followCar').onchange = e => { if (e.target.checked && state.carPos) mapView.centreOn(state.carPos.lat, state.carPos.lon); };

// "⛔ Close the road ahead" and "🚗 Jam ahead": simulate something suddenly happening in front
// of the car. Each is an ordinary report (closure / jam), so the server's rerouting has to deal with it.
// Distance: at least 1.5 km, and far enough that the car needs ~8 REAL seconds to get there
// (at 30× playback the car covers ~400 m per real second; the reroute needs a moment to arrive).
const aheadDistanceM = () => {
  const kmh = Math.max(state.carPos?.speedKmh || 0, 50);
  return Math.min(6000, Math.max(1500, (kmh / 3.6) * Number($('simSpeed').value) * 8));
};
async function reportAhead(kind, metres, message) {
  const p = drive.pointAhead(metres);
  if (!p) return;
  try {
    await api.addReport(kind, p.lat, p.lon);
    showReports((await api.reports()).reports);
    panel.showBanner(message, { autoHideMs: 4000 });
    drive.recheckNow();
  } catch (e) { panel.showBanner(`Could not add it: ${e.message}`, { autoHideMs: 5000 }); }
}
$('closeAhead').onclick = () => reportAhead('closure', aheadDistanceM(), '⛔ Road closed ahead (simulated). Looking for a way around…');
// A jam's queue is the 500 m BEFORE the reported spot (settings.reports.jam.crawl.queueM),
// so the spot goes 500 m further: the queue then starts where a closure would be.
$('jamAhead').onclick = () => reportAhead('jam', aheadDistanceM() + 500,
  '🚗 Jam ahead (simulated): the road crawls for 500 m. Checking for a faster way…');

// ---------------------------------------------------------------------------
// PART 4b: Traffic-light countdowns (SIMULATED timings, see shared/signalTiming.js).
// Setting "lightDisplay": 'current' = only the light ahead / we are stopped at,
// 'route' = every light still ahead on the route, 'off' = none.
// ---------------------------------------------------------------------------
const lightKey = l => `${l.lat.toFixed(5)},${l.lon.toFixed(5)}`;
const toBubble = (light, st, current) => ({
  key: lightKey(light), lat: light.lat, lon: light.lon, color: st.color, seconds: Math.ceil(st.secondsLeft), current,
});

/** While driving: called on every move with the current light and all lights ahead. */
function showDrivingLights(current, lightsAhead) {
  const mode = settings.lightDisplay;
  if (mode === 'off') { mapView.showLightCountdowns([]); return panel.showLightHud(null); }
  const items = mode === 'route'
    ? lightsAhead.map(({ light, state: st }) => toBubble(light, st, current?.light === light))
    : current ? [toBubble(current.light, current.state, true)] : [];
  mapView.showLightCountdowns(items);
  panel.showLightHud(current);
}

/** Not driving, "Every light on my route": count the selected route's lights down in real time. */
function showRouteLightsIdle() {
  if (drive.isDriving() || document.hidden) return;
  const route = state.routes[state.selected];
  if (settings.lightDisplay !== 'route' || !route) { mapView.showLightCountdowns([]); return; }
  const now = Date.now() / 1000;
  mapView.showLightCountdowns(route.signals.map(s => toBubble(s, signalState(s.plan, s.axis, now), false)));
}
setInterval(showRouteLightsIdle, 1000);

// ---------------------------------------------------------------------------
// PART 4c: Settings, remembered in this browser (localStorage; works without it too).
// ---------------------------------------------------------------------------
const SETTINGS_KEY = 'rerouteSG.settings';
const settings = { lightDisplay: 'current', topSpeedKmh: 70 };
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch { /* storage blocked: use defaults */ }
const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* not saved, still works now */ } };

$('lightDisplay').value = settings.lightDisplay;
$('lightDisplay').onchange = e => {
  settings.lightDisplay = e.target.value;
  saveSettings();
  showRouteLightsIdle();
};

// Top-speed slider: the fastest the driver will go. Works while driving (the car eases to the new speed).
function applyTopSpeed(kmh) {
  $('topSpeedValue').textContent = `${kmh} km/h`;
  drive.setTopSpeed(kmh);
}
$('topSpeed').value = settings.topSpeedKmh;
applyTopSpeed(Number($('topSpeed').value));
$('topSpeed').oninput = e => applyTopSpeed(Number(e.target.value));
$('topSpeed').onchange = e => { settings.topSpeedKmh = Number(e.target.value); saveSettings(); };

// ---------------------------------------------------------------------------
// PART 5: Driver reports.
// ---------------------------------------------------------------------------
function setReportMode(kind) {
  state.reportMode = state.reportMode === kind ? null : kind;
  if (state.reportMode && state.pickMode) { state.pickMode = null; panel.showPickMode(null); }
  panel.showReportMode(state.reportMode);
  mapView.setCrosshair(Boolean(state.pickMode || state.reportMode));
}
$('repJam').onclick = () => setReportMode('jam');
$('repFlood').onclick = () => setReportMode('flood');
$('repClosure').onclick = () => setReportMode('closure');
$('repClear').onclick = async () => {
  await api.clearReports();
  showReports([]);
  if (drive.isDriving()) drive.recheckNow(); else planRoutes({ fit: false });
};

// ---------------------------------------------------------------------------
// PART 6: Layer checkboxes.
// ---------------------------------------------------------------------------
for (const [id, layer] of [['lyRoads', 'roads'], ['lyIncidents', 'incidents'], ['lyFloods', 'floods'], ['lyReports', 'reports'], ['lyLights', 'lights']]) {
  $(id).onchange = e => mapView.setLayerVisible(layer, e.target.checked);
}

// ---------------------------------------------------------------------------
// PART 7: DataMall key box.
// ---------------------------------------------------------------------------
async function refreshKeyState() {
  try {
    const { hasKey, canChange } = await api.keyStatus();
    panel.showKeyState(hasKey, canChange !== false);
  } catch { /* status box shows server problems */ }
}

async function saveKey(key) {
  panel.showKeyMessage(key ? 'Checking the key with DataMall…' : 'Removing…');
  try {
    await api.saveKey(key);
    $('keyInput').value = '';
    panel.showKeyMessage(key ? 'Key saved. Loading live traffic (can take ~10 s)…' : 'Key removed. Showing demo data.');
    await refreshKeyState();
    await refreshTraffic();
    if (key) panel.showKeyMessage('Key saved.');
  } catch (e) {
    panel.showKeyMessage(e.message);
  }
}

$('keyForm').onsubmit = e => {
  e.preventDefault();
  const key = $('keyInput').value.trim();
  if (key) saveKey(key);
};
$('keyClear').onclick = () => { if (confirm('Remove the saved DataMall key from .env?')) saveKey(''); };
$('refreshBtn').onclick = () => refreshTraffic();

// ---------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------
refreshKeyState();
refreshTraffic();
// Every 2 minutes, but only while you can see the page. Coming back to the tab catches up at once.
setInterval(() => { if (!document.hidden) refreshTraffic(); }, TRAFFIC_REFRESH_MS);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - state.trafficAt > TRAFFIC_REFRESH_MS) refreshTraffic();
});
