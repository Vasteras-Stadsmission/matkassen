import { getLocale } from "next-intl/server";
import { NotFoundContent } from "@/components/NotFoundContent";

// getLocale() reads the request, which keeps this page from being prerendered. A prerendered
// page has no CSP nonce, so the browser would block all its scripts and report each one.
export default async function NotFoundPage() {
    return <NotFoundContent locale={await getLocale()} showHomeLink />;
}
