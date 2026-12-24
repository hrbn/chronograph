import { initOtelSdk } from "@hrbn/chronograph-protocol/telemetry";
import { loadConfig } from "./config.js";
import { buildControlPlaneServer } from "./server.js";

async function main() {
  const otel = initOtelSdk("chronograph-control-plane");
  const config = loadConfig();
  const { app } = await buildControlPlaneServer({ config });
  await app.listen({ port: config.PORT, host: config.HOST });

  const shutdown = async () => {
    await app.close();
    await otel.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
