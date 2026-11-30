import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import type { FormData } from "@/app/[locale]/households/enroll/types";

const { checkHouseholdDuplicates } = vi.hoisted(() => ({
    checkHouseholdDuplicates: vi.fn(),
}));

vi.mock("next-intl", () => {
    // One function for every render, as in next-intl: effects depend on it
    const t = (key: string) => key;
    return { useLocale: () => "sv", useTranslations: () => t };
});
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/app/i18n/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/app/[locale]/households/check-duplicates-action", () => ({ checkHouseholdDuplicates }));
vi.mock("@/app/[locale]/households/enroll/client-actions", () => ({
    getPickupLocationsAction: async () => [],
    getResponsibleStaffOptionsAction: async () => [],
}));
vi.mock("@/app/[locale]/households/enroll/components/MembersForm", () => ({
    default: () => "members form",
}));
vi.mock("@/app/[locale]/households/enroll/components/PreferencesForm", () => ({
    default: () => null,
}));
vi.mock("@/app/[locale]/households/enroll/components/VerificationForm", () => ({
    default: () => null,
}));
vi.mock("@/app/[locale]/households/enroll/components/ReviewForm", () => ({ default: () => null }));

import { HouseholdWizard } from "@/components/household-wizard/HouseholdWizard";

// As loaded from the database: the phone number is stored in E.164 format
const household: FormData = {
    household: {
        first_name: "Test",
        last_name: "Person",
        phone_number: "+46701740605",
        locale: "sv",
        sms_consent: true,
        primary_pickup_location_id: null,
        responsible_user_id: "user1",
    },
    members: [],
    dietaryRestrictions: [],
    additionalNeeds: [],
    pets: [],
    foodParcels: { pickupLocationId: "", parcels: [] },
    comments: [],
};

function wizard(isLoading: boolean, initialData?: FormData) {
    return (
        <MantineProvider>
            <HouseholdWizard
                mode="edit"
                householdId="abc12345"
                isLoading={isLoading}
                initialData={initialData}
            />
        </MantineProvider>
    );
}

describe("HouseholdWizard in edit mode", () => {
    beforeEach(() => {
        checkHouseholdDuplicates.mockReset().mockResolvedValue({ success: true, data: null });
    });

    it("opens the second step when nothing on the first was changed", async () => {
        const { rerender } = render(wizard(true));
        rerender(wizard(false, household));
        // Give the form's 300 ms debounce time to settle, as when a user reads the page
        await new Promise(resolve => setTimeout(resolve, 800));

        fireEvent.click(screen.getByText("navigation.next"));

        expect(await screen.findByText("members form")).toBeTruthy();
        expect(checkHouseholdDuplicates.mock.calls[0][0].phoneNumber).toBe("701740605");
    });
});
