import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { IncomingMessage } from "node:http";

export class AuthError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
let jwksIssuer: string | undefined;

function getJwks(issuer: string) {
  if (!jwks || jwksIssuer !== issuer) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/jwks`));
    jwksIssuer = issuer;
  }
  return jwks;
}

/**
 * Verifies a raw PingOne-issued access token string. Confirms the signature,
 * issuer, expiration, audience, that the token was issued to the expected
 * agent client (via the `client_id` claim PingOne sets on Client Credentials
 * tokens), and that it carries the required scope for this API.
 *
 * Environment variables are read here (rather than at module load time) so
 * they reflect values loaded via `.env` after this module is imported.
 */
export async function verifyAccessToken(token: string): Promise<JWTPayload> {
  const issuer = process.env.PINGONE_ISSUER;
  const expectedClientId = process.env.PINGONE_CLIENT_ID;
  const expectedAudience = process.env.PINGONE_AUDIENCE;
  const requiredScope = process.env.PINGONE_REQUIRED_SCOPE;

  if (!issuer) {
    throw new AuthError(500, "PINGONE_ISSUER is not configured on the server");
  }
  if (!token) {
    throw new AuthError(401, "Missing bearer token");
  }

  try {
    const { payload } = await jwtVerify(token, getJwks(issuer), {
      issuer,
      audience: expectedAudience,
    });

    if (expectedClientId && payload.client_id !== expectedClientId) {
      throw new AuthError(403, "Token was not issued to the expected agent");
    }

    if (requiredScope) {
      const scopes = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
      if (!scopes.includes(requiredScope)) {
        throw new AuthError(403, `Token is missing required scope: ${requiredScope}`);
      }
    }

    return payload;
  } catch (error) {
    if (error instanceof AuthError) throw error;
    const message = error instanceof Error ? error.message : "Token verification failed";
    throw new AuthError(401, message);
  }
}

/**
 * Verifies the bearer token carried in an incoming request's Authorization
 * header. See {@link verifyAccessToken} for the checks performed.
 */
export async function verifyBearerToken(request: IncomingMessage): Promise<JWTPayload> {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    throw new AuthError(401, "Missing bearer token");
  }
  return verifyAccessToken(header.slice("Bearer ".length).trim());
}
