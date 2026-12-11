/* ============================================================================
   FILE: public/js/mapView.js               LAYER: Screen (browser code)

   IN PLAIN ENGLISH
   Everything that is drawn on the map. It uses Leaflet, a free map library.
   The map is a stack of see-through sheets ("layers"):
     roads      coloured lines for road speeds
     incidents  accident / roadwork / breakdown icons
     floods     blue circles for PUB flood alerts
     reports    jams and floods reported by drivers
     lights     traffic-light junctions (nearby view) and faulty lights (always)
     routes     the route choices (chosen one in colour, others grey; 🚦 dots on the chosen one)
     countdowns red/amber/green bubbles with seconds left on (simulated) traffic lights
     trip       the A and B pins (draggable)
     area       the dashed circle of the "Nearby only" traffic view
   This file only draws. It never decides anything: main.js tells it what to show.
   ============================================================================ */

import { escapeHtml, bandColor, bandRange, cssVar } from './util.js';

const SINGAPORE_CENTRE = [1.3521, 103.8198];

export function createMapView(elementId, { onMapClick, onUserMove }) {
  // --- The base map ----------------------------------------------------------
  const map = L.map(elementId, { preferCanvas: true }).setView(SINGAPORE_CENTRE, 12);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  map.on('click', e => onMapClick(e.latlng.lat, e.latlng.lng));
  map.on('dragstart', () => onUserMove?.()); // the user grabbed the map (used to pause "Follow car")

  // Drawing thousands of road lines is much faster on a single "canvas" than as separate page elements.
  const canvas = L.canvas({ padding: 0.3 });
  const layers = {
    roads: L.layerGroup().addTo(map),
    incidents: L.layerGroup().addTo(map),
    floods: L.layerGroup().addTo(map),
    reports: L.layerGroup().addTo(map),
    lights: L.layerGroup().addTo(map),
    routes: L.layerGroup().addTo(map),
    countdowns: L.layerGroup().addTo(map),
    trip: L.layerGroup().addTo(map),
    area: L.layerGroup().addTo(map),
  };

  // --- Small icon makers -----------------------------------------------------
  const emojiIcon = emoji => L.divIcon({ className: '', html: `<div class="mk">${emoji}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] });
  const pinIcon = (text, cls) => L.divIcon({ className: '', html: `<span class="dot ${cls}">${text}</span>`, iconSize: [20, 20], iconAnchor: [10, 10] });
  const carIcon = L.divIcon({ className: '', html: '<div class="car"></div>', iconSize: [22, 22], iconAnchor: [11, 11] });
  const incidentEmoji = type =>
    /accident/i.test(type) ? '💥' : /road block/i.test(type) ? '⛔' : /roadwork/i.test(type) ? '🚧'
      : /heavy/i.test(type) ? '🐢' : /breakdown/i.test(type) ? '🛻' : '⚠️';
  const lightDot = { renderer: canvas, radius: 4, color: '#1b1f24', weight: 1.5, fillColor: '#f2c94c', fillOpacity: 1 };

  let car = null;
  const countdowns = new Map(); // traffic-light key → its countdown bubble
  const toLatLngs = coords => coords.map(([lon, lat]) => [lat, lon]);

  return {
    /** Draws road speeds, incidents, flood alerts and traffic lights from /api/traffic. */
    drawTraffic({ roads = [], incidents = [], floods = [], junctions = [], faultyLights = [] }) {
      layers.roads.clearLayers();
      layers.incidents.clearLayers();
      layers.floods.clearLayers();
      layers.lights.clearLayers();

      // Traffic-light junctions: small yellow dots. Each row: [lat, lon, numberOfSignalHeads]
      for (const [lat, lon, heads] of junctions) {
        L.circleMarker([lat, lon], lightDot).bindTooltip(`🚦 Traffic lights (${heads} signal heads)`).addTo(layers.lights);
      }
      // Faulty lights (live): a framed 🚦 icon with LTA's message.
      for (const l of faultyLights) {
        L.marker([l.lat, l.lon], { icon: L.divIcon({ className: '', html: '<div class="mk faulty">🚦</div>', iconSize: [26, 26], iconAnchor: [13, 13] }) })
          .bindPopup(`<b>Faulty traffic light: ${escapeHtml(l.type)}</b>${l.maintenance ? ' (scheduled maintenance)' : ''}<br>${escapeHtml(l.message)}`)
          .addTo(layers.lights);
      }

      // Each road row: [startLat, startLon, endLat, endLon, band, category, roadName]
      for (const [lat1, lon1, lat2, lon2, band, category, name] of roads) {
        L.polyline([[lat1, lon1], [lat2, lon2]], { renderer: canvas, color: bandColor(band), weight: category === 1 ? 3 : 2, opacity: 0.85 })
          .bindTooltip(`${escapeHtml(name)}: ${bandRange(band)}`, { sticky: true })
          .addTo(layers.roads);
      }
      for (const i of incidents) {
        L.marker([i.lat, i.lon], { icon: emojiIcon(incidentEmoji(i.type)) })
          .bindPopup(`<b>${escapeHtml(i.type)}</b><br>${escapeHtml(i.message)}`)
          .addTo(layers.incidents);
      }
      for (const f of floods) {
        L.circle([f.lat, f.lon], { radius: Math.max(f.radiusKm * 1000, 120), color: '#1e6fd9', fillOpacity: 0.25, weight: 2 })
          .bindPopup(`<b>${escapeHtml(f.headline)}</b><br>${escapeHtml(f.description)}${f.severity ? `<br><i>Severity: ${escapeHtml(f.severity)}</i>` : ''}`)
          .addTo(layers.floods);
        L.marker([f.lat, f.lon], { icon: emojiIcon('🌊') }).addTo(layers.floods);
      }
    },

    /**
     * Draws driver reports (jam / flood / road closure). Clicking one opens a small
     * box with a button to remove it ("Lift this closure"), which calls onRemove(id).
     */
    drawReports(reports, { onRemove } = {}) {
      layers.reports.clearLayers();
      const look = {
        jam: { icon: '🚗', label: 'Reported jam', radius: 80, remove: 'Remove this report' },
        flood: { icon: '🌊', label: 'Reported flood', radius: 120, remove: 'Remove this report' },
        closure: { icon: '⛔', label: 'Road closed', radius: 40, remove: 'Lift this closure (reopen the road)' },
      };
      for (const r of reports) {
        const k = look[r.kind] || look.jam;
        // interactive: false, so clicking the circle doesn't also count as a click on the map
        L.circle([r.lat, r.lon], { radius: k.radius, color: cssVar('--warn'), weight: 1, fillOpacity: 0.15, interactive: false }).addTo(layers.reports);
        const box = document.createElement('div');
        box.innerHTML = `<b>${k.label}</b><br><small>${new Date(r.createdAt).toLocaleTimeString()}</small><br>`;
        const button = document.createElement('button');
        button.className = 'link';
        button.textContent = k.remove;
        button.onclick = () => { map.closePopup(); onRemove?.(r.id); };
        box.appendChild(button);
        L.marker([r.lat, r.lon], { icon: emojiIcon(k.icon), title: k.label }).bindPopup(box).addTo(layers.reports);
      }
    },

    /**
     * Shows countdown bubbles on traffic lights: items = [{ key, lat, lon, color, seconds, current }].
     * Bubbles are reused between updates (only their text/colour changes), so they don't flicker.
     */
    showLightCountdowns(items) {
      const keep = new Set();
      for (const it of items) {
        keep.add(it.key);
        const size = it.current ? 36 : 24;
        const html = `<div class="cd ${it.color}${it.current ? ' current' : ''}">${it.seconds}</div>`;
        const icon = () => L.divIcon({ className: '', html, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
        let marker = countdowns.get(it.key);
        if (!marker) {
          marker = L.marker([it.lat, it.lon], { icon: icon(), interactive: false, zIndexOffset: it.current ? 950 : 900 }).addTo(layers.countdowns);
          countdowns.set(it.key, marker);
        } else if (marker.options.icon.options.html !== html) {
          marker.setIcon(icon());
          marker.setZIndexOffset(it.current ? 950 : 900);
        }
      }
      for (const [key, marker] of countdowns) {
        if (!keep.has(key)) { layers.countdowns.removeLayer(marker); countdowns.delete(key); }
      }
    },

    /**
     * Draws the A (start) and B (end) pins. Pins can be dragged unless `locked`
     * (while driving); onDragEnd('from' | 'to', lat, lon) is called when one is dropped.
     */
    drawTrip(from, to, { onDragEnd, locked = false } = {}) {
      layers.trip.clearLayers();
      for (const [which, p, text, cls] of [['from', from, 'A', 'a'], ['to', to, 'B', 'b']]) {
        if (!p) continue;
        const marker = L.marker([p.lat, p.lon], { icon: pinIcon(text, cls), draggable: !locked, title: p.label || '' });
        if (p.label) marker.bindTooltip(escapeHtml(p.label));
        marker.on('dragend', () => { const ll = marker.getLatLng(); onDragEnd?.(which, ll.lat, ll.lng); });
        marker.addTo(layers.trip);
      }
    },

    /** Moves the map to a point (used after choosing a search result). */
    focus(lat, lon, zoom = 15) { map.setView([lat, lon], Math.max(map.getZoom(), zoom)); },

    /** The point in the middle of the map, as { lat, lon }. */
    center() { const c = map.getCenter(); return { lat: c.lat, lon: c.lng }; },

    /** Dashed circle showing the "Nearby only" area, or nothing when center is null. */
    drawArea(center, radiusM) {
      layers.area.clearLayers();
      if (!center) return;
      L.circle([center.lat, center.lon], { radius: radiusM, color: cssVar('--accent'), weight: 1.5, dashArray: '6 6', fill: false, interactive: false })
        .addTo(layers.area);
    },

    /**
     * Draws route choices. The selected one is drawn in the accent colour, with
     * its slow parts coloured by LTA speed band; the others are grey and clickable.
     * fromSegment: while driving, only the part still ahead is drawn.
     */
    drawRoutes(routes, selectedIndex, { onSelect, fromSegment = 0, fit = true } = {}) {
      layers.routes.clearLayers();
      routes.forEach((r, i) => {
        if (i === selectedIndex) return;
        L.polyline(toLatLngs(r.coords), { color: '#8892a0', weight: 5, opacity: 0.6 })
          .on('click', () => onSelect?.(i))
          .addTo(layers.routes);
      });

      const r = routes[selectedIndex];
      if (!r) return;
      L.polyline(toLatLngs(r.coords.slice(fromSegment)), { color: cssVar('--accent'), weight: 9, opacity: 0.4 }).addTo(layers.routes);
      for (let i = fromSegment; i < r.segBands.length; i++) {
        const band = r.segBands[i];
        if (!band || band >= 7) continue; // only highlight the slow parts
        L.polyline(toLatLngs([r.coords[i], r.coords[i + 1]]), { color: bandColor(band), weight: 5 }).addTo(layers.routes);
      }
      // Traffic lights still ahead on the chosen route.
      for (const s of r.signals || []) {
        if (s.segIndex < fromSegment) continue;
        L.circleMarker([s.lat, s.lon], { ...lightDot, radius: 5 })
          .bindTooltip(`🚦 Traffic lights (simulated): ${s.plan.cycleS} s round, ${s.plan.greenS} s green for you, about ${Math.round(s.expectedWaitS)} s average wait`)
          .addTo(layers.routes);
      }
      if (fit) map.fitBounds(L.latLngBounds(toLatLngs(r.coords)), { padding: [40, 40] });
    },

    clearRoutes() { layers.routes.clearLayers(); },

    /**
     * The moving car during a simulated drive.
     * follow = true keeps the map centred on the car (smoothly, every move);
     * otherwise the map only moves when the car is about to leave the screen.
     */
    moveCar(lat, lon, { follow = false } = {}) {
      if (!car) {
        car = L.marker([lat, lon], { icon: carIcon, zIndexOffset: 1000 }).addTo(map);
        map.setView([lat, lon], Math.max(map.getZoom(), 16));
      }
      car.setLatLng([lat, lon]);
      if (follow) map.panTo([lat, lon], { animate: true, duration: 0.2, easeLinearity: 1, noMoveStart: true });
      else if (!map.getBounds().pad(-0.2).contains([lat, lon])) map.panTo([lat, lon]);
    },

    /** Jump to the car and zoom in (used when "Follow car" is switched back on). */
    centreOn(lat, lon) { map.setView([lat, lon], Math.max(map.getZoom(), 16)); },
    removeCar() {
      if (car) map.removeLayer(car);
      car = null;
    },

    /** Shows or hides one layer: 'roads' | 'incidents' | 'floods' | 'reports' | 'lights'. */
    setLayerVisible(name, visible) {
      if (visible) map.addLayer(layers[name]); else map.removeLayer(layers[name]);
    },

    /** Crosshair cursor while placing a report. */
    setCrosshair(on) { map.getContainer().style.cursor = on ? 'crosshair' : ''; },
  };
}
