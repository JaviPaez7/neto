import { configFromEnv, createHttpServer } from "./server.js";

const port = Number(process.env.PORT ?? 8787);
const config = configFromEnv();
const server = createHttpServer(config);

server.listen(port, () => {
  console.log(`neto-mcp escuchando en http://localhost:${port}/mcp`);
  console.log(`PocketBase: ${config.pocketBaseUrl} (token por usuario, sin token compartido)`);
});
