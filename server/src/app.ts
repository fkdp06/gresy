import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import { serializerCompiler, validatorCompiler, jsonSchemaTransform, type ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AppLogger } from "./logger.js";
import { isEmbeddingError } from "./core/embedding.js";
import { setupAuth } from "./auth/plugin.js";
import { registerRoutes } from "./routes/index.js";
import { isDirectory, registerSpa, resolveUiDist } from "./ui-static.js";

// App factory: one Fastify instance — zod provider compilers,
// error handler (req.id + stack -> log file), Swagger (docs, /docs-json
// with the bearerAuth + apiKeyAuth security schemes), JWT auth wiring (src/auth/plugin.ts)
// and the /v1 route plugins. main.ts adds the boot checks + listen; tests use
// this directly with inject().

/** Server identity (package.json version) — src/version.ts, the root package.json version. */
export { APP_VERSION } from "./version.js";
import { APP_VERSION } from "./version.js";

export interface CreateAppOptions {
  /** pino root logger (src/logger.ts) handed to Fastify as loggerInstance. */
  logger: AppLogger;
  /** From config jwtSecret; unset -> a fresh random secret for this boot. */
  jwtSecret?: string;
  /**
   * Built SPA directory (config uiDist). When set and present, the server
   * serves it at the root with an index.html fallback (src/ui-static.ts);
   * unset/missing = API-only.
   */
  uiDist?: string;
}

type AnyLogger = AppLogger | import("fastify").FastifyBaseLogger;

export async function createApp(opts: CreateAppOptions & { logger: AnyLogger }): Promise<FastifyInstance> {
  // FastifyInstance's exact generic parameterization (logger type etc.) is
  // deliberately erased here: callers (main.ts, tests) hand in their own pino
  // instance and the zod provider is module-augmented as the app default.
  const app = Fastify({
    loggerInstance: opts.logger as AppLogger,
    genReqId: () => randomUUID(),
    trustProxy: true,
  }) as unknown as FastifyInstance;
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // zod provider for this scope (docs-json, /health route schemas); the
  // /v1 route plugins are FastifyPluginAsyncZod and carry their own
  app.withTypeProvider<ZodTypeProvider>();

  // error handler before any route registers, so every route context
  // inherits it: errors -> log file with request id + stack, clean JSON body.
  // req.user is bound by the authenticate preHandler; secrets are redacted at
  // the logger itself (src/logger.ts REDACT_PATHS).
  // EmbeddingError (provider/config/model/dim — src/core/embedding.ts) is a
  // LOUD upstream failure: 502 Bad Gateway with the scrubbed message (never a
  // silent 500, never a generic internal error).
  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown; kind?: string }, req, reply) => {
    if (isEmbeddingError(err)) {
      req.log.error({ err, reqId: req.id, route: req.routeOptions?.url, stack: err.stack }, "embedding provider error");
      return void reply.status(502).send({ error: err.message, statusCode: 502, requestId: req.id });
    }
    const status = err.statusCode ?? (err.validation ? 400 : 500);
    // multipart input caps (busboy via @fastify/multipart) surface as raw
    // error codes — give them a human message on the way out.
    const message =
      err.message === "reach files limit"
        ? "too many files in one request — the upload limit is 100 files"
        : status >= 500
          ? "internal server error"
          : err.message;
    req.log.error({ err, reqId: req.id, route: req.routeOptions?.url, stack: err.stack }, "request error");
    const body: Record<string, unknown> = {
      error: message,
      statusCode: status,
      requestId: req.id,
    };
    if (err.validation) body.validation = err.validation;
    void reply.status(status).send(body);
  });

  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: "gresy",
        description: "Postgres-backed knowledge source (ks) server — web API + MCP",
        version: APP_VERSION,
      },
      servers: [{ url: "/" }],
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
          apiKeyAuth: { type: "apiKey", in: "header", name: "X-API-Key" },
        },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(fastifySwaggerUi, { routePrefix: "/docs" });

  // raw OpenAPI JSON at /docs-json (decorator from @fastify/swagger)
  app.get("/docs-json", { schema: { hide: true } }, async () => app.swagger());

  app.get(
    "/health",
    { schema: { response: { 200: z.object({ status: z.literal("ok") }) } } },
    async () => ({ status: "ok" }),
  );

  // JWT + shared authenticate preHandler, then the /v1/* plugins; each route
  // must declare its zod schema so /docs-json stays complete.
  // Route files are FastifyPluginAsyncZod, so body/params types infer from
  // their zod schemas inside the plugin scope.
  await setupAuth(app, { jwtSecret: opts.jwtSecret, logger: opts.logger as AppLogger });
  await app.register(async (instance) => registerRoutes(instance as unknown as FastifyInstance));

  // Built SPA (config uiDist) — registered last so the static wildcard and the
  // index.html 404 fallback sit beside the API routes, never in front of them.
  const uiDist = resolveUiDist(opts.uiDist);
  if (uiDist) {
    if (await isDirectory(uiDist)) {
      await registerSpa(app, uiDist);
      opts.logger.info(`ui: serving ${uiDist} at / (SPA fallback to index.html)`);
    } else {
      opts.logger.warn(`ui: uiDist '${uiDist}' is not a directory — serving the API only`);
    }
  }

  return app;
}
