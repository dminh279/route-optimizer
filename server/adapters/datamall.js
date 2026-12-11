/* ============================================================================
   FILE: server/adapters/datamall.js        LAYER: Adapters (talk to the outside world)

   IN PLAIN ENGLISH
   The only file that knows how LTA DataMall works. It:
     - sends your AccountKey with every request (DataMall guide, section 1)
     - pages through big datasets 500 records at a time using "$skip"
       (the guide's rule: each call returns at most 500 records)
     - converts LTA's field names and text-numbers into the app's own simple
       shapes, so nothing else in the app ever sees LTA's raw format.

   Why this matters: LTA renames fields from time to time (the guide's change
   log shows Band → SpeedBand, VCCType → VehicleType, new v2/v3/v4 URLs).
   When that happens, only this file needs fixing.

   SHAPES PRODUCED
   RoadSpeed:   { id, roadName, category, band, speedKmh, startLat, startLon, endLat, endLon }
   Incident:    { type, lat, lon, message }
   Flood:       { lat, lon, radiusKm, headline, description, severity, expires }
   FaultyLight: { alarmId, nodeId, type, lat, lon, maintenance, startDate, endDate, message }
   SignalHead:  { lat, lon }   (one traffic-light head; core/junctions.js groups them)
   ============================================================================ */

import { svy21ToLatLon } from '../core/svy21.js';
import { inSingapore } from '../core/geo.js';
import { readZip } from '../lib/zip.js';
import { readShapefilePoints } from '../lib/shapefile.js';

const BASE_URL = 'https://datamall2.mytransport.sg/ltaodataservice';
const MAX_LAYER_BYTES = 50_000_000; // refuse surprisingly large map-layer downloads
const PAGE_SIZE = 500;

/**
 * Creates a traffic source backed by live DataMall data.
 * Every traffic source (this one, or the demo one) has the same four members:
 * mode, speedBands(), incidents(), floods().
 */
export function createDataMallSource({ key, fetchImpl = fetch, parallelPages = 8 }) {
  // One request to one DataMall endpoint, starting at record number `skip`.
  async function getPage(endpoint, skip = 0) {
    const url = `${BASE_URL}/${endpoint}${skip ? `?$skip=${skip}` : ''}`;
    const res = await fetchImpl(url, {
      headers: { AccountKey: key, accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`DataMall ${endpoint} replied HTTP ${res.status}`);
    return res.json();
  }

  // Fetches every record of a dataset: asks for several pages at once and
  // stops at the first page with fewer than 500 records (that is the last one).
  async function getAll(endpoint) {
    const rows = [];
    for (let start = 0; start < 1_000_000; start += PAGE_SIZE * parallelPages) {
      const skips = Array.from({ length: parallelPages }, (_, i) => start + i * PAGE_SIZE);
      const pages = await Promise.all(skips.map(s => getPage(endpoint, s).then(j => j.value || [])));
      let lastPageReached = false;
      for (const page of pages) {
        rows.push(...page);
        if (page.length < PAGE_SIZE) lastPageReached = true;
      }
      if (lastPageReached) break;
    }
    return rows;
  }

  return {
    mode: 'live',
    async speedBands() { return (await getAll('v4/TrafficSpeedBands')).map(parseSpeedBand).filter(Boolean); },
    async incidents() { return (await getAll('TrafficIncidents')).map(parseIncident).filter(Boolean); },
    async floods() { return parseFloodAlerts(await getPage('PubFloodAlerts')); },
    async faultyLights() { return (await getAll('v2/FaultyTrafficLights')).map(parseFaultyLight).filter(Boolean); },

    /**
     * Every traffic-light head in Singapore, from the "TrafficLight" geospatial layer.
     * DataMall replies with a download link (valid 15 min) to a .zip holding a shapefile
     * in SVY21 coordinates. We unzip it in memory, read the points and convert them.
     */
    async signalHeads() {
      const reply = await getPage('GeospatialWholeIsland?ID=TrafficLight');
      const link = reply.value?.[0]?.Link;
      if (!link) throw new Error('DataMall gave no download link for the TrafficLight layer');
      const res = await fetchImpl(link, { signal: AbortSignal.timeout(60000) }); // no key needed for this link
      if (!res.ok) throw new Error(`TrafficLight layer download replied HTTP ${res.status}`);
      const zip = Buffer.from(await res.arrayBuffer());
      if (zip.length > MAX_LAYER_BYTES) throw new Error('TrafficLight layer is unexpectedly large');
      const shp = readZip(zip).find(e => /\.shp$/i.test(e.name));
      if (!shp) throw new Error('TrafficLight layer has no .shp file');
      return readShapefilePoints(shp.read()).map(p => svy21ToLatLon(p.x, p.y)).filter(inSingapore);
    },
  };
}

/** Asks DataMall whether a key works (one small request). Resolves true or false. */
export async function isValidKey(key, fetchImpl = fetch) {
  const res = await fetchImpl(`${BASE_URL}/TrafficIncidents`, {
    headers: { AccountKey: key, accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  return res.ok;
}

// ---------------------------------------------------------------------------
// Converters: one LTA record in → one app object out (or null if unusable).
// LTA sends many numbers as text (e.g. "103.838305"), so everything goes through toNumber.
// ---------------------------------------------------------------------------
const toNumber = v => (v === undefined || v === null || v === '' ? NaN : Number(v));

/** Traffic Speed Bands record → RoadSpeed. */
export function parseSpeedBand(row) {
  const s = {
    id: String(row.LinkID ?? ''),
    roadName: row.RoadName || '',
    category: toNumber(row.RoadCategory),
    band: toNumber(row.SpeedBand),
    speedKmh: null,
    startLat: toNumber(row.StartLat), startLon: toNumber(row.StartLon),
    endLat: toNumber(row.EndLat), endLon: toNumber(row.EndLon),
  };
  if (![s.band, s.startLat, s.startLon, s.endLat, s.endLon].every(Number.isFinite)) return null;
  // Typical speed for this band: the middle of LTA's Minimum/MaximumSpeed, or the band's
  // own range (band 1 = 0-9 km/h, 2 = 10-19, ...). Band 8 (70+) has no upper limit, so null.
  const min = toNumber(row.MinimumSpeed), max = toNumber(row.MaximumSpeed);
  if (s.band >= 1 && s.band < 8) {
    s.speedKmh = Number.isFinite(min) && Number.isFinite(max) ? (min + max) / 2 : s.band * 10 - 5;
  }
  return s;
}

/** Traffic Incidents record → Incident. */
export function parseIncident(row) {
  const i = { type: row.Type || 'Miscellaneous', lat: toNumber(row.Latitude), lon: toNumber(row.Longitude), message: row.Message || '' };
  return Number.isFinite(i.lat) && Number.isFinite(i.lon) ? i : null;
}

/**
 * Faulty Traffic Lights record → FaultyLight.
 * The guide: Type 2 = Blackout, 13 = Flashing Yellow; EndDate is empty unless it is
 * scheduled maintenance; X/YCoordinate are SVY21 metres (converted to lat/lon here).
 */
const FAULT_TYPES = { 2: 'Blackout', 13: 'Flashing Yellow' };
export function parseFaultyLight(row) {
  const easting = toNumber(row.XCoordinate), northing = toNumber(row.YCoordinate);
  if (!Number.isFinite(easting) || !Number.isFinite(northing)) return null;
  const p = svy21ToLatLon(easting, northing);
  if (!inSingapore(p)) return null;
  return {
    alarmId: row.AlarmID || '', nodeId: String(row.NodeID ?? ''),
    type: FAULT_TYPES[toNumber(row.Type)] || `Fault type ${row.Type}`,
    lat: p.lat, lon: p.lon,
    maintenance: Boolean(row.EndDate), startDate: row.StartDate || '', endDate: row.EndDate || '',
    message: row.Message || '',
  };
}

/**
 * PUB Flood Alerts response → list of Flood.
 * The guide documents a `circle` field "lat,lon radiusKm" (e.g. "1.35479,103.88611 0.05")
 * but not exactly where it sits in the response, so we search the whole response for it.
 * Alerts that were cancelled ("Cancel") or have expired are skipped.
 */
export function parseFloodAlerts(json, now = Date.now()) {
  const floods = [];
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node.circle === 'string') {
      const m = node.circle.trim().match(/^(-?[\d.]+)\s*,\s*(-?[\d.]+)\s+([\d.]+)/);
      const expired = node.expires && Date.parse(node.expires) < now;
      if (m && node.msgType !== 'Cancel' && !expired) {
        floods.push({
          lat: Number(m[1]), lon: Number(m[2]), radiusKm: Number(m[3]),
          headline: node.headline || 'Flood alert',
          description: node.description || node.areaDesc || '',
          severity: node.severity || '', expires: node.expires || '',
        });
      }
    }
    Object.values(node).forEach(walk);
  })(json);
  return floods;
}
