'use strict';

// SkyPath Flights API — the domain service for flight data and booking
// records. Two consumers:
//   - the SkyPath app (in-cluster, search + booking-context lookups; the
//     human approval flow stays in the app, tied to its session)
//   - the flights-mcp server (public ingress; the agent path)
// PingOne lives HERE nowhere: this service holds flight truth only.

const express = require('express');
const crypto = require('crypto');
const path = require('path');

// Same module the browser runs — the PRNG contract
// (makePrng(strSeed(`${from}${to}${date}`))) must stay byte-identical.
const { AIRPORTS, generateFlights } = require('./lib/flight-engine.js');

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json({ limit: '32kb' }));

// ─── Booking records ─────────────────────────────────────────────────────────
// In-memory for the demo: id → { status, context, passengers, transaction }.
// status: pending_approval → approved | denied | cancelled
const bookings = new Map();

function bookingRejectionReason(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'missing or malformed bookingContext body';
  const { from, to, date, passengers, flightId } = input;
  if (!Object.hasOwn(AIRPORTS, from)) return `unknown origin "${String(from).slice(0, 8)}"`;
  if (!Object.hasOwn(AIRPORTS, to)) return `unknown destination "${String(to).slice(0, 8)}"`;
  if (from === to) return 'origin equals destination';
  if (!isValidDate(date)) return `invalid date "${String(date).slice(0, 12)}"`;
  const pax = Number(passengers);
  if (!Number.isInteger(pax) || pax < 1 || pax > 4) return `invalid passengers ${String(passengers).slice(0, 6)}`;
  if (typeof flightId !== 'string' || !flightId || flightId.length > 80) return 'missing or malformed flightId';
  const flights = generateFlights(from, to, date, pax);
  if (flights.find(item => item.id === flightId)) return 'matched';
  if (flights.find(item => item.flightNumber === flightId)) return `bare flight number "${flightId.slice(0, 12)}" resolves`;
  return `flightId "${flightId.slice(0, 16)}" not in regenerated list`;
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// Canonicalize a booking selection exactly like the app used to: re-resolve
// the flight server-side from (from,to,date,passengers) + flightId. Accepts
// the exact id or a bare flight number (unique within a generated list).
function canonicalBookingContext(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { from, to, date, passengers, flightId } = input;
  if (!Object.hasOwn(AIRPORTS, from) || !Object.hasOwn(AIRPORTS, to) || from === to) return null;
  if (!isValidDate(date) || Number.isNaN(Date.parse(`${date}T12:00:00`))) return null;
  const pax = Number(passengers);
  if (!Number.isInteger(pax) || pax < 1 || pax > 4) return null;
  if (typeof flightId !== 'string' || flightId.length > 80) return null;
  const flights = generateFlights(from, to, date, pax);
  const flight = flights.find(item => item.id === flightId)
    ?? (flightId.length <= 8 ? flights.find(item => item.flightNumber === flightId) : undefined);
  if (!flight) return null;
  return { ...flight };
}

// ─── Routes ──────────────────────────────────────────────────────────────────

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'skypath-flights-api' });
});

app.get('/api/airports', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ airports: AIRPORTS });
});

app.post('/api/search', (req, res) => {
  const { from, to, date, passengers, maxPrice } = req.body ?? {};
  if (!Object.hasOwn(AIRPORTS, from ?? '')) return res.status(400).json({ error: 'unknown origin' });
  if (!Object.hasOwn(AIRPORTS, to ?? '')) return res.status(400).json({ error: 'unknown destination' });
  if (from === to) return res.status(400).json({ error: 'origin equals destination' });
  if (!isValidDate(date)) return res.status(400).json({ error: 'invalid date (YYYY-MM-DD required)' });
  const pax = Number(passengers ?? 1);
  if (!Number.isInteger(pax) || pax < 1 || pax > 4) return res.status(400).json({ error: 'passengers must be 1-4' });

  let flights = generateFlights(from, to, date, pax);
  const max = Number(maxPrice);
  if (Number.isFinite(max) && max > 0) {
    flights = flights.filter(f => f.totalPrice <= max);
  }
  res.set('Cache-Control', 'no-store');
  res.json({ from, to, date, passengers: pax, count: flights.length, flights });
});

app.get('/api/flights/:id', (req, res) => {
  // Flight ids embed the date: <flightNumber>-<YYYY-MM-DD>. The route/date
  // aren't recoverable from the id alone, so the caller supplies the search
  // coordinates as a query string.
  const { from, to, date, passengers } = req.query;
  if (!Object.hasOwn(AIRPORTS, from ?? '') || !Object.hasOwn(AIRPORTS, to ?? '') || !isValidDate(date ?? '')) {
    return res.status(400).json({ error: 'from/to/date query parameters required to resolve a flight id' });
  }
  const pax = Number(passengers ?? 1);
  const flight = generateFlights(from, to, date, pax).find(f => f.id === req.params.id || f.flightNumber === req.params.id);
  if (!flight) return res.status(404).json({ error: `unknown flight ${req.params.id}` });
  res.set('Cache-Control', 'no-store');
  res.json({ flight });
});

app.post('/api/bookings/quote', (req, res) => {
  const booking = canonicalBookingContext(req.body?.bookingContext);
  if (!booking) {
    console.warn('[Quote] rejected:', bookingRejectionReason(req.body?.bookingContext));
    return res.status(400).json({ error: 'Invalid flight selection' });
  }
  res.set('Cache-Control', 'no-store');
  res.json({ booking, valid: true });
});

// Create a booking record. The caller decides the lifecycle:
//   - SkyPath app: creates the record, runs its AZ transaction, then PATCHes
//     the status via /api/bookings/:id/approve (session-tied).
//   - MCP server (agent path): the PDP decision picks the shape — PERMIT with
//     booking:'direct' (AutoPilot) creates status:'confirmed' in one call,
//     while booking:'approval_required' (CoPilot) creates pending_approval
//     and returns a HITL challenge; the human approves through the app,
//     which calls the same approve endpoint. The agent retries with the
//     transaction id. Direct-book is agent-only: 'confirmed' from any other
//     caller falls back to pending_approval.
app.post('/api/bookings', (req, res) => {
  const booking = canonicalBookingContext(req.body?.bookingContext);
  if (!booking) {
    console.warn('[Bookings] rejected:', bookingRejectionReason(req.body?.bookingContext));
    return res.status(400).json({ error: 'Invalid flight selection' });
  }

  const createdBy = typeof req.body?.createdBy === 'string' ? req.body.createdBy.slice(0, 64) : 'app';
  const status = createdBy === 'agent' && req.body?.status === 'confirmed' ? 'confirmed' : 'pending_approval';
  const id = `SKY${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const record = {
    id,
    status,
    context: booking,
    passengers: booking.passengers,
    createdAt: Math.floor(Date.now() / 1000),
    createdBy,
    transactionId: typeof req.body?.transactionId === 'string' ? req.body.transactionId.slice(0, 64) : id,
  };
  bookings.set(record.transactionId, record);
  console.log(`[Bookings] ${id} created (${record.createdBy}) status=${status}`);
  res.set('Cache-Control', 'no-store');
  res.status(201).json({ booking: record });
});

app.get('/api/bookings/:transactionId', (req, res) => {
  const record = bookings.get(req.params.transactionId);
  if (!record) return res.status(404).json({ error: 'unknown booking transaction' });
  res.set('Cache-Control', 'no-store');
  res.json({ booking: record });
});

// Approve / deny a pending booking. The caller presents the transaction id;
// this is protected at the edge (in-cluster for the app; the MCP server only
// reads). A demo trust boundary, not a production one.
function decideBooking(status) {
  return (req, res) => {
    const record = bookings.get(req.params.transactionId);
    if (!record) return res.status(404).json({ error: 'unknown booking transaction' });
    if (record.status !== 'pending_approval') {
      return res.status(409).json({ error: `booking already ${record.status}` });
    }
    record.status = status;
    record.decided_at = Math.floor(Date.now() / 1000);
    console.log(`[Bookings] ${record.id} → ${status}`);
    res.set('Cache-Control', 'no-store');
    res.json({ booking: record });
  };
}

app.post('/api/bookings/:transactionId/approve', decideBooking('approved'));
app.post('/api/bookings/:transactionId/deny', decideBooking('denied'));

// Agent-path confirmation: the MCP server's retry carries the transaction id
// and gets the booking only when the human approved it.
app.post('/api/bookings/:transactionId/confirm', (req, res) => {
  const record = bookings.get(req.params.transactionId);
  if (!record) return res.status(404).json({ error: 'unknown booking transaction' });
  if (record.status === 'pending_approval') {
    return res.status(428).json({
      error: 'approval_required',
      message: 'This booking needs human approval before it can be confirmed.',
    });
  }
  if (record.status !== 'approved') {
    return res.status(403).json({ error: `booking is ${record.status}; confirmation refused` });
  }
  res.set('Cache-Control', 'no-store');
  res.json({ booking: record });
});

app.listen(PORT, () => {
  console.log(`\n✈  SkyPath Flights API → http://localhost:${PORT}\n`);
});
