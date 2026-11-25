import type { FastifyInstance } from "fastify";
import type { WorkerJwtIssuer } from "../services/jwt-issuer.js";

export function registerJwksRoutes(app: FastifyInstance, jwtIssuer: WorkerJwtIssuer): void {
  app.get("/.well-known/jwks.json", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=300");
    return jwtIssuer.getJwks();
  });
}
