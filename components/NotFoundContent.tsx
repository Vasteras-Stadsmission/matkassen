import { Button, Center, MantineProvider, Paper, Stack, Text, Title } from "@mantine/core";
import { getTranslations } from "next-intl/server";
import type { ReactNode } from "react";
import type { routing } from "@/app/i18n/routing";

interface NotFoundContentProps {
    locale: (typeof routing.locales)[number];
    showHomeLink?: boolean;
}

/** Brings its own MantineProvider: a not-found page renders outside the layout that has one. */
export async function NotFoundContent({
    locale,
    showHomeLink = false,
}: NotFoundContentProps): Promise<ReactNode> {
    const t = await getTranslations({ locale, namespace: "notFound" });

    return (
        <MantineProvider defaultColorScheme="light">
            <Center component="main" lang={locale} mih="100vh" p="md" bg="gray.0">
                <Paper withBorder radius="md" p="xl" w="100%" maw={440}>
                    <Stack align="center" gap="md" ta="center">
                        <Title order={1} size="h2">
                            {t("title")}
                        </Title>
                        <Text c="dimmed">{t("description")}</Text>
                        {showHomeLink && (
                            <Button component="a" href={`/${locale}`} mt="xs">
                                {t("home")}
                            </Button>
                        )}
                    </Stack>
                </Paper>
            </Center>
        </MantineProvider>
    );
}
