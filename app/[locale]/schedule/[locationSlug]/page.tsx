import { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { AgreementProtection } from "@/components/AgreementProtection";
import { LocationLandingPage } from "./components/LocationLandingPage";

interface Props {
    params: Promise<{
        locationSlug: string;
        locale: string;
    }>;
}

export async function generateMetadata(): Promise<Metadata> {
    const t = await getTranslations("schedule.location.landing");
    return {
        title: t("title"),
    };
}

export default async function LocationPage({ params }: Props) {
    const { locationSlug } = await params;

    return (
        <AgreementProtection adminOnly>
            <LocationLandingPage locationSlug={locationSlug} />
        </AgreementProtection>
    );
}
