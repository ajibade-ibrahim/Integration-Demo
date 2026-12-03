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
      case "private_channel":
        // Slack does not emit this kind; its private channels are stored as
        // `shared_channel`. Keep a label so exhaustive typing stays honest.
        return { singular: "Private channel", plural: "Private channels" };
      case "direct_chat":
        return { singular: "Connect DM", plural: "Connect DMs" };
      case "group_chat":
        return { singular: "Group DM", plural: "Group DMs" };
    }
  }

  switch (kind) {
    case "shared_channel":
      return { singular: "Shared channel", plural: "Shared channels" };
    case "private_channel":
      return { singular: "Private channel", plural: "Private channels" };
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
  // Slack does not emit `private_channel`, so showing that chip for Slack would
  // offer a filter that can never match. The all-providers and Teams views keep
  // it because Teams can produce it.
  const kinds = CONVERSATION_KINDS.filter(
    (kind) => kind !== "private_channel" || providerName !== "slack"
  );

  return [
    { key: "all", label: "All" },
    ...kinds.map((kind) => ({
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
