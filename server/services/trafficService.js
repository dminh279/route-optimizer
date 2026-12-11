/* ============================================================================
   FILE: server/services/trafficService.js  LAYER: Services (keep the app's state)

   IN PLAIN ENGLISH
   Keeps a fresh "snapshot" of Singapore's traffic in memory:
     - speed bands (refreshed every 5 min), incidents (every 2 min),
       flood alerts (every 3 min), matching how often LTA updates them
     - the speed lookup (core/speedIndex.js), rebuilt when speed bands refresh
     - a road-name directory of ALL links, to name a point you click on the map
     - a slimmed-down list of roads worth drawing for the whole island:
       the browser could not draw all ~144,000 links, so we send only
       expressways and main roads that are slower than usual.

   About downloads: DataMall cannot filter by location (it ignores filters),
   so the SERVER must download all speed bands. That is ~2.8 MB compressed
   every 5 minutes, and only while someone is using the app. What we CAN
   shrink is what each device downloads: see selectNearby() below.

   It does not know where data comes from. It is handed a "source" (live
   DataMall or demo data) and swaps it when you change your key.
   ============================================================================ */

import { SETTINGS } from '../core/settings.js';
import { buildSpeedIndex } from '../core/speedIndex.js';
import { buildLinkGrid } from '../core/linkGrid.js';
import { distanceM } from '../core/geo.js';
import { createCache } from '../lib/cache.js';

const minutes = m => m * 60_000;

export function createTrafficService({ getSource }) {
  let source = getSource();
  const emptySpeed = { count: 0, index: buildSpeedIndex([]), names: buildLinkGrid([]), roadsToDraw: [] };

  // One cache per DataMall feed, each with its own refresh time.
  const feeds = {
    speed: createCache(minutes(SETTINGS.refreshMinutes.speedBands), async () => {
      const links = await source.speedBands();
      return { count: links.length, index: buildSpeedIndex(links), names: buildLinkGrid(links), roadsToDraw: pickRoadsToDraw(links) };
    }),
    incidents: createCache(minutes(SETTINGS.refreshMinutes.incidents), () => source.incidents()),
    floods: createCache(minutes(SETTINGS.refreshMinutes.floods), () => source.floods()),
  };

  return {
    /**
     * The current traffic picture. If one feed fails, the others still work
     * and the failure is listed in `errors` (shown in the app's status box).
     */
    async snapshot() {
      const errors = [];
      const safely = (cache, name, fallback) =>
        cache.get().catch(e => { errors.push(`${name}: ${e.message}`); return fallback; });

      const [speed, incidents, floods] = await Promise.all([
        safely(feeds.speed, 'Speed bands', emptySpeed),
        safely(feeds.incidents, 'Incidents', []),
        safely(feeds.floods, 'Flood alerts', []),
      ]);
      const times = Object.values(feeds).map(f => f.loadedAt()).filter(Boolean);
      return {
        mode: source.mode,
        updatedAt: times.length ? new Date(Math.min(...times)).toISOString() : null, // age of the oldest feed
        speed, incidents, floods, errors,
      };
    },

    /** Call after the DataMall key changes: uses the new source and forgets old data. */
    switchSource() {
      source = getSource();
      Object.values(feeds).forEach(f => f.reset());
    },
  };
}

/** A road link as a compact row for the map: [startLat, startLon, endLat, endLon, band, category, roadName]. */
export function toRoadRow(l) {
  return [round6(l.startLat), round6(l.startLon), round6(l.endLat), round6(l.endLon), l.band, l.category, l.roadName];
}

/**
 * WHOLE-ISLAND view: which road links to draw.
 * Expressways: always (so you can see their speed). Other trusted roads: only
 * when they are at least SETTINGS.drawWhenCongestionAtLeast bands slower than normal.
 */
export function pickRoadsToDraw(links) {
  const rows = [];
  for (const l of links) {
    const normal = SETTINGS.normalBand[l.category];
    if (!normal || !(l.band >= 1)) continue;
    if (l.category === 1 || normal - l.band >= SETTINGS.drawWhenCongestionAtLeast) rows.push(toRoadRow(l));
  }
  return rows;
}

/**
 * NEARBY view: everything within radiusM of `center` (the car, or the trip start).
 * Unlike the island view it includes ALL trusted roads around you (flowing ones too),
 * because a small area is cheap to send. Route decisions still use the whole island.
 */
export function selectNearby({ snap, reports, center, radiusM }) {
  const near = (p, extraM = 0) => distanceM(center, p) <= radiusM + extraM;
  return {
    roads: snap.speed.index.within(center.lat, center.lon, radiusM).map(toRoadRow),
    incidents: snap.incidents.filter(i => near(i)),
    floods: snap.floods.filter(f => near(f, f.radiusKm * 1000)),
    reports: reports.filter(r => near(r)),
  };
}

const round6 = n => Math.round(n * 1e6) / 1e6;
