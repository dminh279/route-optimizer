/* ============================================================================
   FILE: server/services/reportStore.js     LAYER: Services (keep the app's state)

   IN PLAIN ENGLISH
   Remembers the jams and floods drivers report with the map buttons.
   Reports are shared: everyone using this server sees them, and they count
   as hazards when routes are planned. That is the start of crowdsourcing.
   Each report disappears after SETTINGS.reportLifetimeMin minutes.

   Reports are kept in memory only, so restarting the server clears them.
   A real app would store them in a database; only this file would change.
   ============================================================================ */

import { SETTINGS } from '../core/settings.js';
import { inSingapore } from '../core/geo.js';
import { ValidationError } from '../lib/errors.js';

const MAX_REPORTS = 500;

export function createReportStore({ now = () => Date.now() } = {}) {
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
      if (reports.length >= MAX_REPORTS) reports.shift(); // drop the oldest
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
