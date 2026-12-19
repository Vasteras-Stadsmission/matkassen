import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import type { FormData, Comment } from "@/app/[locale]/households/enroll/types";

const { getHouseholdFormData, addHouseholdComment, deleteHouseholdComment } = vi.hoisted(() => ({
    getHouseholdFormData: vi.fn(),
    addHouseholdComment: vi.fn(),
    deleteHouseholdComment: vi.fn(),
}));

vi.mock("next-intl", () => {
    // One function for every render, as in next-intl: effects depend on it
    const t = (key: string) => key;
    return { useLocale: () => "sv", useTranslations: () => t };
});
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/app/i18n/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/app/utils/auth/use-go-to-agreement", () => {
    const goToAgreement = vi.fn();
    return { useGoToAgreement: () => goToAgreement };
});
vi.mock("@/app/[locale]/households/[id]/edit/actions", () => ({
    getHouseholdFormData,
    updateHousehold: vi.fn(),
}));
vi.mock("@/app/[locale]/households/actions", () => ({
    addHouseholdComment,
    deleteHouseholdComment,
}));
vi.mock("@/app/[locale]/households/check-duplicates-action", () => ({
    checkHouseholdDuplicates: async () => ({ success: true, data: null }),
}));
vi.mock("@/app/[locale]/households/enroll/client-actions", () => ({
    getPickupLocationsAction: async () => [],
    getResponsibleStaffOptionsAction: async () => [],
}));
vi.mock("@/app/[locale]/households/enroll/components/MembersForm", () => ({
    default: () => null,
}));
vi.mock("@/app/[locale]/households/enroll/components/PreferencesForm", () => ({
    default: () => null,
}));
vi.mock("@/app/[locale]/households/enroll/components/VerificationForm", () => ({
    default: () => null,
}));
// The review step shows what the wizard would save, and lets the test add and delete comments
vi.mock("@/app/[locale]/households/enroll/components/ReviewForm", () => ({
    default: ({
        formData,
        onAddComment,
        onDeleteComment,
    }: {
        formData: FormData;
        onAddComment: (comment: string) => Promise<Comment | undefined>;
        onDeleteComment: (id: string) => Promise<void>;
    }) => (
        <div>
            <p>review first name: {formData.household.first_name}</p>
            <p>review comments: {(formData.comments || []).map(c => c.comment).join(", ")}</p>
            <button onClick={() => onAddComment("New comment")}>add comment</button>
            <button onClick={() => onDeleteComment("c1")}>delete comment</button>
        </div>
    ),
}));

import EditHouseholdClient from "@/app/[locale]/households/[id]/edit/client";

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
    comments: [{ id: "c1", comment: "Old comment", author_github_username: "staff" }],
};

// Change the first name on step 1, then go on to the review step without saving
async function editFirstNameAndOpenReview() {
    render(
        <MantineProvider>
            <EditHouseholdClient id="abc12345" />
        </MantineProvider>,
    );
    fireEvent.change(await screen.findByDisplayValue("Test"), { target: { value: "Changed" } });
    // The first step passes its values to the wizard after a 300 ms debounce
    await new Promise(resolve => setTimeout(resolve, 800));
    for (let step = 0; step < 3; step++) {
        fireEvent.click(screen.getByText("navigation.next"));
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(await screen.findByText("review first name: Changed")).toBeTruthy();
}

describe("Editing a household and changing its comments", () => {
    beforeEach(() => {
        getHouseholdFormData.mockReset().mockResolvedValue({ success: true, data: household });
        addHouseholdComment.mockReset().mockResolvedValue({
            success: true,
            data: { id: "c2", comment: "New comment", author_github_username: "staff" },
        });
        deleteHouseholdComment.mockReset().mockResolvedValue(true);
    });

    it("keeps unsaved edits when a comment is added", async () => {
        await editFirstNameAndOpenReview();

        fireEvent.click(screen.getByText("add comment"));

        expect(await screen.findByText("review comments: Old comment, New comment")).toBeTruthy();
        expect(screen.getByText("review first name: Changed")).toBeTruthy();
    });

    it("keeps unsaved edits when a comment is deleted", async () => {
        await editFirstNameAndOpenReview();

        fireEvent.click(screen.getByText("delete comment"));

        expect(await screen.findByText("review comments:")).toBeTruthy();
        expect(screen.getByText("review first name: Changed")).toBeTruthy();
    });
});
