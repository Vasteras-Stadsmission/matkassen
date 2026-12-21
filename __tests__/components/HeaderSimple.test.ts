import { describe, expect, it, vi } from "vitest";
import { getActiveLink } from "@/components/HeaderSimple/HeaderSimple";

vi.mock("@/app/i18n/navigation", () => ({
    Link: () => null,
    useRouter: () => ({ push: vi.fn() }),
    usePathname: () => "/",
}));

const adminLinks = [
    { link: "/" },
    { link: "/households" },
    { link: "/schedule" },
    { link: "/statistics" },
];

describe("getActiveLink", () => {
    it("highlights home on the root path, even without a / link", () => {
        expect(getActiveLink("/", [{ link: "/schedule" }])).toBe("/");
    });

    it("highlights the exact link", () => {
        expect(getActiveLink("/households", adminLinks)).toBe("/households");
    });

    it("highlights the parent link on a sub-page", () => {
        expect(getActiveLink("/households/enroll", adminLinks)).toBe("/households");
    });

    it("highlights nothing on a page without a tab, even with the issues link at /", () => {
        expect(getActiveLink("/settings/options", adminLinks)).toBe("");
        expect(getActiveLink("/help/overview", adminLinks)).toBe("");
    });
});
