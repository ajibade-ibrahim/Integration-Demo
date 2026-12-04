/**
 * Suggested conversation-message mappings shared by every conversation-mapped
 * provider (Slack, Microsoft Teams).
 *
 * Every source path is produced by the conversation handler. A conversation
 * message has no separate To/Cc lists and no subject — the conversation is the
 * recipient, and its label and mapped customer are stored on the message from
 * the mapping rather than mapped.
 */

import type { FieldMappingRule } from "../types/mapping";

export const conversationCommunicationDefaults: FieldMappingRule[] = [
  {
    sourceFieldPath: "authorId",
    targetObject: "conversationMessage",
    targetFieldPath: "authorId",
    transform: "trim",
  },
  {
    sourceFieldPath: "authorName",
    targetObject: "conversationMessage",
    targetFieldPath: "authorName",
    transform: "trim",
  },
  {
    sourceFieldPath: "authorEmail",
    targetObject: "conversationMessage",
    targetFieldPath: "authorEmail",
    transform: "lowercase",
  },
  {
    sourceFieldPath: "threadRootId",
    targetObject: "conversationMessage",
    targetFieldPath: "threadRootId",
    transform: "none",
  },
  {
    sourceFieldPath: "snippet",
    targetObject: "conversationMessage",
    targetFieldPath: "snippet",
    transform: "none",
  },
  {
    sourceFieldPath: "bodyText",
    targetObject: "conversationMessage",
    targetFieldPath: "bodyText",
    transform: "none",
  },
  {
    sourceFieldPath: "sentAtIso",
    targetObject: "conversationMessage",
    targetFieldPath: "sentAt",
    transform: "none",
  },
  {
    sourceFieldPath: "direction",
    targetObject: "conversationMessage",
    targetFieldPath: "direction",
    transform: "none",
  },
];
