import { SIGNED_DOCUMENT_LOCKED } from "@/lib/clinical-documents";

export function treatmentSignError(
  status: number,
  payload: { error?: unknown; code?: unknown } | null,
): { title: string; description: string } {
  const message = typeof payload?.error === "string" ? payload.error.trim() : "";
  if (status === 409 && payload?.code === SIGNED_DOCUMENT_LOCKED) {
    return {
      title: "Signed documents are locked",
      description: message || "Void the signed document in Documents and issue a new one.",
    };
  }

  return {
    title: "Treatment could not be signed",
    description: message || "Failed to save treatment. Try again.",
  };
}
