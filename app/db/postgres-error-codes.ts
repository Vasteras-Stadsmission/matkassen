export const POSTGRES_ERROR_CODES = {
    RESTRICT_VIOLATION: "23001",
    FOREIGN_KEY_VIOLATION: "23503",
    UNIQUE_VIOLATION: "23505",
} as const;

export type PostgresErrorCode = (typeof POSTGRES_ERROR_CODES)[keyof typeof POSTGRES_ERROR_CODES];

/**
 * Drizzle wraps driver errors in a DrizzleQueryError and puts the Postgres error, with its code,
 * on `cause`. Postgres 18 and later report a delete blocked by an ON DELETE RESTRICT key as
 * restrict_violation; NO ACTION keys, and RESTRICT keys before 18, as foreign_key_violation.
 */
export function isDeleteBlockedByForeignKey(error: unknown): boolean {
    const cause = error instanceof Error ? error.cause : undefined;
    const code =
        typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
    return (
        code === POSTGRES_ERROR_CODES.RESTRICT_VIOLATION ||
        code === POSTGRES_ERROR_CODES.FOREIGN_KEY_VIOLATION
    );
}
