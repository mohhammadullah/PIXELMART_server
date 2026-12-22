import type { Request, Response } from "express";

import { AppError } from "../errors/app-error.js";
import {
  generateAssistantReply,
  logAssistantChatFailure,
} from "../services/assistant-chat.service.js";
import { AiProviderError } from "../services/ai/recommendation-provider.js";

export async function postAssistantChat(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { message, history } = req.body as {
    message: string;
    history: Array<{ role: "user" | "assistant"; content: string }>;
  };

  try {
    const result = await generateAssistantReply(message, history);
    res.status(200).json({
      reply: result.reply,
      degraded: result.degraded,
    });
  } catch (error) {
    logAssistantChatFailure(error);
    if (error instanceof AiProviderError) {
      throw new AppError(
        503,
        "ASSISTANT_UNAVAILABLE",
        "The AI assistant is temporarily unavailable. Please try again in a moment.",
      );
    }
    throw new AppError(
      503,
      "ASSISTANT_UNAVAILABLE",
      "The AI assistant is temporarily unavailable. Please try again in a moment.",
    );
  }
}
