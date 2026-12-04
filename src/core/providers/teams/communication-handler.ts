/**
 * Microsoft Teams communication handler.
 *
 * Only conversations a human mapped are read. Channel messages are sorted by
 * the last-modified time of their reply chain, while chat messages may be
 * filtered and ordered by `lastModifiedDateTime`; neither path assumes
 * ascending `createdDateTime`.
 *
 * Three paths can produce the same message — the message list, a root's
 * replies, and the tracked-root refresh — so one `Set` of composite keys
 * deduplicates the whole run. Intermediate pages make no completeness claim;
 * the final empty page declares `complete: true` only when every mapped
 * conversation was paged to exhaustion, no page guard fired, the tracked-thread
 * cap was not hit, and no conversation was skipped for permission reasons.
 *
 * A 403 on one conversation is a warning and withholds completeness. A 403 on
 * every attempted conversation is a fatal permission error: it must not look
 * like "this integration has zero messages".
 */

import type { RawRecord, TargetObject } from "../../types/common";
import type {
  ConversationMappingView,
  ConversationMemberSnapshot,
} from "../../communication/types";
import type {
  ExternalRefs,
  HandlerContext,
  SourcePage,
  SyncHandler,
} from "../../types/registry";
import {
  communicationConfig,
  lookbackStart,
} from "../../communication/config";
import { buildConversationAttribution } from "../../communication/attribution";
import { ProviderHttpError } from "../../sync/errors";
import { asRecord, asString } from "../http";
import {
  channelMessagesUrl,
  channelRepliesUrl,
  chatMessagesUrl,
  parseTeamsMessage,
  pagedGraphValues,
  TEAMS_MESSAGE_HEADERS,
  TeamsUserCache,
  teamsSession,
  teamUrl,
} from "./api";
import {
  listConversationMembers,
  parseConversationKey,
} from "./conversations";

/** Bound on tracked-root refreshes in one run; the cap is a warning. */
export const MAX_TEAMS_TRACKED_THREAD_REFRESHES = 500;

interface RecordInfo {
  mapping: ConversationMappingView;
  authorExternal: boolean;
  conversationMembers?: readonly ConversationMemberSnapshot[];
  deletedAt?: string;
}

/**
 * Out-of-band data for one raw record.
 *
 * Keeping the mapping, author classification, member snapshot and tombstone out
 * of the record means they cannot leak into discovery or a saved field mapping.
 */
const infoByRecord = new WeakMap<object, RecordInfo>();

function authorSnapshot(
  members: readonly ConversationMemberSnapshot[] | undefined,
  authorId: string
): ConversationMemberSnapshot | undefined {
  return members?.find((member) => member.providerUserId === authorId);
}

export const teamsCommunicationHandler: SyncHandler = {
  objects: ["conversationMessage"],
  attributionObjects: ["conversationMessage"],
  conversationScoped: true,
  requiresKnownParties: false,
  streaming: true,

  async *fetchPages(ctx: HandlerContext): AsyncIterable<SourcePage> {
    const mappings = ctx.conversationMappings;
    if (mappings === undefined) {
      throw new Error(
        "Microsoft Teams communication sync started without conversation mappings"
      );
    }
    if (ctx.communicationWindowStart === undefined) {
      throw new Error("Communication sync started without a window start");
    }
    if (ctx.knownParties === undefined) {
      throw new Error("Communication sync started without known parties");
    }

    if (mappings.length === 0) {
      yield { object: "conversationMessage", records: [], complete: true };
      return;
    }

    const config = communicationConfig();
    const windowStart = ctx.communicationWindowStart;
    const now = new Date(ctx.clock?.now() ?? Date.now());
    const retentionStart = lookbackStart(now);
    const pageLimit = config.maxPages;

    const session = teamsSession(ctx);
    const users = TeamsUserCache.create(session);

    let totalPages = 0;
    let truncated = false;
    const pageGuard = (): boolean => {
      if (totalPages >= pageLimit) {
        truncated = true;
        return true;
      }
      totalPages += 1;
      return false;
    };

    const buffer: RawRecord[] = [];
    const seen = new Set<string>();
    const processedRoots = new Set<string>();
    let trackedCapHit = false;
    let permissionSkip = false;
    let standardVisibilitySkip = false;
    let attempted = 0;
    let succeeded = 0;
    let permissionFailures = 0;

    function flushReady(): SourcePage[] {
      const pages: SourcePage[] = [];
      while (buffer.length >= config.pageSize) {
        pages.push({
          object: "conversationMessage",
          records: buffer.splice(0, config.pageSize),
        });
      }
      return pages;
    }

    function dateOf(value: string | undefined): Date | undefined {
      if (value === undefined) return undefined;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? undefined : date;
    }

    /**
     * Attach author facts and decide whether a live message belongs in the
     * retained window. A tombstone is always emitted: the writer only updates an
     * existing row, so it cannot resurrect anything.
     */
    async function addMessage(args: {
      raw: Record<string, unknown>;
      mapping: ConversationMappingView;
      members: readonly ConversationMemberSnapshot[] | undefined;
      threadRootId: string;
      replyTo?: string;
    }): Promise<void> {
      const parsed = parseTeamsMessage(args.raw);
      if (parsed === undefined) return;

      const messageId = asString(parsed.record["messageId"]);
      if (messageId === undefined) return;

      const externalId =
        args.replyTo === undefined
          ? `${args.mapping.conversationId}:${messageId}`
          : `${args.mapping.conversationId}:${args.threadRootId}:reply:${messageId}`;
      if (seen.has(externalId)) return;

      if (parsed.deletedAt !== undefined) {
        seen.add(externalId);
        const record: RawRecord = {
          ...parsed.record,
          externalId,
          conversationId: args.mapping.conversationId,
          conversationLabel: args.mapping.label,
          conversationKind: args.mapping.conversationKind,
          threadRootId: args.threadRootId,
          direction: "received",
        };
        infoByRecord.set(record, {
          mapping: args.mapping,
          authorExternal: false,
          ...(args.members === undefined
            ? {}
            : { conversationMembers: args.members }),
          deletedAt: parsed.deletedAt,
        });
        buffer.push(record);
        return;
      }

      const authorId = asString(parsed.record["authorId"]);
      if (authorId === undefined) return;

      const sentAt = dateOf(asString(parsed.record["sentAtIso"]));
      const modified = dateOf(asString(parsed.record["modifiedAtIso"]));
      if (sentAt === undefined) return;

      const insideRetained = sentAt.getTime() >= retentionStart.getTime();
      const createdInWindow = sentAt.getTime() >= windowStart.getTime();
      const modifiedInWindow =
        modified !== undefined &&
        modified.getTime() >= windowStart.getTime() &&
        insideRetained;
      if (!createdInWindow && !modifiedInWindow) return;

      seen.add(externalId);

      const member = authorSnapshot(args.members, authorId);
      const lookahead = await users.get(authorId);
      const authorEmail =
        asString(lookahead?.["mail"]) ??
        asString(lookahead?.["userPrincipalName"]) ??
        member?.email;
      const authorName =
        asString(lookahead?.["displayName"]) ?? member?.name;
      const authorExternal = member?.isExternal === true;

      const record: RawRecord = {
        ...parsed.record,
        externalId,
        conversationId: args.mapping.conversationId,
        conversationLabel: args.mapping.label,
        conversationKind: args.mapping.conversationKind,
        threadRootId: args.threadRootId,
        ...(authorEmail === undefined ? {} : { authorEmail }),
        ...(authorName === undefined ? {} : { authorName }),
        direction: authorExternal ? "received" : "sent",
      };

      infoByRecord.set(record, {
        mapping: args.mapping,
        authorExternal,
        ...(args.members === undefined
          ? {}
          : { conversationMembers: args.members }),
      });
      buffer.push(record);
    }

    async function* refreshReplies(args: {
      mapping: ConversationMappingView;
      teamId: string;
      channelId: string;
      rootId: string;
      members: readonly ConversationMemberSnapshot[] | undefined;
    }): AsyncGenerator<SourcePage> {
      for await (const reply of pagedGraphValues(
        session,
        channelRepliesUrl(args.teamId, args.channelId, args.rootId, {
          top: config.pageSize,
        }),
        { headers: TEAMS_MESSAGE_HEADERS, guard: pageGuard }
      )) {
        await addMessage({
          raw: reply,
          mapping: args.mapping,
          members: args.members,
          threadRootId: args.rootId,
          replyTo: args.rootId,
        });
        for (const page of flushReady()) yield page;
      }
    }

    for (const mapping of mappings) {
      if (truncated) break;

      const key = parseConversationKey(mapping.conversationId);
      if (key === undefined) {
        console.warn(
          `[teams] Skipping conversation with unrecognised id ${mapping.conversationId}`
        );
        continue;
      }

      // A standard channel is only ingestible while its parent team stays
      // private. Re-check at sync time so a team that became public does not
      // keep feeding a mapping a human could not have chosen. A 403/404 is the
      // same warning-only skip: one disappeared mapping must not fail the run.
      if (
        key.kind === "channel" &&
        mapping.conversationKind === "standard_channel"
      ) {
        try {
          const team = asRecord(await session.getJson(teamUrl(key.teamId)));
          if (asString(team?.["visibility"]) !== "private") {
            standardVisibilitySkip = true;
            console.warn(
              `[teams] Skipping standard channel ${mapping.conversationId}: parent team is no longer private`
            );
            continue;
          }
        } catch (error) {
          if (
            error instanceof ProviderHttpError &&
            (error.status === 403 || error.status === 404)
          ) {
            standardVisibilitySkip = true;
            console.warn(
              `[teams] Skipping standard channel ${mapping.conversationId}: ${error.message}`
            );
            continue;
          }
          throw error;
        }
      }

      attempted += 1;

      // A private channel shares the whole channel path below; only the member
      // endpoint and kind label differ, so `conversationKind` selects `/members`.
      const members = await listConversationMembers(
        ctx,
        mapping.conversationId,
        mapping.conversationKind
      );

      try {
        if (key.kind === "channel") {
          const roots = new Set<string>();

          for await (const raw of pagedGraphValues(
            session,
            channelMessagesUrl(key.teamId, key.channelId, {
              top: config.pageSize,
            }),
            { headers: TEAMS_MESSAGE_HEADERS, guard: pageGuard }
          )) {
            const messageId = asString(raw["id"]);
            if (messageId === undefined) continue;
            roots.add(messageId);
            await addMessage({
              raw,
              mapping,
              members,
              threadRootId: messageId,
            });
            for (const page of flushReady()) yield page;
          }

          // Replies are fetched even when the root fell outside the page
          // window, which is what makes an old thread's new reply visible.
          for (const rootId of roots) {
            if (truncated) break;
            processedRoots.add(`${mapping.conversationId}:${rootId}`);
            for await (const page of refreshReplies({
              mapping,
              teamId: key.teamId,
              channelId: key.channelId,
              rootId,
              members,
            })) {
              yield page;
            }
            for (const page of flushReady()) yield page;
          }
        } else {
          for await (const raw of pagedGraphValues(
            session,
            chatMessagesUrl(key.chatId, {
              top: config.pageSize,
              overlapStart: windowStart,
            }),
            { headers: TEAMS_MESSAGE_HEADERS, guard: pageGuard }
          )) {
            const messageId = asString(raw["id"]);
            if (messageId === undefined) continue;
            await addMessage({
              raw,
              mapping,
              members,
              threadRootId: messageId,
            });
            for (const page of flushReady()) yield page;
          }
        }

        succeeded += 1;
      } catch (error) {
        if (error instanceof ProviderHttpError && error.status === 403) {
          permissionFailures += 1;
          permissionSkip = true;
          console.warn(
            `[teams] Skipping conversation ${mapping.conversationId}: ${error.message}`
          );
          continue;
        }
        if (error instanceof ProviderHttpError && error.status === 404) {
          // A deleted or re-keyed conversation is a warning-only skip and does
          // not withhold completeness.
          console.warn(
            `[teams] Skipping missing conversation ${mapping.conversationId}: ${error.message}`
          );
          continue;
        }
        throw error;
      }

      // Tracked roots only exist for channels. Refreshing them is what keeps a
      // reply to a root outside the overlap window current.
      if (key.kind === "channel") {
        const tracked =
          ctx.conversationThreadRoots?.get(mapping.conversationId) ?? [];
        let refreshed = 0;
        for (const rootId of tracked) {
          if (truncated) break;
          if (processedRoots.has(`${mapping.conversationId}:${rootId}`)) {
            continue;
          }
          if (refreshed >= MAX_TEAMS_TRACKED_THREAD_REFRESHES) {
            trackedCapHit = true;
            console.warn(
              `[teams] Tracked-root refresh cap (${MAX_TEAMS_TRACKED_THREAD_REFRESHES}) reached; the next run will continue`
            );
            break;
          }
          refreshed += 1;

          try {
            processedRoots.add(`${mapping.conversationId}:${rootId}`);
            for await (const page of refreshReplies({
              mapping,
              teamId: key.teamId,
              channelId: key.channelId,
              rootId,
              members,
            })) {
              yield page;
            }
            for (const page of flushReady()) yield page;
          } catch (error) {
            if (error instanceof ProviderHttpError && error.status === 404) {
              console.warn(
                `[teams] Skipping missing root ${mapping.conversationId}:${rootId}: ${error.message}`
              );
              continue;
            }
            if (error instanceof ProviderHttpError && error.status === 403) {
              permissionSkip = true;
              console.warn(
                `[teams] Skipping unreadable root ${mapping.conversationId}:${rootId}: ${error.message}`
              );
              continue;
            }
            throw error;
          }
        }
      }
    }

    // A fully permission-denied integration must fail rather than report a
    // successful run with zero messages.
    if (
      attempted > 0 &&
      succeeded === 0 &&
      permissionFailures === attempted
    ) {
      throw new ProviderHttpError(
        "Microsoft Teams denied access to every mapped conversation; " +
          "admin consent or protected-API approval is required",
        403,
        ""
      );
    }

    if (buffer.length > 0) {
      yield {
        object: "conversationMessage",
        records: buffer.splice(0, buffer.length),
      };
    }

    yield {
      object: "conversationMessage",
      records: [],
      complete: !truncated && !trackedCapHit && !permissionSkip && !standardVisibilitySkip,
    };
  },

  externalIdOf(record: RawRecord): string | undefined {
    const info = infoByRecord.get(record);
    const messageId = asString(record["messageId"]);
    const threadRootId = asString(record["threadRootId"]);
    if (info === undefined || messageId === undefined) return undefined;

    // A reply is stored with `conversationId:rootId:reply:replyId`; a root or a
    // chat message is `conversationId:messageId`.
    const externalId = asString(record["externalId"]);
    if (externalId !== undefined) return externalId;
    return `${info.mapping.conversationId}:${messageId}`;
  },

  externalRefsOf(_record: RawRecord, _object: TargetObject): ExternalRefs {
    return {};
  },

  attributionsOf(record, object, ctx) {
    if (object !== "conversationMessage") return undefined;

    const info = infoByRecord.get(record);
    if (info === undefined) return undefined;

    return buildConversationAttribution({
      mapping: info.mapping,
      authorExternal: info.authorExternal,
      ...(asString(record["authorEmail"]) === undefined
        ? {}
        : { authorEmail: asString(record["authorEmail"]) }),
      ...(ctx.knownParties === undefined
        ? {}
        : { knownParties: ctx.knownParties }),
      ...(info.conversationMembers === undefined
        ? {}
        : { conversationMembers: info.conversationMembers }),
      ...(info.deletedAt === undefined
        ? {}
        : { deletedAt: info.deletedAt }),
    });
  },
};
