import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { runTool, toolCatalog, type ToolName } from "./tool-logic.js";
import { createCustomer, createProduct, deleteRecord, runDatabasePrompt } from "./database.js";
import { AuthError, verifyAccessToken, verifyBearerToken } from "./pingone-auth.js";
import { getAgentAccessToken, getAgentConfig } from "./pingone-client.js";
import { DeviceDemo, DeviceDemoError } from "./device-demo.js";
import { PingOneDevice, PingOneDeviceError } from "./pingone-device.js";

try {
  process.loadEnvFile();
} catch {
  // .env is optional; environment variables may already be set another way.
}

if (existsSync(".env.device")) process.loadEnvFile(".env.device");

const publicDirectory = fileURLToPath(new URL("../public", import.meta.url));
const port = Number(process.env.WEB_PORT ?? 3001);
const deviceDemo = new DeviceDemo();
const pingOneDevice = new PingOneDevice();

const server = createServer(async (request, response) => {
  if (request.url?.startsWith("/api/pingone-device/")) {
    await handlePingOneDevice(request, response);
    return;
  }

  if (request.url?.startsWith("/api/device-demo/")) {
    await handleDeviceDemo(request, response);
    return;
  }

  if (request.method === "POST" && request.url === "/api/run") {
    await handleRun(request, response);
    return;
  }

  if (request.method === "POST" && request.url === "/api/secure/run") {
    await handleSecureRun(request, response);
    return;
  }

  if (request.method === "POST" && request.url === "/api/agent/demo") {
    await handleAgentDemo(request, response);
    return;
  }

  if (request.method === "GET" && request.url === "/api/tools") {
    sendJson(response, 200, { tools: toolCatalog });
    return;
  }

  if (request.method === "POST" && request.url === "/api/database/prompt") {
    await handleDatabasePrompt(request, response);
    return;
  }

  if (request.method === "POST" && request.url === "/api/database/write") {
    await handleDatabaseWrite(request, response);
    return;
  }

  serveStatic(request, response);
});

server.listen(port, "127.0.0.1", () => {
  console.error(`Local MCP console running at http://127.0.0.1:${port}`);
});

async function handleRun(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const body = JSON.parse(await readBody(request)) as {
      name?: string;
      arguments?: Record<string, unknown>;
    };
    const tool = toolCatalog.find((entry) => entry.name === body.name);
    if (!tool || !body.name) {
      sendJson(response, 400, { error: "Unknown tool" });
      return;
    }

    const result = runTool(body.name as ToolName, body.arguments ?? {});
    sendJson(response, 200, { result });
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : "Tool failed" });
  }
}

async function handleSecureRun(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const claims = await verifyBearerToken(request);
    const body = JSON.parse(await readBody(request)) as {
      name?: string;
      arguments?: Record<string, unknown>;
    };
    const tool = toolCatalog.find((entry) => entry.name === body.name);
    if (!tool || !body.name) {
      sendJson(response, 400, { error: "Unknown tool" });
      return;
    }

    const result = runTool(body.name as ToolName, body.arguments ?? {});
    sendJson(response, 200, { result, agent: claims.client_id ?? claims.sub });
  } catch (error) {
    if (error instanceof AuthError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }
    sendJson(response, 400, { error: error instanceof Error ? error.message : "Tool failed" });
  }
}

/**
 * Walks through the full P-Agent flow for the dashboard's "Agent Identity"
 * panel: requests a Client Credentials token from PingOne (server-side, so
 * the client secret never reaches the browser), decodes it for display,
 * independently re-verifies it the same way /api/secure/run does, and then
 * runs the requested tool if verification passes.
 */
async function handleAgentDemo(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const body = JSON.parse(await readBody(request)) as {
      name?: string;
      arguments?: Record<string, unknown>;
    };
    const tool = toolCatalog.find((entry) => entry.name === body.name);
    if (!tool || !body.name) {
      sendJson(response, 400, { error: "Unknown tool" });
      return;
    }

    const { issuer, clientId, scope } = getAgentConfig();
    const { accessToken, expiresIn, cached } = await getAgentAccessToken();
    const header = decodeProtectedHeader(accessToken);
    const claims = decodeJwt(accessToken);

    let verified = true;
    let verificationError: string | undefined;
    try {
      await verifyAccessToken(accessToken);
    } catch (error) {
      verified = false;
      verificationError = error instanceof Error ? error.message : "Verification failed";
    }

    const result = verified ? runTool(body.name as ToolName, body.arguments ?? {}) : undefined;

    sendJson(response, 200, {
      tokenRequest: { tokenEndpoint: `${issuer}/token`, clientId, scope, cached, expiresIn },
      token: {
        header,
        claims: {
          iss: claims.iss,
          aud: claims.aud,
          client_id: claims.client_id,
          scope: claims.scope,
          iat: typeof claims.iat === "number" ? new Date(claims.iat * 1000).toISOString() : undefined,
          exp: typeof claims.exp === "number" ? new Date(claims.exp * 1000).toISOString() : undefined,
        },
      },
      verification: { verified, error: verificationError },
      result,
    });
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : "Agent demo failed" });
  }
}

async function handleDatabaseWrite(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const body = JSON.parse(await readBody(request)) as { action?: string; table?: string; id?: number; name?: string; email?: string; price?: number; stock?: number };
    let result: string;
    if (body.action === "create_customer") {
      result = await createCustomer(body.name ?? "", body.email ?? "");
    } else if (body.action === "create_product") {
      result = await createProduct(body.name ?? "", Number(body.price), Number(body.stock));
    } else if (body.action === "delete") {
      result = await deleteRecord(body.table ?? "", Number(body.id));
    } else {
      throw new Error("Unknown database operation");
    }
    sendJson(response, 200, { result });
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : "Database write failed" });
  }
}

async function handleDatabasePrompt(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const body = JSON.parse(await readBody(request)) as { prompt?: string };
    const databaseResult = await runDatabasePrompt(body.prompt ?? "");
    sendJson(response, 200, databaseResult);
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : "Database query failed" });
  }
}

async function handlePingOneDevice(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  try {
    if (request.method === "GET" && request.url === "/api/pingone-device/config") {
      sendJson(response, 200, pingOneDevice.config());
      return;
    }
    if (request.method !== "POST" || !request.headers["content-type"]?.startsWith("application/json")) {
      throw new PingOneDeviceError(400, "invalid_request");
    }
    if (request.headers.origin !== `http://127.0.0.1:${port}` && request.headers.origin !== `http://localhost:${port}`) {
      throw new PingOneDeviceError(403, "invalid_origin");
    }
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    if (request.url === "/api/pingone-device/authorize") {
      sendJson(response, 200, await pingOneDevice.authorize());
    } else if (request.url === "/api/pingone-device/token") {
      sendJson(response, 200, await pingOneDevice.poll(body.device_code));
    } else {
      sendJson(response, 404, { error: "not_found" });
    }
  } catch (error) {
    if (error instanceof PingOneDeviceError) {
      sendJson(response, error.status, { error: error.error, error_description: error.message });
    } else {
      sendJson(response, 400, { error: "invalid_request" });
    }
  }
}

async function handleDeviceDemo(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  try {
    if (request.method === "GET" && request.url === "/api/device-demo/config") {
      sendJson(response, 200, deviceDemo.config());
      return;
    }
    if (request.method !== "POST" || !request.headers["content-type"]?.startsWith("application/json")) {
      sendJson(response, 400, { error: "invalid_request" });
      return;
    }
    if (request.headers.origin && request.headers.origin !== `http://127.0.0.1:${port}` && request.headers.origin !== `http://localhost:${port}`) {
      sendJson(response, 403, { error: "invalid_origin" });
      return;
    }
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    const session = request.headers.cookie?.split("; ").find((cookie) => cookie.startsWith("device_demo_session="))?.split("=")[1] ?? "";
    let payload: unknown;
    switch (request.url) {
      case "/api/device-demo/config":
        if (typeof body.enabled !== "boolean") throw new DeviceDemoError("invalid_request");
        payload = deviceDemo.configure(body.enabled);
        break;
      case "/api/device-demo/authorize":
        payload = deviceDemo.authorize(body.client_id, `http://127.0.0.1:${port}/device-verify.html`);
        break;
      case "/api/device-demo/token":
        payload = deviceDemo.poll(body.client_id, body.device_code, body.grant_type);
        break;
      case "/api/device-demo/login":
        response.setHeader("Set-Cookie", `device_demo_session=${deviceDemo.login()}; HttpOnly; SameSite=Strict; Path=/api/device-demo; Max-Age=900`);
        payload = { customer: "Alex Morgan (demo account)", simulation: true };
        break;
      case "/api/device-demo/review":
        payload = deviceDemo.review(body.user_code, session);
        break;
      case "/api/device-demo/decision":
        if (typeof body.approve !== "boolean") throw new DeviceDemoError("invalid_request");
        payload = deviceDemo.decide(body.user_code, session, body.approve);
        break;
      default:
        sendJson(response, 404, { error: "not_found" });
        return;
    }
    sendJson(response, 200, payload);
  } catch (error) {
    sendJson(response, 400, { error: error instanceof DeviceDemoError ? error.error : "invalid_request" });
  }
}

function serveStatic(request: IncomingMessage, response: ServerResponse): void {
  const requestPath = request.url === "/" ? "/index.html" : request.url ?? "/index.html";
  const safePath = normalize(requestPath).replace(/^\.\.(\/|\\|$)/, "");
  const filePath = join(publicDirectory, safePath);
  if (!filePath.startsWith(publicDirectory) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  const contentTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".jpg": "image/jpeg",
  };
  response.writeHead(200, { "Content-Type": contentTypes[extname(filePath)] ?? "application/octet-stream" });
  createReadStream(filePath).pipe(response);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}
