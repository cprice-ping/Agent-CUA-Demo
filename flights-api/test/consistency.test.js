'use strict';

// PRNG consistency guard: the flights-api's copy of flight-engine.js must
// produce byte-identical results to the app's browser copy for the same
// (from,to,date,passengers). If one copy is ever updated without the other,
// booking validation across services breaks — this test fails first.

const assert = require('assert');
const path = require('path');

const apiEngine = require(path.join(__dirname, '..', 'lib', 'flight-engine.js'));
const appEngine = require(path.join(__dirname, '..', '..', 'public', 'js', 'flight-engine.js'));

const CASES = [
  ['JFK', 'LHR', '2026-10-21', 1],
  ['SFO', 'CDG', '2026-10-22', 3],
  ['LHR', 'JFK', '2026-03-07', 2], // DST boundary
  ['ATL', 'SEA', '2026-10-25', 4], // DST boundary
  ['CUN', 'MIA', '2026-08-22', 1],
  ['JFK', 'ORD', '2026-10-21', 2], // empty stop pool (all nonstop)
];

let checked = 0;
for (const [from, to, date, pax] of CASES) {
  const a = apiEngine.generateFlights(from, to, date, pax);
  const b = appEngine.generateFlights(from, to, date, pax);
  assert.strictEqual(a.length, b.length, `${from}->${to} ${date}: count differs`);
  for (let i = 0; i < a.length; i++) {
    assert.deepStrictEqual(a[i], b[i], `${from}->${to} ${date} flight ${i} differs`);
    checked++;
  }
}

console.log(`✓ PRNG consistency: ${checked} flights identical across flights-api and app copies`);
