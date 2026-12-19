import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatDateToYMD, fromStockholmTime } from "@/app/utils/date-utils";
import WeeklyScheduleGrid from "@/app/[locale]/schedule/components/WeeklyScheduleGrid";

const { getPickupLocationSchedulesAction, getLocationSlotDurationAction, translate } = vi.hoisted(
    () => ({
        getPickupLocationSchedulesAction: vi.fn(),
        getLocationSlotDurationAction: vi.fn(),
        translate: (key: string, params?: Record<string, unknown>) => {
            if (key === "capacity.overCapacityAria") {
                return `Food parcel limit exceeded: ${params?.booked} booked, max ${params?.limit}, ${params?.excess} more than max`;
            }
            return key;
        },
    }),
);

vi.mock("@/app/[locale]/schedule/client-actions", () => ({
    getPickupLocationSchedulesAction,
    getLocationSlotDurationAction,
    updateFoodParcelScheduleAction: vi.fn(),
}));

vi.mock("next-intl", () => ({ useTranslations: () => translate }));
vi.mock("@mantine/notifications", () => ({ showNotification: vi.fn() }));
vi.mock("@/app/i18n/navigation", () => ({
    useRouter: () => ({ push: vi.fn() }),
    usePathname: () => "/schedule",
}));
vi.mock("@/app/[locale]/schedule/components/TimeSlotCell", () => ({
    default: ({
        time,
        dayIndex,
        parcels,
    }: {
        time: string;
        dayIndex: number;
        parcels: { element: React.ReactNode }[];
    }) => (
        <div data-testid="time-slot" data-time={time} data-day={dayIndex}>
            {parcels.map(parcel => parcel.element)}
        </div>
    ),
}));
vi.mock("@/app/[locale]/schedule/components/PickupCard", () => ({
    default: () => <div data-testid="pickup-card" />,
}));
vi.mock("@/app/[locale]/schedule/components/ReschedulePickupModal", () => ({
    default: () => null,
}));
vi.mock("@/app/[locale]/schedule/components/BulkRescheduleModal", () => ({
    default: () => null,
}));

const futureDate = () => {
    const date = new Date();
    date.setDate(date.getDate() + 7);
    date.setHours(9, 0, 0, 0);
    return date;
};

const parcel = (id: string, pickupDate: Date) => ({
    id,
    householdId: `household-${id}`,
    householdName: `Household ${id}`,
    pickupDate,
    pickupEarliestTime: pickupDate,
    pickupLatestTime: new Date(pickupDate.getTime() + 15 * 60 * 1000),
    isPickedUp: false,
    noShowAt: null,
    locationId: "location-1",
});

const openEveryDay = (openingTime: string, closingTime: string) => ({
    schedules: [
        {
            id: "schedule-1",
            name: "Always open",
            startDate: "2020-01-01",
            endDate: "2099-12-31",
            days: [
                "monday",
                "tuesday",
                "wednesday",
                "thursday",
                "friday",
                "saturday",
                "sunday",
            ].map(weekday => ({
                weekday,
                isOpen: true,
                openingTime,
                closingTime,
            })),
        },
    ],
});

const alwaysOpen = openEveryDay("09:00", "10:00");

beforeEach(() => {
    getLocationSlotDurationAction.mockResolvedValue(15);
});

describe("WeeklyScheduleGrid daily capacity", () => {
    it("labels a day when bookings exceed the effective daily limit", async () => {
        const date = futureDate();
        const laterParcelDate = new Date(date.getTime() + 15 * 60 * 1000);
        getPickupLocationSchedulesAction.mockResolvedValue(alwaysOpen);

        render(
            <MantineProvider>
                <WeeklyScheduleGrid
                    weekDates={[date]}
                    foodParcels={[parcel("1", date), parcel("2", laterParcelDate)]}
                    outsideHoursParcels={[]}
                    dailyLimitsByDate={{ [formatDateToYMD(date)]: 1 }}
                    onParcelRescheduled={vi.fn()}
                    locationId="location-1"
                />
            </MantineProvider>,
        );

        expect(
            await screen.findByLabelText(
                "Food parcel limit exceeded: 2 booked, max 1, 1 more than max",
                { selector: "[data-testid='capacity-indicator']" },
            ),
        ).toBeTruthy();
    });
});

describe("WeeklyScheduleGrid outside-hours parcels", () => {
    it("selects every outside-hours parcel already loaded when it mounts", async () => {
        const date = futureDate();
        getPickupLocationSchedulesAction.mockResolvedValue(alwaysOpen);

        render(
            <MantineProvider>
                <WeeklyScheduleGrid
                    weekDates={[date]}
                    foodParcels={[]}
                    outsideHoursParcels={[parcel("1", date), parcel("2", date)]}
                    dailyLimitsByDate={{}}
                    onParcelRescheduled={vi.fn()}
                    locationId="location-1"
                />
            </MantineProvider>,
        );

        const button = await screen.findByRole("button", {
            name: "outsideHours.rescheduleSelected (2)",
        });
        expect(button.hasAttribute("disabled")).toBe(false);
    });
});

describe("WeeklyScheduleGrid slot rows", () => {
    it("shows a 10:30 parcel in the 10:30 row with 45-minute slots", async () => {
        // Rows are 10:30 and 11:15. Rounding only the minutes put the parcel in a "10:00" row
        const day = futureDate();
        const date = fromStockholmTime(
            new Date(day.getFullYear(), day.getMonth(), day.getDate(), 10, 30),
        );
        getLocationSlotDurationAction.mockResolvedValue(45);
        getPickupLocationSchedulesAction.mockResolvedValue(openEveryDay("10:30", "12:00"));

        render(
            <MantineProvider>
                <WeeklyScheduleGrid
                    weekDates={[date]}
                    foodParcels={[parcel("1", date)]}
                    outsideHoursParcels={[]}
                    dailyLimitsByDate={{}}
                    onParcelRescheduled={vi.fn()}
                    locationId="location-1"
                />
            </MantineProvider>,
        );

        const card = await screen.findByTestId("pickup-card");
        expect(card.closest("[data-testid='time-slot']")?.getAttribute("data-time")).toBe("10:30");
        const rows = screen.getAllByTestId("time-slot").map(row => row.getAttribute("data-time"));
        expect(rows).toEqual(["10:30", "11:15"]);
    });

    it("keeps a parcel in its own day's row when days open at different times", async () => {
        // Day 0 opens 10:00 (rows 10:00, 10:45), day 1 opens 10:30 (rows 10:30, 11:15).
        // A 10:35 parcel on day 0 belongs in 10:00, not in day 1's 10:30 row
        const first = futureDate();
        const second = new Date(first);
        second.setDate(first.getDate() + 1);
        const at = (day: Date, hours: number, minutes: number) =>
            fromStockholmTime(
                new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes),
            );
        const weekday = (day: Date) =>
            day
                .toLocaleDateString("en-US", { weekday: "long", timeZone: "Europe/Stockholm" })
                .toLowerCase();
        const opening: Record<string, string> = {
            [weekday(at(first, 12, 0))]: "10:00",
            [weekday(at(second, 12, 0))]: "10:30",
        };
        const schedules = openEveryDay("10:00", "11:30");
        schedules.schedules[0].days = schedules.schedules[0].days.map(day =>
            opening[day.weekday]
                ? { ...day, openingTime: opening[day.weekday] }
                : { ...day, isOpen: false },
        );
        getLocationSlotDurationAction.mockResolvedValue(45);
        getPickupLocationSchedulesAction.mockResolvedValue(schedules);
        const pickup = at(first, 10, 35);

        render(
            <MantineProvider>
                <WeeklyScheduleGrid
                    weekDates={[at(first, 12, 0), at(second, 12, 0)]}
                    foodParcels={[parcel("1", pickup)]}
                    outsideHoursParcels={[]}
                    dailyLimitsByDate={{}}
                    onParcelRescheduled={vi.fn()}
                    locationId="location-1"
                />
            </MantineProvider>,
        );

        const cell = (await screen.findByTestId("pickup-card")).closest(
            "[data-testid='time-slot']",
        );
        expect([cell?.getAttribute("data-day"), cell?.getAttribute("data-time")]).toEqual([
            "0",
            "10:00",
        ]);
    });
});
