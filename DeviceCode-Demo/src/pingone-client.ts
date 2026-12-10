/**
 * Shared client for acting as the P-Agent: requests (and caches) an access
 * token from PingOne using the Client Credentials grant.
 */

export type AgentToken = {
  accessToken: string;
  expiresIn: number;
  cached: boolean;
};

let cachedToken: { accessToken: string; expiresAt: number } | undefined;

export function getAgentConfig() {
  const issuer = process.env.PINGONE_ISSUER;
  const clientId = process.env.PINGONE_CLIENT_ID;
  const clientSecret = process.env.PINGONE_CLIENT_SECRET;
  const scope = process.env.PINGONE_REQUIRED_SCOPE;

  if (!issuer || !clientId || !clientSecret) {
    throw new Error("PINGONE_ISSUER, PINGONE_CLIENT_ID, and PINGONE_CLIENT_SECRET must be configured");
  }

  return { issuer, clientId, clientSecret, scope };
}

/**
 * Fetches a Client Credentials access token for P-Agent from PingOne,
 * reusing a cached token until shortly before it expires.
 */
export async function getAgentAccessToken(): Promise<AgentToken> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now) {
    return {
      accessToken: cachedToken.accessToken,
      expiresIn: Math.round((cachedToken.expiresAt - now) / 1000),
      cached: true,
    };
  }

  const { issuer, clientId, clientSecret, scope } = getAgentConfig();
  const body = new URLSearchParams({ grant_type: "client_credentials" });
  if (scope) body.set("scope", scope);

  const response = await fetch(`${issuer}/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    },
    body: body.toString(),
  });

  if (!response.ok) {
    throw new Error(`Token request failed: ${response.status} ${await response.text()}`);
  }

  const payload = (await response.json()) as { access_token: string; expires_in: number };
  cachedToken = {
    accessToken: payload.access_token,
    // Refresh a little early to avoid edge-of-expiry failures.
    expiresAt: now + (payload.expires_in - 30) * 1000,
  };

  return { accessToken: payload.access_token, expiresIn: payload.expires_in, cached: false };
}
