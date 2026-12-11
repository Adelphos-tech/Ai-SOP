/**
 * @file public-error.ts
 * The ONLY message an API catch-all may return for an unexpected error.
 * Internal exception text (DB errors, TypeErrors, provider bodies) must
 * never reach the consultant — the real detail stays in server logs.
 */
export const PUBLIC_INTERNAL_ERROR_MESSAGE =
  "Something went wrong on our side. Please try again — if it keeps happening, contact your administrator.";
