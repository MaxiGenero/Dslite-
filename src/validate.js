import { httpError } from "./auth.js";

export function requireString(value, field, { min = 1, max = 255 } = {}) {
  if (typeof value !== "string" || value.trim().length < min || value.trim().length > max) {
    throw httpError(400, `${field} debe ser un texto de ${min} a ${max} caracteres`);
  }
  return value.trim();
}

export function optionalString(value, field, { max = 255 } = {}) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) {
    throw httpError(400, `${field} debe ser un texto de hasta ${max} caracteres`);
  }
  return value.trim();
}

export function parseId(raw, field = "id") {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, `${field} inválido`);
  return n;
}
