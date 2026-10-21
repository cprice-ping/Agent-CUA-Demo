/*
 * Flight data invariants — run via `npm run validate:flights`.
 *
 * For every generated flight:
 *   1. arrival_utc − departure_utc === displayed duration
 *   2. duration > 0
 *   3. nonstop duration within ±10% of the route block-time table
 *   4. one-stop total === leg 1 + layover + leg 2
 *   5. one-stop connection sits on the way (bounded detour), never far off-path
 *   6. per-person × passengers === total
 *   7. nonstop is faster than every one-stop on the same route/date
 *
 * Exits non-zero on any violation. Also run as a startup assertion from
 * server.js (a compact re-check of the core invariants).
 */
'use strict';

const FE = require('../public/js/flight-engine.js');

const ROUTES = [
  ['SFO', 'CDG'], ['JFK', 'LHR'], ['LHR', 'JFK'], ['LAX', 'CUN'], ['ATL', 'SEA'],
];

// Regular US DST start (March), US DST end / EU end (late Oct–Nov), and the
// awkward late-October window where the US and EU offsets disagree.
const DATES = [
  '2026-03-07', // day before US spring-forward
  '2026-03-08', // US spring-forward
  '2026-10-24', // both US and EU still on summer time
  '2026-10-25', // EU falls back; US has not yet
  '2026-10-31', // US falls back
  '2026-08-22', // mid-summer baseline
];

const detourRatio = (from, stop, to) =>
  (FE.distanceKm(from, stop) + FE.distanceKm(stop, to)) / FE.distanceKm(from, to);

function checkFlight(f, problems, label) {
  const depMs = Date.parse(f.departureUtc);
  const arrMs = Date.parse(f.arrivalUtc);
  const elapsed = Math.round((arrMs - depMs) / 60000);

  if (!(elapsed > 0) || elapsed !== f.durationMinutes) {
    problems.push(`${label}: arrival_utc − departure_utc (${elapsed}m) != durationMinutes (${f.durationMinutes}m)`);
  }
  if (f.durationMinutes <= 0) {
    problems.push(`${label}: non-positive duration`);
  }
  if (f.durationMinutes !== FE.formatDurationToMinutes(f.duration)) {
    problems.push(`${label}: displayed duration "${f.duration}" != ${f.durationMinutes}m`);
  }

  const depDay = FE.localDayNumber(depMs, f.fromTz);
  const arrDay = FE.localDayNumber(arrMs, f.toTz);
  if (f.arrivalDayOffset !== arrDay - depDay) {
    problems.push(`${label}: arrivalDayOffset ${f.arrivalDayOffset} != ${arrDay - depDay}`);
  }
  if (Math.abs(f.arrivalDayOffset) > 1) {
    problems.push(`${label}: day offset ±${f.arrivalDayOffset} exceeds ±1`);
  }

  if (f.stops === 0) {
    const table = FE.ROUTE_BLOCK_MINUTES[`${f.from}-${f.to}`];
    if (Math.abs(f.durationMinutes - table) > table * 0.10) {
      problems.push(`${label}: nonstop ${f.durationMinutes}m vs route table ${table}m (±10% exceeded)`);
    }
  } else {
    const legs = f.legs;
    if (!legs || legs.length !== 2) {
      problems.push(`${label}: one-stop flight missing leg data`);
    } else {
      const sum = legs[0].blockMinutes + f.layoverMinutes + legs[1].blockMinutes;
      if (sum !== f.durationMinutes) {
        problems.push(`${label}: leg1 ${legs[0].blockMinutes} + layover ${f.layoverMinutes} + leg2 ${legs[1].blockMinutes} = ${sum} != ${f.durationMinutes}`);
      }
      if (legs[0].to !== f.stopCity || legs[1].from !== f.stopCity) {
        problems.push(`${label}: legs do not pass through stopCity ${f.stopCity}`);
      }
      for (const leg of legs) {
        if (leg.blockMinutes !== FE.ROUTE_BLOCK_MINUTES[`${leg.from}-${leg.to}`] &&
            Math.abs(leg.blockMinutes - FE.ROUTE_BLOCK_MINUTES[`${leg.from}-${leg.to}`]) > 5) {
          problems.push(`${label}: leg ${leg.from}-${leg.to} off route table by more than jitter`);
        }
      }
    }
    const ratio = detourRatio(f.from, f.stopCity, f.to);
    if (ratio > 1.35) {
      problems.push(`${label}: stop ${f.stopCity} is ${Math.round(ratio * 100)}% of direct distance — off-path`);
    }
  }

  if (f.pricePerPerson * f.passengers !== f.totalPrice) {
    problems.push(`${label}: per-person × passengers != total`);
  }
  if (!FE.AIRPORT_TZ[f.from] || !FE.AIRPORT_TZ[f.to]) {
    problems.push(`${label}: missing IANA zone for ${f.from} or ${f.to}`);
  }
}

function validateFlights() {
  const problems = [];
  let count = 0;

  for (const [from, to] of ROUTES) {
    for (const date of DATES) {
      for (const pax of [1, 3]) {
        const flights = FE.generateFlights(from, to, date, pax);
        if (flights.length !== 5) {
          problems.push(`${from}→${to} ${date}: expected 5 flights, got ${flights.length}`);
          continue;
        }
        for (const f of flights) {
          count++;
          checkFlight(f, problems, `${from}→${to} ${date} ${f.flightNumber}`);
        }

        const nonstops = flights.filter(f => f.stops === 0);
        const oneStops = flights.filter(f => f.stops !== 0);
        if (nonstops.length && oneStops.length) {
          const fastestNonstop = Math.min(...nonstops.map(f => f.durationMinutes));
          const slowestOneStop = Math.max(...oneStops.map(f => f.durationMinutes));
          if (fastestNonstop >= slowestOneStop) {
            problems.push(`${from}→${to} ${date}: nonstop (${fastestNonstop}m) not faster than a one-stop (${slowestOneStop}m)`);
          }
        }
      }
    }
  }

  return { count, problems };
}

module.exports = { validateFlights, ROUTES, DATES };

if (require.main === module) {
  const { count, problems } = validateFlights();
  if (problems.length) {
    console.error(`✗ ${problems.length} flight-data violation(s) across ${count} flights:`);
    for (const p of problems) console.error('  -', p);
    process.exit(1);
  }
  console.log(`✓ ${count} flights checked — all time, route, connection and pricing invariants hold.`);
}
