import { configFromEnv, createHttpServer, deploymentProblems } from "./server.js";

const port = Number(process.env.PORT ?? 8787);
const config = configFromEnv();

// En público no se arranca con las claves de desarrollo, que están en el repo:
// con ellas cualquiera podría firmarse un acceso a los libros de otra persona.
const problems = deploymentProblems(config);
if (problems.length > 0) {
  console.error(`neto-mcp no arranca: ${problems.join("; ")}.`);
  process.exit(1);
}

createHttpServer(config).listen(port, () => {
  console.log(`neto-mcp escuchando en http://localhost:${port}/mcp`);
  console.log(`PocketBase: ${config.pocketBaseUrl} (OAuth con Google por usuario, sin token compartido)`);
  if (!config.oauthEncryptionKey || !config.oauthSigningKey) {
    console.warn("AVISO: usando claves OAuth de desarrollo. Solo vale para local.");
  }
});
