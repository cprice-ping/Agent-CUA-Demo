/*
 * SkyPath flight data engine — single source of truth.
 *
 * Loaded by the browser as a plain <script> (exposes window.FlightEngine)
 * and by server.js / scripts/validate-flights.js via require(). This is the
 * only copy of the generator: the server re-generates flights to validate
 * booking requests, so the two sides must never drift.
 *
 * Time model: every flight stores UTC instants (departureUtc / arrivalUtc).
 * Local times, the day-offset badge and the duration are all DERIVED from
 * those instants via the IANA time zone database (Intl) — duration is never
 * stored separately from the instants it describes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FlightEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ── Airports ────────────────────────────────────────────────────────────
  const AIRPORTS = {
    JFK: 'New York (JFK)', LAX: 'Los Angeles (LAX)', ORD: 'Chicago (ORD)',
    SFO: 'San Francisco (SFO)', BOS: 'Boston (BOS)', MIA: 'Miami (MIA)',
    SEA: 'Seattle (SEA)', DFW: 'Dallas / Fort Worth (DFW)', DEN: 'Denver (DEN)',
    ATL: 'Atlanta (ATL)', LHR: 'London Heathrow (LHR)', CDG: 'Paris CDG (CDG)', CUN: 'Cancún (CUN)',
  };

  // IANA zones — DST comes from the tz database (Intl/ICU), never hard-coded.
  const AIRPORT_TZ = {
    JFK: 'America/New_York', BOS: 'America/New_York', ATL: 'America/New_York', MIA: 'America/New_York',
    ORD: 'America/Chicago', DFW: 'America/Chicago',
    DEN: 'America/Denver',
    LAX: 'America/Los_Angeles', SFO: 'America/Los_Angeles', SEA: 'America/Los_Angeles',
    LHR: 'Europe/London',
    CDG: 'Europe/Paris',
    CUN: 'America/Cancun', // fixed UTC−5, no DST
  };

  // Airport reference coordinates [lat, lon] for great-circle distances.
  const AIRPORT_GEO = {
    JFK: [40.64, -73.78], LAX: [33.94, -118.41], ORD: [41.97, -87.90],
    SFO: [37.62, -122.38], BOS: [42.36, -71.01], MIA: [25.79, -80.29],
    SEA: [47.45, -122.31], DFW: [32.90, -97.04], DEN: [39.86, -104.67],
    ATL: [33.64, -84.43], LHR: [51.47, -0.45], CDG: [49.01, 2.55],
    CUN: [21.04, -86.87],
  };

  const AIRLINES = [
    { name: 'SkyPath Airlines', iata: 'SP', color: '#1B3A6B' },
    { name: 'Coastal Air',      iata: 'CA', color: '#1B6B4A' },
    { name: 'Summit Airways',   iata: 'SA', color: '#6B1B1B' },
    { name: 'Pacific Jet',      iata: 'PJ', color: '#4A1B6B' },
  ];

  // ── Route table ─────────────────────────────────────────────────────────
  // Nonstop scheduled block times in minutes. Anchored to real-world
  // schedules (hand-calibrated overrides), and derived for every other pair
  // from great-circle distance with an eastbound/westbound wind adjustment.
  const ROUTE_OVERRIDES = {
    'SFO-CDG': 660, 'CDG-SFO': 705,   // ~10h 30m–11h 15m eastbound
    'JFK-LHR': 420, 'LHR-JFK': 495,   // ~7h east, ~8h 15m west
    'LAX-JFK': 315, 'JFK-LAX': 370,   // ~5h 15m east, ~6h 10m west
    'SFO-LHR': 645, 'LHR-SFO': 675,
  };

  function distanceKm(a, b) {
    const [lat1, lon1] = AIRPORT_GEO[a];
    const [lat2, lon2] = AIRPORT_GEO[b];
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const s = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(s));
  }

  function directionOf(from, to) {
    const dl = AIRPORT_GEO[to][1] - AIRPORT_GEO[from][1];
    if (dl > 5) return 1;    // eastbound → prevailing tailwind
    if (dl < -5) return -1;  // westbound → prevailing headwind
    return 0;
  }

  function routeBlockMinutes(from, to) {
    const key = `${from}-${to}`;
    if (Object.hasOwn(ROUTE_OVERRIDES, key)) return ROUTE_OVERRIDES[key];
    const km = distanceKm(from, to);
    const d = Math.min(km, 10000);
    const dir = directionOf(from, to);
    const speed = dir > 0 ? 730 + 0.010 * d
      : dir < 0 ? 570 + 0.019 * d
        : 650 + 0.015 * d;
    const climb = 15 * Math.max(0, 1 - km / 2000); // short legs: more climb/descent share
    return Math.max(50, Math.round((30 + (km / speed) * 60 + climb) / 5) * 5);
  }

  // Materialized table for every ordered pair — the validator checks
  // generated nonstops against this within ±10%.
  const ROUTE_BLOCK_MINUTES = {};
  for (const f of Object.keys(AIRPORTS)) {
    for (const t of Object.keys(AIRPORTS)) {
      if (f !== t) ROUTE_BLOCK_MINUTES[`${f}-${t}`] = routeBlockMinutes(f, t);
    }
  }

  // ── Time zone helpers (IANA via Intl; DST-correct) ──────────────────────
  const dtfCache = new Map();
  function zoneFormatter(timeZone) {
    let f = dtfCache.get(timeZone);
    if (!f) {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
      dtfCache.set(timeZone, f);
    }
    return f;
  }

  function zonedParts(utcMs, timeZone) {
    const parts = {};
    for (const p of zoneFormatter(timeZone).formatToParts(new Date(utcMs))) {
      parts[p.type] = p.value;
    }
    return {
      year: +parts.year, month: +parts.month, day: +parts.day,
      hour: (+parts.hour) % 24, minute: +parts.minute, second: +parts.second,
    };
  }

  // Offset of timeZone from UTC, in minutes, at the given instant.
  function zoneOffsetMinutes(utcMs, timeZone) {
    const p = zonedParts(utcMs, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return Math.round((asUtc - utcMs) / 60000);
  }

  // Local wall-clock time in timeZone → UTC instant (handles DST fold/gap).
  function wallTimeToUtc(dateStr, hour, minute, timeZone) {
    const hh = String(hour).padStart(2, '0');
    const mm = String(minute).padStart(2, '0');
    const naive = Date.parse(`${dateStr}T${hh}:${mm}:00Z`);
    let utc = naive;
    for (let i = 0; i < 2; i++) {
      utc = naive - zoneOffsetMinutes(utc, timeZone) * 60000;
    }
    return utc;
  }

  function formatLocalTime(utcMs, timeZone) {
    const p = zonedParts(utcMs, timeZone);
    return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  }

  // Days-since-epoch of the local calendar date, for safe day arithmetic.
  function localDayNumber(utcMs, timeZone) {
    const p = zonedParts(utcMs, timeZone);
    return Math.round(Date.UTC(p.year, p.month - 1, p.day) / 86400000);
  }

  function formatDuration(totalMinutes) {
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }

  function formatDurationToMinutes(text) {
    const match = /^(\d+)h(?: (\d+)m)?$/.exec(String(text));
    if (!match) return NaN;
    return Number(match[1]) * 60 + Number(match[2] || 0);
  }

  // ── Deterministic PRNG (unchanged seeding scheme) ───────────────────────
  function makePrng(seed) {
    let s = seed >>> 0;
    return () => {
      s = Math.imul(s ^ (s >>> 16), 0x45d9f3b);
      s = Math.imul(s ^ (s >>> 16), 0x45d9f3b);
      s ^= s >>> 16;
      return (s >>> 0) / 0xffffffff;
    };
  }

  function strSeed(str) {
    return str.split('').reduce((a, c, i) => a + c.charCodeAt(0) * (i + 1), 7);
  }

  // ── One-stop connection choice ──────────────────────────────────────────
  // Rank connection cities by great-circle detour so the stop sits on the
  // way (SFO→CDG connects via LHR/ORD/BOS/JFK — never via Cancún).
  function rankedStopCities(from, to) {
    const direct = distanceKm(from, to);
    return Object.keys(AIRPORTS)
      .filter(c => c !== from && c !== to)
      .map(c => ({
        city: c,
        ratio: (distanceKm(from, c) + distanceKm(c, to)) / direct,
      }))
      .filter(x => x.ratio <= 1.35) // the stop must sit on the way
      .sort((a, b) => a.ratio - b.ratio)
      .slice(0, 4)
      .map(x => x.city);
  }

  const LAYOVER_MINUTES = [60, 90, 120, 150, 180];

  // ── Flight generation ───────────────────────────────────────────────────
  // Deterministic across JS engines: shuffles with an explicit Fisher-Yates
  // walk of the prng. Array#sort with a random comparator is NOT portable —
  // different engines (V8 vs JavaScriptCore) make different comparator call
  // sequences, so the same seed produced different flight lists in the browser
  // and in Node, and every booking failed server-side validation.
  function shuffledOrder(items, rng) {
    const order = [...items];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
  }

  function generateFlights(from, to, dateStr, passengers) {
    if (!Object.hasOwn(AIRPORTS, from) || !Object.hasOwn(AIRPORTS, to) || from === to) return [];
    const pax = Number(passengers);
    if (!Number.isInteger(pax) || pax < 1 || pax > 4) return [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return [];

    const rng = makePrng(strSeed(`${from}${to}${dateStr}`));
    const airlineOrder = shuffledOrder(AIRLINES, rng);
    const routeMin = ROUTE_BLOCK_MINUTES[`${from}-${to}`];
    const routeKm = distanceKm(from, to);
    const baseFare = 35 + routeKm * 0.075;
    const fromTz = AIRPORT_TZ[from];
    const toTz = AIRPORT_TZ[to];
    // Short-haul routes may have no on-path connection (detour ≤ 1.35); for
    // those, every option is nonstop rather than routing absurdly out of the
    // way. Drawing `stops` from the rng BEFORE this check keeps the prng
    // sequence stable whether or not a stop pool exists.
    const stopPool = rankedStopCities(from, to);
    const results = [];

    for (let i = 0; i < 5; i++) {
      const airline = airlineOrder[i % airlineOrder.length];
      const depH = 6 + Math.floor(rng() * 14);                    // 06:00–19:45 local
      const depM = [0, 15, 30, 45][Math.floor(rng() * 4)];
      const stops = stopPool.length ? (rng() > 0.45 ? 0 : 1) : 0;
      const stopCity = stops ? stopPool[Math.floor(rng() * stopPool.length)] : null;

      const departureUtc = wallTimeToUtc(dateStr, depH, depM, fromTz);

      let durationMinutes;
      let legs;
      let layoverMinutes = 0;
      if (stops === 0) {
        const jitter = 5 * Math.round((rng() * 2 - 1) * Math.min(2, routeMin * 0.06 / 5));
        durationMinutes = routeMin + jitter;
      } else {
        // leg 1 + layover + leg 2 — always equals the total, by construction.
        const leg1Min = ROUTE_BLOCK_MINUTES[`${from}-${stopCity}`] + 5 * Math.round(rng() * 2 - 1);
        const leg2Min = ROUTE_BLOCK_MINUTES[`${stopCity}-${to}`] + 5 * Math.round(rng() * 2 - 1);
        layoverMinutes = LAYOVER_MINUTES[Math.floor(rng() * LAYOVER_MINUTES.length)];
        legs = [
          { from, to: stopCity, blockMinutes: leg1Min },
          { from: stopCity, to, blockMinutes: leg2Min },
        ];
        durationMinutes = leg1Min + layoverMinutes + leg2Min;
      }

      const arrivalUtc = departureUtc + durationMinutes * 60000;
      const arrivalDayOffset =
        localDayNumber(arrivalUtc, toTz) - localDayNumber(departureUtc, fromTz);

      const serviceFactor = stops === 0 ? 1.2 : 0.9;   // nonstop carries a premium
      const airlineFactor = 0.85 + rng() * 0.4;
      const pricePerPerson = Math.max(49,
        Math.round(baseFare * serviceFactor * airlineFactor));
      const flightNumber = `${airline.iata}${400 + Math.floor(rng() * 500)}`;

      results.push({
        id: `${flightNumber}-${dateStr}`,
        airline: airline.name,
        iata: airline.iata,
        color: airline.color,
        flightNumber,
        from, to,
        fromLabel: AIRPORTS[from],
        toLabel: AIRPORTS[to],
        fromTz, toTz,
        // UTC instants are the source of truth…
        departureUtc: new Date(departureUtc).toISOString(),
        arrivalUtc: new Date(arrivalUtc).toISOString(),
        // …everything below is derived from them.
        departure: formatLocalTime(departureUtc, fromTz),
        arrival: formatLocalTime(arrivalUtc, toTz),
        arrivalDayOffset,                       // −1 | 0 | +1 (local calendar days)
        durationMinutes,
        duration: formatDuration(durationMinutes),
        stops,
        stopCity,
        stopLabel: stopCity ? AIRPORTS[stopCity] : null,
        layoverMinutes,
        legs,
        pricePerPerson,
        totalPrice: pricePerPerson * pax,
        passengers: pax,
        seatsLeft: 1 + Math.floor(rng() * 9),
        date: dateStr,
      });
    }

    return results.sort((a, b) => a.totalPrice - b.totalPrice);
  }

  return {
    AIRPORTS, AIRPORT_TZ, AIRPORT_GEO, AIRLINES,
    ROUTE_OVERRIDES, ROUTE_BLOCK_MINUTES, routeBlockMinutes,
    distanceKm, directionOf,
    zoneOffsetMinutes, wallTimeToUtc, formatLocalTime, localDayNumber,
    formatDuration, formatDurationToMinutes, makePrng, strSeed, rankedStopCities,
    generateFlights,
  };
});
