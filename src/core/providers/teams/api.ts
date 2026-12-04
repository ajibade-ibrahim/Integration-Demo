/**
 * Microsoft Graph v1.0 transport and message parsing for Microsoft Teams.
 *
 * Delegated, user-token only. This module owns URL construction, pagination,
 * the Teams message parser, the HTML-to-text conversion, and the user cache.
 * `createProviderSession` owns the HTTP failure policy (401 refresh once, 429
 * with bounded inline retry, 5xx retryable). A Graph 403 is a non-retryable
 * `ProviderHttpError`: a reconnect cannot grant missing admin consent.
 *
 * Teams messages are not ordered by `createdDateTime`. Channel messages are
 * sorted by the last-modified time of the reply chain; chat messages support
 * `$orderby=lastModifiedDateTime` with a matching `$filter`. No caller may
 * assume ascending creation order.
 */

import type { RawRecord } from "../../types/common";
import type {
  ConversationMemberSnapshot,
} from "../../communication/types";
import { ProviderHttpError } from "../../sync/errors";
import {
  asArray,
  asRecord,
  asString,
  createProviderSession,
  type ProviderSession,
  type SessionContext,
} from "../http";

export const TEAMS_GRAPH_BASE = "https://graph.microsoft.com/v1.0";

/** Graph caps channel and chat message lists at 50 per page. */
export const TEAMS_MESSAGE_PAGE_SIZE = 50;

export const TEAMS_MESSAGE_SELECT = [
  "id",
  "replyToId",
  "createdDateTime",
  "lastModifiedDateTime",
  "deletedDateTime",
  "messageType",
  "from",
  "body",
  "subject",
  "webUrl",
].join(",");

/**
 * Keep `messageType` from collapsing to `unknownFutureValue` for known future
 * values. The header applies per request, so it is sent on every page.
 */
export const TEAMS_MESSAGE_HEADERS = {
  Prefer: "include-unknown-enum-members",
} as const;

/** Read per call so a test can point the provider at msw without a rebuild. */
export function teamsApiBase(): string {
  const configured = process.env["TEAMS_API_BASE"];
  const base =
    configured === undefined || configured.trim() === ""
      ? TEAMS_GRAPH_BASE
      : configured;
  return base.replace(/\/+$/, "");
}

export function graphUrl(path: string): string {
  return `${teamsApiBase()}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Associated teams, including host teams of shared channels.
 *
 * The `associatedTeamInfo` list endpoint does not support OData query
 * parameters, so this request sends no `$select`. The response is small and the
 * three fields this provider reads (`id`, `displayName`, `tenantId`) are
 * returned unconditionally.
 */
export function associatedTeamsUrl(): string {
  return graphUrl("/me/teamwork/associatedTeams");
}

export function teamUrl(teamId: string): string {
  return graphUrl(
    `/teams/${encodeURIComponent(teamId)}?$select=id,displayName,visibility`
  );
}

export function channelUrl(teamId: string, channelId: string): string {
  return graphUrl(
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(
      channelId
    )}?$select=id,displayName,membershipType,description`
  );
}

export function chatUrl(chatId: string): string {
  return graphUrl(
    `/chats/${encodeURIComponent(chatId)}?$select=id,chatType,topic,lastUpdatedDateTime`
  );
}

/**
 * A team's channel list, optionally narrowed to one membership type.
 *
 * Graph documents `$filter=membershipType eq 'private' | 'shared'` on this
 * endpoint. Discovery reads the unfiltered list first and only falls back to a
 * filter when that list omitted a type, so the filter is a safety net rather
 * than the primary path.
 */
export function teamChannelsUrl(
  teamId: string,
  membershipType?: "private" | "shared"
): string {
  const filter =
    membershipType === undefined
      ? ""
      : `&$filter=${encodeURIComponent(
          `membershipType eq '${membershipType}'`
        )}`;
  return graphUrl(
    `/teams/${encodeURIComponent(
      teamId
    )}/channels?$select=id,displayName,membershipType,description${filter}`
  );
}

/**
 * Channel membership URL.
 *
 * `allMembers` adds indirect cross-tenant members and is required for shared and
 * standard channels. Private channels have only direct members, so they use the
 * documented `/members` endpoint. Standard channels in public teams are never
 * offered; the endpoint choice is still `/allMembers` when one is validated.
 *
 * Do not send `$select` here. The collection is typed as `conversationMember`,
 * while `userId`, `email`, and `tenantId` belong to the derived
 * `aadUserConversationMember`; selecting them makes Graph return
 * “Could not find a property named 'userId' on type
 * 'microsoft.graph.conversationMember'.” Read the full objects instead.
 * `allMembers` also documents only `$filter` and `$select`, so it gets no
 * `$top`; both endpoints follow `@odata.nextLink`.
 */
export function channelMembersUrl(
  teamId: string,
  channelId: string,
  options: { direct?: boolean } = {}
): string {
  const direct = options.direct === true;
  const endpoint = direct ? "members" : "allMembers";
  const query = direct ? "?$top=100" : "";
  return graphUrl(
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(
      channelId
    )}/${endpoint}${query}`
  );
}

export function chatsUrl(): string {
  return graphUrl(
    "/me/chats?$select=id,chatType,topic,lastUpdatedDateTime"
  );
}

export function chatMembersUrl(chatId: string): string {
  // Same `conversationMember` projection rule as channel members: no `$select`.
  return graphUrl(
    `/chats/${encodeURIComponent(chatId)}/members?$top=100`
  );
}

export function channelMessagesUrl(
  teamId: string,
  channelId: string,
  options: { top?: number } = {}
): string {
  const top = Math.min(options.top ?? TEAMS_MESSAGE_PAGE_SIZE, TEAMS_MESSAGE_PAGE_SIZE);
  return graphUrl(
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(
      channelId
    )}/messages?$top=${top}&$select=${encodeURIComponent(TEAMS_MESSAGE_SELECT)}`
  );
}

export function channelRepliesUrl(
  teamId: string,
  channelId: string,
  messageId: string,
  options: { top?: number } = {}
): string {
  const top = Math.min(options.top ?? TEAMS_MESSAGE_PAGE_SIZE, TEAMS_MESSAGE_PAGE_SIZE);
  return graphUrl(
    `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(
      channelId
    )}/messages/${encodeURIComponent(
      messageId
    )}/replies?$top=${top}&$select=${encodeURIComponent(TEAMS_MESSAGE_SELECT)}`
  );
}

export function chatMessagesUrl(
  chatId: string,
  options: { top?: number; overlapStart?: Date } = {}
): string {
  const top = Math.min(options.top ?? TEAMS_MESSAGE_PAGE_SIZE, TEAMS_MESSAGE_PAGE_SIZE);
  const parts = [
    `$top=${top}`,
    `$select=${encodeURIComponent(TEAMS_MESSAGE_SELECT)}`,
    "$orderby=lastModifiedDateTime%20desc",
  ];
  // Graph honours a message `$filter` only when `$orderby` names the same
  // property, which is why the two are built together here.
  if (options.overlapStart !== undefined) {
    parts.push(
      `$filter=${encodeURIComponent(
        `lastModifiedDateTime ge ${options.overlapStart.toISOString()}`
      )}`
    );
  }
  return graphUrl(`/chats/${encodeURIComponent(chatId)}/messages?${parts.join("&")}`);
}

export function userIdUrl(userId: string): string {
  return graphUrl(
    `/users/${encodeURIComponent(userId)}?$select=id,displayName,mail,userPrincipalName,userType`
  );
}

export function meUrl(): string {
  return graphUrl("/me?$select=id,displayName,mail,userPrincipalName,userType");
}

/**
 * Page every `value` item under `@odata.nextLink`.
 *
 * `maxPages` is the shared run guard; reaching it sets the caller's truncation
 * flag. A repeated link is treated as the end of the list rather than a loop.
 */
export async function* pagedGraphValues(
  session: ProviderSession,
  initialUrl: string,
  options: {
    headers?: Record<string, string>;
    guard: () => boolean;
  }
): AsyncGenerator<Record<string, unknown>> {
  let url: string | undefined = initialUrl;
  const visited = new Set<string>();

  while (url !== undefined) {
    if (options.guard()) return;
    if (visited.has(url)) return;
    visited.add(url);

    const body = await session.getJson(
      url,
      options.headers === undefined ? {} : { headers: options.headers }
    );
    const page = asRecord(body);
    if (page === undefined) {
      throw new Error("Microsoft Graph returned a non-object page");
    }

    for (const item of asArray(page["value"])) {
      const raw = asRecord(item);
      if (raw !== undefined) yield raw;
    }

    url = asString(page["@odata.nextLink"]);
  }
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

export interface TeamsMember {
  providerUserId: string;
  name?: string;
  email?: string;
  tenantId?: string;
  isExternal: boolean;
}

/** The Teams conversation role that marks a guest, where Graph states one. */
function rolesOf(raw: Record<string, unknown>): string[] {
  return asArray(raw["roles"])
    .map((role) => asString(role)?.toLowerCase())
    .filter((role): role is string => role !== undefined);
}

/**
 * Turn one Graph conversation member into the stored snapshot shape.
 *
 * Only AAD user members are people. Teams' bots and anonymous members are not
 * customer contacts, and a member without a `userId` cannot be attributed.
 */
export function parseTeamsMember(
  raw: Record<string, unknown>,
  args: { tenantId?: string }
): TeamsMember | undefined {
  const providerUserId = asString(raw["userId"]);
  if (providerUserId === undefined) return undefined;

  const tenantId = asString(raw["tenantId"])?.trim();
  const roles = rolesOf(raw);
  const isGuest = roles.includes("guest");
  const isExternal =
    isGuest ||
    (tenantId !== undefined &&
      tenantId !== "" &&
      args.tenantId !== undefined &&
      args.tenantId !== "" &&
      tenantId !== args.tenantId);

  return {
    providerUserId,
    ...(asString(raw["displayName"]) === undefined
      ? {}
      : { name: asString(raw["displayName"]) }),
    ...(asString(raw["email"]) === undefined
      ? {}
      : { email: asString(raw["email"]) }),
    ...(tenantId === undefined ? {} : { tenantId }),
    isExternal,
  };
}

/**
 * The human-member snapshot, or `undefined` when the lookup failed.
 *
 * `resolveGuest` is for private and private-team standard channels, where Graph
 * can return a guest member without the `guest` role or a usable `tenantId`. In
 * that case the directory user type is the remaining authoritative signal: a
 * `Guest` user is external even when the conversation-member payload does not say
 * so. The lookup is per member and is skipped as soon as the member is already
 * known external; failures leave the member as not external rather than
 * discarding the whole list.
 */
export async function fetchConversationMembers(
  session: ProviderSession,
  url: string,
  args: { tenantId?: string; guard: () => boolean; resolveGuest?: boolean }
): Promise<ConversationMemberSnapshot[] | undefined> {
  try {
    const snapshot: ConversationMemberSnapshot[] = [];
    const users =
      args.resolveGuest === true ? TeamsUserCache.create(session) : undefined;
    let rawCount = 0;
    let userTypeChecked = 0;
    let userTypeResolved = 0;
    let userTypeGuests = 0;
    let truncated = false;
    const guard = (): boolean => {
      if (args.guard()) {
        truncated = true;
        return true;
      }
      return false;
    };

    for await (const raw of pagedGraphValues(session, url, { guard })) {
      rawCount += 1;
      const member = parseTeamsMember(raw, { tenantId: args.tenantId });
      if (member === undefined) continue;

      let isExternal = member.isExternal;
      if (!isExternal && users !== undefined) {
        userTypeChecked += 1;
        const user = await users.get(member.providerUserId);
        if (user !== undefined) {
          userTypeResolved += 1;
          if (asString(user["userType"])?.toLowerCase() === "guest") {
            userTypeGuests += 1;
            isExternal = true;
          }
        }
      }

      snapshot.push({
        providerUserId: member.providerUserId,
        ...(member.name === undefined ? {} : { name: member.name }),
        ...(member.email === undefined ? {} : { email: member.email }),
        isExternal,
      });
    }

    // Anonymous shape summary for the one case that is otherwise opaque: a
    // private/standard channel member list was readable but produced no external
    // member. It says whether entries were skipped, whether type lookups
    // resolved, and whether any resolved as Guest; it never carries ids, names,
    // or content.
    if (
      args.resolveGuest === true &&
      !truncated &&
      rawCount > 0 &&
      !snapshot.some((member) => member.isExternal)
    ) {
      console.warn(
        `[teams] member lookup { raw: ${rawCount}, parsed: ${snapshot.length}, skipped: ${rawCount - snapshot.length}, userTypeChecked: ${userTypeChecked}, userTypeResolved: ${userTypeResolved}, userTypeGuests: ${userTypeGuests}, external: 0 }`
      );
    }

    // A partial member list must not replace the stored snapshot: the writer
    // would delete every member it did not see.
    return truncated ? undefined : snapshot;
  } catch (error) {
    // A conversation the token can no longer read is a per-conversation gap,
    // not a failed sync or save. Auth and transport errors keep their meaning:
    // returning `undefined` for a 401/5xx would look like "no members" and let
    // a dead credential report a successful empty run.
    if (
      error instanceof ProviderHttpError &&
      (error.status === 403 || error.status === 404)
    ) {
      return undefined;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface ParsedTeamsMessage {
  record: RawRecord;
  /**
   * The provider's tombstone, exposed separately so it travels through the
   * attribution rather than the editable field mapping.
   */
  deletedAt?: string;
}

function fromUser(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const from = asRecord(raw["from"]);
  if (from === undefined) return undefined;
  // A bot or application author is never a customer's person.
  if (asRecord(from["application"]) !== undefined) return undefined;
  return asRecord(from["user"]);
}

function bodyTextOf(raw: Record<string, unknown>): string | undefined {
  const body = asRecord(raw["body"]);
  const content = asString(body?.["content"]);
  if (content === undefined) return undefined;

  const contentType = asString(body?.["contentType"])?.toLowerCase();
  if (contentType === "html") return htmlToText(content);
  return content.trim() === "" ? undefined : content;
}

/** First line, collapsed, capped for the list view. */
export function snippetOf(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed === "") return undefined;
  return collapsed.length <= 200 ? collapsed : `${collapsed.slice(0, 197)}...`;
}

/**
 * Whether this Graph message is a real human message.
 *
 * System events (`messageType` not `message`), event messages, and messages
 * with no human author are skipped. A tombstone is the exception: Graph may omit
 * the author on a deleted message, and the writer only updates an existing row.
 */
export function isIngestibleTeamsMessage(raw: Record<string, unknown>): boolean {
  const messageType = asString(raw["messageType"]);
  if (messageType !== undefined && messageType !== "message") return false;
  return fromUser(raw) !== undefined;
}

/**
 * Parse one Graph message. Conversation identity, direction and attribution are
 * the handler's business and are added to the returned record there.
 */
export function parseTeamsMessage(raw: Record<string, unknown>): ParsedTeamsMessage | undefined {
  const messageId = asString(raw["id"]);
  if (messageId === undefined) return undefined;

  // System events, call events and unknown future values are not communication.
  // A deletion tombstone may omit the type, so it is not filtered here.
  const messageType = asString(raw["messageType"]);
  if (
    messageType !== undefined &&
    messageType !== "message" &&
    asString(raw["deletedDateTime"]) === undefined
  ) {
    return undefined;
  }

  const created = asString(raw["createdDateTime"]);
  const modified = asString(raw["lastModifiedDateTime"]);
  const deletedAt = asString(raw["deletedDateTime"]);

  const author = fromUser(raw);
  const authorId = asString(author?.["id"]);

  // A non-deleted message without a usable author is not attributable.
  if (deletedAt === undefined && authorId === undefined) return undefined;
  if (created === undefined && deletedAt === undefined) return undefined;

  const text = bodyTextOf(raw);
  const snippet = snippetOf(text);
  const authorName = asString(author?.["displayName"]);

  const record: RawRecord = {
    messageId,
    ...(authorId === undefined ? {} : { authorId }),
    ...(authorName === undefined ? {} : { authorName }),
    ...(text === undefined ? {} : { bodyText: text }),
    ...(snippet === undefined ? {} : { snippet }),
    sentAtIso: created ?? deletedAt,
    ...(modified === undefined ? {} : { modifiedAtIso: modified }),
  };

  return {
    record,
    ...(deletedAt === undefined ? {} : { deletedAt }),
  };
}

/**
 * Resolve author facts with the conversation's member snapshot as a fallback.
 *
 * An external author frequently cannot be read from `/users/{id}` — the token
 * may not have directory access to another tenant — but `allMembers` already
 * returned their name, email and tenant. Falling back there keeps a real
 * message rather than dropping it.
 */
export class TeamsUserCache {
  private readonly users = new Map<string, Record<string, unknown>>();
  private readonly missing = new Set<string>();

  private constructor(private readonly session: ProviderSession) {}

  static create(session: ProviderSession): TeamsUserCache {
    return new TeamsUserCache(session);
  }

  async get(userId: string): Promise<Record<string, unknown> | undefined> {
    const cached = this.users.get(userId);
    if (cached !== undefined) return cached;
    if (this.missing.has(userId)) return undefined;

    try {
      const body = asRecord(await this.session.getJson(userIdUrl(userId)));
      if (body === undefined) {
        this.missing.add(userId);
        return undefined;
      }
      this.users.set(userId, body);
      return body;
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        this.missing.add(userId);
        return undefined;
      }
      throw error;
    }
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  eacute: "é",
  ndash: "-",
  mdash: "-",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  hellip: "...",
};

function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    }
  );
}

/**
 * Best-effort HTML to plain text for Teams message bodies.
 *
 * No rendering path exists, so this is not a sanitizer and must never be used
 * to produce HTML. It covers the tags Graph emits: paragraphs and breaks, list
 * and table rows, `<at>` mentions (the tag is stripped and its text kept), and
 * links (the link text is kept).
 */
export function htmlToText(html: string): string {
  let text = html.replace(/<\s*br\s*\/?\s*>/gi, "\n");
  text = text.replace(/<\s*hr[^>]*>/gi, "\n");
  text = text.replace(
    /<\s*\/\s*(p|div|li|tr|h[1-6]|blockquote|table|ul|ol|section|article)\s*>/gi,
    "\n"
  );
  text = text.replace(/<\s*\/\s*(td|th)\s*>/gi, " ");
  text = text.replace(/<[^>]*>/g, "");
  text = decodeEntities(text);
  text = text.replace(/\r\n?/g, "\n");
  text = text.replace(/[ \t\f\v]+/g, " ");
  text = text.replace(/ *\n */g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

/** Open one session bound to the sync context. */
export function teamsSession(ctx: SessionContext): ProviderSession {
  return createProviderSession(ctx, "Microsoft Teams");
}
