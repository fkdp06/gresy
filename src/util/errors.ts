// HTTP error helpers (PLAN.md §7): handlers throw, the app-level error
// handler (src/app.ts) turns statusCode into the JSON body
// { error, statusCode, requestId }. Message strings must never contain
// secrets (passwords, tokens, keys — §4).
export class HttpError extends Error {
  public readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
  }
}

export const unauthorized = (message = "authentication required"): HttpError => new HttpError(401, message);
export const forbidden = (message = "forbidden — insufficient role"): HttpError => new HttpError(403, message);
export const notFound = (message = "not found"): HttpError => new HttpError(404, message);
export const badRequest = (message: string): HttpError => new HttpError(400, message);
export const conflict = (message: string): HttpError => new HttpError(409, message);
export const tooManyRequests = (message = "too many requests"): HttpError => new HttpError(429, message);

/** pg unique-violation (23505) and friends -> friendly HttpErrors. */
export function fromPgError(err: unknown): HttpError | undefined {
  const code = (err as { code?: string } | null)?.code;
  if (code === "23505") return conflict("value already exists");
  if (code === "23503") return badRequest("referenced record does not exist");
  return undefined;
}
