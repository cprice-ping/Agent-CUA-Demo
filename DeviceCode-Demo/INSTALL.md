# PingOne Device Authorization Demo

## Requirements

- macOS, Windows, or Linux.
- Node.js 24 LTS or newer, including npm: https://nodejs.org/
- Internet access to download npm dependencies and contact PingOne.
- An authorized test customer account in the configured PingOne environment.

## Install

1. Extract the ZIP to a writable folder. Do not run it inside the ZIP viewer.
2. Open Terminal, PowerShell, or Command Prompt in the extracted
   `local-basic-mcp-server` folder containing this file and `package.json`.
3. Run:

   ```sh
   node install.mjs
   ```

The installer installs the locked dependencies and compiles the TypeScript
source. It does not install Node.js, require administrator privileges, or
change the PingOne tenant.

Alternatively, run `npm ci` followed by `npm run build` manually.

## Start

```sh
npm run web
```

Open http://127.0.0.1:3001/device.html in your browser. Leave the terminal
running. Use `npm run web`, not `npm start`, which starts the separate MCP
stdio server.

For the SDR presentation, open http://127.0.0.1:3001/presenter.html. Select
CIAM or Workforce for the appropriate talk track, move through the six stages,
and use the embedded live device panel or open the demo separately. Use
**Print talk track** to save the complete selected script as a PDF. Changing
the scenario does not configure a different tenant or employee identity source.

1. Click **Start authorization**.
2. Scan the displayed QR code with your phone, or open the PingOne verification
   URL and enter the displayed user code. The QR code and **Customer verification**
   link include the code when PingOne provides a complete verification URL;
   otherwise, enter the code manually. The link can also be opened in a separate
   private browser window.
3. Sign in with an authorized test customer, complete any MFA, and approve access
   when prompted. Enter passwords only on the PingOne page.
4. The original screen polls automatically, then shows **Authorized** and a
   token receipt summary. Expand a token to inspect decoded JWT headers and
   claims, format, length, and timestamps. Decoded claims are not signature
   verified and may contain personal information. Opaque tokens have no local
   decoded view. Raw values remain hidden by default; only reveal them with
   the sensitive-token checkbox outside recordings or screen sharing.

The localhost URL works only on the laptop running the demo. Use the displayed
PingOne verification URL on the separate device. Do not record the browser
Network panel, which can contain real tokens.

## Restart

- For a fresh attempt, refresh the device page and click **Start authorization**.
  Always use the newest code and link.
- To stop the server, press **Ctrl+C** in its terminal.
- To start again, run `npm run web` from the extracted project folder.
- Use a private browser session to demonstrate a fresh customer login.

## PingOne Configuration

The included `.env.device` uses these non-secret settings:

- Region: North America (US).
- Environment ID: `245f102b-1f99-44ed-b8e5-c104cfaee4b8`.
- Application client ID: `0bbb28ac-f7db-44e8-9e55-cc4f8895e35c`.
- Scopes: `openid profile`.

The configured application must remain enabled with Device Authorization
enabled and token endpoint authentication set to **None**. The account must
be allowed to access the application. No client secret is needed.

To use another tenant, update the issuer, client ID, and scopes in `.env.device`,
then restart the server. Files beginning with a dot may be hidden in your file
browser. See README.md for administrator setup and the demo walkthrough.

The package intentionally excludes the original `.env`, passwords, tokens,
installed dependencies, compiled output, and local editor settings. Share test
credentials separately through your approved secure channel. The device demo
does not need PostgreSQL; other tools on the main console require separate setup.

## Troubleshooting

- **node or npm not found:** Install Node.js, then reopen your terminal.
- **Port 3001 already in use:** Stop the other server, or use another port:
  macOS/Linux: `WEB_PORT=3002 npm run web`; PowerShell:
  `$env:WEB_PORT='3002'; npm run web`. Then open
  http://127.0.0.1:3002/device.html.
- **Invalid or expired activation code:** Generate a new attempt on the original
  device and use its current code, not a bookmarked sign-on flow.
- **invalid_client / unauthorized_client:** Check application enablement,
  device grant, client ID, and token endpoint authentication in PingOne.
- **invalid_scope:** Check the application's assigned scopes.
- **Installation fails:** Check internet access and npm registry access. On
  networks using a proxy, follow your organization's npm proxy setup.