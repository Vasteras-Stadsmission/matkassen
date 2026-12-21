import { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { AgreementProtection } from "@/components/AgreementProtection";
import { TodayHandoutsPage } from "./components/TodayHandoutsPage";

interface Props {
    params: Promise<{
        locationSlug: string;
        locale: string;
    }>;
}

export async function generateMetadata(): Promise<Metadata> {
    const t = await getTranslations("schedule.todayHandouts");
    return {
        title: t("pageTitle"),
    };
}

export default async function LocationTodayPage({ params }: Props) {
    const { locationSlug } = await params;

    return (
        <AgreementProtection>
            <TodayHandoutsPage locationSlug={locationSlug} />
        </AgreementProtection>
    );
}
