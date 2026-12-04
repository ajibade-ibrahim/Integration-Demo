/**
 * Conversation reads and retention.
 *
 * Conversation sync is mapping-centric: a mapping, not a message, is the unit
 * the customer UI lists. A mapped conversation with no stored messages is still
 * a real row, so the list is built from `ConversationMapping` and only then
 * decorated with counts and the latest message. Reading it the other way round
 * — from messages with an included mapping — would silently drop every empty
 * conversation and turn the tab count into a message count.
 *
 * Every read is scoped by `integration.userId`, including the detail lookup, so
 * a mapping id from another tenant answers as "not found".
 *
 * The detail is bounded to the latest `CONVERSATION_MESSAGE_LIMIT` messages.
 * Grouping happens here rather than in the page because a thread's root and its
 * retained replies are one decision: a root outside the window must render the
 * replies under an explicit notice, not disappear.
 */

import { prisma } from "@/lib/prisma";
import type { ConversationKind } from "../communication/types";
import { conversationMessageLimit } from "../communication/config";
import { ownedScope, pageWindow, type DataPageQuery } from "./data-page";

export interface ConversationMemberView {
  providerUserId: string;
  name: string | null;
  email: string | null;
  isExternal: boolean;
}

export interface ConversationLatestMessage {
  authorId: string;
  authorName: string | null;
  sentAt: Date;
  snippet: string | null;
}

/** One row per mapped conversation, including ones with no messages. */
export interface ConversationListRow {
  mappingId: string;
  conversationId: string;
  conversationKind: ConversationKind;
  label: string;
  customerId: string;
  customerName: string;
  integrationLabel: string;
  /** Registered provider name, so the UI can filter Slack vs Teams. */
  providerName: string;
  memberCount: number;
  messageCount: number;
  latestMessage: ConversationLatestMessage | null;
}

export interface ConversationThreadMessage {
  id: string;
  externalSourceId: string;
  authorId: string;
  authorName: string | null;
  authorEmail: string | null;
  authorIsExternal: boolean;
  threadRootId: string;
  /** True when this message is the thread root rather than a reply. */
  isThreadRoot: boolean;
  sentAt: Date;
  direction: string;
  bodyText: string | null;
  snippet: string | null;
  /** Set when the provider deleted the message; the body is suppressed. */
  deletedAt: Date | null;
  authorContactName: string | null;
}

export interface ConversationThread {
  threadRootId: string;
  /**
   * False when the root is older than the loaded window. The replies are still
   * shown, under a notice naming the root id rather than pretending the thread
   * starts with them.
   */
  rootRetained: boolean;
  messages: ConversationThreadMessage[];
}

export interface ConversationDetail {
  mappingId: string;
  conversationId: string;
  conversationKind: ConversationKind;
  label: string;
  integrationLabel: string;
  providerName: string;
  customer: { id: string; name: string };
  members: ConversationMemberView[];
  totalMessageCount: number;
  loadedMessageCount: number;
  threads: ConversationThread[];
}

export interface ConversationListQuery extends DataPageQuery {
  kind?: ConversationKind;
  /** Filter to one registered provider, e.g. "slack" or "teams". */
  providerName?: string;
}

/**
 * Every mapped conversation this user owns, newest activity first.
 *
 * Counts come from `_count` and the latest message from a grouped `_max` plus
 * one lookup, rather than `include: { messages: { take: 1 } }`. The include
 * would filter the *messages* relation, not the mappings, which turns the read
 * into an inner join and drops zero-message conversations.
 *
 * Soft-deleted rows are excluded from the latest-message preview but kept in
 * `messageCount`: the detail renders a tombstone placeholder for them, and a
 * deleted newest message must not blank the preview when an older live message
 * exists.
 */
export async function loadConversationsForUser(
  userId: string,
  query: ConversationListQuery = {}
): Promise<ConversationListRow[]> {
  const mappings = await prisma.conversationMapping.findMany({
    where: {
      ...ownedScope(userId, query.integrationId),
      ...(query.kind === undefined
        ? {}
        : { conversationKind: query.kind }),
      ...(query.providerName === undefined
        ? {}
        : { integration: { userId, providerName: query.providerName } }),
    },
    select: {
      id: true,
      conversationId: true,
      conversationKind: true,
      label: true,
      customer: { select: { id: true, name: true } },
      integration: {
        select: { instanceLabel: true, providerName: true },
      },
      _count: { select: { members: true, messages: true } },
    },
  });

  if (mappings.length === 0) return [];

  const mappingIds = mappings.map((mapping) => mapping.id);
  const maxima = await prisma.conversationMessage.groupBy({
    by: ["mappingId"],
    where: {
      integration: { userId },
      mappingId: { in: mappingIds },
      deletedAt: null,
    },
    _max: { sentAt: true },
  });

  const latestByMapping = new Map<string, ConversationLatestMessage>();
  const withMessages = maxima.flatMap((entry) =>
    entry._max.sentAt === null
      ? []
      : [{ mappingId: entry.mappingId, sentAt: entry._max.sentAt }]
  );

  if (withMessages.length > 0) {
    const latestRows = await prisma.conversationMessage.findMany({
      where: {
        integration: { userId },
        deletedAt: null,
        OR: withMessages.map((entry) => ({
          mappingId: entry.mappingId,
          sentAt: entry.sentAt,
        })),
      },
      orderBy: [{ sentAt: "desc" }, { id: "desc" }],
      select: {
        mappingId: true,
        authorId: true,
        authorName: true,
        sentAt: true,
        snippet: true,
      },
    });

    // The OR can match more than one row for a mapping when messages share a
    // timestamp; the newest-by-id wins because of the ordering above.
    for (const row of latestRows) {
      if (latestByMapping.has(row.mappingId)) continue;
      latestByMapping.set(row.mappingId, {
        authorId: row.authorId,
        authorName: row.authorName,
        sentAt: row.sentAt,
        snippet: row.snippet,
      });
    }
  }

  const rows: ConversationListRow[] = mappings.map((mapping) => ({
    mappingId: mapping.id,
    conversationId: mapping.conversationId,
    conversationKind: mapping.conversationKind as ConversationKind,
    label: mapping.label,
    customerId: mapping.customer.id,
    customerName: mapping.customer.name,
    integrationLabel: mapping.integration.instanceLabel,
    providerName: mapping.integration.providerName,
    memberCount: mapping._count.members,
    messageCount: mapping._count.messages,
    latestMessage: latestByMapping.get(mapping.id) ?? null,
  }));

  // Sorted here rather than in SQL because newest-activity is a grouped `_max`,
  // then sliced for the page. The mapping id is the final tiebreak so rows with
  // the same label and time keep one order across pages instead of drifting
  // when the window moves.
  const ordered = rows.sort((a, b) => {
    if (a.latestMessage === null && b.latestMessage === null) {
      return (
        a.label.localeCompare(b.label) ||
        a.mappingId.localeCompare(b.mappingId)
      );
    }
    if (a.latestMessage === null) return 1;
    if (b.latestMessage === null) return -1;
    const byTime = b.latestMessage.sentAt.getTime() - a.latestMessage.sentAt.getTime();
    if (byTime !== 0) return byTime;
    return (
      a.label.localeCompare(b.label) || a.mappingId.localeCompare(b.mappingId)
    );
  });

  const { skip, take } = pageWindow(query.page, query.pageSize);
  return ordered.slice(skip, skip + take);
}

/** The conversation tab count is conversations, not messages. */
export async function countConversationsForUser(
  userId: string,
  query: {
    integrationId?: string;
    kind?: ConversationKind;
    providerName?: string;
  } = {}
): Promise<number> {
  return prisma.conversationMapping.count({
    where: {
      ...ownedScope(userId, query.integrationId),
      ...(query.kind === undefined
        ? {}
        : { conversationKind: query.kind }),
      ...(query.providerName === undefined
        ? {}
        : { integration: { userId, providerName: query.providerName } }),
    },
  });
}

type ThreadMessageRow = {
  id: string;
  externalSourceId: string;
  authorId: string;
  authorName: string | null;
  authorEmail: string | null;
  authorIsExternal: boolean;
  threadRootId: string;
  sentAt: Date;
  direction: string;
  bodyText: string | null;
  snippet: string | null;
  deletedAt: Date | null;
  authorContact: { name: string } | null;
};

/**
 * Whether this row is a thread root.
 *
 * The stored external id ends with the provider's own message id on every
 * provider: Slack's `<conversationId>:<ts>` and Teams' `<…>:<messageId>` for a
 * root, while a reply's id ends with the reply id.
 */
function isThreadRootOf(row: ThreadMessageRow): boolean {
  return row.externalSourceId.endsWith(`:${row.threadRootId}`);
}

function toThreadMessage(row: ThreadMessageRow): ConversationThreadMessage {
  return {
    id: row.id,
    externalSourceId: row.externalSourceId,
    authorId: row.authorId,
    authorName: row.authorName,
    authorEmail: row.authorEmail,
    authorIsExternal: row.authorIsExternal,
    threadRootId: row.threadRootId,
    isThreadRoot: isThreadRootOf(row),
    sentAt: row.sentAt,
    direction: row.direction,
    bodyText: row.bodyText,
    snippet: row.snippet,
    deletedAt: row.deletedAt,
    authorContactName: row.authorContact?.name ?? null,
  };
}

/**
 * Group the loaded messages into thread blocks.
 *
 * Blocks are ordered by the root's time when the root is retained, otherwise by
 * the earliest retained reply; equal times fall back to the root id so the order
 * is stable between requests. Messages inside a block are ascending.
 */
function groupThreads(
  messages: readonly ConversationThreadMessage[]
): ConversationThread[] {
  const byRoot = new Map<string, ConversationThreadMessage[]>();
  for (const message of messages) {
    const group = byRoot.get(message.threadRootId) ?? [];
    group.push(message);
    byRoot.set(message.threadRootId, group);
  }

  const threads = [...byRoot.entries()].map(([threadRootId, group]) => {
    const chronological = [...group].sort((a, b) => {
      const byTime = a.sentAt.getTime() - b.sentAt.getTime();
      return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
    });
    const root = chronological.find((message) => message.isThreadRoot);
    // The root leads its block even if a reply carries an earlier timestamp:
    // a thread is defined by its root, and rendering a reply above the message
    // it answers would read as two threads that happen to share a block.
    const messages =
      root === undefined
        ? chronological
        : [root, ...chronological.filter((message) => message !== root)];

    return {
      threadRootId,
      rootRetained: root !== undefined,
      messages,
      sortTime: (root ?? chronological[0])?.sentAt.getTime() ?? 0,
    };
  });

  return threads
    .sort((a, b) => {
      if (a.sortTime !== b.sortTime) return a.sortTime - b.sortTime;
      return a.threadRootId.localeCompare(b.threadRootId);
    })
    .map(({ sortTime: _sortTime, ...thread }) => thread);
}

/**
 * One mapped conversation with its member snapshot and thread groups.
 *
 * The latest-N read is deliberate: loading ascending would truncate the oldest
 * threads instead of the newest, and grouping a partial window is only honest
 * if the caller can say which roots were not reached.
 */
export async function findConversationForUser(
  mappingId: string,
  userId: string
): Promise<ConversationDetail | undefined> {
  const mapping = await prisma.conversationMapping.findFirst({
    where: { id: mappingId, integration: { userId } },
    select: {
      id: true,
      conversationId: true,
      conversationKind: true,
      label: true,
      customer: { select: { id: true, name: true } },
      integration: { select: { instanceLabel: true, providerName: true } },
      members: {
        orderBy: [
          { isExternal: "desc" },
          { name: "asc" },
          { providerUserId: "asc" },
        ],
        select: {
          providerUserId: true,
          name: true,
          email: true,
          isExternal: true,
        },
      },
      _count: { select: { messages: true } },
    },
  });
  if (mapping === null) return undefined;

  const rows = await prisma.conversationMessage.findMany({
    where: { mappingId: mapping.id, integration: { userId } },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }],
    take: conversationMessageLimit(),
    select: {
      id: true,
      externalSourceId: true,
      authorId: true,
      authorName: true,
      authorEmail: true,
      authorIsExternal: true,
      threadRootId: true,
      sentAt: true,
      direction: true,
      bodyText: true,
      snippet: true,
      deletedAt: true,
      authorContact: { select: { name: true } },
    },
  });

  const messages = rows.map(toThreadMessage);

  return {
    mappingId: mapping.id,
    conversationId: mapping.conversationId,
    conversationKind: mapping.conversationKind as ConversationKind,
    label: mapping.label,
    integrationLabel: mapping.integration.instanceLabel,
    providerName: mapping.integration.providerName,
    customer: mapping.customer,
    members: mapping.members,
    totalMessageCount: mapping._count.messages,
    loadedMessageCount: messages.length,
    threads: groupThreads(messages),
  };
}

/**
 * Delete one integration's conversation messages older than the retained
 * window.
 *
 * Member snapshots are configuration-like and are not pruned: they describe the
 * conversation, not a point in its history. Soft-deleted rows are pruned by the
 * same cutoff; they are audit-visible only until retention removes them.
 */
export async function pruneConversationMessagesForIntegration(
  integrationId: string,
  cutoff: Date
): Promise<number> {
  const result = await prisma.conversationMessage.deleteMany({
    where: { integrationId, sentAt: { lt: cutoff } },
  });
  return result.count;
}

/** Delete expired conversation messages for every integration, including inactive ones. */
export async function pruneExpiredConversationMessages(
  cutoff: Date
): Promise<number> {
  const result = await prisma.conversationMessage.deleteMany({
    where: { sentAt: { lt: cutoff } },
  });
  return result.count;
}
