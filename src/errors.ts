export type TallyErrorCode =
  | "TALLY_UNREACHABLE"
  | "TALLY_TIMEOUT"
  | "TALLY_HTTP_ERROR"
  | "TALLY_BAD_RESPONSE"
  | "COMPANY_NOT_LOADED"
  | "COMPANY_AMBIGUOUS"
  | "IMPORT_FAILED"
  | "VALIDATION"
  | "NOT_FOUND"
  | "CONFLICT"
  | "WRITES_DISABLED";

export class TallyError extends Error {
  constructor(
    public readonly code: TallyErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "TallyError";
  }
}
