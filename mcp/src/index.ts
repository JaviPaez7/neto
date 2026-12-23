import { configFromEnv, createHttpServer } from "./server.js";

const port = Number(process.env.PORT ?? 8787);
const config = configFromEnv();
const server = createHttpServer(config);

server.listen(port, () => {
  console.log(`neto-mcp escuchando en http://localhost:${port}/mcp`);
  console.log(`PocketBase: ${config.pocketBaseUrl} (OAuth con Google por usuario, sin token compartido)`);
if (!config.oauthEncryptionKey || !config.oauthSigningKey) {
  console.warn("AVISO: faltan NETO_OAUTH_ENCRYPTION_KEY / NETO_OAUTH_SIGNING_KEY; usando claves de desarrollo. No desplegar así.");
}
});
