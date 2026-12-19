import { describe, it, expect, vi } from "vitest";
import {
    findSlotRow,
    formatDuration,
} from "../../../../app/[locale]/schedule/components/WeeklyScheduleGrid";

// WeeklyScheduleGrid uses the locale-aware router (via useGoToAgreement)
vi.mock("@/app/i18n/navigation", () => ({
    useRouter: () => ({ push: vi.fn() }),
    usePathname: () => "/schedule",
}));

describe("Time Slot Utilities", () => {
    describe("formatDuration", () => {
        it("formats hours only when minutes are zero", () => {
            expect(formatDuration(60)).toBe("1 hour");
            expect(formatDuration(120)).toBe("2 hours");
            expect(formatDuration(180)).toBe("3 hours");
        });

        it("formats minutes only when less than an hour", () => {
            expect(formatDuration(15)).toBe("15 min");
            expect(formatDuration(30)).toBe("30 min");
            expect(formatDuration(45)).toBe("45 min");
        });

        it("formats hours and minutes for mixed durations", () => {
            expect(formatDuration(75)).toBe("1h 15m");
            expect(formatDuration(90)).toBe("1h 30m");
            expect(formatDuration(585)).toBe("9h 45m"); // Our specific test case
        });

        it("handles edge cases", () => {
            expect(formatDuration(0)).toBe("0 min");
            expect(formatDuration(1)).toBe("1 min");
            expect(formatDuration(59)).toBe("59 min");
            expect(formatDuration(61)).toBe("1h 1m");
        });
    });

    describe("findSlotRow", () => {
        const at = (hhmm: string) => {
            const [h, m] = hhmm.split(":").map(Number);
            return h * 60 + m;
        };

        it("puts a parcel at 10:30 in the 10:30 row with 45-minute slots", () => {
            // Rounding only the minutes gave "10:00", a row the grid doesn't draw
            expect(findSlotRow(["10:30", "11:15"], at("10:30"), 45)).toBe("10:30");
            expect(findSlotRow(["10:30", "11:15"], at("11:15"), 45)).toBe("11:15");
        });

        it("puts a parcel between rows in the row that covers it", () => {
            expect(findSlotRow(["10:30", "11:15"], at("10:50"), 45)).toBe("10:30");
        });

        it("picks the exact row when days open at different times", () => {
            // Monday opens 10:00, Wednesday 10:30, both with 45-minute slots
            const rows = ["10:00", "10:30", "10:45", "11:15", "11:30"];
            expect(findSlotRow(rows, at("11:15"), 45)).toBe("11:15");
            expect(findSlotRow(rows, at("10:45"), 45)).toBe("10:45");
        });

        it("places nothing outside the rows", () => {
            expect(findSlotRow(["10:30", "11:15"], at("10:00"), 45)).toBeNull();
            expect(findSlotRow(["10:30", "11:15"], at("12:00"), 45)).toBeNull();
            expect(findSlotRow([], at("10:30"), 45)).toBeNull();
        });
    });
});
