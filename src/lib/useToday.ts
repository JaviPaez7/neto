import { useEffect, useState } from "react";
import { today } from "./format";

/**
 * Qué día es hoy, también mañana: la app se queda abierta en el móvil y se
 * vuelve a ella sin recargar. Se mira al volver y, por si se queda en pantalla
 * al dar las doce, cada minuto.
 */
export function useToday() {
  const [day, setDay] = useState(today);
  useEffect(() => {
    const look = () => setDay(today());
    const every = setInterval(look, 60_000);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(every);
      document.removeEventListener("visibilitychange", look);
    };
  }, []);
  return day;
}
