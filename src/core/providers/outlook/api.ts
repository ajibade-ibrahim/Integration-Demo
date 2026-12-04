/**
 * Microsoft Graph v1.0 specifics for the Outlook provider.
 *
 * Everything here is transport-independent: URL construction, the message
 * parser, the HTML-to-text fallback, id-token decoding, and the scope
 * canonicalizer. The handler only wires these to `createProviderSession`.
 *
 * Graph returns ids as opaque strings that can change when a message moves
 * between folders unless every request carries `Prefer: IdType="ImmutableId"`.
 * That header is per request, so the handler sends it on `@odata.nextLink`
 * pages too rather than once at the start of a list.
 */

import type { RawRecord } from "../../types/common";
import { asArray, asRecord, asString } from "../http";

export const OUTLOOK_GRAPH_BASE = "https://graph.microsoft.com/v1.0";

/** Fields requested for the metadata-only list pass. */
export const OUTLOOK_MESSAGE_SELECT = [
  "id",
  "conversationId",
  "from",
  "toRecipients",
  "ccRecipients",
  "subject",
  "bodyPreview",
  "sentDateTime",
  "receivedDateTime",
  "parentFolderId",
  "isDraft",
].join(",");

/** Fields requested when walking mail folders. `wellKnownName` does not exist. */
export const OUTLOOK_FOLDER_SELECT = "id";

export const OUTLOOK_IMMUTABLE_HEADER = {
  Prefer: 'IdType="ImmutableId"',
} as const;

export const OUTLOOK_BODY_HEADERS = {
  Prefer: 'IdType="ImmutableId", outlook.body-content-type="html"',
} as const;

/** Read per call so a test can point the provider at msw without a rebuild. */
export function outlookApiBase(): string {
  const configured = process.env["OUTLOOK_API_BASE"];
  const base =
    configured === undefined || configured.trim() === ""
      ? OUTLOOK_GRAPH_BASE
      : configured;
  return base.replace(/\/+$/, "");
}

interface ListOptions {
  select?: string;
  top?: number;
  filter?: string;
}

function queryString(options: ListOptions): string {
  const parts: string[] = [];
  if (options.select !== undefined) {
    parts.push(`$select=${encodeURIComponent(options.select)}`);
  }
  if (options.top !== undefined) parts.push(`$top=${options.top}`);
  if (options.filter !== undefined) {
    parts.push(`$filter=${encodeURIComponent(options.filter)}`);
  }
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

export function meUrl(options: { select?: string } = {}): string {
  return `${outlookApiBase()}/me${
    options.select === undefined
      ? ""
      : `?$select=${encodeURIComponent(options.select)}`
  }`;
}

export function messagesListUrl(options: ListOptions = {}): string {
  return `${outlookApiBase()}/me/messages${queryString(options)}`;
}

export function messageGetUrl(
  id: string,
  options: { select?: string } = {}
): string {
  return `${outlookApiBase()}/me/messages/${encodeURIComponent(id)}${
    options.select === undefined
      ? ""
      : `?$select=${encodeURIComponent(options.select)}`
  }`;
}

/**
 * Address one of Graph's locale-invariant well-known folders by path segment.
 *
 * `mailFolder` has no `wellKnownName` property in v1.0, so asking for it in
 * `$select` is a 400; the path segment is the supported mechanism. The names
 * (`sentitems`, `junkemail`, `deleteditems`) are fixed literals, not user input.
 */
export function wellKnownFolderUrl(
  name: string,
  options: ListOptions = {}
): string {
  return `${outlookApiBase()}/me/mailFolders/${encodeURIComponent(
    name
  )}${queryString(options)}`;
}

export function folderMessagesListUrl(
  folderId: string,
  options: ListOptions = {}
): string {
  return `${outlookApiBase()}/me/mailFolders/${encodeURIComponent(
    folderId
  )}/messages${queryString(options)}`;
}

export function childFoldersListUrl(
  folderId: string,
  options: ListOptions = {}
): string {
  return `${outlookApiBase()}/me/mailFolders/${encodeURIComponent(
    folderId
  )}/childFolders${queryString(options)}`;
}

export function buildMessagesFilter(windowStart: Date): string {
  return `receivedDateTime ge ${windowStart.toISOString()}`;
}

export function buildSentItemsFilter(windowStart: Date): string {
  return `sentDateTime ge ${windowStart.toISOString()}`;
}

// ---------------------------------------------------------------------------
// Message parsing
// ---------------------------------------------------------------------------

interface GraphEmailAddress {
  address?: string;
  name?: string;
}

function emailAddressOf(value: unknown): GraphEmailAddress | undefined {
  const entry = asRecord(value);
  if (entry === undefined) return undefined;
  const emailAddress = asRecord(entry["emailAddress"]);
  if (emailAddress === undefined) return undefined;

  const address = asString(emailAddress["address"]);
  const name = asString(emailAddress["name"]);
  return {
    ...(address === undefined ? {} : { address: address.trim() }),
    ...(name === undefined ? {} : { name: name.trim() }),
  };
}

/**
 * Flatten Graph's `toRecipients` / `ccRecipients` arrays into a comma-separated
 * string. The email writer turns this back into a JSON array.
 */
export function parseRecipients(value: unknown): string {
  const addresses: string[] = [];
  for (const item of asArray(value)) {
    const address = emailAddressOf(item)?.address;
    if (address !== undefined && address !== "") addresses.push(address);
  }
  return addresses.join(",");
}

/**
 * Decide whether the message travelled out of or into the connected mailbox.
 *
 * Folder identity wins because it is authoritative: Sent Items child folders
 * are paged too, so passing only the root id would mislabel a subfolder message.
 * Sender equality is the fallback for a message whose Sent Items association is
 * missing from the response.
 */
export function deriveDirection(args: {
  parentFolderId?: string;
  sentFolderIds: ReadonlySet<string>;
  fromEmail?: string;
  mailboxEmail: string;
}): "sent" | "received" {
  if (
    args.parentFolderId !== undefined &&
    args.sentFolderIds.has(args.parentFolderId)
  ) {
    return "sent";
  }

  if (args.fromEmail !== undefined) {
    const from = args.fromEmail.trim().toLowerCase();
    const mailbox = args.mailboxEmail.trim().toLowerCase();
    if (from !== "" && mailbox !== "" && from === mailbox) return "sent";
  }

  return "received";
}

/**
 * Turn one Graph message resource into the raw record the mapper sees.
 *
 * Drafts, messages without an id, and messages with neither timestamp are
 * dropped before mapping. Body fields are absent here: the handler fetches them
 * only after local known-party matching, which is the expensive step the
 * two-phase design exists to avoid.
 */
export function parseOutlookMessage(
  json: unknown,
  args: { mailboxEmail: string; sentFolderIds: ReadonlySet<string> }
): RawRecord | undefined {
  const message = asRecord(json);
  if (message === undefined) return undefined;

  const id = asString(message["id"]);
  if (id === undefined) return undefined;

  if (message["isDraft"] === true) return undefined;

  const sentDateTime = asString(message["sentDateTime"]);
  const receivedDateTime = asString(message["receivedDateTime"]);
  const sentAtIso = sentDateTime ?? receivedDateTime;
  if (sentAtIso === undefined) return undefined;

  const from = emailAddressOf(message["from"]);
  const parentFolderId = asString(message["parentFolderId"]);

  return {
    id,
    threadId: asString(message["conversationId"]),
    fromEmail: from?.address,
    fromName: from?.name,
    toEmailsCsv: parseRecipients(message["toRecipients"]),
    ccEmailsCsv: parseRecipients(message["ccRecipients"]),
    subject: asString(message["subject"]),
    snippet: asString(message["bodyPreview"]),
    sentAtIso,
    direction: deriveDirection({
      ...(parentFolderId === undefined ? {} : { parentFolderId }),
      sentFolderIds: args.sentFolderIds,
      ...(from?.address === undefined ? {} : { fromEmail: from.address }),
      mailboxEmail: args.mailboxEmail,
    }),
  };
}

// ---------------------------------------------------------------------------
// Body conversion
// ---------------------------------------------------------------------------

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
 * Best-effort HTML to plain text.
 *
 * Deliberately small: the HTML part is stored as `bodyHtml` and remains the
 * source of truth. This only gives the list view and text consumers something
 * readable, so it covers the tags Graph emits most often rather than being a
 * full HTML parser.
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

// ---------------------------------------------------------------------------
// Token response helpers
// ---------------------------------------------------------------------------

/**
 * The five id-token claims this provider keeps.
 *
 * Decoding is best-effort and unverified: the token arrived over TLS directly
 * from Microsoft, and a personal-account id_token can be encrypted or absent.
 * Nothing here may fail a token exchange, and no token value is ever logged.
 */
export function decodeIdToken(idToken: string): Record<string, string> {
  const parts = idToken.split(".");
  if (parts.length < 2 || parts[1] === undefined) return {};

  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(
      normalized.length + ((4 - (normalized.length % 4)) % 4),
      "="
    );
    const payload = JSON.parse(
      Buffer.from(padded, "base64").toString("utf8")
    ) as unknown;
    const record = asRecord(payload);
    if (record === undefined) return {};

    const metadata: Record<string, string> = {};
    for (const key of [
      "tid",
      "oid",
      "preferred_username",
      "email",
      "name",
    ] as const) {
      const value = asString(record[key]);
      if (value !== undefined) metadata[key] = value.trim();
    }
    return metadata;
  } catch {
    return {};
  }
}

const GRAPH_SCOPE_PREFIX = "https://graph.microsoft.com/";

/**
 * Canonical casing for every Graph permission this platform requests.
 *
 * Microsoft returns permission names in inconsistent casing, while
 * `scopesAreCovered` compares exact strings. Keyed by lower case, with the
 * canonical spelling as the value.
 */
const GRAPH_PERMISSIONS: Record<string, string> = {
  "user.read": "User.Read",
  "user.read.all": "User.Read.All",
  "mail.read": "Mail.Read",
  "team.readbasic.all": "Team.ReadBasic.All",
  "channel.readbasic.all": "Channel.ReadBasic.All",
  "channelmember.read.all": "ChannelMember.Read.All",
  "channelmessage.read.all": "ChannelMessage.Read.All",
  "chat.read": "Chat.Read",
};

function canonicalScope(scope: string): string {
  const lower = scope.toLowerCase();
  if (lower === "openid") return "openid";
  if (lower === "offline_access") return "offline_access";

  const prefixed = lower.startsWith(GRAPH_SCOPE_PREFIX)
    ? lower.slice(GRAPH_SCOPE_PREFIX.length)
    : lower;
  const canonical = GRAPH_PERMISSIONS[prefixed];
  return canonical === undefined ? scope : `${GRAPH_SCOPE_PREFIX}${canonical}`;
}

/**
 * Canonicalize the `scope` field Microsoft returns.
 *
 * Microsoft documents percent-encoded values and treats permission names
 * case-insensitively, while `scopesAreCovered` compares exact strings. Without
 * this step every Outlook connection would look permanently under-scoped and
 * the reconnect prompt would never go away.
 *
 * `openid` and `offline_access` are added only when the response actually
 * carried the corresponding token, because a scope list that claims them
 * without one is not what was granted.
 */
export function normalizeGrantedScopes(
  value: string,
  options: { hasIdToken: boolean; hasRefreshToken: boolean }
): string[] {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    decoded = value;
  }

  const scopes: string[] = [];
  const seen = new Set<string>();
  const push = (scope: string): void => {
    if (scope === "" || seen.has(scope)) return;
    seen.add(scope);
    scopes.push(scope);
  };

  for (const raw of decoded.split(/[\s,]+/)) {
    const trimmed = raw.trim();
    if (trimmed !== "") push(canonicalScope(trimmed));
  }

  if (options.hasIdToken) push("openid");
  if (options.hasRefreshToken) push("offline_access");

  return scopes;
}
