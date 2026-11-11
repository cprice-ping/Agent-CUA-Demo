import QRCode from "qrcode";

export class PingOneDeviceError extends Error {
  constructor(readonly status: number, readonly error: string, description?: string) {
    super(description ?? error);
  }
}

export class PingOneDevice {
  constructor(private readonly request: typeof fetch = fetch) {}

  config() {
    const issuer = process.env.PINGONE_DEVICE_ISSUER?.replace(/\/$/, "");
    const clientId = process.env.PINGONE_DEVICE_CLIENT_ID;
    if (!issuer || !clientId) throw new PingOneDeviceError(503, "configuration_required", "Configure the dedicated PingOne device environment first.");
    const url = new URL(issuer);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new PingOneDeviceError(503, "invalid_configuration");
    }
    return {
      issuer,
      client_id: clientId,
      scope: process.env.PINGONE_DEVICE_SCOPE ?? "openid profile",
      device_authorization_endpoint: `${issuer}/device_authorization`,
      token_endpoint: `${issuer}/token`,
      simulation: false,
    };
  }

  async authorize() {
    const config = this.config();
    const payload = await this.post(config.device_authorization_endpoint, {
      client_id: config.client_id,
      scope: config.scope,
    });
    if (typeof payload.device_code !== "string" || typeof payload.user_code !== "string" ||
        typeof payload.verification_uri !== "string" || !this.positiveNumber(payload.expires_in) ||
        (payload.interval !== undefined && !this.positiveNumber(payload.interval))) {
      throw new PingOneDeviceError(502, "invalid_provider_response");
    }
    // The AS's verification_uri points at the DEFAULT /device endpoint, which
    // runs the PingOne sign-on policy. The DaVinci device experience lives at
    // /device/{devicePathId} — the client id works as the path id — so the
    // person's approval runs the configured DV flow, not P1 SOP. Build it from
    // the issuer host (strip the /as path) + the device path id + user code,
    // and keep the AS-returned URL only as the validation fallback. The path
    // id selects the DaVinci device flow — the client id happens to work, but
    // the named path ("skypath-device") is the stable, intentional selector.
    const issuerUrl = new URL(config.issuer);
    const hostRoot = `${issuerUrl.protocol}//${issuerUrl.host}`;
    const userCode = payload.user_code as string;
    const devicePathId = process.env.PINGONE_DEVICE_PATH_ID ?? "skypath-device";
    const verificationUri = `${hostRoot}/device/${encodeURIComponent(devicePathId)}?user_code=${encodeURIComponent(userCode)}`;
    const fallbackUri = payload.verification_uri_complete ?? payload.verification_uri;
    if (!URL.canParse(fallbackUri) || new URL(fallbackUri).protocol !== "https:") {
      throw new PingOneDeviceError(502, "invalid_provider_response");
    }
    return {
      ...payload,
      verification_uri: verificationUri,
      verification_uri_complete: verificationUri,
      verification_qr_code: await QRCode.toDataURL(verificationUri, { width: 256, margin: 4, errorCorrectionLevel: "M" }),
    };
  }

  async poll(deviceCode: unknown) {
    if (typeof deviceCode !== "string" || !deviceCode || deviceCode.length > 4096) {
      throw new PingOneDeviceError(400, "invalid_request");
    }
    const config = this.config();
    return this.post(config.token_endpoint, {
      client_id: config.client_id,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
  }

  private positiveNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value > 0;
  }

  private async post(endpoint: string, parameters: Record<string, string>): Promise<Record<string, unknown>> {
    try {
      const response = await this.request(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(parameters),
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      const payload = await response.json() as Record<string, unknown>;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new PingOneDeviceError(502, "invalid_provider_response");
      }
      if (!response.ok) {
        throw new PingOneDeviceError(response.status, typeof payload.error === "string" ? payload.error : "provider_error",
          typeof payload.error_description === "string" ? payload.error_description : undefined);
      }
      return payload;
    } catch (error) {
      if (error instanceof PingOneDeviceError) throw error;
      throw new PingOneDeviceError(502, "provider_unavailable", "Could not reach PingOne. Try starting a new authorization.");
    }
  }
}