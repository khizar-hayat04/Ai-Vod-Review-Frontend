/**
 * PostgrestError from supabase-js is a plain object, not an Error, so the common
 * `err instanceof Error ? err.message : 'Save failed'` check silently discards
 * the real reason. This pulls the message out of either shape.
 */
interface PostgrestLikeError {
  message?: string | null;
  details?: string | null;
  hint?: string | null;
  code?: string | null;
}

export function errorMessage(err: unknown, fallback = 'Something went wrong.'): string {
  if (typeof err === 'string') return err.trim() || fallback;

  if (err instanceof Error && err.message.trim()) return err.message;

  if (err && typeof err === 'object') {
    const candidate = err as PostgrestLikeError;
    const parts = [candidate.message, candidate.details, candidate.hint]
      .map((part) => part?.trim())
      .filter((part): part is string => !!part);

    if (parts.length > 0) {
      const text = [...new Set(parts)].join(' — ');
      return candidate.code ? `${text} (${candidate.code})` : text;
    }
  }

  return fallback;
}
