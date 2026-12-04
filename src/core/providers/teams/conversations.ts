/**
 * Which Microsoft Teams conversations a user-token connection may ingest.
 *
 * The eligibility rules are the privacy boundary, so they are stated once and
 * reused by both the mapping picker and the POST that saves a mapping. The
 * picker must not trust a client-supplied kind or label, and the sync must not
 * read a conversation a human could not have chosen.
 *
 * Three surfaces qualify in v1:
 *
 *   - a **shared channel** (`membershipType === "shared"`);
 *   - a **private channel** (`membershipType === "private"`) the authorizing
 *     user is a member of;
 *   - a **standard channel** (`membershipType === "standard"`) whose parent team
 *     is private and which has an external member;
 *   - a **1:1 or group chat**;
 *
 * and only when at least one human participant is external to the connection's
 * tenant (`tenantId` differs from the token's `tid`, or the member is a guest).
 * A standard channel in a public (or `hiddenMembership`) team is never offered.
 * A conversation whose members cannot be resolved is not offered: fail closed
 * rather than guess.
 *
 * Shared and standard channels use `/allMembers`, which adds indirect
 * cross-tenant members; private channels have only direct members and use
 * `/members`.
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
import {
  asRecord,
  asString,
  type ProviderSession,
  type SessionContext,
} from "../http";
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
 * `chat:{chatId}`. Parse by prefix, not by splitting the whole id: Graph chat
 * ids contain `:` and `@` (for example `19:...@thread.v2`), so a chat id must
 * be taken as the whole remainder after `chat:`. Team and channel ids are
 * GUIDs in practice, but the channel form still splits at the first separator
 * after the prefix so a malformed id cannot smuggle extra parts.
 */
export function parseConversationKey(
  conversationId: string
): ParsedConversationKey | undefined {
  const CHANNEL_PREFIX = "channel:";
  const CHAT_PREFIX = "chat:";

  if (conversationId.startsWith(CHANNEL_PREFIX)) {
    const remainder = conversationId.slice(CHANNEL_PREFIX.length);
    const separator = remainder.indexOf(":");
    if (separator <= 0) return undefined;
    const teamId = remainder.slice(0, separator);
    const channelId = remainder.slice(separator + 1);
    if (teamId === "" || channelId === "") return undefined;
    return { kind: "channel", teamId, channelId };
  }

  if (conversationId.startsWith(CHAT_PREFIX)) {
    const chatId = conversationId.slice(CHAT_PREFIX.length);
    if (chatId === "") return undefined;
    return { kind: "chat", chatId };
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

/**
 * Local counters for one discovery pass.
 *
 * They exist only to make an empty picker diagnosable: a 403 that is skipped
 * on purpose must be distinguishable from "everything was readable and nothing
 * matched the external-member rule." Values are anonymous counts, never ids.
 */
interface DiscoveryStats {
  teams: number;
  rawChannels: number;
  standard: number;
  private: number;
  shared: number;
  unknownType: number;
  missingFields: number;
  channels: number;
  rawChats: number;
  chats: number;
  denied: number;
  ineligible: number;
}

function emptyDiscoveryStats(): DiscoveryStats {
  return {
    teams: 0,
    rawChannels: 0,
    standard: 0,
    private: 0,
    shared: 0,
    unknownType: 0,
    missingFields: 0,
    channels: 0,
    rawChats: 0,
    chats: 0,
    denied: 0,
    ineligible: 0,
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

interface TeamChannel {
  channelId: string;
  channelName?: string;
  membershipType?: string;
}

async function listChannelObjects(
  session: ProviderSession,
  url: string,
  guard: () => boolean
): Promise<Record<string, unknown>[]> {
  const channels: Record<string, unknown>[] = [];
  for await (const channel of pagedGraphValues(session, url, { guard })) {
    channels.push(channel);
  }
  return channels;
}

/**
 * Merge the unfiltered channel list with the per-type filtered lists.
 *
 * The unfiltered list is authoritative when it includes the type. The filters
 * exist only to cover Graph omitting private or shared channels from the
 * unfiltered response; a filter that Graph rejects with 400 is ignored, and a
 * denied filter counts as one denied request. Results are unioned by id so a
 * channel repeated in both responses is examined once.
 */
async function collectTeamChannels(
  session: ProviderSession,
  teamId: string,
  guard: () => boolean,
  stats: DiscoveryStats
): Promise<TeamChannel[]> {
  const unfiltered = await listChannelObjects(
    session,
    teamChannelsUrl(teamId),
    guard
  );

  const byId = new Map<string, Record<string, unknown>>();
  for (const channel of unfiltered) {
    const channelId = asString(channel["id"]);
    if (channelId === undefined) {
      stats.missingFields += 1;
      continue;
    }
    byId.set(channelId, channel);
  }

  // Only request a type the unfiltered read did not already produce.
  const listedTypes = new Set<string>();
  for (const channel of unfiltered) {
    const membershipType = asString(channel["membershipType"]);
    if (membershipType !== undefined) listedTypes.add(membershipType);
  }

  const mergeFiltered = async (
    membershipType: "private" | "shared"
  ): Promise<void> => {
    let filtered: Record<string, unknown>[];
    try {
      filtered = await listChannelObjects(
        session,
        teamChannelsUrl(teamId, membershipType),
        guard
      );
    } catch (error) {
      // An unsupported filter is not a failure: the unfiltered list is already
      // in hand and is the documented primary path.
      if (error instanceof ProviderHttpError && error.status === 400) return;
      if (isUnreadable(error)) {
        stats.denied += 1;
        return;
      }
      throw error;
    }

    for (const channel of filtered) {
      const channelId = asString(channel["id"]);
      if (channelId === undefined) {
        stats.missingFields += 1;
        continue;
      }
      const existing = byId.get(channelId);
      // A filtered entry may supply the field the unfiltered entry lacked.
      byId.set(
        channelId,
        existing === undefined ? channel : { ...existing, ...channel }
      );
    }
  };

  if (!listedTypes.has("private")) await mergeFiltered("private");
  if (!listedTypes.has("shared")) await mergeFiltered("shared");

  // Count every unique object before field validation so a field-level skip
  // cannot masquerade as "Graph returned no channels."
  stats.rawChannels += byId.size;

  const resolved: TeamChannel[] = [];
  for (const [channelId, listed] of byId) {
    let channelName = asString(listed["displayName"]);
    let membershipType = asString(listed["membershipType"]);

    // Fetch the detail once when the list projection is incomplete. A denied
    // detail lookup is counted and skipped, never guessed into a type.
    if (channelName === undefined || membershipType === undefined) {
      let detail: Record<string, unknown> | undefined;
      try {
        detail = asRecord(await session.getJson(channelUrl(teamId, channelId)));
      } catch (error) {
        if (isUnreadable(error)) {
          stats.denied += 1;
          continue;
        }
        throw error;
      }
      if (detail !== undefined) {
        channelName ??= asString(detail["displayName"]);
        membershipType ??= asString(detail["membershipType"]);
      }
    }

    if (channelName === undefined) stats.missingFields += 1;

    if (membershipType === "private") stats.private += 1;
    else if (membershipType === "shared") stats.shared += 1;
    else if (membershipType === "standard") stats.standard += 1;
    else stats.unknownType += 1;

    if (
      channelName !== undefined &&
      (membershipType === "shared" ||
        membershipType === "private" ||
        membershipType === "standard")
    ) {
      resolved.push({ channelId, channelName, membershipType });
    }
  }

  return resolved;
}

async function channelDescriptor(
  ctx: SessionContext,
  args: {
    teamId: string;
    channelId: string;
    channelName: string;
    membershipType: string;
    teamName?: string;
    tenantId?: string;
    guard: () => boolean;
    stats: DiscoveryStats;
  }
): Promise<TeamsConversationDescriptor | undefined> {
  args.stats.channels += 1;
  const isPrivate = args.membershipType === "private";
  const isStandard = args.membershipType === "standard";
  const conversationKind: ConversationKind = isPrivate
    ? "private_channel"
    : isStandard
      ? "standard_channel"
      : "shared_channel";
  const session = teamsSession(ctx);
  const members = await fetchConversationMembers(
    session,
    channelMembersUrl(args.teamId, args.channelId, { direct: isPrivate }),
    {
      ...(args.tenantId === undefined ? {} : { tenantId: args.tenantId }),
      guard: args.guard,
      ...(isPrivate || isStandard ? { resolveGuest: true } : {}),
    }
  );
  // `undefined` is a failed lookup. Do not offer a conversation that cannot be
  // proved external, but count it as denied rather than ineligible: the reader
  // never saw a member list to classify.
  if (members === undefined) {
    args.stats.denied += 1;
    return undefined;
  }
  if (!hasExternalMember(members)) {
    args.stats.ineligible += 1;
    return undefined;
  }

  const prefix =
    args.teamName === undefined || args.teamName === ""
      ? args.channelName
      : `${args.teamName} / ${args.channelName}`;

  return {
    conversationId: channelConversationId(args.teamId, args.channelId),
    conversationKind,
    label: prefix,
    ...(isPrivate ? { isPrivate: true } : {}),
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
    stats: DiscoveryStats;
  }
): Promise<TeamsConversationDescriptor | undefined> {
  args.stats.chats += 1;
  const conversationKind: ConversationKind | undefined =
    args.chatType === "oneOnOne"
      ? "direct_chat"
      : args.chatType === "group"
        ? "group_chat"
        : undefined;
  // Meeting and unknownFutureValue chats are out of scope in v1. They were
  // examined, so they count as ineligible rather than unreadable.
  if (conversationKind === undefined) {
    args.stats.ineligible += 1;
    return undefined;
  }

  const session = teamsSession(ctx);
  const members = await fetchConversationMembers(
    session,
    chatMembersUrl(args.chatId),
    { ...(args.tenantId === undefined ? {} : { tenantId: args.tenantId }), guard: args.guard }
  );
  if (members === undefined) {
    args.stats.denied += 1;
    return undefined;
  }
  if (!hasExternalMember(members)) {
    args.stats.ineligible += 1;
    return undefined;
  }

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
  const stats = emptyDiscoveryStats();
  const found: TeamsConversationDescriptor[] = [];

  // Shared and private channels, including host teams of cross-tenant shared
  // channels. Graph omits private channels the authorizing user cannot see.
  for await (const team of pagedGraphValues(session, associatedTeamsUrl(), {
    guard: counter.guard,
  })) {
    const teamId = asString(team["id"]);
    if (teamId === undefined) continue;

    let teamName = asString(team["displayName"]);
    let channels: TeamChannel[];
    try {
      channels = await collectTeamChannels(
        session,
        teamId,
        counter.guard,
        stats
      );
    } catch (error) {
      // A 403 on a cross-tenant host team is skipped, not read as "internal".
      if (isUnreadable(error)) {
        stats.denied += 1;
        console.warn(
          `[teams] Skipping team ${teamId}: ${
            error instanceof Error ? error.message : "provider rejected it"
          }`
        );
        continue;
      }
      throw error;
    }

    stats.teams += 1;

    const hasStandardChannel = channels.some(
      (channel) => channel.membershipType === "standard"
    );
    let teamVisibility: string | undefined;
    let teamDetailDenied = false;
    if (teamName === undefined || hasStandardChannel) {
      try {
        const teamBody = asRecord(await session.getJson(teamUrl(teamId)));
        teamName ??= asString(teamBody?.["displayName"]);
        teamVisibility = asString(teamBody?.["visibility"]);
      } catch (error) {
        if (!isUnreadable(error)) throw error;
        // Only standard channels depend on the parent team. A denied team read
        // is counted once and skips those channels; shared/private channels and
        // chats in the same run keep going.
        if (hasStandardChannel) {
          teamDetailDenied = true;
          stats.denied += 1;
        }
      }
    }

    for (const channel of channels) {
      const { channelId, channelName, membershipType } = channel;
      if (channelName === undefined) continue;
      if (membershipType === "standard") {
        // Standard channels are eligible only inside a private team. A missing
        // visibility fails closed; `hiddenMembership` is not `private`.
        if (teamDetailDenied || teamVisibility !== "private") continue;
      } else if (membershipType !== "shared" && membershipType !== "private") {
        continue;
      }

      try {
        const descriptor = await channelDescriptor(ctx, {
          teamId,
          channelId,
          channelName,
          membershipType,
          ...(teamName === undefined ? {} : { teamName }),
          ...(tenantId === undefined || tenantId === "" ? {} : { tenantId }),
          guard: counter.guard,
          stats,
        });
        if (descriptor !== undefined) found.push(descriptor);
      } catch (error) {
        if (isUnreadable(error)) {
          stats.denied += 1;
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
    stats.rawChats += 1;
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
        stats,
      });
      if (descriptor !== undefined) found.push(descriptor);
    } catch (error) {
      if (isUnreadable(error)) {
        stats.denied += 1;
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

  const eligible = found.length;
  // One anonymous summary line, only when it can help: an empty result or a
  // partial read. It never carries ids, labels, names, or token material.
  if (eligible === 0 || stats.denied > 0) {
    console.warn(
      `[teams] discovery { teams: ${stats.teams}, rawChannels: ${stats.rawChannels}, standard: ${stats.standard}, private: ${stats.private}, shared: ${stats.shared}, unknownType: ${stats.unknownType}, missingFields: ${stats.missingFields}, channels: ${stats.channels}, rawChats: ${stats.rawChats}, chats: ${stats.chats}, denied: ${stats.denied}, ineligible: ${stats.ineligible}, eligible: ${eligible} }`
    );
  }
  // Only a total denial is actionable. A partial read returns the rows that did
  // work and leaves the warning in the log.
  if (eligible === 0 && stats.denied > 0) {
    throw new Error(
      `Microsoft Teams denied ${stats.denied} discovery request(s). Verify tenant-wide admin consent for Channel.ReadBasic.All, ChannelMember.Read.All, and Chat.Read, and confirm TEAMS_CLIENT_ID matches the consented app.`
    );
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
  conversationId: string,
  conversationKind?: ConversationKind
): Promise<ConversationMemberSnapshot[] | undefined> {
  const key = parseConversationKey(conversationId);
  if (key === undefined) return undefined;

  const session = teamsSession(ctx);
  const tenantId = ctx.metadata["tid"]?.trim();
  const counter = makeGuard();
  const isPrivate = conversationKind === "private_channel";
  const isStandard = conversationKind === "standard_channel";
  const url =
    key.kind === "channel"
      ? // Private channels have direct members only; standard and shared
        // channels use `allMembers`. Unknown kinds default to `allMembers`,
        // which is the backward-compatible shared path.
        channelMembersUrl(key.teamId, key.channelId, { direct: isPrivate })
      : chatMembersUrl(key.chatId);

  return fetchConversationMembers(session, url, {
    ...(tenantId === undefined || tenantId === "" ? {} : { tenantId }),
    guard: counter.guard,
    ...(isPrivate || isStandard ? { resolveGuest: true } : {}),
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
  // Validation is one conversation, so the discovery counters are throwaway.
  const stats = emptyDiscoveryStats();

  try {
    if (key.kind === "channel") {
      const raw = asRecord(await session.getJson(channelUrl(key.teamId, key.channelId)));
      if (raw === undefined) {
        return { ok: false, error: "Microsoft Teams returned no channel details" };
      }
      const membershipType = asString(raw["membershipType"]);
      const isStandard = membershipType === "standard";
      if (
        membershipType !== "shared" &&
        membershipType !== "private" &&
        !isStandard
      ) {
        return {
          ok: false,
          error:
            "Only shared, private, and private-team standard channels are eligible in this version.",
        };
      }

      const channelName = asString(raw["displayName"]);
      if (channelName === undefined) {
        return { ok: false, error: "Microsoft Teams returned no channel name" };
      }

      let teamName: string | undefined;
      let teamVisibility: string | undefined;
      try {
        const team = asRecord(await session.getJson(teamUrl(key.teamId)));
        teamName = asString(team?.["displayName"]);
        teamVisibility = asString(team?.["visibility"]);
      } catch (error) {
        if (!isUnreadable(error)) throw error;
        // A denied team read only rejects a standard channel; a shared or
        // private channel does not depend on the parent team's visibility.
        if (isStandard) {
          return {
            ok: false,
            error:
              "Microsoft Teams could not confirm this standard channel's team is private.",
          };
        }
      }

      if (isStandard && teamVisibility !== "private") {
        return {
          ok: false,
          error:
            "Standard channels are eligible only inside a private team.",
        };
      }

      const descriptor = await channelDescriptor(ctx, {
        teamId: key.teamId,
        channelId: key.channelId,
        channelName,
        membershipType,
        ...(teamName === undefined ? {} : { teamName }),
        ...(tenantId === undefined || tenantId === "" ? {} : { tenantId }),
        guard: counter.guard,
        stats,
      });
      return descriptor === undefined
        ? {
            ok: false,
            error: isStandard
              ? "This conversation is not eligible: a standard channel needs a private parent team and an external person."
              : "This conversation is not eligible: it is not a shared or private channel with an external person.",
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
      stats,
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
