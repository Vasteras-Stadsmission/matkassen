import { describe, it, expect } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { isDeleteBlockedByForeignKey } from "@/app/db/postgres-error-codes";

function postgresError(code: string): Error {
    return Object.assign(new Error(`postgres error ${code}`), { code });
}

function drizzleError(cause: Error): DrizzleQueryError {
    return new DrizzleQueryError("delete from options where id = $1", ["id"], cause);
}

describe("isDeleteBlockedByForeignKey", () => {
    it.each([
        ["foreign_key_violation wrapped by Drizzle", drizzleError(postgresError("23503")), true],
        ["unique_violation wrapped by Drizzle", drizzleError(postgresError("23505")), false],
        ["an error without a code", new Error("boom"), false],
    ])("%s → %s", (_label, error, expected) => {
        expect(isDeleteBlockedByForeignKey(error)).toBe(expected);
    });
});
