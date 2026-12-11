/* ============================================================================
   FILE: server/adapters/demoData.js        LAYER: Adapters

   IN PLAIN ENGLISH
   A pretend traffic source used when no DataMall key is set. It has exactly
   the same shape as the live DataMall source, so the rest of the app works
   the same either way. All demo items are marked "(demo)" so you never
   mistake them for real ones.
   ============================================================================ */

const DEMO_INCIDENTS = [
  { type: 'Accident', lat: 1.3405, lon: 103.8410, message: '(demo) Accident on CTE (towards AYE) after Braddell Rd. Avoid lane 1.' },
  { type: 'Heavy Traffic', lat: 1.3300, lon: 103.9050, message: '(demo) Heavy traffic on PIE (towards Tuas) at Eunos Link.' },
  { type: 'Road Block', lat: 1.3172, lon: 103.8925, message: '(demo) Road block on Sims Ave.' },
  { type: 'Vehicle breakdown', lat: 1.3040, lon: 103.9200, message: '(demo) Vehicle breakdown on ECP (towards City) after Still Rd Sth.' },
];

const DEMO_FLOODS = [
  { lat: 1.3366, lon: 103.7850, radiusKm: 0.15, headline: '(demo) Flash Flood Alert',
    description: '(demo) Flash flood at Bt Timah Rd near Sixth Ave. Please avoid the area.', severity: 'Minor', expires: '' },
];

export function createDemoSource() {
  return {
    mode: 'demo',
    async speedBands() { return []; },  // no fake speeds: routes use the routing engine's normal times
    async incidents() { return DEMO_INCIDENTS; },
    async floods() { return DEMO_FLOODS; },
    async faultyLights() { return []; },
    async signalHeads() { return []; }, // the traffic-light map needs a DataMall key
  };
}
