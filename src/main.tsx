import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";
import { adoptLegacy } from "./lib/outbox";

// Antes de pintar nada: lo que la versión anterior dejó sin enviar en este
// móvil pasa a la cola nueva.
try {
  adoptLegacy();
} catch {
  /* no se ha borrado nada: se vuelve a intentar la próxima vez que se abra */
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Que la app abra sin cobertura: se usa en la calle y desde la pantalla de
// inicio del móvil, donde una pantalla en blanco parece que está rota.
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* sin service worker la app sigue funcionando, solo que online */
    });
  });
}
