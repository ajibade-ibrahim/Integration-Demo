/**
 * Attribution for one conversation message.
 *
 * The mapped customer is primary, and the external author may add a contact
 * belonging to that same customer. The rule is the security boundary — no other
 * company may be attributed through a mapped conversation — so it is a pure
 * function shared by every conversation provider and tested without HTTP.
 */

import type { KnownParties } from "./known-parties";
import { matchAuthorContactsForCustomer } from "./matching";
import type {
  ConversationAttribution,
  ConversationAuthorContact,
  ConversationAuthorContactCandidate,
  ConversationMappingView,
  ConversationMemberSnapshot,
} from "./types";
import { EMAIL_MATCH_KINDS } from "./types";

function chooseAuthorContact(
  candidates: readonly ConversationAuthorContactCandidate[],
  mapping: ConversationMappingView
): ConversationAuthorContact | undefined {
  const best = [...candidates].sort((a, b) => {
    if (a.rank !== b.rank) return b.rank - a.rank;
    const kind =
      EMAIL_MATCH_KINDS.indexOf(a.matchKind) -
      EMAIL_MATCH_KINDS.indexOf(b.matchKind);
    if (kind !== 0) return kind;
    return a.partyKey.localeCompare(b.partyKey);
  })[0];

  if (best === undefined) return undefined;

  return {
    contactId: best.contactId,
    customerId: mapping.customerId,
    ...(best.customerAccountId === undefined
      ? {}
      : { customerAccountId: best.customerAccountId }),
    matchKind: best.matchKind,
    matchedValue: best.matchedValue,
    rank: best.rank,
  };
}

export function buildConversationAttribution(args: {
  mapping: ConversationMappingView;
  authorEmail?: string;
  authorExternal: boolean;
  knownParties?: KnownParties;
  mailboxEmail?: string;
  conversationMembers?: readonly ConversationMemberSnapshot[];
  deletedAt?: string;
}): ConversationAttribution {
  const { mapping } = args;

  let authorContact: ConversationAuthorContact | undefined;
  if (
    args.authorExternal &&
    args.authorEmail !== undefined &&
    args.knownParties !== undefined
  ) {
    const parties =
      args.mailboxEmail !== undefined &&
      args.knownParties.mailboxEmail === undefined
        ? { ...args.knownParties, mailboxEmail: args.mailboxEmail }
        : args.knownParties;

    authorContact = chooseAuthorContact(
      matchAuthorContactsForCustomer({
        knownParties: parties,
        addresses: [args.authorEmail],
        customerId: mapping.customerId,
      }),
      mapping
    );
  }

  return {
    kind: "conversation",
    mappingId: mapping.mappingId,
    customerId: mapping.customerId,
    authorExternal: args.authorExternal,
    ...(authorContact === undefined ? {} : { authorContact }),
    ...(args.conversationMembers === undefined
      ? {}
      : { conversationMembers: args.conversationMembers }),
    ...(args.deletedAt === undefined ? {} : { deletedAt: args.deletedAt }),
  };
}
