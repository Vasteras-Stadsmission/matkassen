import { beforeAll, afterAll, afterEach, vi } from "vitest";
import { getTestDb, cleanupTestDb, closeTestDb } from "../db/test-db";
import { TEST_NOW } from "../test-time";
import { resetSmsGateway } from "@/app/utils/sms/sms-gateway";

/**
 * Integration test setup for PGlite.
 *
 * This file is automatically loaded by Vitest for integration tests
 * (files matching *.integration.test.ts).
 *
 * KEY: We mock @/app/db/drizzle to use the test database instead of the
 * production mock. This allows integration tests to call real action functions
 * that import `db` from @/app/db/drizzle.
 *
 * KEY: We call vi.useFakeTimers() and vi.setSystemTime() when this file loads
 * (once per test file) to freeze time at TEST_NOW for deterministic time-based
 * testing. This mocks Date, Date.now() and the timer functions. Nothing resets
 * the clock between tests: a file that moves it or calls vi.useRealTimers()
 * must restore it itself (vi.useFakeTimers() + vi.setSystemTime(TEST_NOW)),
 * or its later tests run on the moved or the real date.
 *
 * Lifecycle:
 * - file load: Freeze fake timers at TEST_NOW
 * - beforeAll: Initialize PGlite, run migrations
 * - afterEach: Reset SMS gateway, truncate tables
 * - afterAll: Close PGlite connection
 */

// Mock the drizzle module to use the test database
// This must be done before any imports that use @/app/db/drizzle
vi.mock("@/app/db/drizzle", async () => {
    const testDb = await getTestDb();
    return {
        db: testDb,
        client: null, // Not needed for PGlite
    };
});

// Use fake timers for deterministic time testing
// This must be called before beforeAll/beforeEach hooks
vi.useFakeTimers();
vi.setSystemTime(TEST_NOW);

beforeAll(async () => {
    // Initialize PGlite and run all migrations.
    // Note: getTestDb() is also called in the mock above, but we call it again here
    // to ensure initialization is complete before tests run. This is safe because
    // getTestDb() uses a singleton pattern - the second call simply returns the
    // already-initialized instance.
    await getTestDb();
    // Every migration runs here, which takes seconds when files in parallel use all CPUs.
}, 30_000);

afterEach(async () => {
    // Reset SMS gateway to production default (prevents test pollution)
    resetSmsGateway();
    // Clean up data between tests while preserving lookup tables
    await cleanupTestDb();
});

afterAll(async () => {
    // Close PGlite connection when all tests in file complete
    await closeTestDb();
});
