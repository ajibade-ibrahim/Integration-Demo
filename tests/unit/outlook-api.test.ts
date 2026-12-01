import { describe, expect, it } from "vitest";

import {
  buildMessagesFilter,
  buildSentItemsFilter,
  decodeIdToken,
  deriveDirection,
  htmlToText,
  messageGetUrl,
  messagesListUrl,
  parseOutlookMessage,
  parseRecipients,
  wellKnownFolderUrl,
} from "@/core/providers/outlook/api";

const OWNER = "owner@our-company.example";
const SENT_FOLDERS = new Set(["sent-root", "sent-child"]);

function message(overrides: Record<string, unknown> = {}) {
  return {
    id: "m-1",
    conversationId: "c-1",
    isDraft: false,
    parentFolderId: "inbox",
    subject: "Hello",
    bodyPreview: "A snippet",
    sentDateTime: "2026-01-15T10:00:00Z",
    receivedDateTime: "2026-01-15T10:00:02Z",
    from: {
      emailAddress: { address: "alice@acme.example", name: "Alice" },
    },
    toRecipients: [
      { emailAddress: { address: OWNER } },
      { emailAddress: { address: "bob@acme.example" } },
    ],
    ccRecipients: [{ emailAddress: { address: "carol@acme.example" } }],
    ...overrides,
  };
}

function parse(overrides: Record<string, unknown> = {}) {
  return parseOutlookMessage(message(overrides), {
    mailboxEmail: OWNER,
    sentFolderIds: SENT_FOLDERS,
  });
}

describe("Outlook message parsing", () => {
  it("carries the shared email fields and deliberately not Gmail's internal date", () => {
    const record = parse();

    expect(record).toMatchObject({
      id: "m-1",
      threadId: "c-1",
      fromEmail: "alice@acme.example",
      fromName: "Alice",
      toEmailsCsv: `${OWNER},bob@acme.example`,
      ccEmailsCsv: "carol@acme.example",
      subject: "Hello",
      snippet: "A snippet",
      sentAtIso: "2026-01-15T10:00:00Z",
      direction: "received",
    });
    expect(record).not.toHaveProperty("internalDateMs");
    // Bodies are filled by the second pass, not the list parser.
    expect(record).not.toHaveProperty("bodyText");
    expect(record).not.toHaveProperty("bodyHtml");
  });

  it("drops drafts, messages without an id, and messages with no timestamp", () => {
    expect(parse({ isDraft: true })).toBeUndefined();
    expect(parse({ id: undefined })).toBeUndefined();
    expect(
      parse({ sentDateTime: undefined, receivedDateTime: undefined })
    ).toBeUndefined();
  });

  it("uses receivedDateTime when sentDateTime is absent", () => {
    expect(parse({ sentDateTime: undefined })?.sentAtIso).toBe(
      "2026-01-15T10:00:02Z"
    );
  });

  it("classifies sent mail by the Sent Items root, a child folder, and the sender", () => {
    expect(parse({ parentFolderId: "sent-root" })?.direction).toBe("sent");
    expect(parse({ parentFolderId: "sent-child" })?.direction).toBe("sent");
    expect(
      deriveDirection({
        fromEmail: "OWNER@our-company.example",
        mailboxEmail: OWNER,
        sentFolderIds: SENT_FOLDERS,
      })
    ).toBe("sent");
    expect(parse({ parentFolderId: "inbox" })?.direction).toBe("received");
  });

  it("extracts bare addresses from Graph recipient objects", () => {
    expect(
      parseRecipients([
        { emailAddress: { address: "a@x.example", name: "A" } },
        { emailAddress: { address: "" } },
        { emailAddress: {} },
        {},
      ])
    ).toBe("a@x.example");
    expect(parseRecipients(undefined)).toBe("");
  });

  it("tolerates missing optional fields", () => {
    const record = parse({
      from: undefined,
      toRecipients: undefined,
      ccRecipients: undefined,
      subject: undefined,
      bodyPreview: undefined,
      conversationId: undefined,
    });

    expect(record).toMatchObject({
      id: "m-1",
      direction: "received",
    });
    expect(record?.fromEmail).toBeUndefined();
    expect(record?.toEmailsCsv).toBe("");
  });
});

describe("Outlook query construction", () => {
  it("builds a received-window filter and a sent-window filter", () => {
    const windowStart = new Date("2026-01-15T10:00:00.000Z");
    expect(buildMessagesFilter(windowStart)).toBe(
      "receivedDateTime ge 2026-01-15T10:00:00.000Z"
    );
    expect(buildSentItemsFilter(windowStart)).toBe(
      "sentDateTime ge 2026-01-15T10:00:00.000Z"
    );
  });

  it("encodes message ids into the body URL", () => {
    expect(messageGetUrl("a/b c", { select: "body" })).toContain(
      "/me/messages/a%2Fb%20c"
    );
  });

  it("builds a paginated main list URL", () => {
    const url = new URL(
      messagesListUrl({ select: "id", top: 25, filter: "x ge y" })
    );
    expect(url.pathname).toBe("/v1.0/me/messages");
    expect(url.searchParams.get("$select")).toBe("id");
    expect(url.searchParams.get("$top")).toBe("25");
    expect(url.searchParams.get("$filter")).toBe("x ge y");
  });

  it("addresses well-known folders by path segment, not a wellKnownName select", () => {
    const url = new URL(
      wellKnownFolderUrl("sentitems", { select: "id", top: 100 })
    );
    expect(url.pathname).toBe("/v1.0/me/mailFolders/sentitems");
    expect(url.searchParams.get("$select")).toBe("id");
    expect(url.searchParams.get("$top")).toBe("100");
    expect(url.toString()).not.toContain("wellKnownName");
  });
});

describe("Outlook HTML to text", () => {
  it("turns breaks, blocks, lists and tables into readable text", () => {
    expect(
      htmlToText(
        "<div><p>Hello <b>world</b></p><br><ul><li>One</li><li>Two</li></ul>" +
          "<table><tr><td>A</td><td>B</td></tr></table></div>"
      )
    ).toBe("Hello world\n\nOne\nTwo\n\nA B");
  });

  it("decodes common and numeric entities and collapses whitespace", () => {
    expect(htmlToText("<p>Caf&eacute; &amp; tea&nbsp;&#33;</p>")).toBe(
      "Café & tea !"
    );
  });

  it("returns trimmed text for content with no tags", () => {
    expect(htmlToText("  just text  ")).toBe("just text");
  });
});

describe("Outlook id tokens", () => {
  function token(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString(
      "base64url"
    );
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${header}.${body}.signature`;
  }

  it("extracts only the metadata claims the provider keeps", () => {
    expect(
      decodeIdToken(
        token({
          tid: "t",
          oid: "o",
          preferred_username: "owner@contoso.example",
          email: "owner@contoso.example",
          name: "Owner",
          ignored: "x",
        })
      )
    ).toEqual({
      tid: "t",
      oid: "o",
      preferred_username: "owner@contoso.example",
      email: "owner@contoso.example",
      name: "Owner",
    });
  });

  it("returns nothing for a malformed token rather than throwing", () => {
    expect(decodeIdToken("not-a-jwt")).toEqual({});
    expect(decodeIdToken("a.%%%.c")).toEqual({});
  });
});
