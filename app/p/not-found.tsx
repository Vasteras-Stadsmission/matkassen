import { headers } from "next/headers";
import { NotFoundContent } from "@/components/NotFoundContent";

// Recipients get no link to the start page, since that is the staff sign-in.
export default async function PublicNotFoundPage() {
    // The text exists in Swedish and English only, so a visitor who prefers another
    // language gets whichever of the two their browser lists first.
    const accepted = (await headers()).get("accept-language") ?? "";
    const preferred = /(?:^|,)\s*(sv|en)\b/i.exec(accepted)?.[1].toLowerCase();
    return <NotFoundContent locale={preferred === "sv" ? "sv" : "en"} />;
}
