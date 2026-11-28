import { renderHook } from "@testing-library/react";
import { vi, describe, it, expect } from "vitest";
import { useGoToAgreement } from "@/app/utils/auth/use-go-to-agreement";

const mockPush = vi.fn();
vi.mock("@/app/i18n/navigation", () => ({
    useRouter: () => ({ push: mockPush }),
    usePathname: () => "/households/abc123/edit",
}));

describe("useGoToAgreement", () => {
    it("opens the agreement page and returns to the current page afterwards", () => {
        const { result } = renderHook(() => useGoToAgreement());

        result.current();

        expect(mockPush).toHaveBeenCalledWith({
            pathname: "/agreement",
            query: { callbackUrl: "/households/abc123/edit" },
        });
    });
});
