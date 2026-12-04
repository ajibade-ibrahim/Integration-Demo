/**
 * Shared communication types.
 *
 * Kept free of Prisma and provider imports because the registry types and every
 * communication handler name these shapes. The matchers are the producers of an
 * attribution; the writers are the only consumers.
 *
 * There are two attribution shapes because email and conversation messaging
 * answer different questions. An email is address-matched: every role on the
 * message may resolve to a known party, and one of them may be primary. A
 * conversation message lives in a conversation a human mapped to exactly one
 * customer, so the customer is fixed and the author may add one best-effort
 * contact belonging to that customer.
 */

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

export const EMAIL_MESSAGE_ROLES = ["from", "to", "cc"] as const;

export type EmailMessageRole = (typeof EMAIL_MESSAGE_ROLES)[number];

export const EMAIL_MATCH_KINDS = [
  "contact_email",
  "customer_email",
  "customer_domain",
] as const;

export type EmailMatchKind = (typeof EMAIL_MATCH_KINDS)[number];

/** A single matched party on one role of one email. */
export interface EmailParticipantCandidate {
  role: EmailMessageRole;
  /** Stable: contact:<id> | account:<id> | customer:<id>. */
  partyKey: string;
  contactId?: string;
  customerId?: string;
  customerAccountId?: string;
  matchKind: EmailMatchKind;
  matchedValue: string;
  rank: number;
  disputed: boolean;
  isPrimary: boolean;
}

/** What the address matcher decided for one email. */
export interface EmailAttribution {
  kind: "email";
  participants: EmailParticipantCandidate[];
  /** At most one; absent when the top candidates span account groups. */
  primaryPartyKey?: string;
}

// ---------------------------------------------------------------------------
// Conversations (Slack, Microsoft Teams)
// ---------------------------------------------------------------------------

/**
 * The kinds of conversation that can be attributed to a customer.
 *
 * Provider-neutral. Slack maps `connect_dm` to `direct_chat` and `group_dm` to
 * `group_chat`; the UI keeps provider-aware labels. `private_channel` is Teams
 * only for now: Slack's private channels are stored as `shared_channel`.
 * `standard_channel` is Teams only too: it is emitted solely for a standard
 * channel whose parent team is private. Internal-only channels and DMs are never
 * ingested, so they have no mapping the UI could offer.
 */
export const CONVERSATION_KINDS = [
  "shared_channel",
  "private_channel",
  "standard_channel",
  "direct_chat",
  "group_chat",
] as const;

export type ConversationKind = (typeof CONVERSATION_KINDS)[number];

export function isConversationKind(v: unknown): v is ConversationKind {
  return (
    typeof v === "string" &&
    (CONVERSATION_KINDS as readonly string[]).includes(v)
  );
}

/** One eligible conversation the mapping picker can offer. */
export interface ConversationDescriptor {
  conversationId: string;
  conversationKind: ConversationKind;
  label: string;
  isPrivate?: boolean;
  isMember?: boolean;
  memberCount?: number;
}

export interface ConversationValidation {
  ok: boolean;
  conversation?: ConversationDescriptor;
  error?: string;
}

/**
 * One conversation a human mapped to a customer, as handed to a sync handler.
 *
 * Carries the mapping id (which the writer stores on every message), the
 * customer, and the resolved account so provider code stays free of Prisma.
 */
export interface ConversationMappingView {
  mappingId: string;
  conversationId: string;
  conversationKind: ConversationKind;
  label: string;
  customerId: string;
  customerName: string;
  customerAccountId?: string;
}

/**
 * One human member of a mapped conversation.
 *
 * This is a snapshot refreshed per mapped conversation, not copied onto each
 * message. `email` is present only when the provider exposes it to the
 * authorizing user's token.
 */
export interface ConversationMemberSnapshot {
  providerUserId: string;
  name?: string;
  email?: string;
  isExternal: boolean;
}

/** A contact candidate belonging to the mapped customer. */
export interface ConversationAuthorContactCandidate {
  partyKey: string;
  contactId: string;
  customerId?: string;
  customerAccountId?: string;
  matchKind: EmailMatchKind;
  matchedValue: string;
  rank: number;
}

/** The single best contact chosen for an external conversation author. */
export interface ConversationAuthorContact {
  contactId: string;
  customerId: string;
  customerAccountId?: string;
  matchKind: EmailMatchKind;
  matchedValue: string;
  rank: number;
}

/**
 * What a conversation handler decided for one message.
 *
 * `conversationMembers` is deliberately tri-state. Absent means the member
 * lookup failed and the stored snapshot must be kept; an empty array means the
 * conversation genuinely has no human members and the snapshot is replaced.
 *
 * `deletedAt` is the provider's tombstone. It travels beside the mapped fields
 * rather than through the editable field schema because deletion is not a
 * user-mappable fact.
 */
export interface ConversationAttribution {
  kind: "conversation";
  mappingId: string;
  customerId: string;
  authorExternal: boolean;
  authorContact?: ConversationAuthorContact;
  conversationMembers?: readonly ConversationMemberSnapshot[];
  deletedAt?: string;
}

export type CommunicationAttribution = EmailAttribution | ConversationAttribution;
