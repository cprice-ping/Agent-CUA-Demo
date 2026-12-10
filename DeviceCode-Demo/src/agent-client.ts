/**
 * Demonstrates the PingOne Client Credentials flow: fetches an access token
 * for P-Agent, then calls the local-basic-mcp-server's protected
 * /api/secure/run endpoint with it.
 *
 * Usage:
 *   npm run agent:call -- greet '{"name":"Fernando"}'
 */

process.loadEnvFile();

const { getAgentAccessToken } = await import("./pingone-client.js");

const webPort = process.env.WEB_PORT ?? "3001";

const [toolName, argsJson] = process.argv.slice(2);
if (!toolName) {
  console.error("Usage: npm run agent:call -- <toolName> '<jsonArguments>'");
  process.exit(1);
}

async function main() {
  const { accessToken } = await getAgentAccessToken();
  console.log("Obtained access token for P-Agent.");

  const authHeaderValue = ["Bearer", accessToken].join(" ");
  const toolResponse = await fetch(`http://127.0.0.1:${webPort}/api/secure/run`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeaderValue,
    },
    body: JSON.stringify({ name: toolName, arguments: argsJson ? JSON.parse(argsJson) : {} }),
  });

  console.log(`Response (${toolResponse.status}):`, await toolResponse.json());
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
