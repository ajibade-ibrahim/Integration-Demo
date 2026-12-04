import { describe, expect, it } from "vitest";

import {
  htmlToText,
  parseTeamsMember,
  parseTeamsMessage,
  snippetOf,
} from "@/core/providers/teams/api";
import { parseConversationKey } from "@/core/providers/teams/conversations";

function raw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "m1",
    messageType: "message",
    createdDateTime: "2026-01-15T10:00:00Z",
    lastModifiedDateTime: "2026-01-15T10:00:00Z",
    from: { user: { id: "U1", displayName: "Alice" } },
    body: { contentType: "html", content: "<p>Hello</p>" },
    ...overrides,
  };
}

describe("Teams message parsing", () => {
  it("turns an HTML body into plain text and a snippet", () => {
    expect(
      htmlToText(
        "<p>Hi <at id=\"0\">Alice</at>,</p><p>see <a href=\"https://x\">this</a><br>Thanks &amp; bye</p>"
      )
    ).toBe("Hi Alice,\nsee this\nThanks & bye");

    expect(snippetOf("  a   b  ")).toBe("a b");
    expect(snippetOf("")).toBeUndefined();
  });

  it("parses a human message", () => {
    const parsed = parseTeamsMessage(raw());
    expect(parsed?.record).toMatchObject({
      messageId: "m1",
      authorId: "U1",
      authorName: "Alice",
      bodyText: "Hello",
      sentAtIso: "2026-01-15T10:00:00Z",
    });
    expect(parsed?.deletedAt).toBeUndefined();
  });

  it("skips bots, system messages, and messages without an author id", () => {
    expect(
      parseTeamsMessage(raw({ from: { application: { id: "bot" } } }))
    ).toBeUndefined();
    expect(parseTeamsMessage(raw({ messageType: "systemEventMessage" }))).toBeUndefined();
    expect(parseTeamsMessage(raw({ from: { user: { displayName: "No id" } } }))).toBeUndefined();
  });

  it("emits a tombstone without an author", () => {
    const parsed = parseTeamsMessage(
      raw({
        from: undefined,
        deletedDateTime: "2026-02-02T09:00:00Z",
      })
    );
    expect(parsed?.deletedAt).toBe("2026-02-02T09:00:00Z");
    expect(parsed?.record["authorId"]).toBeUndefined();
    expect(parsed?.record["messageId"]).toBe("m1");
  });
});

describe("Teams conversation identity", () => {
  it("parses the provider's composite ids", () => {
    expect(parseConversationKey("channel:team-1:channel-1")).toEqual({
      kind: "channel",
      teamId: "team-1",
      channelId: "channel-1",
    });
    // Short synthetic ids still parse.
    expect(parseConversationKey("chat:chat-1")).toEqual({
      kind: "chat",
      chatId: "chat-1",
    });
  });

  it("round-trips real Graph chat ids containing ':' and '@'", () => {
    for (const chatId of [
      "19:b8577894a63548969c5c92bb9c80c5e1@thread.v2",
      "19:8b081ef6-4792-4def-b2c9-c363a1bf41d5_877192bd-9183-47d3-a74c-8aa0426716cf@unq.gbl.spaces",
    ]) {
      expect(parseConversationKey(`chat:${chatId}`)).toEqual({
        kind: "chat",
        chatId,
      });
    }
  });

  it("rejects malformed ids and empty parts", () => {
    expect(parseConversationKey("chat:")).toBeUndefined();
    expect(parseConversationKey("channel::channel")).toBeUndefined();
    expect(parseConversationKey("channel:team:")).toBeUndefined();
    expect(parseConversationKey("C123")).toBeUndefined();
  });

  it("classifies external members by tenant or guest role, and fails closed", () => {
    expect(
      parseTeamsMember(
        { userId: "other", tenantId: "T2", email: "x@acme.example" },
        { tenantId: "T1" }
      )
    ).toMatchObject({ isExternal: true });

    expect(
      parseTeamsMember(
        { userId: "guest", tenantId: "T1", roles: ["guest"] },
        { tenantId: "T1" }
      )
    ).toMatchObject({ isExternal: true });

    expect(
      parseTeamsMember({ userId: "same", tenantId: "T1" }, { tenantId: "T1" })
    ).toMatchObject({ isExternal: false });

    // No tenant on the member means external cannot be proven; fail closed.
    expect(
      parseTeamsMember({ userId: "unknown" }, { tenantId: "T1" })
    ).toMatchObject({ isExternal: false });
  });
});
