import Fastify from "fastify";
import cors from "@fastify/cors";
import { config } from "./config";
import { AppError } from "./errors";
import { registerRoutes } from "./routes";

/** Build the Fastify app (without listening); useful for tests and tooling. */
export function buildServer() {
  const app = Fastify({
    logger:
      config.NODE_ENV === "development"
        ? {
            level: config.LOG_LEVEL,
            transport: {
              target: "pino-pretty",
              options: {
                colorize: true,
                translateTime: "SYS:HH:MM:ss",
                ignore: "pid,hostname",
              },
            },
          }
        : { level: config.LOG_LEVEL },
    bodyLimit: 2 * 1024 * 1024,
  });

  void app.register(cors, { origin: true });

  // Raw-body parsers for offline voice: the browser POSTs recorded audio bytes.
  const audioTypes = [
    "audio/webm",
    "audio/ogg",
    "audio/wav",
    "audio/x-wav",
    "audio/mpeg",
    "audio/mp4",
    "audio/x-m4a",
    "audio/aac",
    "audio/flac",
    "application/octet-stream",
  ];
  app.addContentTypeParser(audioTypes, { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  void app.register(
    async (api) => {
      await registerRoutes(api);
    },
    { prefix: "/api" },
  );

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        error: error.code,
        message: error.message,
        statusCode: error.statusCode,
      });
    }
    const maybeValidation = error as { validation?: unknown; message?: string };
    if (maybeValidation.validation) {
      return reply.code(400).send({
        error: "VALIDATION_ERROR",
        message: maybeValidation.message ?? "Invalid request",
        statusCode: 400,
      });
    }
    request.log.error({ err: error }, "Unhandled request error");
    return reply.code(500).send({
      error: "INTERNAL",
      message: "Unexpected server error",
      statusCode: 500,
    });
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({
      error: "NOT_FOUND",
      message: `No route for ${request.method} ${request.url}`,
      statusCode: 404,
    }),
  );

  return app;
}
