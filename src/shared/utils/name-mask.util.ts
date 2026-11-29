/**
 * Nombre enmascarado del titular para el Magic Link antes de verificar su WhatsApp: cada palabra
 * conserva sus 2 primeras letras y el resto pasa a `*` con la misma longitud; una palabra de 1–2
 * letras queda en 1 letra + `*`. "María Rodríguez" → "Ma*** Ro*******".
 */
export const maskPersonName = (fullName: string): string =>
  fullName
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const letters = Array.from(word);
      if (letters.length <= 2) return `${letters[0]}*`;
      return `${letters.slice(0, 2).join("")}${"*".repeat(letters.length - 2)}`;
    })
    .join(" ");
