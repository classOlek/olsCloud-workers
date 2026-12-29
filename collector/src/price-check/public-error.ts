/**
 * This repository's workflow logs are public, and an ordinary error message can hold the text of an
 * item: `JSON.parse`, for example, quotes what it could not read. So the price check commands print the
 * message of a `PublicError`, which its author wrote for everybody, and of any other error only the kind.
 */
export class PublicError extends Error {}

export function publicReason(err: unknown): string {
  if (err instanceof PublicError) return err.message;
  const name = err instanceof Error ? err.name : '';
  return /^\w{1,40}$/.test(name) ? `unexpected ${name}` : 'unexpected error';
}

/** Runs a command so that nothing but `publicReason` can get into the log. */
export async function withPublicErrors<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch (err) {
    // Without `cause`, which would be printed too.
    throw new Error(publicReason(err));
  }
}
