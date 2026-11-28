"use client";

/**
 * Wrapper around fetch that redirects to sign-in on 401.
 *
 * 401 = no session or stale session (missing orgEligibility) — redirect to sign-in.
 * 403 = authenticated but insufficient role — return as-is so callers can
 *       show an inline access-denied message rather than redirecting to login.
 */
export async function adminFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const response = await fetch(input, init);

    if (response.status === 401) {
        const callbackUrl = encodeURIComponent(window.location.pathname + window.location.search);
        // A full page load is needed: sign-in is an API route, not a page the router can render
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.href = `/api/auth/signin?callbackUrl=${callbackUrl}`;
        // Return a long-pending promise so callers don't continue processing.
        // The page will unload when the redirect fires. If something blocks
        // navigation (e.g. a browser extension), reload as a fallback.
        return new Promise(() => {
            setTimeout(() => window.location.reload(), 3000);
        });
    }

    return response;
}
