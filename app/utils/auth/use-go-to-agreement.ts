"use client";

import { useCallback } from "react";
import { usePathname, useRouter } from "@/app/i18n/navigation";

/**
 * Sends the user to the user agreement page when a server action says it must
 * be accepted, and back to the current page (query string included, e.g. the
 * week shown) once they accept it.
 */
export function useGoToAgreement(): () => void {
    const router = useRouter();
    const pathname = usePathname();
    return useCallback(
        () =>
            router.push({
                pathname: "/agreement",
                query: { callbackUrl: pathname + window.location.search },
            }),
        [router, pathname],
    );
}
