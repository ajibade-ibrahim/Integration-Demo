/**
 * Static conversation-message field discovery shared by every conversation
 * provider.
 *
 * A conversation provider has no schema endpoint for message contents, and the
 * raw record shape is produced entirely by our handler. Listing it statically
 * keeps the editor stable: a conversation that happens to have no external
 * author email today must not make the field disappear from the mapping UI
 * tomorrow.
 */

import type { TargetObject } from "../types/common";
import type {
  DiscoveredFieldDef,
  FieldDiscovery,
  HandlerContext,
} from "../types/registry";

export const CONVERSATION_MESSAGE_FIELDS: DiscoveredFieldDef[] = [
  { path: "messageId", label: "Message ID", type: "string" },
  { path: "conversationId", label: "Conversation ID", type: "string" },
  { path: "threadRootId", label: "Thread root id", type: "string" },
  { path: "conversationLabel", label: "Conversation label", type: "string" },
  { path: "conversationKind", label: "Conversation kind", type: "string" },
  { path: "authorId", label: "Author user ID", type: "string" },
  { path: "authorName", label: "Author name", type: "string" },
  {
    path: "authorEmail",
    label: "Author email (external authors only)",
    type: "string",
  },
  { path: "bodyText", label: "Message body", type: "string" },
  { path: "snippet", label: "Snippet", type: "string" },
  { path: "sentAtIso", label: "Sent at (ISO 8601)", type: "datetime" },
  { path: "direction", label: "Direction (sent or received)", type: "string" },
];

export const conversationFieldDiscovery: FieldDiscovery = {
  async discover(
    _ctx: Omit<HandlerContext, "requestedSourcePaths">,
    object: TargetObject
  ): Promise<readonly DiscoveredFieldDef[]> {
    return object === "conversationMessage"
      ? [...CONVERSATION_MESSAGE_FIELDS]
      : [];
  },
};
