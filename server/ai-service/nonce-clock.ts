import "server-only";
// Separate module permits a test-only module mock; callers cannot supply a time.
export function issuanceClock(): Date { return new Date(); }
