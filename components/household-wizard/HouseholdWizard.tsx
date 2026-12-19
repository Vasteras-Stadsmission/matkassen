"use client";

import { useState, useEffect, useRef } from "react";
import {
    Container,
    Title,
    Stepper,
    Group,
    Button,
    Card,
    Loader,
    Center,
    Text,
    Alert,
    Notification,
    Box,
    Modal,
    Stack,
    Checkbox,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
    IconCheck,
    IconAlertCircle,
    IconArrowRight,
    IconArrowLeft,
    IconPackage,
    IconX,
} from "@tabler/icons-react";
import { useRouter } from "@/app/i18n/navigation";
import { useDisclosure } from "@mantine/hooks";
import { useTranslations } from "next-intl";
import { useLocale } from "next-intl";
import React from "react";
import {
    checkHouseholdDuplicates,
    type DuplicateCheckResult,
} from "@/app/[locale]/households/check-duplicates-action";
import {
    validatePhoneInput,
    formatPhoneForDisplay,
    stripSwedishPrefix,
} from "@/app/utils/validation/phone-validation";
import { adminFetch } from "@/app/utils/auth/redirect-on-auth-error";
import { getPickupLocationsAction } from "@/app/[locale]/households/enroll/client-actions";

// Helper function to check if upcoming parcels exist for a household
async function checkHouseholdUpcomingParcels(householdId: string): Promise<boolean> {
    try {
        const response = await adminFetch(
            `/api/admin/parcels/upcoming?householdId=${encodeURIComponent(householdId)}`,
        );

        if (!response.ok) {
            // Log HTTP errors with status and response details for debugging
            const responseText = await response.text().catch(() => "Unable to read response");
            console.error(
                `Failed to check upcoming parcels for household ${householdId}:`,
                `HTTP ${response.status} ${response.statusText}`,
                responseText,
            );
            return false; // Assume no parcels on error to be safe
        }

        const upcomingParcels = await response.json();
        // Since we're filtering server-side, any result means there are upcoming parcels
        return upcomingParcels.length > 0;
    } catch (error) {
        console.error("Error checking upcoming parcels:", error);
        return false; // Assume no parcels on error to be safe
    }
}

// Helper function to determine if we should show the add parcels dialog
async function shouldShowAddParcelsDialog(
    mode: "create" | "edit",
    resultHouseholdId: string | undefined,
    editHouseholdId: string | undefined,
    formData: FormData,
): Promise<{ show: boolean; householdId?: string }> {
    if (mode === "create" && resultHouseholdId) {
        // For create mode, check if form has any parcels
        const hasExistingParcels =
            formData.foodParcels?.parcels && formData.foodParcels.parcels.length > 0;
        return {
            show: !hasExistingParcels,
            householdId: resultHouseholdId,
        };
    } else if (mode === "edit" && editHouseholdId) {
        // For edit mode, check if household has upcoming parcels in the database
        const hasUpcomingParcels = await checkHouseholdUpcomingParcels(editHouseholdId);
        return {
            show: !hasUpcomingParcels,
            householdId: editHouseholdId,
        };
    }

    return { show: false };
}

// Import form components
import HouseholdForm from "@/app/[locale]/households/enroll/components/HouseholdForm";
import MembersForm from "@/app/[locale]/households/enroll/components/MembersForm";
import PreferencesForm from "@/app/[locale]/households/enroll/components/PreferencesForm";
import VerificationForm, {
    type VerificationQuestion,
} from "@/app/[locale]/households/enroll/components/VerificationForm";
import ReviewForm from "@/app/[locale]/households/enroll/components/ReviewForm";

// Import types
import {
    FormData,
    Household,
    HouseholdMember,
    Comment,
    PickupLocation,
} from "@/app/[locale]/households/enroll/types";

// The database stores +46701234567, while the form and its validation use the local
// part (701234567)
function withoutPhonePrefix<T extends FormData | undefined>(data: T): T {
    if (!data) return data;
    const phone_number = stripSwedishPrefix(data.household.phone_number);
    return { ...data, household: { ...data.household, phone_number } };
}

const VERIFICATION_QUESTIONS_ENDPOINT = "/api/admin/verification-questions";

function activeVerificationQuestions(questions: VerificationQuestion[]): VerificationQuestion[] {
    return questions.filter(q => q.is_active);
}

function areRequiredVerificationQuestionsChecked(
    questions: VerificationQuestion[],
    checkedQuestions: Set<string>,
): boolean {
    return activeVerificationQuestions(questions)
        .filter(q => q.is_required)
        .every(q => checkedQuestions.has(q.id));
}

async function fetchVerificationQuestions(signal?: AbortSignal): Promise<VerificationQuestion[]> {
    const response = await adminFetch(VERIFICATION_QUESTIONS_ENDPOINT, { signal });

    if (!response.ok) {
        const responseText = await response.text().catch(() => "Unknown error");
        throw new Error(
            `Failed to load verification questions (HTTP ${response.status}): ${responseText}`,
        );
    }

    const data = await response.json();
    if (!Array.isArray(data)) {
        throw new Error("Verification questions response was not an array");
    }

    return activeVerificationQuestions(data as VerificationQuestion[]);
}

// Define type for validation errors
interface ValidationError {
    field: string;
    message: string;
}

// Define props for the HouseholdWizard component
interface HouseholdWizardProps {
    // Mode: "create" for enrollment, "edit" for editing
    mode: "create" | "edit";
    // Initial data (empty for enrollment, pre-populated for editing)
    initialData?: FormData;
    // Household ID (used for edit mode to check upcoming parcels)
    householdId?: string;
    // Title to display at the top (optional, will use default if not provided)
    title?: string | React.ReactNode;
    // Submit function (different for enrollment vs editing)
    onSubmit?: (data: FormData) => Promise<{
        success: boolean;
        error?: string;
        householdId?: string;
        // The submit handler is already navigating away (e.g. to the user agreement)
        redirecting?: boolean;
    }>;
    // Optional function to add comments (passed from the parent for edit mode)
    onAddComment?: (comment: string) => Promise<Comment | undefined>;
    // Optional function to delete comments (passed from the parent for edit mode)
    onDeleteComment?: (commentId: string) => Promise<void>;
    // Initial loading state
    isLoading?: boolean;
    // Error message if initial data loading failed
    loadError?: string | null;
    // Button color for final submit button
    submitButtonColor?: string;
    // Text for the submit button (optional, will use default if not provided)
    submitButtonText?: string;
}

export function HouseholdWizard({
    mode,
    initialData,
    householdId,
    title,
    onSubmit,
    onAddComment,
    onDeleteComment,
    isLoading = false,
    loadError = null,
    submitButtonColor = "green",
    submitButtonText,
}: HouseholdWizardProps) {
    const t = useTranslations("wizard");
    const tSteps = useTranslations("wizard.steps");
    const locale = useLocale();
    const router = useRouter();
    const [active, setActive] = useState(0);
    const [validationError, setValidationError] = useState<ValidationError | null>(null);
    const [showError, { open: openError, close: closeError }] = useDisclosure(false);
    const [showAddParcelsModal, setShowAddParcelsModal] = useState(false);
    const [createdHouseholdId, setCreatedHouseholdId] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);

    // Duplicate check state
    const [duplicateCheckResult, setDuplicateCheckResult] = useState<DuplicateCheckResult | null>(
        null,
    );
    const [showSimilarNameConfirm, setShowSimilarNameConfirm] = useState(false);
    const [isCheckingDuplicates, setIsCheckingDuplicates] = useState(false);

    // Verification questions state (only for create mode)
    const [verificationQuestions, setVerificationQuestions] = useState<VerificationQuestion[]>([]);
    const [checkedVerifications, setCheckedVerifications] = useState<Set<string>>(new Set());
    const [hasVerificationQuestions, setHasVerificationQuestions] = useState(false);
    const [verificationQuestionsError, setVerificationQuestionsError] = useState<string | null>(
        null,
    );
    const [retryTrigger, setRetryTrigger] = useState(0);

    // Privacy policy confirmation state (only for create mode)
    const [showPrivacyConfirm, setShowPrivacyConfirm] = useState(false);
    const [privacyConfirmed, setPrivacyConfirmed] = useState(false);

    // Pickup locations - fetched once and shared with HouseholdForm and ReviewForm
    const [pickupLocations, setPickupLocations] = useState<PickupLocation[]>([]);

    // AbortController to prevent race conditions
    const abortControllerRef = useRef<AbortController | null>(null);

    // Use localized default values if not provided
    const defaultTitle = mode === "create" ? t("createHousehold") : t("editHousehold");
    const defaultSubmitButtonText = mode === "create" ? t("saveHousehold") : t("updateHousehold");

    // Initialize form data, either from props or with default empty values
    const [formData, setFormData] = useState<FormData>(
        withoutPhonePrefix(initialData) || {
            household: {
                first_name: "",
                last_name: "",
                phone_number: "",
                locale: locale,
                sms_consent: false,
            },
            members: [],
            dietaryRestrictions: [],
            additionalNeeds: [],
            pets: [],
            foodParcels: {
                pickupLocationId: "",
                parcels: [],
            },
            comments: [],
        },
    );

    // Fill the form when the data finishes loading in edit mode. After that, initialData
    // changes only when a comment is added or deleted, which must keep unsaved edits
    const [syncedInitialData, setSyncedInitialData] = useState(initialData);
    if (initialData !== syncedInitialData) {
        setSyncedInitialData(initialData);
        if (initialData && !syncedInitialData) {
            setFormData(withoutPhonePrefix(initialData));
        } else if (initialData) {
            setFormData(prev => ({ ...prev, comments: initialData.comments }));
        }
    }

    // Track original phone number for edit mode (to detect changes): the
    // first one loaded, stripped (without +46) to match form values format
    const [originalPhone, setOriginalPhone] = useState<string | null>(null);
    if (mode === "edit" && initialData?.household?.phone_number && originalPhone === null) {
        setOriginalPhone(stripSwedishPrefix(initialData.household.phone_number));
    }

    // Function to handle navigation between steps with appropriate validation
    const nextStep = async () => {
        // Clear any previous validation errors
        setValidationError(null);
        closeError();

        // Check if we need to validate the current step
        if (active === 0) {
            // Validate household step
            const { first_name, last_name, phone_number, sms_consent } = formData.household;

            // Check first name
            if (!first_name || first_name.trim().length < 2) {
                setValidationError({
                    field: "first_name",
                    message: t("validation.firstNameLength"),
                });
                openError();
                return;
            }

            // Check last name
            if (!last_name || last_name.trim().length < 2) {
                setValidationError({
                    field: "last_name",
                    message: t("validation.lastNameLength"),
                });
                openError();
                return;
            }

            // Check phone number presence (format validation happens below via validatePhoneInput)
            if (!phone_number) {
                setValidationError({
                    field: "phone_number",
                    message: t("validation.phoneNumberFormat"),
                });
                openError();
                return;
            }

            // Use the phone validator that handles both formats
            const phoneError = validatePhoneInput(phone_number);
            if (phoneError) {
                setValidationError({
                    field: "phone_number",
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    message: t(phoneError as any),
                });
                openError();
                return;
            }

            // Check SMS consent - always required (consent can be withdrawn, so must always validate)
            if (!sms_consent) {
                setValidationError({
                    field: "sms_consent",
                    message: t("validation.smsConsentRequired"),
                });
                openError();
                return;
            }

            // Do an immediate duplicate check (don't rely on debounced result)
            // This ensures we check current values, not stale debounced values
            setIsCheckingDuplicates(true);
            try {
                // Strip spaces from formatted phone number for duplicate check
                const phoneDigitsOnly = phone_number.replace(/\D/g, "");
                const hasPhone = phoneDigitsOnly.length >= 7;
                const hasName = first_name.trim().length >= 2 && last_name.trim().length >= 2;

                const result = await checkHouseholdDuplicates({
                    phoneNumber: hasPhone ? phoneDigitsOnly : undefined,
                    firstName: hasName ? first_name : undefined,
                    lastName: hasName ? last_name : undefined,
                    excludeHouseholdId: mode === "edit" ? householdId : undefined,
                });

                if (result.success && result.data) {
                    // Update state for UI display
                    setDuplicateCheckResult(result.data);

                    // Block if phone duplicate exists
                    if (result.data.phoneExists && result.data.existingHousehold) {
                        const existing = result.data.existingHousehold;
                        setValidationError({
                            field: "phone_number",
                            message: t("validation.phoneDuplicateWithInfo", {
                                name: `${existing.first_name} ${existing.last_name}`,
                                phone: formatPhoneForDisplay(existing.phone_number),
                                id: existing.id,
                            }),
                        });
                        openError();
                        return;
                    }

                    // If similar names exist, show confirmation dialog
                    if (result.data.similarHouseholds && result.data.similarHouseholds.length > 0) {
                        setShowSimilarNameConfirm(true);
                        return;
                    }
                }
            } catch (error) {
                console.error("Error checking duplicates:", error);
                // Continue anyway - the database unique constraint will catch duplicates
            } finally {
                setIsCheckingDuplicates(false);
            }
        }

        // Validate verification step (step 3, only in create mode with questions)
        if (active === 3 && mode === "create" && hasVerificationQuestions) {
            const allChecked = areRequiredVerificationQuestionsChecked(
                verificationQuestions,
                checkedVerifications,
            );

            if (!allChecked) {
                setValidationError({
                    field: "verification",
                    message: t("validation.verificationIncomplete"),
                });
                openError();
                return;
            }

            const maxSteps = hasVerificationQuestions ? 4 : 3;
            setActive(current => (current < maxSteps ? current + 1 : current));
            return;
        }

        // If all validations pass, move to the next step
        const maxSteps = mode === "create" && hasVerificationQuestions ? 4 : 3;
        setActive(current => (current < maxSteps ? current + 1 : current));
    };

    const prevStep = () => setActive(current => (current > 0 ? current - 1 : current));

    const updateFormData = (section: keyof FormData, data: unknown) => {
        setFormData(prev => ({
            ...prev,
            [section]: data,
        }));
    };

    // Handle verification checkbox changes
    const handleVerificationCheck = (questionId: string, checked: boolean) => {
        setCheckedVerifications(prev => {
            const newSet = new Set(prev);
            if (checked) {
                newSet.add(questionId);
            } else {
                newSet.delete(questionId);
            }
            return newSet;
        });
    };

    // Fetch global verification questions when in create mode
    useEffect(() => {
        // Edit mode has no verification questions; the state starts empty and
        // a wizard never switches mode
        if (mode !== "create") return;

        // Cancel any in-flight request to prevent race conditions
        if (abortControllerRef.current) {
            abortControllerRef.current.abort();
        }
        const controller = new AbortController();
        abortControllerRef.current = controller;

        const fetchQuestions = async () => {
            try {
                const activeQuestions = await fetchVerificationQuestions(controller.signal);
                setVerificationQuestions(activeQuestions);
                setHasVerificationQuestions(activeQuestions.length > 0);
                setVerificationQuestionsError(null);
            } catch (error) {
                // Ignore aborted requests - they're intentional cancellations
                if (error instanceof Error && error.name === "AbortError") {
                    return;
                }
                // SECURITY: Fail closed - treat network errors as critical
                console.error("Network error loading verification questions:", error);
                setVerificationQuestions([]);
                setVerificationQuestionsError(t("error.verificationQuestionsLoadFailed"));
                setHasVerificationQuestions(false);
            }
        };

        fetchQuestions();
    }, [mode, t, retryTrigger]);

    // Fetch pickup locations once for sharing with HouseholdForm and ReviewForm
    useEffect(() => {
        getPickupLocationsAction()
            .then(setPickupLocations)
            .catch(() => {
                // Silently fail - location selectors will be empty
            });
    }, []);

    // Cleanup: abort any pending requests on unmount
    useEffect(() => {
        return () => {
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
            }
        };
    }, []);

    const handleSubmit = async () => {
        if (!onSubmit || isSubmitting) return;

        // Show privacy policy confirmation dialog before final submit (only in create mode)
        if (mode === "create" && !privacyConfirmed) {
            setShowPrivacyConfirm(true);
            return;
        }

        // Defense-in-depth: refetch the checklist before every create submit so
        // mid-flow checklist changes cannot bypass required verification.
        if (mode === "create") {
            try {
                const latestQuestions = await fetchVerificationQuestions();
                setVerificationQuestions(latestQuestions);
                setHasVerificationQuestions(latestQuestions.length > 0);

                const allChecked = areRequiredVerificationQuestionsChecked(
                    latestQuestions,
                    checkedVerifications,
                );

                if (!allChecked) {
                    notifications.show({
                        title: t("error.title"),
                        message: t("validation.verificationIncomplete"),
                        color: "red",
                        icon: React.createElement(IconX, { size: "1.1rem" }),
                    });
                    return;
                }
            } catch (error) {
                console.error("Error validating verification questions:", error);
                notifications.show({
                    title: t("error.title"),
                    message: t("error.verificationQuestionsLoadFailed"),
                    color: "red",
                    icon: React.createElement(IconX, { size: "1.1rem" }),
                });
                return;
            }
        }

        setIsSubmitting(true);
        try {
            // Submit data using the provided onSubmit function
            const result = await onSubmit(formData);

            if (result.redirecting) return;

            if (result.success) {
                // Check if we should show the add parcels dialog
                const shouldShowDialog = await shouldShowAddParcelsDialog(
                    mode,
                    result.householdId,
                    householdId,
                    formData,
                );

                if (shouldShowDialog.show) {
                    // Show the add parcels modal (no notification yet)
                    setCreatedHouseholdId(shouldShowDialog.householdId!);
                    setShowAddParcelsModal(true);
                    return; // Don't navigate yet
                }

                // Navigate directly with success parameters for standard success flow
                const url = new URL("/households", window.location.origin);
                url.searchParams.set("success", "true");
                const successMessage =
                    mode === "create" ? t("success.created") : t("success.updated");
                url.searchParams.set("message", successMessage);
                url.searchParams.set("title", t("success.title"));
                router.push(url.pathname + url.search);
            } else {
                // Show error notification and stay on page
                // Try to translate the error key, fall back to raw message
                const errorMessage = result.error
                    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
                      t.has(result.error as any)
                        ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
                          t(result.error as any)
                        : result.error
                    : t("error.unknown");
                notifications.show({
                    title: t("error.title"),
                    message: `${t("error.general")}: ${errorMessage}`,
                    color: "red",
                    icon: React.createElement(IconX, { size: "1.1rem" }),
                });
            }
        } catch (error) {
            console.error(
                "Error %s household:",
                mode === "create" ? "creating" : "updating",
                error,
            );

            // Show error notification
            notifications.show({
                title: t("error.title"),
                message: mode === "create" ? t("error.create") : t("error.update"),
                color: "red",
                icon: React.createElement(IconX, { size: "1.1rem" }),
            });
        } finally {
            setIsSubmitting(false);
        }
    };

    // Function to handle adding comments
    // In edit mode: calls parent handler to persist immediately
    // In create mode: stores locally in formData, persisted when household is saved
    const handleAddComment = async (comment: string): Promise<Comment | undefined> => {
        if (onAddComment) {
            // Edit mode: persist immediately via parent handler
            return await onAddComment(comment);
        }

        // Create mode: store locally in formData
        // The comment will be saved when the household is created
        const newComment: Comment = {
            // No id - will be assigned when saved to database
            comment: comment.trim(),
            author_github_username: "pending", // Will be set by server action
            created_at: new Date(),
        };

        setFormData(prev => ({
            ...prev,
            comments: [...(prev.comments || []), newComment],
        }));

        return newComment;
    };

    // Function to handle deleting comments locally in create mode
    const handleDeleteComment = async (commentId: string): Promise<void> => {
        if (onDeleteComment) {
            // Edit mode: delete via parent handler
            return await onDeleteComment(commentId);
        }

        // Create mode: remove from local formData
        // For local comments, we use the comment text as identifier since they don't have IDs yet
        setFormData(prev => ({
            ...prev,
            comments: (prev.comments || []).filter(c => c.id !== commentId),
        }));
    };

    // Handle initial loading and error states
    if (isLoading) {
        return (
            <Container size="lg" py="md">
                <Center style={{ height: "300px" }}>
                    <Loader size="lg" />
                </Center>
            </Container>
        );
    }

    if (loadError) {
        return (
            <Container size="lg" py="md">
                <Alert
                    icon={<IconAlertCircle size="1rem" />}
                    title={t("error.title")}
                    color="red"
                    mb="md"
                >
                    {loadError}
                </Alert>
                <Button onClick={() => router.push("/households")}>{t("backToHouseholds")}</Button>
            </Container>
        );
    }

    // SECURITY: Block progress if verification questions failed to load in create mode
    // This ensures we fail closed rather than skipping required validation
    if (mode === "create" && verificationQuestionsError) {
        return (
            <Container size="lg" py="md">
                <Alert
                    icon={<IconAlertCircle size="1rem" />}
                    title={t("error.title")}
                    color="red"
                    mb="md"
                >
                    <Stack gap="sm">
                        <Text>{t("error.verificationQuestionsLoadFailed")}</Text>
                        <Text size="sm" c="dimmed">
                            {verificationQuestionsError}
                        </Text>
                    </Stack>
                </Alert>
                <Group justify="center" mt="md">
                    <Button
                        onClick={() => {
                            // Reset error and trigger re-fetch by incrementing retryTrigger
                            setVerificationQuestionsError(null);
                            setRetryTrigger(prev => prev + 1);
                        }}
                    >
                        {t("error.retry")}
                    </Button>
                    <Button variant="outline" onClick={() => router.push("/households")}>
                        {t("backToHouseholds")}
                    </Button>
                </Group>
            </Container>
        );
    }

    return (
        <Container size="lg" py="md">
            <Box mb="md">
                <Title order={2} ta="center" component="div">
                    {title || defaultTitle}
                </Title>
            </Box>

            {showError && validationError && (
                <Notification
                    icon={<IconAlertCircle size="1.1rem" />}
                    color="red"
                    title={t("validation.title")}
                    mb="md"
                    onClose={closeError}
                >
                    {validationError.message}
                </Notification>
            )}

            <Card withBorder radius="md" p="md" mb="md">
                <Stepper
                    active={active}
                    onStepClick={setActive}
                    size="sm"
                    allowNextStepsSelect={false}
                >
                    <Stepper.Step
                        label={tSteps("basics.label")}
                        description={tSteps("basics.description")}
                    >
                        <HouseholdForm
                            data={formData.household}
                            updateData={(data: Household) => updateFormData("household", data)}
                            error={
                                validationError?.field === "first_name" ||
                                validationError?.field === "last_name" ||
                                validationError?.field === "phone_number"
                                    ? validationError
                                    : null
                            }
                            originalPhone={
                                mode === "edit" ? (originalPhone ?? undefined) : undefined
                            }
                            pickupLocationsData={pickupLocations}
                        />
                    </Stepper.Step>

                    <Stepper.Step
                        label={tSteps("members.label")}
                        description={tSteps("members.description")}
                    >
                        <MembersForm
                            data={formData.members}
                            updateData={(data: HouseholdMember[]) =>
                                updateFormData("members", data)
                            }
                        />
                    </Stepper.Step>

                    <Stepper.Step
                        label={tSteps("preferences.label")}
                        description={tSteps("preferences.description")}
                    >
                        <PreferencesForm
                            dietaryRestrictions={formData.dietaryRestrictions}
                            updateDietaryRestrictions={data =>
                                updateFormData("dietaryRestrictions", data)
                            }
                            pets={formData.pets}
                            updatePets={data => updateFormData("pets", data)}
                            additionalNeeds={formData.additionalNeeds}
                            updateAdditionalNeeds={data => updateFormData("additionalNeeds", data)}
                        />
                    </Stepper.Step>

                    {/* Verification step - only shown in create mode with questions */}
                    {mode === "create" && hasVerificationQuestions && (
                        <Stepper.Step
                            label={tSteps("verification.label")}
                            description={tSteps("verification.description")}
                        >
                            <VerificationForm
                                questions={verificationQuestions}
                                checkedQuestions={checkedVerifications}
                                onUpdateChecked={handleVerificationCheck}
                            />
                        </Stepper.Step>
                    )}

                    <Stepper.Step
                        label={tSteps("review.label")}
                        description={tSteps("review.description")}
                    >
                        <ReviewForm
                            formData={formData}
                            isEditing={mode === "edit"}
                            onAddComment={handleAddComment}
                            onDeleteComment={handleDeleteComment}
                            pickupLocationsData={pickupLocations}
                        />
                    </Stepper.Step>
                </Stepper>

                {/* Calculate the final step index dynamically */}
                {(() => {
                    const finalStepIndex = mode === "create" && hasVerificationQuestions ? 4 : 3;
                    const isOnFinalStep = active === finalStepIndex;

                    return (
                        <>
                            {!isOnFinalStep && (
                                <Group justify="center" mt="md">
                                    {active !== 0 && (
                                        <Button
                                            variant="default"
                                            onClick={prevStep}
                                            leftSection={<IconArrowLeft size="1rem" />}
                                        >
                                            {t("navigation.back")}
                                        </Button>
                                    )}
                                    <Button
                                        onClick={nextStep}
                                        rightSection={<IconArrowRight size="1rem" />}
                                        loading={isCheckingDuplicates}
                                    >
                                        {t("navigation.next")}
                                    </Button>
                                </Group>
                            )}

                            {isOnFinalStep && (
                                <Group justify="center" mt="md">
                                    <Button
                                        variant="default"
                                        onClick={prevStep}
                                        leftSection={<IconArrowLeft size="1rem" />}
                                    >
                                        {t("navigation.back")}
                                    </Button>
                                    <Button
                                        onClick={handleSubmit}
                                        color={submitButtonColor}
                                        rightSection={<IconCheck size="1rem" />}
                                        loading={isSubmitting}
                                        disabled={isSubmitting}
                                    >
                                        {submitButtonText || defaultSubmitButtonText}
                                    </Button>
                                </Group>
                            )}
                        </>
                    );
                })()}
            </Card>

            {/* Modal for confirming similar household name */}
            <Modal
                opened={showSimilarNameConfirm}
                onClose={() => setShowSimilarNameConfirm(false)}
                title={t("similarNameDialog.title")}
                centered
            >
                <Stack gap="md">
                    <Text>{t("similarNameDialog.message")}</Text>
                    {duplicateCheckResult?.similarHouseholds &&
                        duplicateCheckResult.similarHouseholds.length > 0 && (
                            <Box>
                                <Text size="sm" fw={500} mb="xs">
                                    {t("similarNameDialog.existingHouseholds")}
                                </Text>
                                <ul style={{ marginTop: 0 }}>
                                    {duplicateCheckResult.similarHouseholds.map(household => (
                                        <li key={household.id}>
                                            {household.first_name} {household.last_name} -{" "}
                                            {formatPhoneForDisplay(household.phone_number)} (ID:{" "}
                                            {household.id})
                                        </li>
                                    ))}
                                </ul>
                            </Box>
                        )}
                    <Group justify="flex-end">
                        <Button variant="outline" onClick={() => setShowSimilarNameConfirm(false)}>
                            {t("similarNameDialog.cancel")}
                        </Button>
                        <Button
                            color="yellow"
                            onClick={() => {
                                setShowSimilarNameConfirm(false);
                                // Continue to next step
                                const maxSteps =
                                    mode === "create" && hasVerificationQuestions ? 4 : 3;
                                setActive(current => (current < maxSteps ? current + 1 : current));
                            }}
                        >
                            {t("similarNameDialog.confirm")}
                        </Button>
                    </Group>
                </Stack>
            </Modal>

            {/* Modal for adding parcels to newly created household */}
            <Modal
                opened={showAddParcelsModal}
                onClose={() => {
                    setShowAddParcelsModal(false);
                    setCreatedHouseholdId(null);
                    // Navigate with success parameters when closing modal
                    const url = new URL("/households", window.location.origin);
                    url.searchParams.set("success", "true");
                    const successMessage =
                        mode === "create" ? t("success.created") : t("success.updated");
                    url.searchParams.set("message", successMessage);
                    url.searchParams.set("title", t("success.title"));
                    router.push(url.pathname + url.search);
                }}
                title={t("addParcels.title")}
                centered
            >
                <Stack gap="md">
                    <Text>{t("addParcels.message")}</Text>
                    <Group justify="flex-end">
                        <Button
                            variant="outline"
                            onClick={() => {
                                setShowAddParcelsModal(false);
                                setCreatedHouseholdId(null);
                                // Navigate with success parameters when selecting "Later"
                                const url = new URL("/households", window.location.origin);
                                url.searchParams.set("success", "true");
                                const successMessage =
                                    mode === "create" ? t("success.created") : t("success.updated");
                                url.searchParams.set("message", successMessage);
                                url.searchParams.set("title", t("success.title"));
                                router.push(url.pathname + url.search);
                            }}
                        >
                            {t("addParcels.later")}
                        </Button>
                        <Button
                            leftSection={<IconPackage size="1rem" />}
                            onClick={() => {
                                setShowAddParcelsModal(false);
                                setCreatedHouseholdId(null);
                                if (createdHouseholdId) {
                                    // Navigate to parcels page without success params - user will see success there
                                    router.push(`/households/${createdHouseholdId}/parcels`);
                                } else {
                                    // Fallback: navigate to households with success params
                                    const url = new URL("/households", window.location.origin);
                                    url.searchParams.set("success", "true");
                                    const successMessage =
                                        mode === "create"
                                            ? t("success.created")
                                            : t("success.updated");
                                    url.searchParams.set("message", successMessage);
                                    url.searchParams.set("title", t("success.title"));
                                    router.push(url.pathname + url.search);
                                }
                            }}
                        >
                            {t("addParcels.addNow")}
                        </Button>
                    </Group>
                </Stack>
            </Modal>

            {/* Modal for privacy policy confirmation before final submit */}
            <Modal
                opened={showPrivacyConfirm}
                onClose={() => setShowPrivacyConfirm(false)}
                title={t("privacyConfirm.title")}
                centered
            >
                <Stack gap="md">
                    <Text>{t("privacyConfirm.message")}</Text>
                    <Checkbox
                        label={t("privacyConfirm.checkbox")}
                        checked={privacyConfirmed}
                        onChange={e => setPrivacyConfirmed(e.currentTarget.checked)}
                    />
                    <Text size="sm" c="dimmed">
                        <a
                            href="/privacy"
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: "var(--mantine-color-blue-6)" }}
                        >
                            {t("privacyConfirm.viewPolicy")}
                        </a>
                    </Text>
                    <Group justify="flex-end">
                        <Button
                            variant="outline"
                            onClick={() => {
                                setShowPrivacyConfirm(false);
                                setPrivacyConfirmed(false);
                            }}
                        >
                            {t("privacyConfirm.cancel")}
                        </Button>
                        <Button
                            color="green"
                            disabled={!privacyConfirmed}
                            onClick={() => {
                                setShowPrivacyConfirm(false);
                                // Defer submit to next tick to avoid re-entering handleSubmit
                                window.setTimeout(() => {
                                    handleSubmit();
                                }, 0);
                            }}
                        >
                            {t("privacyConfirm.confirm")}
                        </Button>
                    </Group>
                </Stack>
            </Modal>
        </Container>
    );
}
