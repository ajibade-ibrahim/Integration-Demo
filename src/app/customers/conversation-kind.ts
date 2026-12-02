/**
 * Conversation-kind display and query-parameter handling.
 *
 * Kept beside the customer pages because it is presentation policy: the stored
 * kind is a stable, provider-neutral string; the labels are provider-aware UI
 * copy; and an unknown filter value must fall back to "All" rather than failing
 * a read-only page.
 */

import {
  CONVERSATION_KINDS,
  isConversationKind,
  type ConversationKind,
} from "@/core/communication/types";

export interface ConversationKindLabel {
  singular: string;
  plural: string;
}

/**
 * Provider-aware labels for one kind.
 *
 * Slack still renders "Connect DM" and "Group DM"; Teams renders "Direct chat"
 * and "Group chat". The stored kind is the same so filters and URLs do not
 * change when a provider is added.
 */
export function conversationKindLabel(
  providerName: string | undefined,
  kind: ConversationKind
): ConversationKindLabel {
  if (providerName === "slack") {
    switch (kind) {
      case "shared_channel":
        return { singular: "Shared channel", plural: "Shared channels" };
      case "direct_chat":
        return { singular: "Connect DM", plural: "Connect DMs" };
      case "group_chat":
        return { singular: "Group DM", plural: "Group DMs" };
    }
  }

  switch (kind) {
    case "shared_channel":
      return { singular: "Shared channel", plural: "Shared channels" };
    case "direct_chat":
      return { singular: "Direct chat", plural: "Direct chats" };
    case "group_chat":
      return { singular: "Group chat", plural: "Group chats" };
  }
}

export interface ConversationKindFilter {
  key: string;
  label: string;
  kind?: ConversationKind;
}

export function conversationKindFilters(
  providerName: string | undefined
): ConversationKindFilter[] {
  return [
    { key: "all", label: "All" },
    ...CONVERSATION_KINDS.map((kind) => ({
      key: kind,
      label: conversationKindLabel(providerName, kind).plural,
      kind,
    })),
  ];
}

export interface ConversationProviderFilter {
  key: string;
  label: string;
  providerName?: string;
}

export const CONVERSATION_PROVIDER_FILTERS: ConversationProviderFilter[] = [
  { key: "all", label: "All providers" },
  { key: "slack", label: "Slack", providerName: "slack" },
  { key: "teams", label: "Microsoft Teams", providerName: "teams" },
];

export { isConversationKind };
