import { z } from "zod";

export const assistantChatSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, "Message is required")
    .max(500, "Message is too long (max 500 characters)"),
  // Optional recent conversation turns from the active client session only.
  // Never trusted as instructions; never stored server-side.
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().trim().min(1).max(500),
      }),
    )
    .max(10)
    .default([]),
});

export type AssistantChatInput = z.infer<typeof assistantChatSchema>;
