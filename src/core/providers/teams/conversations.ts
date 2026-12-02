/**
 * Which Microsoft Teams conversations a user-token connection may ingest.
 *
 * The eligibility rules are the privacy boundary, so they are stated once and
 * reused by both the mapping picker and the POST that saves a mapping. The
 * picker must not trust a client-supplied kind or label, and the sync must not
 * read a conversation a human could not have chosen.
 *
 * Two surfaces qualify in v1:
 *
 *   - a **shared channel** (`membershipType === "shared"`);
 *   - a **1:1 or group chat**;
 *
 * and only when at least one human participant is external to the connection's
 * tenant (`tenantId` differs from the token's `tid`, or the member is a guest).
 * Standard and private channels are deliberately out of scope. A conversation
 * whose members cannot be resolved is not offered: fail closed rather than
 * guess.
 *
 * Associated teams are read from `/me/teamwork/associatedTeams`, not
 * `/me/joinedTeams`, so the host team of a cross-tenant shared channel is
 * included.
 */

import { communicationConfig } from "../../communication/config";
import type {
  ConversationKind,
  ConversationMemberSnapshot,
} from "../../communication/types";
import { ProviderHttpError } from "../../sync/errors";
import { asRecord, asString, type SessionContext } from "../http";
import {
  channelMembersUrl,
  channelUrl,
  chatMembersUrl,
  chatUrl,
  chatsUrl,
  fetchConversationMembers,
  associatedTeamsUrl,
  pagedGraphValues,
  parseTeamsMember,
  teamChannelsUrl,
  teamUrl,
  teamsSession,
} from "./api";

export interface TeamsConversationDescriptor {
  /** `channel:{teamId}:{channelId}` or `chat:{chatId}`. */
  conversationId: string;
  conversationKind: ConversationKind;
  label: string;
  isPrivate?: boolean;
  isMember?: boolean;
  memberCount?: number;
}

export type TeamsConversationValidation =
  | { ok: true; conversation: TeamsConversationDescriptor }
  | { ok: false; error: string };

export const DIRECT_CHAT_MEMBER_COUNT = 2;

/** How many external names a label shows before trimming. */
const LABEL_NAME_LIMIT = 3;

export type ParsedConversationKey =
  | { kind: "channel"; teamId: string; channelId: string }
  | { kind: "chat"; chatId: string };

/**
 * Parse the stored conversation id back into its provider parts.
 *
 * The format is fixed by this provider: `channel:{teamId}:{channelId}` or
 * `chat:{chatId}`. Team and channel ids are opaque Graph ids (GUIDs in
 * practice), so splitting on `:` is safe.
 */
export function parseConversationKey(
  conversationId: string
): ParsedConversationKey | undefined {
  const parts = conversationId.split(":");
  if (parts[0] === "channel" && parts.length === 3) {
    const teamId = parts[1];
    const channelId = parts[2];
    if (teamId !== undefined && teamId !== "" && channelId !== undefined && channelId !== "") {
      return { kind: "channel", teamId, channelId };
    }
  }
  if (parts[0] === "chat" && parts.length === 2) {
    const chatId = parts[1];
    if (chatId !== undefined && chatId !== "") {
      return { kind: "chat", chatId };
    }
  }
  return undefined;
}

export function channelConversationId(teamId: string, channelId: string): string {
  return `channel:${teamId}:${channelId}`;
}

export function chatConversationId(chatId: string): string {
  return `chat:${chatId}`;
}

function hasExternalMember(
  members: readonly ConversationMemberSnapshot[]
): boolean {
  return members.some((member) => member.isExternal);
}

function labelForNames(prefix: string, names: readonly string[]): string {
  if (names.length === 0) return prefix;
  const shown = names.slice(0, LABEL_NAME_LIMIT);
  const suffix =
    names.length > LABEL_NAME_LIMIT
      ? ` and ${names.length - LABEL_NAME_LIMIT} more`
      : "";
  return `${prefix} ${shown.join(", ")}${suffix}`;
}

/** One page-counter guard shared by every list call in a request. */
function makeGuard(): { guard: () => boolean } {
  const maxPages = communicationConfig().maxPages;
  let pages = 0;
  return {
    guard: () => {
      pages += 1;
      return pages > maxPages;
    },
  };
}

function isUnreadable(error: unknown): boolean {
  return (
    error instanceof ProviderHttpError &&
    (error.status === 403 || error.status === 404)
  );
}

function memberNames(
  members: readonly ConversationMemberSnapshot[]
): string[] {
  return members
    .filter((member) => member.isExternal && member.name !== undefined)
    .map((member) => member.name as string);
}

async function channelDescriptor(
  ctx: SessionContext,
  args: {
    teamId: string;
    channelId: string;
    channelName: string;
    teamName?: string;
    tenantId?: string;
    guard: () => boolean;
  }
): Promise<TeamsConversationDescriptor | undefined> {
  const session = teamsSession(ctx);
  const members = await fetchConversationMembers(
    session,
    channelMembersUrl(args.teamId, args.channelId),
    { ...(args.tenantId === undefined ? {} : { tenantId: args.tenantId }), guard: args.guard }
  );
  // `undefined` is a failed lookup. Do not offer a conversation that cannot be
  // proved external.
  if (members === undefined || !hasExternalMember(members)) return undefined;

  const prefix =
    args.teamName === undefined || args.teamName === ""
      ? args.channelName
      : `${args.teamName} / ${args.channelName}`;

  return {
    conversationId: channelConversationId(args.teamId, args.channelId),
    conversationKind: "shared_channel",
    label: prefix,
    isMember: true,
    memberCount: members.length,
  };
}

async function chatDescriptor(
  ctx: SessionContext,
  args: {
    chatId: string;
    chatType: string;
    topic?: string;
    tenantId?: string;
    guard: () => boolean;
  }
): Promise<TeamsConversationDescriptor | undefined> {
  const conversationKind: ConversationKind | undefined =
    args.chatType === "oneOnOne"
      ? "direct_chat"
      : args.chatType === "group"
        ? "group_chat"
        : undefined;
  // Meeting and unknownFutureValue chats are out of scope in v1.
  if (conversationKind === undefined) return undefined;

  const session = teamsSession(ctx);
  const members = await fetchConversationMembers(
    session,
    chatMembersUrl(args.chatId),
    { ...(args.tenantId === undefined ? {} : { tenantId: args.tenantId }), guard: args.guard }
  );
  if (members === undefined || !hasExternalMember(members)) return undefined;

  const names = memberNames(members);
  const label =
    args.topic !== undefined && args.topic.trim() !== ""
      ? args.topic.trim()
      : conversationKind === "direct_chat"
        ? names.length === 0
          ? "Direct chat"
          : labelForNames("Chat with", names)
        : names.length === 0
          ? "Group chat"
          : labelForNames("Group chat with", names);

  return {
    conversationId: chatConversationId(args.chatId),
    conversationKind,
    label,
    isMember: true,
    memberCount: members.length,
  };
}

/** Every conversation the connection can read and may attribute to a customer. */
export async function listEligibleConversations(
  ctx: SessionContext
): Promise<TeamsConversationDescriptor[]> {
  const session = teamsSession(ctx);
  const tenantId = ctx.metadata["tid"]?.trim();
  const counter = makeGuard();
  const found: TeamsConversationDescriptor[] = [];

  // Shared channels, including host teams of cross-tenant shared channels.
  for await (const team of pagedGraphValues(session, associatedTeamsUrl(), {
    guard: counter.guard,
  })) {
    const teamId = asString(team["id"]);
    if (teamId === undefined) continue;

    let teamName = asString(team["displayName"]);
    let channels: Record<string, unknown>[];
    try {
      channels = [];
      for await (const channel of pagedGraphValues(
        session,
        teamChannelsUrl(teamId),
        { guard: counter.guard }
      )) {
        channels.push(channel);
      }
    } catch (error) {
      // A 403 on a cross-tenant host team is skipped, not read as "internal".
      if (isUnreadable(error)) {
        console.warn(
          `[teams] Skipping team ${teamId}: ${
            error instanceof Error ? error.message : "provider rejected it"
          }`
        );
        continue;
      }
      throw error;
    }

    if (teamName === undefined) {
      try {
        const teamBody = asRecord(await session.getJson(teamUrl(teamId)));
        teamName = asString(teamBody?.["displayName"]);
      } catch (error) {
        if (!isUnreadable(error)) throw error;
      }
    }

    for (const channel of channels) {
      const channelId = asString(channel["id"]);
      const channelName = asString(channel["displayName"]);
      const membershipType = asString(channel["membershipType"]);
      if (
        channelId === undefined ||
        channelName === undefined ||
        membershipType !== "shared"
      ) {
        continue;
      }

      try {
        const descriptor = await channelDescriptor(ctx, {
          teamId,
          channelId,
          channelName,
          ...(teamName === undefined ? {} : { teamName }),
          ...(tenantId === undefined || tenantId === "" ? {} : { tenantId }),
          guard: counter.guard,
        });
        if (descriptor !== undefined) found.push(descriptor);
      } catch (error) {
        if (isUnreadable(error)) {
          console.warn(
            `[teams] Skipping channel ${channelId}: ${
              error instanceof Error ? error.message : "provider rejected it"
            }`
          );
          continue;
        }
        throw error;
      }
    }
  }

  // Flat chats. Meeting and unknown chats are filtered by the classifier.
  for await (const chat of pagedGraphValues(session, chatsUrl(), {
    guard: counter.guard,
  })) {
    const chatId = asString(chat["id"]);
    const chatType = asString(chat["chatType"]);
    if (chatId === undefined || chatType === undefined) continue;

    try {
      const descriptor = await chatDescriptor(ctx, {
        chatId,
        chatType,
        ...(asString(chat["topic"]) === undefined
          ? {}
          : { topic: asString(chat["topic"]) as string }),
        ...(tenantId === undefined || tenantId === "" ? {} : { tenantId }),
        guard: counter.guard,
      });
      if (descriptor !== undefined) found.push(descriptor);
    } catch (error) {
      if (isUnreadable(error)) {
        console.warn(
          `[teams] Skipping chat ${chatId}: ${
            error instanceof Error ? error.message : "provider rejected it"
          }`
        );
        continue;
      }
      throw error;
    }
  }

  return found.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The human member snapshot for one mapped conversation.
 *
 * Returns `undefined` when the member lookup cannot be completed. That is
 * deliberately different from an empty array: `undefined` tells the writer to
 * keep the previous snapshot, while `[]` says the conversation genuinely has no
 * human members left.
 */
export async function listConversationMembers(
  ctx: SessionContext,
  conversationId: string
): Promise<ConversationMemberSnapshot[] | undefined> {
  const key = parseConversationKey(conversationId);
  if (key === undefined) return undefined;

  const session = teamsSession(ctx);
  const tenantId = ctx.metadata["tid"]?.trim();
  const counter = makeGuard();
  const url =
    key.kind === "channel"
      ? channelMembersUrl(key.teamId, key.channelId)
      : chatMembersUrl(key.chatId);

  return fetchConversationMembers(session, url, {
    ...(tenantId === undefined || tenantId === "" ? {} : { tenantId }),
    guard: counter.guard,
  });
}

/**
 * Re-check one conversation immediately before a mapping is saved.
 *
 * The picker's list can be minutes old, and Graph can omit a channel or chat
 * that was deleted, unshared or re-keyed. The POST therefore asks the provider
 * about this exact id rather than trusting what the client last saw.
 */
export async function validateConversationForMapping(
  ctx: SessionContext,
  conversationId: string
): Promise<TeamsConversationValidation> {
  const key = parseConversationKey(conversationId);
  if (key === undefined) {
    return {
      ok: false,
      error: "This is not a Microsoft Teams conversation id.",
    };
  }

  const session = teamsSession(ctx);
  const tenantId = ctx.metadata["tid"]?.trim();
  const counter = makeGuard();

  try {
    if (key.kind === "channel") {
      const raw = asRecord(await session.getJson(channelUrl(key.teamId, key.channelId)));
      if (raw === undefined) {
        return { ok: false, error: "Microsoft Teams returned no channel details" };
      }
      if (asString(raw["membershipType"]) !== "shared") {
        return {
          ok: false,
          error: "Only shared channels are eligible in this version.",
        };
      }

      const channelName = asString(raw["displayName"]);
      if (channelName === undefined) {
        return { ok: false, error: "Microsoft Teams returned no channel name" };
      }

      let teamName: string | undefined;
      try {
        const team = asRecord(await session.getJson(teamUrl(key.teamId)));
        teamName = asString(team?.["displayName"]);
      } catch (error) {
        if (!isUnreadable(error)) throw error;
      }

      const descriptor = await channelDescriptor(ctx, {
        teamId: key.teamId,
        channelId: key.channelId,
        channelName,
        ...(teamName === undefined ? {} : { teamName }),
        ...(tenantId === undefined || tenantId === "" ? {} : { tenantId }),
        guard: counter.guard,
      });
      return descriptor === undefined
        ? {
            ok: false,
            error:
              "This conversation is not eligible: it is not a shared channel with an external person.",
          }
        : { ok: true, conversation: descriptor };
    }

    const raw = asRecord(await session.getJson(chatUrl(key.chatId)));
    if (raw === undefined) {
      return { ok: false, error: "Microsoft Teams returned no chat details" };
    }
    const chatType = asString(raw["chatType"]);
    if (chatType === undefined) {
      return { ok: false, error: "Microsoft Teams returned no chat type" };
    }

    const descriptor = await chatDescriptor(ctx, {
      chatId: key.chatId,
      chatType,
      ...(asString(raw["topic"]) === undefined
        ? {}
        : { topic: asString(raw["topic"]) as string }),
      ...(tenantId === undefined || tenantId === "" ? {} : { tenantId }),
      guard: counter.guard,
    });
    return descriptor === undefined
      ? {
          ok: false,
          error:
            "This conversation is not eligible: it must be a 1:1 or group chat with an external person.",
        }
      : { ok: true, conversation: descriptor };
  } catch (error) {
    if (error instanceof ProviderHttpError) {
      return {
        ok: false,
        error: `Microsoft Teams rejected this conversation: ${error.status}`,
      };
    }
    throw error;
  }
}

/** Re-exported so a test can build a member snapshot without HTTP. */
export { parseTeamsMember };
