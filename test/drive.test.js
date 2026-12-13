// Tests for the pretend drive (public/js/drive.js): when it asks the server to look for new routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDriveSimulator } from '../public/js/drive.js';
import { makeRoute } from './helpers.js';

const start = [1.3000, 103.8000], end = [1.3000, 103.8300];
const asView = (r, extra = {}) => ({ ...r, segTimes: r.dur, signals: [], barriers: [], jams: [], summary: { blocked: false }, ...extra });
const straight = asView(makeRoute([start, end]));
const viaNorth = asView(makeRoute([start, [1.3050, 103.8150], end]));

/** A drive whose server answers with `answers` in turn (the last one repeats), recording the traffic versions sent. */
function driveWith(answers, { auto = true } = {}) {
  const sent = [];
  const api = {
    async reroute(pos, to, ahead, trafficVersion) {
      sent.push(trafficVersion);
      const a = answers[Math.min(sent.length - 1, answers.length - 1)];
      return { trafficVersion: 'v1', savingS: 0, reason: '', ...a, current: asView(ahead) };
    },
  };
  const sim = createDriveSimulator({
    api, onMove() {}, onRouteChanged() {}, onArrive() {}, onMessage() {},
    autoSwitch: () => auto, offerSwitch() {},
  });
  return { sim, sent };
}
const stay = { shouldSwitch: false };
const switchTo = best => ({ shouldSwitch: true, savingS: 120, reason: 'less traffic', best });
const recheck = async sim => { sim.recheckNow(); await new Promise(r => setTimeout(r, 0)); };

test('while traffic stays the same, rechecks send the traffic version back (the server then does not search again)', async () => {
  const { sim, sent } = driveWith([stay]);
  sim.start(straight, { lat: end[0], lon: end[1] }, 'v1');
  for (let i = 0; i < 4; i++) await recheck(sim);
  sim.stop();
  assert.deepEqual(sent, ['v1', 'v1', 'v1', 'v1']);
});

test('after switching to a new route, the next 3 rechecks look for routes again (a detour is often beaten once past the problem)', async () => {
  const { sim, sent } = driveWith([switchTo(viaNorth), stay]);
  sim.start(straight, { lat: end[0], lon: end[1] }, 'v1');
  for (let i = 0; i < 6; i++) await recheck(sim);
  sim.stop();
  assert.deepEqual(sent, ['v1', null, null, null, 'v1', 'v1']);
});

test('a drive that starts on a planned detour also looks again on its first 3 rechecks', async () => {
  const { sim, sent } = driveWith([stay]);
  sim.start({ ...viaNorth, detour: true }, { lat: end[0], lon: end[1] }, 'v1');
  for (let i = 0; i < 5; i++) await recheck(sim);
  sim.stop();
  assert.deepEqual(sent, [null, null, null, 'v1', 'v1']);
});

test('an offered switch the driver does not take changes nothing: no extra looks', async () => {
  const { sim, sent } = driveWith([switchTo(viaNorth), stay], { auto: false });
  sim.start(straight, { lat: end[0], lon: end[1] }, 'v1');
  for (let i = 0; i < 3; i++) await recheck(sim);
  sim.stop();
  assert.deepEqual(sent, ['v1', 'v1', 'v1']);
});
