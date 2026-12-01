import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnownParties } from "@/core/communication/known-parties";
import type { HandlerContext } from "@/core/types/registry";

const configState = vi.hoisted(() => ({ maxPages: 1 }));

vi.mock("@/core/communication/config", () => ({
  communicationConfig: () => ({
    lookbackDays: 365,
    overlapDays: 2,
    pageSize: 100,
    maxPages: configState.maxPages,
  }),
  lookbackStart: (now: Date) =>
    new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000),
  overlapStart: (at: Date) => new Date(at.getTime() - 2 * 24 * 60 * 60 * 1000),
  retentionCutoff: (now: Date) =>
    new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000),
}));

import { outlookCommunicationHandler } from "@/core/providers/outlook/communication-handler";
import { parseOutlookMessage } from "@/core/providers/outlook/api";

const OWNER = "owner@our-company.example";
const BASE = "https://graph.microsoft.com/v1.0";

const parties: KnownParties = {
  byEmail: new Map([
    [
      "alice@acme.example",
      [
        {
          partyKey: "contact:c1",
          contactId: "c1",
          matchKind: "contact_email",
          matchedValue: "alice@acme.example",
          rank: 3,
          priority: 100,
        },
      ],
    ],
  ]),
  byDomain: new Map(),
  rawEmails: ["alice@acme.example"],
  domains: [],
  mailboxEmail: OWNER,
  fingerprint: "fingerprint",
  isEmpty: false,
};

const message = {
  id: "m-1",
  conversationId: "c-1",
  isDraft: false,
  parentFolderId: "inbox",
  subject: "Hello",
  bodyPreview: "Snippet",
  sentDateTime: "2026-01-15T10:00:00Z",
  receivedDateTime: "2026-01-15T10:00:00Z",
  from: { emailAddress: { address: "alice@acme.example" } },
  toRecipients: [{ emailAddress: { address: OWNER } }],
  ccRecipients: [],
};

function context(): HandlerContext {
  return {
    integrationId: "integration-outlook-handler",
    accessToken: "token",
    metadata: { email: OWNER },
    requestedSourcePaths: new Map(),
    knownParties: parties,
    communicationWindowStart: new Date("2026-01-01T00:00:00Z"),
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function pathOf(input: unknown): string {
  return new URL(String(input)).pathname;
}

const WELL_KNOWN_IDS: Record<string, string> = {
  sentitems: "sent",
  junkemail: "junk",
  deleteditems: "deleted",
};

/** The path-segment well-known lookup, e.g. `/v1.0/me/mailFolders/sentitems`. */
function wellKnownFolderOf(input: unknown): string | undefined {
  const match = /\/me\/mailFolders\/(sentitems|junkemail|deleteditems)$/.exec(
    pathOf(input)
  );
  return match?.[1];
}

beforeEach(() => {
  configState.maxPages = 1;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Outlook mailbox resolution", () => {
  it("excludes a mailbox named only by preferred_username", () => {
    // The connect-time /me lookup can fail, leaving only the id_token claim.
    // The owner is a known party here, so attribution would succeed if the
    // fallback were ignored.
    const ownerParties: KnownParties = {
      ...parties,
      byEmail: new Map([
        [
          OWNER,
          [
            {
              partyKey: "contact:owner",
              contactId: "owner",
              matchKind: "contact_email",
              matchedValue: OWNER,
              rank: 3,
              priority: 100,
            },
          ],
        ],
      ]),
    };

    const record = parseOutlookMessage(
      {
        id: "m-owner",
        conversationId: "c-owner",
        isDraft: false,
        parentFolderId: "inbox",
        subject: "Own note",
        bodyPreview: "Note",
        sentDateTime: "2026-01-15T10:00:00Z",
        receivedDateTime: "2026-01-15T10:00:00Z",
        from: { emailAddress: { address: OWNER } },
        toRecipients: [],
        ccRecipients: [],
      },
      { mailboxEmail: OWNER, sentFolderIds: new Set(["sent"]) }
    );

    expect(record).toBeDefined();
    const attribution = outlookCommunicationHandler.attributionsOf?.(
      record!,
      "emailMessage",
      {
        ...context(),
        metadata: { preferred_username: OWNER },
        knownParties: ownerParties,
      }
    );
    expect(attribution).toBeUndefined();
  });
});

describe("Outlook handler pagination stops", () => {
  it("yields an incomplete final page when the page guard is reached", async () => {
    const listCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const path = pathOf(input);

        const wellKnown = wellKnownFolderOf(input);
        if (wellKnown !== undefined) {
          return json({ id: WELL_KNOWN_IDS[wellKnown] });
        }
        if (path.endsWith("/childFolders")) return json({ value: [] });
        if (path.endsWith("/me/messages")) {
          listCalls.push(url);
          return json({
            value: [message],
            "@odata.nextLink": `${BASE}/me/messages?page=2`,
          });
        }
        if (path.startsWith("/v1.0/me/messages/")) {
          return json({ body: { contentType: "text", content: "Body" } });
        }
        throw new Error(`unexpected request ${url}`);
      })
    );

    const pages = [];
    for await (const page of outlookCommunicationHandler.fetchPages(context())) {
      pages.push(page);
    }

    expect(pages.at(-1)).toMatchObject({ records: [], complete: false });
    expect(listCalls).toHaveLength(1);
  });

  it("reports truncation when a nextLink repeats instead of looping", async () => {
    const listCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const path = pathOf(input);

        const wellKnown = wellKnownFolderOf(input);
        if (wellKnown !== undefined) {
          return json({ id: WELL_KNOWN_IDS[wellKnown] });
        }
        if (path.endsWith("/childFolders")) return json({ value: [] });
        if (path.endsWith("/me/messages")) {
          listCalls.push(url);
          return json({ value: [], "@odata.nextLink": url });
        }
        throw new Error(`unexpected request ${url}`);
      })
    );

    configState.maxPages = 10;

    const pages = [];
    for await (const page of outlookCommunicationHandler.fetchPages(context())) {
      pages.push(page);
    }

    expect(pages.at(-1)).toMatchObject({ records: [], complete: false });
    expect(listCalls).toHaveLength(1);
  });

  it("claims completeness only on the final empty page after both passes", async () => {
    const listCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const path = pathOf(input);

        const wellKnown = wellKnownFolderOf(input);
        if (wellKnown !== undefined) {
          return json({ id: WELL_KNOWN_IDS[wellKnown] });
        }
        if (path.endsWith("/childFolders")) return json({ value: [] });
        if (path.endsWith("/me/messages")) {
          listCalls.push(url);
          return json({ value: [message] });
        }
        if (path.includes("/mailFolders/sent/messages")) {
          listCalls.push(url);
          return json({ value: [] });
        }
        if (path.startsWith("/v1.0/me/messages/")) {
          return json({ body: { contentType: "text", content: "Body" } });
        }
        throw new Error(`unexpected request ${url}`);
      })
    );

    configState.maxPages = 10;

    const pages = [];
    for await (const page of outlookCommunicationHandler.fetchPages(context())) {
      pages.push(page);
    }

    expect(pages.at(-1)).toMatchObject({ records: [], complete: true });
    expect(listCalls).toHaveLength(2);
  });
});
