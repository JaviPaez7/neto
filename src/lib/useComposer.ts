import { useEffect, useRef, useState } from "react";
import { defaultDate } from "./format";
import type { EntryDraft } from "./types";

const emptyForm: Omit<EntryDraft, "date"> = {
  kind: "expense",
  amount: "",
  note: "",
  section: "variable",
  category: "Otros",
  repeat: false,
  potId: "",
  newPotName: "",
  newPotTarget: "",
};

/**
 * El estado del formulario de apuntar. Vive en un hook y no dentro del
 * componente porque la pantalla también lo toca: al crear un bote desde el
 * apartado de ahorro, el formulario se pone en "Ahorro" con ese bote elegido.
 */
export function useComposer(month: string, today: string) {
  const [form, setForm] = useState<EntryDraft>({ ...emptyForm, date: defaultDate(month) });
  const [potOpen, setPotOpen] = useState(false);

  // Al cambiar de mes la fecha del formulario se va con él: si no, un apunte
  // hecho mirando agosto acabaría cayendo en el mes de hoy.
  useEffect(() => {
    setForm((prev) => (prev.date.startsWith(month) ? prev : { ...prev, date: defaultDate(month) }));
  }, [month]);

  // Y si la app se queda abierta hasta el día siguiente, la fecha pasa con él,
  // salvo que se hubiera elegido otra a mano.
  const before = useRef(today);
  useEffect(() => {
    const yesterday = before.current;
    before.current = today;
    setForm((prev) => (prev.date === yesterday ? { ...prev, date: today } : prev));
  }, [today]);

  function patch(partial: Partial<EntryDraft>) {
    setForm((prev) => ({ ...prev, ...partial }));
  }

  /** Tras guardar se conserva el tipo y la fecha: se suele apuntar en rachas. */
  function reset(potId: string) {
    setForm((prev) => ({
      ...emptyForm,
      kind: prev.kind,
      section: prev.kind === "expense" ? "variable" : prev.section,
      date: prev.date.startsWith(month) ? prev.date : defaultDate(month),
      potId: potId || "",
    }));
    setPotOpen(false);
  }

  return { form, patch, reset, potOpen, setPotOpen };
}

export type ComposerState = ReturnType<typeof useComposer>;
