import { Router } from "express";

import { postAssistantChat } from "../controllers/assistant.controller.js";
import { assistantRateLimit } from "../middleware/assistant-rate-limit.js";
import { validate } from "../middleware/validate.js";
import { verifyNotBlocked } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import { assistantChatSchema } from "../schemas/assistant.js";
import { asyncHandler } from "../utils/async-handler.js";

export const assistantRouter = Router();

assistantRouter.post(
  "/chat",
  assistantRateLimit,
  verifyToken,
  verifyNotBlocked,
  validate(assistantChatSchema, "body"),
  asyncHandler(postAssistantChat),
);
