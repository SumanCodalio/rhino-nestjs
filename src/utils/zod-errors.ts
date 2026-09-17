import type { z } from 'zod';

/**
 * Flatten a `ZodError` into Rhino's `{ field: [message, …] }` error shape.
 *
 * Shared by `ValidationService` (legacy model-level schemas) and
 * `RequestClassService` (request classes) so both produce byte-identical 422
 * bodies. A root-level issue with an empty path is keyed `_`.
 */
export function formatZodErrors(err: z.ZodError): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const issue of err.issues) {
    const path = issue.path.join('.') || '_';
    if (!out[path]) out[path] = [];
    out[path].push(issue.message);
  }
  return out;
}
