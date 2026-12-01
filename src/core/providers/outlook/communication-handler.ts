/**
 * Outlook communication handler.
 *
 * Two phases per source page, because the body GET is the expensive call:
 *
 *   1. list metadata for the main window and every Sent Items folder (paging
 *      `@odata.nextLink` and carrying `Prefer: IdType="ImmutableId"` on every
 *      request so ids stay stable when a message moves);
 *   2. match participants locally, then GET bodies only for matched messages.
 *
 * The Sent Items pass is mandatory rather than a fallback: deriving direction
 * from "sender equals mailbox" would mislabel any sent message whose From is an
 * alias or a shared address, so a resolution failure for `sentitems` fails the
 * run.
 *
 * The final empty page is the only page that claims completeness. A page guard
 * or a pagination loop yields `complete: false`, which withholds the watermark.
 */

import type { RawRecord, TargetObject } from "../../types/common";
import type {
  ExternalRefs,
  HandlerContext,
  SourcePage,
  SyncHandler,
} from "../../types/registry";
import { communicationConfig } from "../../communication/config";
import { matchMessage } from "../../communication/matching";
import { ProviderHttpError } from "../../sync/errors";
import {
  asArray,
  asRecord,
  asString,
  createProviderSession,
  type ProviderSession,
} from "../http";
import {
  buildMessagesFilter,
  buildSentItemsFilter,
  childFoldersListUrl,
  folderMessagesListUrl,
  htmlToText,
  meUrl,
  messageGetUrl,
  messagesListUrl,
  OUTLOOK_BODY_HEADERS,
  OUTLOOK_FOLDER_SELECT,
  OUTLOOK_IMMUTABLE_HEADER,
  OUTLOOK_MESSAGE_SELECT,
  parseOutlookMessage,
  wellKnownFolderUrl,
} from "./api";

/**
 * A mailbox with more folders than this cannot be classified safely: either a
 * Junk/Deleted subtree would leak in or a Sent Items child would go unread.
 */
export const MAX_OUTLOOK_FOLDERS = 500;

const FOLDER_PAGE_SIZE = 100;

function csvAddresses(value: unknown): string[] {
  const raw = asString(value);
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

// The raw record shape matches the documented parser output exactly; the
// resolved mailbox is kept out of band so it cannot leak into discovery or a
// mapping, the same way Gmail stores it.
const mailboxByRecord = new WeakMap<object, string>();

function attributionFor(
  record: RawRecord,
  knownParties: HandlerContext["knownParties"],
  fallbackMailbox: string | undefined
) {
  if (knownParties === undefined) return undefined;
  return matchMessage({
    knownParties,
    addresses: {
      from: csvAddresses(record["fromEmail"]),
      to: csvAddresses(record["toEmailsCsv"]),
      cc: csvAddresses(record["ccEmailsCsv"]),
    },
    mailboxEmail:
      mailboxByRecord.get(record) ??
      fallbackMailbox ??
      knownParties.mailboxEmail,
  });
}

/** The mailbox address from token metadata, preferring the most stable key. */
function metadataMailbox(ctx: HandlerContext): string | undefined {
  for (const key of [
    "email",
    "mail",
    "userPrincipalName",
    "preferred_username",
  ]) {
    const value = ctx.metadata[key];
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

async function resolveMailboxEmail(
  session: ProviderSession,
  ctx: HandlerContext
): Promise<string> {
  const fromMetadata = metadataMailbox(ctx);
  if (fromMetadata !== undefined) return fromMetadata;

  const me = asRecord(
    await session.getJson(meUrl({ select: "mail,userPrincipalName" }))
  );
  const email = asString(me?.["mail"]) ?? asString(me?.["userPrincipalName"]);
  if (email === undefined) {
    throw new Error("Outlook did not return a mailbox address");
  }
  return email.trim();
}

interface ResolvedFolders {
  /** Sent Items root plus every descendant, because child folders hold sent mail too. */
  sentFolderIds: ReadonlySet<string>;
  /** Junk Email and Deleted Items roots plus every descendant. */
  excludedFolderIds: ReadonlySet<string>;
}

/**
 * Resolve the folder tree once per run.
 *
 * The three roots are addressed by their locale-invariant path segments, not by
 * listing every folder and matching a property: Graph v1.0 `mailFolder` has no
 * `wellKnownName` field and a `$select` naming it is a 400. Only `childFolders`
 * needs pagination. A failed or id-less lookup fails the run — silently
 * including Junk/Deleted or omitting sent mail is worse than a retry.
 *
 * Folder ids are stable and containers do not support `Prefer: IdType`, so
 * folder requests are sent without it.
 */
async function resolveFolders(
  session: ProviderSession
): Promise<ResolvedFolders> {
  let folderCount = 0;

  function countFolder(id: string): string {
    folderCount += 1;
    if (folderCount > MAX_OUTLOOK_FOLDERS) {
      throw new Error(
        `Outlook mailbox has more than ${MAX_OUTLOOK_FOLDERS} folders; ` +
          "cannot safely classify Junk, Deleted Items, and Sent Items"
      );
    }
    return id;
  }

  async function resolveWellKnownRoot(name: string): Promise<string> {
    const response = asRecord(
      await session.getJson(
        wellKnownFolderUrl(name, { select: OUTLOOK_FOLDER_SELECT })
      )
    );
    const id = asString(response?.["id"]);
    if (id === undefined) {
      throw new Error(
        `Outlook did not return the ${name} folder id; cannot classify folders`
      );
    }
    return countFolder(id);
  }

  async function collectDescendants(
    rootId: string,
    target: Set<string>
  ): Promise<void> {
    const queue: string[] = [rootId];
    const seen = new Set<string>([rootId]);
    target.add(rootId);

    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;

      let url: string | undefined = childFoldersListUrl(current, {
        select: OUTLOOK_FOLDER_SELECT,
        top: FOLDER_PAGE_SIZE,
      });
      const visited = new Set<string>();

      while (url !== undefined) {
        if (visited.has(url)) {
          throw new Error("Outlook folder pagination did not advance");
        }
        visited.add(url);

        const page = asRecord(await session.getJson(url));
        for (const item of asArray(page?.["value"])) {
          const id = asString(asRecord(item)?.["id"]);
          if (id === undefined) continue;
          countFolder(id);
          if (seen.has(id)) continue;
          seen.add(id);
          target.add(id);
          queue.push(id);
        }

        url = asString(page?.["@odata.nextLink"]);
      }
    }
  }

  // All three are mandatory: Sent Items classifies direction, and Junk/Deleted
  // must be excluded rather than synced as ordinary received mail.
  const sentRoot = await resolveWellKnownRoot("sentitems");
  const junkRoot = await resolveWellKnownRoot("junkemail");
  const deletedRoot = await resolveWellKnownRoot("deleteditems");

  const sentFolderIds = new Set<string>();
  const excludedFolderIds = new Set<string>();

  await collectDescendants(sentRoot, sentFolderIds);
  await collectDescendants(junkRoot, excludedFolderIds);
  await collectDescendants(deletedRoot, excludedFolderIds);

  return { sentFolderIds, excludedFolderIds };
}

/** Attach the body fields from one `$select=body` response. */
function attachBody(record: RawRecord, json: unknown): void {
  const body = asRecord(asRecord(json)?.["body"]);
  const content = asString(body?.["content"]);
  if (content === undefined) return;

  const contentType = asString(body?.["contentType"])?.toLowerCase();
  if (contentType === "html") {
    record["bodyHtml"] = content;
    record["bodyText"] = htmlToText(content);
  } else if (contentType === "text") {
    record["bodyText"] = content;
  }
}

export const outlookCommunicationHandler: SyncHandler = {
  objects: ["emailMessage"],
  attributionObjects: ["emailMessage"],
  requiresKnownParties: true,
  streaming: true,

  async *fetchPages(ctx: HandlerContext): AsyncIterable<SourcePage> {
    const session = createProviderSession(ctx, "Outlook");
    const mailboxEmail = await resolveMailboxEmail(session, ctx);

    const parties = ctx.knownParties;
    if (parties === undefined) {
      throw new Error("Communication sync started without known parties");
    }
    const windowStart = ctx.communicationWindowStart;
    if (windowStart === undefined) {
      throw new Error("Communication sync started without a window start");
    }

    const config = communicationConfig();
    const { sentFolderIds, excludedFolderIds } = await resolveFolders(session);

    const seen = new Set<string>();
    let totalListPages = 0;
    let truncated = false;

    async function processMetadataPage(items: unknown[]): Promise<RawRecord[]> {
      const records: RawRecord[] = [];

      for (const item of items) {
        const raw = asRecord(item);
        const id = asString(raw?.["id"]);
        if (raw === undefined || id === undefined || seen.has(id)) continue;

        const parentFolderId = asString(raw["parentFolderId"]);
        if (
          parentFolderId !== undefined &&
          excludedFolderIds.has(parentFolderId)
        ) {
          continue;
        }

        const record = parseOutlookMessage(raw, {
          mailboxEmail,
          sentFolderIds,
        });
        if (record === undefined) continue;

        // Marked before the expensive body GET. A message that appears in both
        // the main window and Sent Items is fetched at most once even if one
        // listing is partial. Excluded and draft entries are not marked, so a
        // moved message can still be read from a folder that includes it.
        seen.add(id);

        // Local matching comes before the body fetch: an unmatched message is
        // never stored, so its body would be pure cost.
        if (attributionFor(record, parties, mailboxEmail) === undefined) {
          continue;
        }

        let body: unknown;
        try {
          body = await session.getJson(
            messageGetUrl(id, { select: "body" }),
            { headers: OUTLOOK_BODY_HEADERS }
          );
        } catch (error) {
          // A message deleted or moved between list and get is an ordinary
          // race, not a failed run.
          if (error instanceof ProviderHttpError && error.status === 404) {
            continue;
          }
          throw error;
        }

        attachBody(record, body);
        mailboxByRecord.set(record, mailboxEmail);
        records.push(record);
      }

      return records;
    }

    /**
     * Page one Graph list to exhaustion or the shared guard.
     *
     * `Prefer` is rebuilt for every request, including each `@odata.nextLink`:
     * the header only applies to the request it accompanies, so setting it once
     * would silently lose immutable ids partway through the list.
     */
    async function* processListing(
      initialUrl: string
    ): AsyncGenerator<SourcePage> {
      let url: string | undefined = initialUrl;
      const visited = new Set<string>();

      while (url !== undefined) {
        if (totalListPages >= config.maxPages) {
          truncated = true;
          return;
        }
        if (visited.has(url)) {
          // A provider that points a page at itself (or at an already-read
          // page) can never reach the end; report the acquisition incomplete
          // rather than claiming a complete list.
          truncated = true;
          return;
        }

        visited.add(url);
        totalListPages += 1;

        const listing = asRecord(
          await session.getJson(url, { headers: OUTLOOK_IMMUTABLE_HEADER })
        );
        const records = await processMetadataPage(
          asArray(listing?.["value"])
        );

        if (records.length > 0) {
          yield { object: "emailMessage", records };
        }

        url = asString(listing?.["@odata.nextLink"]);
      }
    }

    for await (const page of processListing(
      messagesListUrl({
        select: OUTLOOK_MESSAGE_SELECT,
        top: config.pageSize,
        filter: buildMessagesFilter(windowStart),
      })
    )) {
      yield page;
    }

    // The Sent Items pass is mandatory. It is also paged per folder because
    // messages filed under a Sent Items child are still sent mail.
    if (!truncated) {
      for (const folderId of sentFolderIds) {
        for await (const page of processListing(
          folderMessagesListUrl(folderId, {
            select: OUTLOOK_MESSAGE_SELECT,
            top: config.pageSize,
            filter: buildSentItemsFilter(windowStart),
          })
        )) {
          yield page;
        }
        if (truncated) break;
      }
    }

    if (truncated) {
      yield { object: "emailMessage", records: [], complete: false };
      return;
    }

    yield { object: "emailMessage", records: [], complete: true };
  },

  externalIdOf(record: RawRecord): string | undefined {
    return asString(record["id"]);
  },

  externalRefsOf(_record: RawRecord, _object: TargetObject): ExternalRefs {
    return {};
  },

  attributionsOf(record, object, ctx) {
    if (object !== "emailMessage") return undefined;
    return attributionFor(record, ctx.knownParties, metadataMailbox(ctx));
  },
};
