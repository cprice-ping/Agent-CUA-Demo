# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Travelers searching for and booking a flight through the SkyPath demo. They need to compare generated flight options, review a selected itinerary, and complete a booking authorization step before receiving confirmation.

## Product Purpose

SkyPath Airlines is a web flight-booking demo. It lets a traveler search routes and dates, compare deterministic demo flight options, review an itinerary, and confirm a booking. Success means a traveler can complete that flow clearly while the identity and booking authorization behavior remains understandable and dependable.

## Positioning

Booking is protected by a risk-aware identity flow: the traveler signs in with PingOne, and booking confirmation performs a second PingOne OIDC/PKCE authorization that can include PingOne Signals data for risk evaluation.

## Operating Context

The product runs as an Express web application. Travelers start on a public landing page, sign in through PingOne, search flights on the authenticated flights page, select an option, review the itinerary, and confirm through the booking authorization flow. A successful authorization returns a booking reference and confirmation details.

## Capabilities and Constraints

- Preserve the existing public landing page, authenticated flight search, generated flight results, review step, booking confirmation, and logout behavior.
- Preserve the existing Express server routes and session-based authentication.
- Preserve PingOne OIDC authorization, PKCE, and the separate booking authorization client flow.
- Booking authorization carries a standards-based OIDC request object (RFC 9101) containing the flight context and the sign-in session's on-behalf-of token evidence; agent detection happens at registration/sign-in (DaVinci mints the on-behalf-of token), not at booking time.
- The navbar links to PingOne MyAccount under the custom domain and to an Agent Preferences panel on the flights page.
- An embedded travel agent (ADK, hosted on Vertex AI Agent Engine; see skypath-agent/) chats from the flights page via an AG-UI SSE BFF (/api/agent/sessions, /api/agent/chat). The BFF exchanges the person's sign-in token (RFC 8693) for an agent token addressed to the Flights MCP and injects it into the agent's Vertex session state; the agent rebuilds its MCP connection per turn (fail-closed). Flight data is served by the separate flights-api service; the agent attaches through the flights-mcp front door, whose booking tool defers to a PingOne Authorize PDP and surfaces HITL approval challenges through the chat.
- Agent preferences are stored on the signed-in user's PingOne record as the custom JSON attribute `agentPreferences` (shape `[{ skypath: { "agent-allowed", "booking-options", "notify", "range-min", "range-max" } }]`). Reading uses the sign-in token's `p1:read:user` scope; every save runs a separate PingOne approval transaction (separate prefs OIDC client, RFC 9101 request object with `purpose: 'agent-preferences'`) and only after approval PATCHes the attribute with `p1:update:user` — an agent session cannot change preferences silently.
- Preserve the existing demo data model and deterministic flight generation behavior.
- Booking confirmation must continue to support approved and denied authorization outcomes.
- Environment configuration is provided through `.env`; deployment manifests exist under `k8s/`.

## Brand Commitments

The product name is SkyPath Airlines. Existing product copy uses a welcoming, traveler-oriented voice. PingOne is the identity-security provider named in the interface and must remain accurately represented.

## Evidence on Hand

- Working Express entry point: `server.js`
- Public landing page: `public/index.html`
- Authenticated search and booking flow: `public/flights.html`
- Shared visual styles: `public/style.css`
- PingOne Signals SDK references in the public pages
- Kubernetes deployment and ingress manifests under `k8s/`

## Product Principles

- Make the traveler’s next booking step obvious.
- Keep itinerary and price details easy to verify before authorization.
- Treat identity security as part of a trustworthy booking experience, not an unexplained interruption.
- Preserve honest demo behavior and do not invent real airline availability, customer proof, or transactional claims.
- Keep the end-to-end flow dependable across common web screen sizes.
