import { renderHook } from "@testing-library/react";
import { vi, describe, it, expect, beforeEach } from "vitest";
import { useGoToAgreement } from "@/app/utils/auth/use-go-to-agreement";

const mockPush = vi.fn();
let mockPathname = "/households/abc123/edit";
vi.mock("@/app/i18n/navigation", () => ({
    useRouter: () => ({ push: mockPush }),
    usePathname: () => mockPathname,
}));

describe("useGoToAgreement", () => {
    beforeEach(() => {
        mockPush.mockClear();
        window.history.replaceState(null, "", "/");
    });

    it("opens the agreement page and returns to the current page afterwards", () => {
        const { result } = renderHook(() => useGoToAgreement());

        result.current();

        expect(mockPush).toHaveBeenCalledWith({
            pathname: "/agreement",
            query: { callbackUrl: "/households/abc123/edit" },
        });
    });

    it("keeps the query string, so the weekly schedule returns to the week shown", () => {
        mockPathname = "/schedule/central/weekly";
        window.history.replaceState(null, "", "/sv/schedule/central/weekly?date=2026-12-05");
        const { result } = renderHook(() => useGoToAgreement());

        result.current();

        expect(mockPush).toHaveBeenCalledWith({
            pathname: "/agreement",
            query: { callbackUrl: "/schedule/central/weekly?date=2026-12-05" },
        });
    });
});
