import { randomBytes, randomInt } from "node:crypto";

type Grant = {
  userCode: string;
  expiresAt: number;
  nextPoll: number;
  interval: number;
  status: "pending" | "approved" | "denied" | "consumed";
};

export class DeviceDemoError extends Error {
  constructor(public readonly error: string) { super(error); }
}

export class DeviceDemo {
  private enabled = false;
  private grants = new Map<string, Grant>();
  private sessions = new Map<string, number>();
  readonly clientId = "living-room-tv";
  readonly scope = "profile library.read";

  constructor(private readonly now = Date.now) {}

  config() {
    return { enabled: this.enabled, client_id: this.clientId, application: "Living Room TV", scope: this.scope, simulation: true };
  }

  configure(enabled: boolean) {
    this.enabled = enabled;
    if (!enabled) this.grants.clear();
    return this.config();
  }

  authorize(clientId: unknown, verificationUri: string) {
    if (clientId !== this.clientId) throw new DeviceDemoError("invalid_client");
    if (!this.enabled) throw new DeviceDemoError("unauthorized_client");
    for (const [code, grant] of this.grants) {
      if (grant.expiresAt <= this.now()) this.grants.delete(code);
    }
    if (this.grants.size >= 1000) throw new DeviceDemoError("temporarily_unavailable");
    const deviceCode = randomBytes(32).toString("base64url");
    const alphabet = "BCDFGHJKLMNPQRSTVWXYZ23456789";
    let userCode: string;
    do {
      const characters = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
      userCode = `${characters.slice(0, 4)}-${characters.slice(4)}`;
    } while ([...this.grants.values()].some((grant) => grant.userCode === userCode));
    this.grants.set(deviceCode, { userCode, expiresAt: this.now() + 600_000, nextPoll: this.now() + 5000, interval: 5, status: "pending" });
    return { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri, expires_in: 600, interval: 5 };
  }

  login() {
    for (const [session, expiresAt] of this.sessions) {
      if (expiresAt <= this.now()) this.sessions.delete(session);
    }
    if (this.sessions.size >= 1000) throw new DeviceDemoError("temporarily_unavailable");
    const session = randomBytes(32).toString("base64url");
    this.sessions.set(session, this.now() + 900_000);
    return session;
  }

  review(userCode: unknown, session: string) {
    this.authenticate(session);
    const grant = this.findGrant(userCode);
    return { application: "Living Room TV", user_code: grant.userCode, scope: this.scope, customer: "Alex Morgan (demo account)" };
  }

  decide(userCode: unknown, session: string, approve: boolean) {
    this.authenticate(session);
    this.findGrant(userCode).status = approve ? "approved" : "denied";
    return { status: approve ? "approved" : "denied" };
  }

  poll(clientId: unknown, deviceCode: unknown, grantType: unknown) {
    if (clientId !== this.clientId) throw new DeviceDemoError("invalid_client");
    if (!this.enabled) throw new DeviceDemoError("unauthorized_client");
    if (grantType !== "urn:ietf:params:oauth:grant-type:device_code") throw new DeviceDemoError("unsupported_grant_type");
    const grant = typeof deviceCode === "string" ? this.grants.get(deviceCode) : undefined;
    if (!grant || grant.status === "consumed") throw new DeviceDemoError("invalid_grant");
    if (grant.expiresAt <= this.now()) throw new DeviceDemoError("expired_token");
    if (this.now() < grant.nextPoll) {
      grant.interval += 5;
      grant.nextPoll = this.now() + grant.interval * 1000;
      throw new DeviceDemoError("slow_down");
    }
    grant.nextPoll = this.now() + grant.interval * 1000;
    if (grant.status === "denied") throw new DeviceDemoError("access_denied");
    if (grant.status === "pending") throw new DeviceDemoError("authorization_pending");
    grant.status = "consumed";
    return { access_token: `demo_only_${randomBytes(32).toString("base64url")}`, token_type: "Bearer", expires_in: 3600, scope: this.scope, simulation: true };
  }

  private authenticate(session: string) {
    if ((this.sessions.get(session) ?? 0) <= this.now()) throw new DeviceDemoError("login_required");
  }

  private findGrant(userCode: unknown) {
    const normalized = typeof userCode === "string" ? userCode.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
    const grant = [...this.grants.values()].find((entry) => entry.userCode.replace("-", "") === normalized);
    if (!grant) throw new DeviceDemoError("invalid_user_code");
    if (grant.expiresAt <= this.now()) throw new DeviceDemoError("expired_token");
    if (grant.status !== "pending") throw new DeviceDemoError("already_decided");
    return grant;
  }
}