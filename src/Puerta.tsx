import type { ReactNode } from "react";
import { NetoBrandIcon } from "./icons";

/**
 * Marco de las pantallas de acceso: el formulario a la izquierda y un mes
 * inventado a la derecha, con el corte en diagonal. En el móvil el dibujo es
 * una franja arriba. El corte y la tarjeta llevan la misma inclinación, 8°.
 */
export function Puerta({ children }: { children: ReactNode }) {
  return (
    <div className="gate">
      <div className="gate-art">
        <MesDeEjemplo />
      </div>
      {children}
    </div>
  );
}

export function Cabecera({ titulo }: { titulo: string }) {
  return (
    <div className="gate-header">
      <div className="gate-brand">
        <NetoBrandIcon size={36} />
        <span>Neto</span>
      </div>
      <h1>{titulo}</h1>
    </div>
  );
}

// Las cuentas cuadran: 1.850,00 menos los cuatro gastos son 1.069,60.
const MOVIMIENTOS = [
  { que: "Nómina", cuando: "1 de marzo", cuanto: "+1.850,00 €", color: "#2ED47A", entra: true },
  { que: "Alquiler", cuando: "2 de marzo", cuanto: "−620,00 €", color: "#7B61FF" },
  { que: "Supermercado", cuando: "6 de marzo", cuanto: "−84,30 €", color: "#F5A524" },
  { que: "Luz", cuando: "9 de marzo", cuanto: "−46,20 €", color: "#00B8D9" },
  { que: "Gimnasio", cuando: "10 de marzo", cuanto: "−29,90 €", color: "#FF6B6B" },
];

/** Sombra por capas: los filtros SVG tardan muchísimo en pintarse a este tamaño. */
function Sombra({ ancho, alto, radio }: { ancho: number; alto: number; radio: number }) {
  return Array.from({ length: 14 }, (_, i) => 3 * (14 - i)).map((s) => (
    <rect
      key={s}
      x={-s}
      y={18 - s}
      width={ancho + 2 * s}
      height={alto + 2 * s}
      rx={radio + s}
      fill="#120a4a"
      opacity="0.028"
    />
  ));
}

function MesDeEjemplo() {
  return (
    <svg viewBox="0 0 800 800" preserveAspectRatio="xMinYMid slice" aria-hidden="true">
      <g transform="rotate(-8 400 400)">
        <g transform="translate(118 74)">
          <Sombra ancho={620} alto={640} radio={34} />
          <rect width="620" height="640" rx="34" fill="var(--card)" />
          <text x="40" y="66" fontSize="21" fontWeight="600" fill="var(--muted)">
            Te quedan en marzo
          </text>
          <text x="38" y="138" fontSize="68" fontWeight="800" letterSpacing="-2" fill="var(--ink)">
            1.069,60 €
          </text>
          <rect x="40" y="168" width="540" height="12" rx="6" fill="var(--card-2)" />
          <rect x="40" y="168" width="228" height="12" rx="6" fill="var(--accent)" />
          <text x="40" y="210" fontSize="18" fontWeight="500" fill="var(--muted)">
            Has gastado 780,40 € de 1.850,00 €
          </text>
          {MOVIMIENTOS.map((m, i) => (
            <g key={m.que} transform={`translate(40 ${246 + i * 74})`}>
              <circle cx="26" cy="28" r="26" fill={m.color} />
              <text x="26" y="36" textAnchor="middle" fontSize="22" fontWeight="700" fill="#fff">
                {m.que[0]}
              </text>
              <text x="70" y="24" fontSize="21" fontWeight="700" fill="var(--ink)">
                {m.que}
              </text>
              <text x="70" y="47" fontSize="16" fontWeight="500" fill="var(--muted)">
                {m.cuando}
              </text>
              <text
                x="540"
                y="36"
                textAnchor="end"
                fontSize="22"
                fontWeight="700"
                fill={m.entra ? "var(--income)" : "var(--ink)"}
              >
                {m.cuanto}
              </text>
            </g>
          ))}
        </g>

        <g transform="translate(424 682)">
          <Sombra ancho={340} alto={104} radio={26} />
          <rect width="340" height="104" rx="26" fill="var(--card)" />
          <text x="28" y="42" fontSize="20" fontWeight="700" fill="var(--ink)">
            Bote de vacaciones
          </text>
          <rect x="28" y="58" width="284" height="10" rx="5" fill="var(--card-2)" />
          <rect x="28" y="58" width="227" height="10" rx="5" fill="var(--income)" />
          <text x="28" y="90" fontSize="16" fontWeight="500" fill="var(--muted)">
            640 € de 800 €
          </text>
        </g>
      </g>
    </svg>
  );
}
