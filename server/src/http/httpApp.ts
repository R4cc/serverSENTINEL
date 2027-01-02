import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import { isDemoModeRequest, requireRequestPermission } from "../auth/sessionService.js";
import { registerConditionalApiGet } from "./conditionalGet.js";
import { config } from "../config.js";
import { badRequest, errorStatusCode, publicApiError, throwHttp } from "./errors.js";
import { errorCategory, errorLogFields, isExpectedUserError, logError, logInfo, logWarn, routeLogFields, runWithRequestLogContext } from "../logging.js";
import { nodeProtocolControlMessageMaxBytes } from "../nodes/protocol.js";
import { globalRateLimit } from "./rateLimits.js";
import { assertSameOriginRequest } from "./requestOrigin.js";
import { requestRoute } from "./requestRoute.js";
import { registerResponseCompression } from "./responseCompression.js";

const readOnlyHttpMethods = new Set(["GET", "HEAD", "OPTIONS"]);
// Loaded by `<img>` or a download link, which cannot set a header; each route checks its own permission.
const headerExemptRoutes = new Set([
  "/api/servers/:id/mods/icon",
  "/api/modrinth/icon",
  "/api/servers/:id/player-head/:name",
  "/api/exports/:operationId/download",
  "/api/servers/:id/file/download",
  "/api/servers/:id/files/download/archive/:token"
]);

function noRouteSchemas(): never {
  throw new Error("Route schemas are not supported: this app starts without Fastify's schema compilers");
}

/** The Fastify instance with request logging and error replies, before any plugin or route. */
export function createHttpApp() {
  const app = Fastify({
    // Trust one hop only: a longer chain lets clients spoof request.ip and dodge login throttling.
    trustProxy: config.trustProxy ? (_address, hop) => hop < 1 : false,
    logger: {
      level: config.logLevel,
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "res.headers.set-cookie",
        "request.headers.authorization",
        "request.headers.cookie"
      ]
    },
    logController: new LogController({ disableRequestLogging: true }),
    // No route declares a schema, and loading the default compilers costs 80 ms at startup and 1.4 MB of heap.
    schemaController: { compilersFactory: { buildValidator: noRouteSchemas, buildSerializer: noRouteSchemas } },
    bodyLimit: 180 * 1024 * 1024
  });
  app.addHook("onRequest", (request, _reply, done) => {
    runWithRequestLogContext({
      requestId: request.id,
      clientIp: request.ip
    }, done);
  });
  app.setErrorHandler((error, request, reply) => {
    const expectedUserError = isExpectedUserError(error);
    const statusCode = errorStatusCode(error, reply, expectedUserError);
    const errorMessage = error instanceof Error ? error.message : String(error);
    const fields = {
      ...routeLogFields(request, statusCode),
      category: errorCategory(error, statusCode),
      ...errorLogFields(error, statusCode)
    };
    if (statusCode >= 500) {
      logError(fields, "API request failed");
    } else if (/escapes|outside|unsafe path/i.test(errorMessage)) {
      logWarn({ ...fields, action: "blocked_unsafe_path" }, "Blocked unsafe file path");
    } else {
      logWarn(fields, "API request rejected");
    }
    reply.code(statusCode).send(publicApiError(error, statusCode));
  });
  app.addHook("onResponse", (request, reply, done) => {
    if (requestRoute(request).startsWith("/api/") && request.headers.upgrade?.toLowerCase() !== "websocket") {
      logInfo({
        ...routeLogFields(request, reply.statusCode),
        action: "api_request",
        category: "http",
        requestKind: readOnlyHttpMethods.has(request.method) ? "read" : "mutation",
        durationMs: Math.round(reply.elapsedTime * 100) / 100
      }, "API request completed");
    }
    done();
  });
  return app;
}

export async function registerHttpPlugins(app: FastifyInstance) {
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'", "ws:", "wss:"]
      }
    },
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: false, preload: false },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    xFrameOptions: { action: "deny" }
  });
  await app.register(rateLimit, globalRateLimit);
  await app.register(multipart, { limits: { files: 1, fields: 4 } });
  await app.register(websocket, {
    options: {
      perMessageDeflate: {
        threshold: 1024,
        zlibDeflateOptions: { level: 3, memLevel: 4 },
        zlibInflateOptions: { chunkSize: 16 * 1024 },
        clientNoContextTakeover: true,
        serverNoContextTakeover: true,
        concurrencyLimit: 10
      },
      maxPayload: nodeProtocolControlMessageMaxBytes
    }
  });
  registerConditionalApiGet(app);
  await registerResponseCompression(app);
}

export function registerRequestGuards(app: FastifyInstance) {
  app.addHook("onRequest", async (request) => {
    const route = requestRoute(request);
    if (route.startsWith("/ws/")) {
      assertSameOriginRequest(request, config.trustProxy, true);
      return;
    }
    if (!route.startsWith("/api/") || route === "/api/nodes/connect") return;
    if (request.method === "GET" && headerExemptRoutes.has(route)) return;
    if (!readOnlyHttpMethods.has(request.method)) assertSameOriginRequest(request, config.trustProxy);
    if (request.headers["x-requested-with"] !== "XMLHttpRequest") {
      throwHttp(400, "CSRF protection: missing or invalid X-Requested-With header", { code: "CSRF_REJECTED" });
    }
  });

  // Must stay `onRequest`: later hooks run after an anonymous request's body has been parsed.
  app.addHook("onRequest", async (request) => {
    const route = requestRoute(request);
    const isApiRequest = route.startsWith("/api/");
    if (!isApiRequest && !route.startsWith("/ws/")) return;
    if (route.startsWith("/api/auth/") || route === "/api/nodes/connect") return;
    if (await isDemoModeRequest(request)) {
      if (request.method === "GET" && (route === "/api/app" || route.startsWith("/api/runtime/"))) return;
      throwHttp(403, "Demo mode is active. Disable demo mode before managing real servers.", { code: "DEMO_MODE_ACTIVE" });
    }
    if (isApiRequest) await requireRequestPermission(request);
  });

  app.addHook("preValidation", async (request) => {
    if (!requestRoute(request).startsWith("/api/") || readOnlyHttpMethods.has(request.method)) return;
    if (request.body === undefined || request.body === null) request.body = {};
    else if (typeof request.body !== "object" || Array.isArray(request.body)) badRequest("The request body must be a JSON object", { code: "VALIDATION_ERROR" });
  });
}
