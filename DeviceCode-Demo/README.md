# Local Basic MCP Server

A minimal local MCP server written in TypeScript. It exposes four tools:

- `greet`: Return a friendly greeting for a name.
- `add_numbers`: Add two numbers together.
- `get_current_time`: Return the current time in ISO 8601 format.
- `reverse_text`: Return supplied text in reverse order.

## Run

```sh
npm install
npm run build
npm start
```

The server uses stdio and is intended to be launched by an MCP client such as VS Code. The launch configuration is in `.vscode/mcp.json`.

For development, run `npm run dev`.

## SDR Presenter and Talk Track

With `npm run web` running, open http://127.0.0.1:3001/presenter.html.
The presenter workspace includes CIAM and Workforce narratives, six timed
stages with Say / Show / Ask prompts, presenter notes, prospect discovery
questions, and an embedded live device demo. Scenario selection changes the
talk track, not the tenant, identity source, or authentication policy.

Use **Print talk track** to print or save the complete selected scenario as a
PDF. The live device and tokens are excluded from the printed script. Use
**Open device demo** for a separate, customer-facing demonstration window.
The Workforce narrative illustrates the protocol; the configured tenant still
uses the test customer identity unless employee federation and policies are
configured separately.

## Live PingOne Device Authorization

The live device screen uses a dedicated `.env.device` configuration, separate
from the agent's `.env`. The configured US environment is
`245f102b-1f99-44ed-b8e5-c104cfaee4b8` and the public device client is
`0bbb28ac-f7db-44e8-9e55-cc4f8895e35c`. No client secret is used.

### Administrator setup

1. Select the new environment in the PingOne admin console.
2. Open **Applications > Applications** and select the device application.
3. Under **Configuration**, enable **Device Authorization**, set the timeout
	to 600 seconds and polling interval to 5 seconds, and select **None** for
	token endpoint authentication. Save these settings on camera for the demo.
4. Under **Resources**, assign `openid` and `profile`. Under **Policies**,
	assign a suitable customer authentication policy.
5. Enable the application. Create or select an active test customer in this
	environment and ensure application access permits that customer.

### Demonstration

```sh
npm run build
npm run web
```

Open `http://127.0.0.1:3001/device.html` on the original device and select
**Start authorization**. On a separate phone or computer, visit the displayed
PingOne verification URL, enter the displayed user code, authenticate as the
test customer, and approve access. The customer uses PingOne's hosted page,
not a localhost address. A separate private browser window can stand in for
the second device during testing.

Alternatively, scan the displayed QR code with a phone. It encodes PingOne's
complete verification URL, including the user code when PingOne provides it.
Otherwise, it encodes the verification URL and the customer enters the code
manually. QR images are generated locally, without an external QR service.
Scanning does not bypass customer authentication or approval.

The original screen automatically polls PingOne at the returned interval,
increases that interval by five seconds on `slow_down`, and stops on approval,
denial, expiry, or other errors. Successful polling displays token metadata.
Expand each token to inspect its format, length, timestamps, and decoded JWT
header and claims when available. Decoding does not verify the JWT signature;
opaque tokens cannot be decoded locally. Claims may contain personal data.
Raw values remain hidden unless the sensitive-token checkbox is selected.
Closing a token section hides its raw value again. Values are not logged or
persisted by this demo. Do not record revealed tokens or the browser Network
panel, which carries real tokens.
**Stop polling** only stops local polling; it does not revoke the pending code.

If PingOne returns `invalid_client` or `unauthorized_client`, check the selected
environment, client ID, application enablement, device grant, and public-client
authentication setting. If it returns `invalid_scope`, check assigned scopes.
The local simulation routes remain separate and do not configure PingOne.

## Remote OpenSearch MCP server

The VS Code configuration also includes the remote OpenSearch MCP server at:

`https://fernando-aigw.ping-devops.com/opensearch-mcp-server/sse`

It requires Bearer/OAuth authentication. Start `opensearch-mcp-server` from VS Code's MCP server list and complete the authentication flow when prompted.
