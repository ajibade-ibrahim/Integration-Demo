/**
 * Provider adapters for the generic conversation-mapping UI.
 *
 * Kept under `registries` rather than `communication` so it can import provider
 * modules without closing a cycle with `communication/types`. The UI resolves
 * an adapter from `integration.providerName`, so the route, the picker and the
 * detail page never name Slack or Teams directly.
 */

import type {
  ConversationDescriptor,
  ConversationKind,
  ConversationMemberSnapshot,
} from "../communication/types";
import type { SessionContext } from "../providers/http";

export interface ConversationKindLabel {
  singular: string;
  plural: string;
}

export interface ConversationProviderAdapter {
  readonly providerName: string;
  readonly label: string;
  /** Link that starts a fresh authorization for this provider. */
  connectHref(integrationId: string): string;
  /** Provider-aware copy for the stored kind. Partial because a provider does not emit every kind. */
  readonly kindLabels: Readonly<
    Partial<Record<ConversationKind, ConversationKindLabel>>
  >;
  listEligibleConversations(
    ctx: SessionContext
  ): Promise<ConversationDescriptor[]>;
  validateConversationForMapping(
    ctx: SessionContext,
    conversationId: string
  ): Promise<
    | { ok: true; conversation: ConversationDescriptor }
    | { ok: false; error: string }
  >;
  /** `undefined` means the lookup failed and the stored snapshot must survive. */
  listConversationMembers(
    ctx: SessionContext,
    conversationId: string,
    conversationKind?: ConversationKind
  ): Promise<ConversationMemberSnapshot[] | undefined>;
  /** Copy shown when no eligible conversations exist. */
  readonly emptyCopy: string;
}

const adapters = new Map<string, ConversationProviderAdapter>();

export function registerConversationProvider(
  adapter: ConversationProviderAdapter
): void {
  if (adapters.has(adapter.providerName)) {
    throw new Error(
      `ConversationProviderRegistry: '${adapter.providerName}' is already registered`
    );
  }
  adapters.set(adapter.providerName, adapter);
}

export function conversationProviderAdapter(
  providerName: string
): ConversationProviderAdapter | undefined {
  return adapters.get(providerName);
}

export function clearConversationProviderRegistry(): void {
  adapters.clear();
}
