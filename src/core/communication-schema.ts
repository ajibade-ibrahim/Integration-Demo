/**
 * The source-specific communication schemas the `communication` function owns.
 *
 * Both objects live in one function because they share a sync lifecycle, a
 * retention window and an integration. Each provider's handler declares only
 * the one it writes, so the mapping editor never offers email fields to a
 * conversation provider or the reverse.
 */

import { CONVERSATION_MESSAGE_SCHEMA } from "./conversation-message-schema";
import { EMAIL_MESSAGE_SCHEMA } from "./email-message-schema";

export const COMMUNICATION_OBJECT_SCHEMAS = {
  emailMessage: EMAIL_MESSAGE_SCHEMA,
  conversationMessage: CONVERSATION_MESSAGE_SCHEMA,
} as const;
