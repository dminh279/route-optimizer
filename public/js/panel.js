/* ============================================================================
   FILE: public/js/panel.js                 LAYER: Screen (browser code)

   IN PLAIN ENGLISH
   Everything shown in the sidebar on the left: the live/demo status box,
   the key box, the From/To fields and their search results, the list of
   routes, the drive button, the pop-up banner at the top of the map
   ("Rerouted: saves 5 min"), and the big traffic-light countdown in the
   map's corner.
   Like mapView.js, this file only displays things. main.js decides when.
   ============================================================================ */

import { $, escapeHtml, formatMinutes, formatKm, formatBytes } from './util.js';

const time = iso => (iso ? new Date(iso).toLocaleTimeString() : '');

// --- Status box ---------------------------------------------------------------
/** Shows live/demo state, what is on the map, and how much this device downloaded. */
export function showStatus(t) {
  const box = $('dataStatus');
  box.className = 'status' + (t.mode === 'demo' ? ' demo' : '');
  const where = t.area?.type === 'nearby' ? `Nearby ${t.area.radiusKm} km` : 'Whole island';
  const main = t.mode === 'demo'
    ? '<b>Demo data.</b> Add your DataMall key below for live traffic.'
    : `<b>Live</b> · ${where}: ${t.roads.length.toLocaleString()} roads drawn · ${t.incidents.length} incidents · ${t.floods.length} flood alerts`;
  box.innerHTML = `${main} <span class="hint small">(${time(t.updatedAt)})</span>`
    + t.errors.map(e => `<span class="err small">${escapeHtml(e)}</span>`).join('');

  const s = t.size;
  $('areaInfo').textContent = s && s.downloaded
    ? `Last update downloaded ${formatBytes(s.downloaded)} (${formatBytes(s.unpacked)} unpacked).`
    : '';
}
export function showStatusError(message) {
  $('dataStatus').innerHTML = `<span class="err">${escapeHtml(message)}</span>`;
}

// --- Key box ------------------------------------------------------------------
/** canChange = false on the hosted app: the key is set in the host's settings, so the box is hidden. */
export function showKeyState(hasKey, canChange = true) {
  $('keyBox').hidden = !canChange;
  if (!canChange) return;
  $('keyState').textContent = hasKey ? 'Saved' : 'Not set';
  $('keyState').className = 'pill ' + (hasKey ? 'ok' : 'no');
  $('keyClear').hidden = !hasKey;
  if (!hasKey) $('keyBox').open = true;
}

/** Says who sees the reports: everyone (on your computer) or only you (hosted online). */
export function showReportScope(isPrivate) {
  $('reportScope').textContent = isPrivate
    ? 'Your reports are private: they only change your own routes'
    : 'Reports are shared with everyone using this app';
}
export const showKeyMessage = text => { $('keyMsg').textContent = text; };

// --- Trip: From (A) and To (B) ------------------------------------------------
const fieldIds = { from: { input: 'fromInput', results: 'fromResults', pick: 'fromPick' },
                   to: { input: 'toInput', results: 'toResults', pick: 'toPick' } };

/** Puts each point's name (or coordinates) into its field. */
export function showTrip(from, to) {
  const text = p => (p ? p.label || `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` : '');
  $('fromInput').value = text(from);
  $('toInput').value = text(to);
}

/** What the user typed in a field. */
export const typedText = which => $(fieldIds[which].input).value.trim();

/** Shows a message (e.g. "Searching…") under a field. */
export function showResultsMessage(which, message) {
  const box = $(fieldIds[which].results);
  box.innerHTML = `<div class="msg">${escapeHtml(message)}</div>`;
  box.hidden = false;
}

/** Shows search results under a field; clicking one calls onChoose(place). */
export function showResults(which, places, onChoose) {
  if (!places.length) return showResultsMessage(which, 'No places found in Singapore. Try other words, or use 📍 to pick on the map.');
  const box = $(fieldIds[which].results);
  box.innerHTML = places.map((p, i) =>
    `<button type="button" data-i="${i}">${escapeHtml(p.name)}<span class="addr">${escapeHtml(p.address)}</span></button>`).join('');
  box.hidden = false;
  box.querySelectorAll('button').forEach(b => { b.onclick = () => onChoose(places[Number(b.dataset.i)]); });
  box.querySelector('button')?.focus();
}

export function hideResults(which) { $(fieldIds[which].results).hidden = true; }

/** Highlights the 📍 button of the field being picked on the map (or none). */
export function showPickMode(which) {
  for (const w of ['from', 'to']) $(fieldIds[w].pick).classList.toggle('on', w === which);
  $('tripHint').innerHTML = which
    ? `Now click the map to set the <b>${which === 'from' ? 'start (A)' : 'end (B)'}</b>.`
    : 'Type a place and press <b>Enter</b>, or click <b>📍</b> and then the map. You can also drag the A/B pins.';
}

// --- Route list ---------------------------------------------------------------
export function hideRoutes() { $('routesCard').hidden = true; }
export function showRoutesMessage(html) {
  $('routesCard').hidden = false;
  $('routes').innerHTML = `<p class="hint">${html}</p>`;
}

/**
 * One card per route: total time, length, how much traffic and hazards add,
 * which hazards it passes, and how much of it has live LTA speeds (the rest
 * uses normal-traffic times, so its estimate is less certain).
 * The fastest is tagged "FASTEST NOW".
 */
export function showRoutes(routes, selectedIndex, onSelect, { noWayThrough = false, searchIncomplete = false } = {}) {
  $('routesCard').hidden = false;
  if (!routes.length) return showRoutesMessage('No route found between these points.');
  const best = routes[0].summary.totalS;
  // "No open route FOUND", not "impossible": the search tries a limited number of detours.
  const warning = noWayThrough
    ? `<p class="noway">⛔ <b>No open route found.</b> Every route we tried runs into a closed road`
      + (searchIncomplete ? ' (part of the search could not be done: the routing service did not answer in time, so try again)' : '')
      + '. Click a ⛔ on the map and choose <i>Lift this closure</i> to reopen it.</p>'
    : '';
  $('routes').innerHTML = warning + routes.map((r, i) => {
    const s = r.summary;
    const trafficDelay = s.withTrafficS - s.freeFlowS;
    const passed = r.hits.filter(h => !h.blocking);
    const hazards = [...new Set(passed.map(h => h.label))].join(', ');
    const hazardDelay = passed.reduce((sum, h) => sum + h.delayS, 0);
    // A hazard whose queue already shows in LTA's live speed adds nothing extra (no double counting).
    const hazardNote = hazardDelay >= 30 ? `+${formatMinutes(hazardDelay)}` : 'already in the traffic time';
    const live = Math.round((s.liveCoverage || 0) * 100);
    return `<div class="route ${i === selectedIndex ? 'sel' : ''}${s.blocked ? ' blocked' : ''}" data-i="${i}" tabindex="0">
      <div class="top">
        <span class="eta">${s.blocked ? '⛔ Closed' : formatMinutes(s.totalS)}</span>
        ${s.blocked ? '' : i === 0 ? '<span class="tag">FASTEST NOW</span>' : `<span class="meta">+${formatMinutes(s.totalS - best)}</span>`}
      </div>
      ${s.blocked ? '<div class="haz">Runs into a closed road: the car would have to stop there.</div>' : ''}
      <div class="meta">${formatKm(s.lengthM)} · empty roads ${formatMinutes(s.freeFlowS)}${trafficDelay >= 30 ? ` · traffic +${formatMinutes(trafficDelay)}` : ''}${r.detour ? ' · detour' : ''}</div>
      <div class="meta" title="Share of this route with a live LTA speed reading. The rest uses normal-traffic times.">live speeds on ${live}% of it</div>
      ${s.signalCount ? `<div class="sig">🚦 ${s.signalCount} traffic light${s.signalCount === 1 ? '' : 's'}${s.signalWaitS >= 30 ? ` (+${formatMinutes(s.signalWaitS)} waiting)` : ''}</div>` : ''}
      ${hazards ? `<div class="haz">Passes: ${escapeHtml(hazards)} (${hazardNote})</div>` : ''}
    </div>`;
  }).join('');
  $('routes').querySelectorAll('.route').forEach(el => {
    el.onclick = () => onSelect(Number(el.dataset.i));
    el.onkeydown = e => { if (e.key === 'Enter') onSelect(Number(el.dataset.i)); };
  });
}

// --- Drive controls -----------------------------------------------------------
export function setDriving(on) {
  $('driveBtn').textContent = on ? '■ Stop drive' : '▶ Simulate drive';
  $('closeAhead').hidden = !on;
  $('jamAhead').hidden = !on;
  if (on) showRoutesMessage('Driving the selected route. Traffic is rechecked as you go.');
}

// --- Speedometer: the car's speed, a bar up to the top speed, and WHY it drives that fast --------
const REASON_TEXT = {
  'starting': 'Starting off',
  'speeding up': 'Speeding up',
  'top speed': 'At your top speed',
  'traffic': 'Keeping to the traffic speed',
  'crawling in a jam': 'Crawling: reported jam',
  'slowing for a jam ahead': 'Slowing down: jam ahead',
  'slowing for a bend': 'Slowing for a bend',
  'braking for a red light': 'Braking for a red light',
  'braking for an amber light': 'Braking for an amber light',
  'stopped at a red light': 'Stopped at a red light',
  'braking: road closed ahead': 'Braking: road closed ahead',
  'stopped: road closed ahead': 'Stopped: road closed ahead',
  'arriving': 'Slowing down to arrive',
};
export function showSpeedo(speedKmh, topKmh, reason) {
  const box = $('speedo');
  if (speedKmh === null) { box.hidden = true; return; }
  const pct = Math.min(100, (speedKmh / topKmh) * 100);
  box.innerHTML = `<div class="kmh">${Math.round(speedKmh)} <small>km/h</small></div>
    <div class="bar" aria-hidden="true"><i style="width:${pct.toFixed(0)}%"></i></div>
    <div class="why">${escapeHtml(REASON_TEXT[reason] || reason)}</div>`;
  box.hidden = false;
}

// --- The current traffic light, big, in the corner of the map ---------------------
const COLOR_WORD = { red: 'Red', amber: 'Amber', green: 'Green' };
/**
 * current = { state: { color, secondsLeft }, distanceM, waiting } from motion.js, or null to hide.
 * Shows a big coloured circle with the seconds until the light changes.
 */
export function showLightHud(current) {
  const hud = $('lightHud');
  if (!current) { hud.hidden = true; return; }
  const { color, secondsLeft } = current.state;
  const seconds = Math.ceil(secondsLeft);
  const what = current.waiting
    ? `Stopped at a ${color} light`
    : `${COLOR_WORD[color]} light in ${Math.round(current.distanceM)} m`;
  const then = color === 'green' ? `turns amber in ${seconds} s` : `turns green in ${Math.ceil(current.state.secondsToGreen)} s`;
  hud.innerHTML = `<div class="hud-light ${color}">${seconds}</div>
    <div><div class="what">${what}</div><div class="hint small">${then}</div><div class="note">simulated timing</div></div>`;
  hud.hidden = false;
}
export const setDriveInfo = text => { $('driveInfo').textContent = text; };

// --- Report buttons -----------------------------------------------------------
export function showReportMode(kind) {
  $('repJam').classList.toggle('on', kind === 'jam');
  $('repFlood').classList.toggle('on', kind === 'flood');
  $('repClosure').classList.toggle('on', kind === 'closure');
}

// --- Banner at the top of the map -----------------------------------------------
let bannerTimer;
/** Shows a message. With onAccept, adds "Switch" / "Keep" buttons. autoHideMs hides it after a while. */
export function showBanner(text, { onAccept, autoHideMs } = {}) {
  const b = $('banner');
  b.innerHTML = `<span>${escapeHtml(text)}</span>`
    + (onAccept ? '<button id="bannerAccept">Switch</button><button id="bannerDismiss" class="ghost">Keep</button>' : '');
  b.hidden = false;
  if (onAccept) {
    $('bannerAccept').onclick = () => { hideBanner(); onAccept(); };
    $('bannerDismiss').onclick = hideBanner;
  }
  clearTimeout(bannerTimer);
  if (autoHideMs) bannerTimer = setTimeout(hideBanner, autoHideMs);
}
export function hideBanner() { $('banner').hidden = true; }
