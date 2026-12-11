/* ============================================================================
   FILE: public/js/util.js                  LAYER: Screen (browser code)

   IN PLAIN ENGLISH
   Tiny helpers used by the other browser files: find an element, show time
   and distance nicely ("12 min", "3.4 km"), make text safe to insert into
   the page, and pick the colour for a speed band.
   ============================================================================ */

/** Finds a page element by its id. */
export const $ = id => document.getElementById(id);

/** Makes text safe to put inside HTML (so a message can't inject code into the page). */
export const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Seconds → "12 min" or "1 h 5 min". */
export function formatMinutes(seconds) {
  const m = Math.max(0, Math.round(seconds / 60));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Metres → "3.4 km". */
export const formatKm = metres => `${(metres / 1000).toFixed(1)} km`;

/** Reads a colour defined in style.css (e.g. --b1), so light/dark themes stay in one place. */
export const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Colour for an LTA speed band: red (very slow) → orange → yellow → green (60+ km/h). */
export function bandColor(band) {
  if (band <= 2) return cssVar('--b1');
  if (band <= 4) return cssVar('--b3');
  if (band <= 6) return cssVar('--b5');
  return cssVar('--b7');
}

/** Bytes → "41 KB" / "1.2 MB". */
export const formatBytes = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} KB`);

/** Straight-line distance in metres between two { lat, lon } points (good enough within Singapore). */
export function distanceM(a, b) {
  const dy = (b.lat - a.lat) * 111320;
  const dx = (b.lon - a.lon) * 111320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/** "10–19 km/h" for band 2, "70+ km/h" for band 8. */
export const bandRange = band => (band >= 8 ? '70+ km/h' : `${band * 10 - 10}–${band * 10 - 1} km/h`);
