import { equal } from "node:assert/strict";
import { describe, it } from "node:test";
import { clampDay, daysInMonth, newId, parseAmount, parseTarget, shiftMonth } from "./format";

describe("parseAmount", () => {
  it("acepta la coma decimal, que es como se escribe aquí", () => {
    equal(parseAmount("12,50"), 12.5);
    equal(parseAmount("12.50"), 12.5);
  });

  it("aguanta el símbolo del euro y los espacios", () => {
    equal(parseAmount("12,50 €"), 12.5);
    equal(parseAmount(" 40 "), 40);
  });

  // «1.250» se guardaba como 1,25 €: el alquiler de un mes, en un café.
  it("el punto separa los miles", () => {
    equal(parseAmount("1.250"), 1250);
    equal(parseAmount("1.000"), 1000);
    equal(parseAmount("12.345"), 12345);
    equal(parseAmount("1.250.000"), 1250000);
    equal(parseAmount("1.250 €"), 1250);
  });

  it("miles y céntimos a la vez", () => {
    equal(parseAmount("1.250,50"), 1250.5);
    equal(parseAmount("1.250,5"), 1250.5);
    equal(parseAmount("1 250,50"), 1250.5);
    // Como los escribe `formatEUR`, con su espacio duro delante del euro.
    equal(parseAmount("1.250,50\u00a0€"), 1250.5);
  });

  it("un punto que no deja grupos de tres son los céntimos", () => {
    equal(parseAmount("12.5"), 12.5);
    equal(parseAmount("12.50"), 12.5);
    equal(parseAmount("1250.50"), 1250.5);
    equal(parseAmount("0.500"), 0.5);
  });

  it("acepta la coma suelta, el apóstrofo y el formato inglés", () => {
    equal(parseAmount("12,5"), 12.5);
    equal(parseAmount(",50"), 0.5);
    equal(parseAmount("1'25"), 1.25);
    equal(parseAmount("1,250.50"), 1250.5);
    equal(parseAmount("12 euros"), 12);
  });

  // Antes se quitaba lo que sobraba y se guardaba el resto: «12+5» eran 125 €.
  it("lo que no se entiende se rechaza entero", () => {
    for (const raro of ["12+5", "12€50", "12 50", "1.25.0", "1.2500,3", "12,5,0", "1e3", "."]) {
      equal(parseAmount(raro), null, raro);
    }
  });

  it("«1,250» puede ser cualquiera de las dos cosas: se pregunta", () => {
    equal(parseAmount("1,250"), null);
    equal(parseTarget("1,000"), null);
  });

  it("redondea a céntimos", () => {
    equal(parseAmount("10,9999"), 11);
    equal(parseAmount("0,005"), 0.01);
  });

  it("menos de medio céntimo no es un importe", () => {
    equal(parseAmount("0,001"), null);
  });

  it("un importe que no sirve devuelve null, no un cero disfrazado", () => {
    equal(parseAmount(""), null);
    equal(parseAmount("0"), null);
    equal(parseAmount("-5"), null);
    equal(parseAmount("hola"), null);
  });
});

describe("parseTarget", () => {
  it("entiende los miles igual que un importe", () => {
    equal(parseTarget("1.000"), 1000);
    equal(parseTarget("2.500,50"), 2500.5);
  });

  it("vacía o cero es un bote sin meta", () => {
    equal(parseTarget(""), 0);
    equal(parseTarget("  "), 0);
    equal(parseTarget("0,00 €"), 0);
  });

  it("si no se entiende lo dice, en vez de dejar el bote sin meta", () => {
    equal(parseTarget("mil"), null);
  });
});

describe("newId", () => {
  it("tiene la forma que pide PocketBase y no se repite", () => {
    const ids = Array.from({ length: 500 }, newId);
    equal(ids.every((id) => /^[a-z0-9]{15}$/.test(id)), true);
    equal(new Set(ids).size, 500);
  });
});

describe("shiftMonth", () => {
  it("se mueve dentro del año", () => {
    equal(shiftMonth("2026-08", 1), "2026-09");
    equal(shiftMonth("2026-08", -1), "2026-07");
  });

  it("cruza el fin de año en los dos sentidos", () => {
    equal(shiftMonth("2026-12", 1), "2027-01");
    equal(shiftMonth("2026-01", -1), "2025-12");
  });

  it("mantiene el mes a dos cifras", () => {
    equal(shiftMonth("2026-09", 1), "2026-10");
    equal(shiftMonth("2026-10", -1), "2026-09");
  });
});

describe("daysInMonth y clampDay", () => {
  it("sabe cuántos días tiene cada mes, febrero incluido", () => {
    equal(daysInMonth("2026-02"), 28);
    equal(daysInMonth("2024-02"), 29); // bisiesto
    equal(daysInMonth("2026-04"), 30);
    equal(daysInMonth("2026-12"), 31);
  });

  // Un fijo del día 31 tiene que caer en algún sitio en febrero.
  it("recorta el día al último del mes", () => {
    equal(clampDay("2026-02", 31), 28);
    equal(clampDay("2026-08", 31), 31);
  });

  it("no deja días por debajo del uno", () => {
    equal(clampDay("2026-08", 0), 1);
    equal(clampDay("2026-08", -3), 1);
  });
});
