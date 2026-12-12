/* ============================================================================
   FILE: server/services/reportStore.js     LAYER: Services (keep the app's state)

   IN PLAIN ENGLISH
   Remembers the jams and floods drivers report with the map buttons.
   Reports are shared: everyone using this server sees them, and they count
   as hazards when routes are planned. That is the start of crowdsourcing.
   Each report disappears after SETTINGS.reportLifetimeMin minutes.

   Reports are kept in memory only, so restarting the server clears them.
   A real app would store them in a database; only this file would change.

   WHOSE REPORTS (createReportBook, at the bottom):
     - on your own computer: one list, shared by everyone using this server
     - HOSTED online: every visitor (browser) gets a PRIVATE list. Anyone can
       try closures and jams, but they only change their own routes, never
       someone else's. (Shared reports online would need accounts first.)
   ============================================================================ */

import { SETTINGS } from '../core/settings.js';
import { inSingapore } from '../core/geo.js';
import { ValidationError } from '../lib/errors.js';

const MAX_REPORTS = 500;

export function createReportStore({ now = () => Date.now(), maxReports = MAX_REPORTS } = {}) {
  let reports = [];
  let nextId = 1;
  let version = 0; // goes up whenever the list changes
  const lifetimeMs = SETTINGS.reportLifetimeMin * 60_000;
  const removeOld = () => {
    const cutoff = now() - lifetimeMs;
    const before = reports.length;
    reports = reports.filter(r => r.createdAt >= cutoff);
    if (reports.length !== before) version++;
  };

  return {
    /** Adds a report { kind: 'jam' | 'flood', lat, lon } and returns it with an id and time. */
    add({ kind, lat, lon }) {
      if (!SETTINGS.reports[kind]) {
        throw new ValidationError(`Unknown report kind "${kind}". Use one of: ${Object.keys(SETTINGS.reports).join(', ')}.`);
      }
      const point = { lat: Number(lat), lon: Number(lon) };
      if (!inSingapore(point)) throw new ValidationError('Reports must be inside Singapore.');
      removeOld();
      if (reports.length >= maxReports) reports.shift(); // drop the oldest
      const report = { id: nextId++, kind, ...point, createdAt: now() };
      reports.push(report);
      version++;
      return report;
    },

    /** All reports that have not expired yet. */
    list() {
      removeOld();
      return reports.map(r => ({ ...r }));
    },

    /** Removes one report (e.g. "lift this road closure"). Returns true if it existed. */
    remove(id) {
      const before = reports.length;
      reports = reports.filter(r => r.id !== Number(id));
      if (reports.length === before) return false;
      version++;
      return true;
    },

    clear() {
      if (reports.length) version++;
      reports = [];
    },

    /** A number that changes whenever reports are added, removed or expire. */
    version() {
      removeOld();
      return version;
    },
  };
}

/**
 * Which report list a request uses: forVisitor(id) → a report store.
 * privatePerVisitor = false: everyone shares one list. true: each visitor id has its own
 * (at most maxVisitors lists are kept; the one used longest ago is forgotten first).
 */
export function createReportBook({
  privatePerVisitor = false,
  maxVisitors = SETTINGS.hosted.privateReportsMaxVisitors,
  maxReportsEach = SETTINGS.hosted.privateReportsMaxEach,
  now,
} = {}) {
  const shared = createReportStore({ now });
  const byVisitor = new Map(); // visitor id → store, used longest ago first
  return {
    privatePerVisitor,
    forVisitor(id) {
      if (!privatePerVisitor) return shared;
      let store = byVisitor.get(id);
      if (store) byVisitor.delete(id); // re-added below, as the most recently used
      else {
        if (byVisitor.size >= maxVisitors) byVisitor.delete(byVisitor.keys().next().value);
        store = createReportStore({ now, maxReports: maxReportsEach });
      }
      byVisitor.set(id, store);
      return store;
    },
  };
}
