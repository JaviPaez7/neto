import { expect, test } from "./neto";

test("si la app sigue abierta al cambiar de año, apunta en el día que es", async ({ neto, page }) => {
  const mes = page.getByRole("group", { name: "Mes" });
  await page.clock.setSystemTime(new Date("2026-12-31T23:30:00"));
  await neto.abrir();
  await expect(mes).toContainText("Diciembre de 2026");

  // Se guarda el móvil y se vuelve a la app al día siguiente.
  await page.clock.setSystemTime(new Date("2027-01-01T09:00:00"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(mes).toContainText("Enero de 2027");
  await expect(neto.formulario.getByLabel("Fecha")).toHaveValue("2027-01-01");
  await neto.apuntar("Café", "1,50");
  await expect.poll(() => neto.servidor.txs.map((tx) => tx.date)).toEqual(["2027-01-01"]);
});

test("una fecha elegida a mano no se mueve sola", async ({ neto, page }) => {
  await neto.abrir();
  await neto.formulario.getByLabel("Fecha").fill("2027-01-09");
  await page.clock.setSystemTime(new Date("2027-01-16T09:00:00"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await neto.apuntar("Café", "1,50");
  await expect.poll(() => neto.servidor.txs.map((tx) => tx.date)).toEqual(["2027-01-09"]);
});
