import assert from "node:assert/strict";
import test from "node:test";
import { DeviceDemo } from "./device-demo.js";
import { PingOneDevice, PingOneDeviceError } from "./pingone-device.js";
import QRCode from "qrcode";

const grantType = "urn:ietf:params:oauth:grant-type:device_code";

function fixture() {
  let time = 100_000;
  const demo = new DeviceDemo(() => time);
  demo.configure(true);
  const authorization = demo.authorize(demo.clientId, "http://localhost/device-verify.html");
  const poll = () => demo.poll(demo.clientId, authorization.device_code, grantType);
  return { demo, authorization, poll, advance: (seconds: number) => { time += seconds * 1000; } };
}

test("administrator must enable the grant for this application", () => {
  const demo = new DeviceDemo();
  assert.throws(() => demo.authorize(demo.clientId, "http://localhost"), /unauthorized_client/);
  assert.throws(() => demo.authorize("other-app", "http://localhost"), /invalid_client/);
});

test("pending until authenticated approval; token is issued once", () => {
  const { demo, authorization, poll, advance } = fixture();
  advance(5);
  assert.throws(poll, /authorization_pending/);
  assert.throws(() => demo.decide(authorization.user_code, "", true), /login_required/);
  const session = demo.login();
  assert.equal(demo.review(authorization.user_code.toLowerCase(), session).application, "Living Room TV");
  demo.decide(authorization.user_code, session, true);
  advance(5);
  const tokens = poll();
  assert.match(tokens.access_token, /^demo_only_/);
  assert.equal(tokens.token_type, "Bearer");
  assert.throws(poll, /invalid_grant/);
});

test("early polling increases the interval by five seconds", () => {
  const { poll, advance } = fixture();
  assert.throws(poll, /slow_down/);
  advance(5);
  assert.throws(poll, /slow_down/);
  advance(15);
  assert.throws(poll, /authorization_pending/);
});

test("denial and expiration do not issue tokens", () => {
  const { demo, authorization, poll, advance } = fixture();
  demo.decide(authorization.user_code, demo.login(), false);
  assert.throws(() => demo.decide(authorization.user_code, demo.login(), true), /already_decided/);
  advance(5);
  assert.throws(poll, /access_denied/);
  advance(595);
  assert.throws(poll, /expired_token/);
});

test("invalid codes, sessions, grant types, and disabled grants are rejected", () => {
  const { demo, authorization, poll } = fixture();
  assert.throws(() => demo.review("NOPE", demo.login()), /invalid_user_code/);
  assert.throws(() => demo.poll(demo.clientId, "bad", grantType), /invalid_grant/);
  assert.throws(() => demo.poll(demo.clientId, authorization.device_code, "client_credentials"), /unsupported_grant_type/);
  demo.configure(false);
  assert.throws(poll, /unauthorized_client/);
  demo.configure(true);
  assert.throws(poll, /invalid_grant/);
});

test("live device requests use a separate tenant and public-client form parameters", async () => {
  const saved = { ...process.env };
  try {
    process.env.PINGONE_DEVICE_ISSUER = "https://auth.pingone.com/new-environment/as";
    process.env.PINGONE_DEVICE_CLIENT_ID = "new-device-client";
    process.env.PINGONE_DEVICE_SCOPE = "openid profile";
    const calls: { url: string; body: URLSearchParams }[] = [];
    const client = new PingOneDevice(async (input, options) => {
      calls.push({ url: String(input), body: options?.body as URLSearchParams });
      return Response.json(String(input).endsWith("/device_authorization")
        ? { device_code: "device-code", user_code: "ABCD-EFGH", verification_uri: "https://auth.pingone.com/verify", expires_in: 600, interval: 5 }
        : { access_token: "provider-token", token_type: "Bearer", expires_in: 3600 });
    });
    assert.equal(client.config().simulation, false);
    await client.authorize();
    await client.poll("device-code");
    assert.equal(calls[0].url, "https://auth.pingone.com/new-environment/as/device_authorization");
    assert.equal(calls[0].body.get("client_id"), "new-device-client");
    assert.equal(calls[0].body.get("scope"), "openid profile");
    assert.equal(calls[1].body.get("grant_type"), grantType);
    assert.equal(calls[1].body.get("device_code"), "device-code");
    assert.equal(calls[1].body.has("client_secret"), false);
    await assert.rejects(client.poll(""), /invalid_request/);
  } finally {
    process.env = saved;
  }
});

test("device QR encodes the complete verification URL or falls back to manual code entry", async () => {
  const saved = { ...process.env };
  try {
    process.env.PINGONE_DEVICE_ISSUER = "https://auth.pingone.com/new-environment/as";
    process.env.PINGONE_DEVICE_CLIENT_ID = "new-device-client";
    const verificationUri = "https://auth.pingone.com/new-environment/device";
    const completeUri = `${verificationUri}?user_code=ABCD-EFGH`;
    for (const complete of [completeUri, undefined]) {
      const client = new PingOneDevice(async () => Response.json({
        device_code: "private-device-code",
        user_code: "ABCD-EFGH",
        verification_uri: verificationUri,
        verification_uri_complete: complete,
        expires_in: 600,
        interval: 5,
      }));
      const result = await client.authorize();
      assert.match(result.verification_qr_code, /^data:image\/png;base64,/);
      assert.equal(result.verification_qr_code, await QRCode.toDataURL(complete ?? verificationUri, {
        width: 256, margin: 4, errorCorrectionLevel: "M",
      }));
    }
  } finally {
    process.env = saved;
  }
});

test("live polling preserves PingOne OAuth error codes", async () => {
  const saved = { ...process.env };
  try {
    process.env.PINGONE_DEVICE_ISSUER = "https://auth.pingone.com/new-environment/as";
    process.env.PINGONE_DEVICE_CLIENT_ID = "new-device-client";
    for (const errorCode of ["authorization_pending", "slow_down", "access_denied", "expired_token", "invalid_client"]) {
      const client = new PingOneDevice(async () => Response.json({ error: errorCode }, { status: 400 }));
      await assert.rejects(client.poll("device-code"), (error: unknown) =>
        error instanceof PingOneDeviceError && error.error === errorCode && error.status === 400);
    }
  } finally {
    process.env = saved;
  }
});