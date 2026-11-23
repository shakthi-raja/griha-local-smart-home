import { z } from "zod";
import { AppError } from "../errors";

/** Parse a request body with a zod schema, translating errors into AppError. */
export function parseWith<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    throw AppError.badRequest(message, "VALIDATION_ERROR");
  }
  return result.data;
}

export function queryString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

export function queryInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = queryString(value);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw AppError.badRequest(`Expected an integer, got "${raw}"`);
  }
  return Math.min(max, Math.max(min, parsed));
}
