import { defineConfig, devices } from "@playwright/test";

/**
 * Pruebas de navegador contra un PocketBase inventado (`e2e/servidor.ts`).
 *
 * La app se compila apuntando a un dominio que no existe, y además cada prueba
 * corta cualquier petición que no sea para él: nunca llegan a la API de verdad.
 *
 * Con `E2E_URL` se prueba una app ya servida, por ejemplo una versión anterior.
 */
const url = process.env.E2E_URL ?? "http://localhost:4317";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    ...devices["Pixel 7"],
    // El ancho de los móviles más estrechos que se siguen vendiendo.
    viewport: { width: 360, height: 740 },
    baseURL: url,
    locale: "es-ES",
    timezoneId: "Atlantic/Canary",
    serviceWorkers: "block",
    trace: "retain-on-failure",
  },
  webServer: process.env.E2E_URL
    ? undefined
    : {
        command:
          "npx vite build --outDir dist-e2e --logLevel warn && npx vite preview --outDir dist-e2e --port 4317 --strictPort",
        url,
        env: { VITE_PB_URL: "http://pb.neto.test" },
      },
});
