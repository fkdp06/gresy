import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import { serializerCompiler, validatorCompiler, jsonSchemaTransform, type ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AppLogger } from "./logger.js";
import { setupAuth } from "./auth/plugin.js";
import { registerRoutes } from "./routes/index.js";

// App factory (PLAN.md §7/§12): one Fastify instance — zod provider compilers,
// error handler (req.id + stack -> log file, §4), Swagger (/docs, /docs-json
// with the bearerAuth security scheme), JWT auth wiring (src/auth/plugin.ts)
// and the /v1 route plugins. main.ts adds the boot checks + listen; tests use
// this directly with inject() (§13).

const PKG_VERSION = "0.1.0";
/** Server identity (package.json version) — reused by the MCP server info. */
export const APP_VERSION = PKG_VERSION;

export interface CreateAppOptions {
  /** pino root logger (src/logger.ts) handed to Fastify as loggerInstance. */
  logger: AppLogger;
  /** From config jwtSecret; unset -> a fresh random secret for this boot. */
  jwtSecret?: string;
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
  // zod provider for this scope (/docs-json, /health route schemas); the
  // /v1 route plugins are FastifyPluginAsyncZod and carry their own
  app.withTypeProvider<ZodTypeProvider>();

  // error handler before any route registers, so every route context
  // inherits it: errors -> log file with request id + stack, clean JSON body.
  // req.user is bound by the authenticate preHandler; secrets are redacted at
  // the logger itself (src/logger.ts REDACT_PATHS).
  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    const status = err.statusCode ?? (err.validation ? 400 : 500);
    req.log.error({ err, reqId: req.id, route: req.routeOptions?.url, stack: err.stack }, "request error");
    const body: Record<string, unknown> = {
      error: status >= 500 ? "internal server error" : err.message,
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
        version: PKG_VERSION,
      },
      servers: [{ url: "/" }],
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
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
  // must declare its zod schema so /docs-json stays complete (PLAN.md §7).
  // Route files are FastifyPluginAsyncZod, so body/params types infer from
  // their zod schemas inside the plugin scope.
  await setupAuth(app, { jwtSecret: opts.jwtSecret, logger: opts.logger as AppLogger });
  await app.register(async (instance) => registerRoutes(instance as unknown as FastifyInstance));

  return app;
}
