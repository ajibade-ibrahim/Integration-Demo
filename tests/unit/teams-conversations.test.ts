import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

import {
  listEligibleConversations,
  listConversationMembers,
} from "@/core/providers/teams/conversations";
import type { SessionContext } from "@/core/providers/http";

const API = "https://graph.test/v1.0";
const server = setupServer();

const MEMBERS: Record<string, unknown[]> = {
  "teams/teamA/channels/chanShared/allMembers": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    {
      userId: "alice",
      displayName: "Alice External",
      email: "alice@acme.example",
      tenantId: "T2",
      roles: [],
    },
  ],
  "teams/teamA/channels/chanInternal/allMembers": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    { userId: "bob", displayName: "Bob", tenantId: "T1", roles: [] },
  ],
  "chats/chatDm/members": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    {
      userId: "alice",
      displayName: "Alice External",
      email: "alice@acme.example",
      tenantId: "T2",
      roles: [],
    },
  ],
  "chats/chatInternal/members": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    { userId: "bob", displayName: "Bob", tenantId: "T1", roles: [] },
  ],
  "chats/chatGroup/members": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    {
      userId: "alice",
      displayName: "Alice External",
      tenantId: "T2",
      roles: [],
    },
    { userId: "bob", displayName: "Bob", tenantId: "T1", roles: [] },
  ],
};

const CHANNELS = [
  {
    id: "chanShared",
    displayName: "Shared External",
    membershipType: "shared",
  },
  {
    id: "chanInternal",
    displayName: "Shared Internal",
    membershipType: "shared",
  },
  {
    id: "chanStandard",
    displayName: "Standard",
    membershipType: "standard",
  },
  {
    id: "chanPrivate",
    displayName: "Private",
    membershipType: "private",
  },
];

const CHATS = [
  { id: "chatDm", chatType: "oneOnOne" },
  { id: "chatInternal", chatType: "oneOnOne" },
  { id: "chatGroup", chatType: "group" },
  { id: "chatMeeting", chatType: "meeting" },
  { id: "chatUnknown", chatType: "unknownFutureValue" },
];

function ctx(): SessionContext {
  return {
    integrationId: "integration-teams-conversations",
    accessToken: "token",
    metadata: { tid: "T1" },
  };
}

beforeAll(() => {
  process.env["TEAMS_API_BASE"] = API;
  server.listen({ onUnhandledRequest: "error" });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  delete process.env["TEAMS_API_BASE"];
});

function serveListing(): void {
  server.use(
    http.get(`${API}/me/teamwork/associatedTeams`, () =>
      HttpResponse.json({
        value: [{ id: "teamA", displayName: "Team A", tenantId: "T1" }],
      })
    ),
    http.get(`${API}/teams/teamA/channels`, () =>
      HttpResponse.json({ value: CHANNELS })
    ),
    http.get(`${API}/me/chats`, () => HttpResponse.json({ value: CHATS }))
  );

  for (const [path, value] of Object.entries(MEMBERS)) {
    server.use(
      http.get(`${API}/${path}`, () => HttpResponse.json({ value }))
    );
  }
}

describe("Microsoft Teams eligibility", () => {
  it("offers only shared channels and 1:1/group chats with an external member", async () => {
    serveListing();

    const conversations = await listEligibleConversations(ctx());

    expect(
      conversations.map((conversation) => conversation.conversationId)
    ).toEqual([
      "chat:chatDm",
      "chat:chatGroup",
      "channel:teamA:chanShared",
    ]);
    expect(conversations.map((conversation) => conversation.conversationKind)).toEqual([
      "direct_chat",
      "group_chat",
      "shared_channel",
    ]);
    expect(conversations.map((conversation) => conversation.label)).toEqual([
      "Chat with Alice External",
      "Group chat with Alice External",
      "Team A / Shared External",
    ]);
  });

  it("returns undefined for a member lookup it cannot complete", async () => {
    server.use(
      http.get(`${API}/chats/chatDm/members`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      )
    );

    await expect(listConversationMembers(ctx(), "chat:chatDm")).resolves.toBeUndefined();
  });
});
