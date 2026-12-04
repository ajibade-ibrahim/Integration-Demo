import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

import {
  listEligibleConversations,
  listConversationMembers,
  validateConversationForMapping,
} from "@/core/providers/teams/conversations";
import {
  associatedTeamsUrl,
  teamChannelsUrl,
} from "@/core/providers/teams/api";
import type { SessionContext } from "@/core/providers/http";

const API = "https://graph.test/v1.0";
const server = setupServer();

/** A real-shaped Graph chat id: it contains both ':' and '@'. */
const CHAT_ID = "19:b8577894a63548969c5c92bb9c80c5e1@thread.v2";
const ENCODED_CHAT_ID = encodeURIComponent(CHAT_ID);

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
  "teams/teamA/channels/chanPrivateGuest/members": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    {
      userId: "carol",
      displayName: "Carol Guest",
      tenantId: "T1",
      roles: ["guest"],
    },
  ],
  "teams/teamA/channels/chanPrivateExternal/members": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    {
      userId: "alice",
      displayName: "Alice External",
      email: "alice@acme.example",
      tenantId: "T2",
      roles: [],
    },
  ],
  "teams/teamA/channels/chanPrivateInternal/members": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    { userId: "bob", displayName: "Bob", tenantId: "T1", roles: [] },
  ],
  "teams/teamA/channels/chanStandard/allMembers": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    {
      userId: "carol",
      displayName: "Carol Guest",
      tenantId: "T1",
      roles: ["guest"],
    },
  ],
  "teams/teamA/channels/chanStandardInternal/allMembers": [
    { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
    { userId: "bob", displayName: "Bob", tenantId: "T1", roles: [] },
  ],
  [`chats/${ENCODED_CHAT_ID}/members`]: [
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
    id: "chanPrivateGuest",
    displayName: "Private Guest",
    membershipType: "private",
  },
  {
    id: "chanPrivateExternal",
    displayName: "Private External",
    membershipType: "private",
  },
  {
    id: "chanPrivateInternal",
    displayName: "Private Internal",
    membershipType: "private",
  },
];

const CHATS = [
  { id: CHAT_ID, chatType: "oneOnOne" },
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
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => {
  server.close();
  delete process.env["TEAMS_API_BASE"];
});

interface FilteredChannels {
  private?: unknown[];
  shared?: unknown[];
  privateStatus?: number;
  sharedStatus?: number;
}

/**
 * Channel-list handler that answers the unfiltered request and each
 * membership-type filter separately.
 *
 * A handler registered without a query string would also match a filtered
 * request, which would make every filter test pass against the unfiltered
 * fixture. Matching the filter explicitly keeps those tests honest.
 */
function teamChannelsHandler(
  unfiltered: unknown[],
  filtered: FilteredChannels = {}
) {
  return http.get(`${API}/teams/teamA/channels`, ({ request }) => {
    const filter = new URL(request.url).searchParams.get("$filter");

    if (filter !== null && filter.includes("private")) {
      if (filtered.privateStatus !== undefined) {
        return HttpResponse.json(
          { error: { code: "BadRequest" } },
          { status: filtered.privateStatus }
        );
      }
      return HttpResponse.json({ value: filtered.private ?? [] });
    }

    if (filter !== null && filter.includes("shared")) {
      if (filtered.sharedStatus !== undefined) {
        return HttpResponse.json(
          { error: { code: "BadRequest" } },
          { status: filtered.sharedStatus }
        );
      }
      return HttpResponse.json({ value: filtered.shared ?? [] });
    }

    return HttpResponse.json({ value: unfiltered });
  });
}

function serveListing(): void {
  server.use(
    http.get(`${API}/me/teamwork/associatedTeams`, () =>
      HttpResponse.json({
        value: [{ id: "teamA", displayName: "Team A", tenantId: "T1" }],
      })
    ),
    teamChannelsHandler(CHANNELS),
    // The default fixture team is public, so its standard channel stays
    // excluded. Standard-channel tests override this with visibility: private.
    http.get(`${API}/teams/teamA`, () =>
      HttpResponse.json({
        id: "teamA",
        displayName: "Team A",
        visibility: "public",
      })
    ),
    http.get(`${API}/me/chats`, () => HttpResponse.json({ value: CHATS })),
    // Private-channel member resolution falls back to directory userType.
    http.get(`${API}/users/me`, () =>
      HttpResponse.json({ id: "me", userType: "Member" })
    ),
    http.get(`${API}/users/bob`, () =>
      HttpResponse.json({ id: "bob", userType: "Member" })
    )
  );

  for (const [path, value] of Object.entries(MEMBERS)) {
    server.use(
      http.get(`${API}/${path}`, () => HttpResponse.json({ value }))
    );
  }
}

describe("Microsoft Teams eligibility", () => {
  it("offers shared/private channels and chats only when an external member exists", async () => {
    serveListing();

    const conversations = await listEligibleConversations(ctx());

    expect(
      conversations.map((conversation) => conversation.conversationId)
    ).toEqual([
      `chat:${CHAT_ID}`,
      "chat:chatGroup",
      "channel:teamA:chanPrivateExternal",
      "channel:teamA:chanPrivateGuest",
      "channel:teamA:chanShared",
    ]);
    expect(conversations.map((conversation) => conversation.conversationKind)).toEqual([
      "direct_chat",
      "group_chat",
      "private_channel",
      "private_channel",
      "shared_channel",
    ]);
    expect(conversations.map((conversation) => conversation.label)).toEqual([
      "Chat with Alice External",
      "Group chat with Alice External",
      "Team A / Private External",
      "Team A / Private Guest",
      "Team A / Shared External",
    ]);

    // Standard channels and private channels with no external member are never
    // offered, even though Graph listed them for this user.
    const ids = conversations.map((conversation) => conversation.conversationId);
    expect(ids).not.toContain("channel:teamA:chanStandard");
    expect(ids).not.toContain("channel:teamA:chanPrivateInternal");
    expect(ids).not.toContain("channel:teamA:chanInternal");

    // A private channel from an in-tenant guest is flagged private, matching the
    // picker's access badge.
    expect(
      conversations.find(
        (conversation) => conversation.conversationId === "channel:teamA:chanPrivateGuest"
      )
    ).toMatchObject({
      conversationKind: "private_channel",
      isPrivate: true,
      memberCount: 2,
    });
  });

  it("reads private-channel members from /members and flags guests external", async () => {
    serveListing();

    await expect(
      listConversationMembers(
        ctx(),
        "channel:teamA:chanPrivateGuest",
        "private_channel"
      )
    ).resolves.toEqual([
      { providerUserId: "me", name: "Me", isExternal: false },
      { providerUserId: "carol", name: "Carol Guest", isExternal: true },
    ]);
  });

  it("uses directory userType when a private guest has no role or tenant signal", async () => {
    server.use(
      http.get(`${API}/me/teamwork/associatedTeams`, () =>
        HttpResponse.json({
          value: [{ id: "teamA", displayName: "Team A", tenantId: "T1" }],
        })
      ),
      teamChannelsHandler([
        {
          id: "chanPrivateSignal",
          displayName: "Private Signal",
          membershipType: "private",
        },
      ]),
      http.get(`${API}/teams/teamA/channels/chanPrivateSignal/members`, () =>
        HttpResponse.json({
          value: [
            { userId: "me", displayName: "Me", roles: [] },
            { userId: "dave", displayName: "Dave Guest", roles: [] },
          ],
        })
      ),
      http.get(`${API}/users/me`, () =>
        HttpResponse.json({ id: "me", userType: "Member" })
      ),
      http.get(`${API}/users/dave`, () =>
        HttpResponse.json({ id: "dave", userType: "Guest" })
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    const conversations = await listEligibleConversations(ctx());

    expect(conversations).toEqual([
      expect.objectContaining({
        conversationId: "channel:teamA:chanPrivateSignal",
        conversationKind: "private_channel",
      }),
    ]);
  });

  it("offers a private-team standard channel through /allMembers", async () => {
    serveListing();
    let directRequested = false;
    let allMembersRequested = false;
    server.use(
      http.get(`${API}/teams/teamA`, () =>
        HttpResponse.json({
          id: "teamA",
          displayName: "Team A",
          visibility: "private",
        })
      ),
      teamChannelsHandler([
        {
          id: "chanStandard",
          displayName: "General",
          membershipType: "standard",
        },
      ]),
      http.get(`${API}/teams/teamA/channels/chanStandard/allMembers`, () => {
        allMembersRequested = true;
        return HttpResponse.json({
          value: MEMBERS["teams/teamA/channels/chanStandard/allMembers"],
        });
      }),
      http.get(`${API}/teams/teamA/channels/chanStandard/members`, () => {
        directRequested = true;
        return HttpResponse.json({ value: [] });
      }),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    const conversations = await listEligibleConversations(ctx());

    expect(allMembersRequested).toBe(true);
    expect(directRequested).toBe(false);
    expect(conversations).toEqual([
      expect.objectContaining({
        conversationId: "channel:teamA:chanStandard",
        conversationKind: "standard_channel",
        label: "Team A / General",
        memberCount: 2,
      }),
    ]);
    // Only an actual private channel carries the lock badge.
    expect(conversations[0]?.isPrivate).toBeUndefined();
  });

  it("does not offer a public-team standard channel even with an external guest", async () => {
    serveListing();
    server.use(
      teamChannelsHandler([
        {
          id: "chanStandard",
          displayName: "General",
          membershipType: "standard",
        },
      ]),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    await expect(listEligibleConversations(ctx())).resolves.toEqual([]);
  });

  it("does not offer a private-team standard channel with no external member", async () => {
    serveListing();
    server.use(
      http.get(`${API}/teams/teamA`, () =>
        HttpResponse.json({
          id: "teamA",
          displayName: "Team A",
          visibility: "private",
        })
      ),
      teamChannelsHandler([
        {
          id: "chanStandardInternal",
          displayName: "General",
          membershipType: "standard",
        },
      ]),
      http.get(
        `${API}/teams/teamA/channels/chanStandardInternal/allMembers`,
        () =>
          HttpResponse.json({
            value:
              MEMBERS[
                "teams/teamA/channels/chanStandardInternal/allMembers"
              ],
          })
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    await expect(listEligibleConversations(ctx())).resolves.toEqual([]);
  });

  it("skips standard channels when the parent team is denied but keeps shared channels", async () => {
    serveListing();
    server.use(
      http.get(`${API}/teams/teamA`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      ),
      teamChannelsHandler([
        {
          id: "chanStandard",
          displayName: "General",
          membershipType: "standard",
        },
        {
          id: "chanShared",
          displayName: "Shared External",
          membershipType: "shared",
        },
      ]),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    const conversations = await listEligibleConversations(ctx());

    expect(conversations.map((conversation) => conversation.conversationId)).toEqual([
      "channel:teamA:chanShared",
    ]);
  });

  it("resolves a standard-channel guest through directory userType when the member payload has no guest signal", async () => {
    serveListing();
    server.use(
      http.get(`${API}/teams/teamA`, () =>
        HttpResponse.json({
          id: "teamA",
          displayName: "Team A",
          visibility: "private",
        })
      ),
      teamChannelsHandler([
        {
          id: "chanStandardSignal",
          displayName: "General",
          membershipType: "standard",
        },
      ]),
      http.get(
        `${API}/teams/teamA/channels/chanStandardSignal/allMembers`,
        () =>
          // The guest carries the host tenant id and no guest role, so only the
          // directory userType can prove it is external.
          HttpResponse.json({
            value: [
              { userId: "me", displayName: "Me", tenantId: "T1", roles: [] },
              {
                userId: "dave",
                displayName: "Dave Guest",
                tenantId: "T1",
                roles: [],
              },
            ],
          })
      ),
      http.get(`${API}/users/me`, () =>
        HttpResponse.json({ id: "me", userType: "Member" })
      ),
      http.get(`${API}/users/dave`, () =>
        HttpResponse.json({ id: "dave", userType: "Guest" })
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    const conversations = await listEligibleConversations(ctx());

    expect(conversations).toEqual([
      expect.objectContaining({
        conversationId: "channel:teamA:chanStandardSignal",
        conversationKind: "standard_channel",
      }),
    ]);
  });

  it("accepts a private-team standard channel and rejects a public-team one at save time", async () => {
    serveListing();
    server.use(
      http.get(`${API}/teams/teamA/channels/chanStandard`, () =>
        HttpResponse.json({
          id: "chanStandard",
          displayName: "General",
          membershipType: "standard",
        })
      ),
      http.get(`${API}/teams/teamA`, () =>
        HttpResponse.json({
          id: "teamA",
          displayName: "Team A",
          visibility: "private",
        })
      )
    );

    await expect(
      validateConversationForMapping(ctx(), "channel:teamA:chanStandard")
    ).resolves.toMatchObject({
      ok: true,
      conversation: {
        conversationId: "channel:teamA:chanStandard",
        conversationKind: "standard_channel",
      },
    });

    server.use(
      http.get(`${API}/teams/teamA`, () =>
        HttpResponse.json({
          id: "teamA",
          displayName: "Team A",
          visibility: "public",
        })
      )
    );

    await expect(
      validateConversationForMapping(ctx(), "channel:teamA:chanStandard")
    ).resolves.toMatchObject({ ok: false });
  });

  it("accepts a private channel and rejects a standard channel at save time", async () => {
    serveListing();
    server.use(
      http.get(`${API}/teams/teamA/channels/chanPrivateGuest`, () =>
        HttpResponse.json({
          id: "chanPrivateGuest",
          displayName: "Private Guest",
          membershipType: "private",
        })
      ),
      http.get(`${API}/teams/teamA/channels/chanStandard`, () =>
        HttpResponse.json({
          id: "chanStandard",
          displayName: "Standard",
          membershipType: "standard",
        })
      ),
      http.get(`${API}/teams/teamA`, () =>
        HttpResponse.json({ id: "teamA", displayName: "Team A" })
      )
    );

    await expect(
      validateConversationForMapping(ctx(), "channel:teamA:chanPrivateGuest")
    ).resolves.toMatchObject({
      ok: true,
      conversation: {
        conversationId: "channel:teamA:chanPrivateGuest",
        conversationKind: "private_channel",
        isPrivate: true,
      },
    });

    await expect(
      validateConversationForMapping(ctx(), "channel:teamA:chanStandard")
    ).resolves.toMatchObject({ ok: false });
  });

  it("reads members for a colon-containing chat id", async () => {
    serveListing();

    await expect(
      listConversationMembers(ctx(), `chat:${CHAT_ID}`)
    ).resolves.toEqual([
      { providerUserId: "me", name: "Me", isExternal: false },
      {
        providerUserId: "alice",
        name: "Alice External",
        email: "alice@acme.example",
        isExternal: true,
      },
    ]);
  });

  it("validates a colon-containing chat id before saving a mapping", async () => {
    serveListing();
    server.use(
      http.get(`${API}/chats/${ENCODED_CHAT_ID}`, () =>
        HttpResponse.json({ id: CHAT_ID, chatType: "oneOnOne" })
      )
    );

    const result = await validateConversationForMapping(ctx(), `chat:${CHAT_ID}`);

    expect(result).toMatchObject({
      ok: true,
      conversation: {
        conversationId: `chat:${CHAT_ID}`,
        conversationKind: "direct_chat",
        label: "Chat with Alice External",
      },
    });
  });

  it("returns undefined for a member lookup it cannot complete", async () => {
    server.use(
      http.get(`${API}/chats/${ENCODED_CHAT_ID}/members`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      )
    );

    await expect(
      listConversationMembers(ctx(), `chat:${CHAT_ID}`)
    ).resolves.toBeUndefined();
  });
});

describe("Microsoft Teams discovery diagnostics", () => {
  it("does not send an OData projection for associated teams", () => {
    expect(associatedTeamsUrl()).not.toContain("$select");
  });

  it("rejects with consent guidance when every team channel list is denied", async () => {
    server.use(
      http.get(`${API}/me/teamwork/associatedTeams`, () =>
        HttpResponse.json({ value: [{ id: "teamA", displayName: "Team A" }] })
      ),
      http.get(`${API}/teams/teamA/channels`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    await expect(listEligibleConversations(ctx())).rejects.toThrow(
      /tenant-wide admin consent/
    );
  });

  it("rejects when every channel member lookup is denied", async () => {
    server.use(
      http.get(`${API}/me/teamwork/associatedTeams`, () =>
        HttpResponse.json({ value: [{ id: "teamA", displayName: "Team A" }] })
      ),
      teamChannelsHandler([
        {
          id: "chanShared",
          displayName: "Shared",
          membershipType: "shared",
        },
      ]),
      http.get(`${API}/teams/teamA/channels/chanShared/allMembers`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    await expect(listEligibleConversations(ctx())).rejects.toThrow(
      /tenant-wide admin consent/
    );
  });

  it("rejects when every chat member lookup is denied and no channel is eligible", async () => {
    server.use(
      http.get(`${API}/me/teamwork/associatedTeams`, () =>
        HttpResponse.json({ value: [] })
      ),
      http.get(`${API}/teams/teamA/channels`, () =>
        HttpResponse.json({ value: [] })
      ),
      http.get(`${API}/me/chats`, () =>
        HttpResponse.json({
          value: [{ id: "chatDenied", chatType: "oneOnOne" }],
        })
      ),
      http.get(`${API}/chats/chatDenied/members`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      )
    );

    await expect(listEligibleConversations(ctx())).rejects.toThrow(
      /tenant-wide admin consent/
    );
  });

  it("returns an empty list, not an error, when every conversation is readable but ineligible", async () => {
    server.use(
      http.get(`${API}/me/teamwork/associatedTeams`, () =>
        HttpResponse.json({ value: [{ id: "teamA", displayName: "Team A" }] })
      ),
      teamChannelsHandler([
        {
          id: "chanInternal",
          displayName: "Shared Internal",
          membershipType: "shared",
        },
      ]),
      http.get(`${API}/teams/teamA/channels/chanInternal/allMembers`, () =>
        HttpResponse.json({ value: MEMBERS["teams/teamA/channels/chanInternal/allMembers"] })
      ),
      http.get(`${API}/me/chats`, () =>
        HttpResponse.json({
          value: [{ id: "chatInternal", chatType: "oneOnOne" }],
        })
      ),
      http.get(`${API}/chats/chatInternal/members`, () =>
        HttpResponse.json({ value: MEMBERS["chats/chatInternal/members"] })
      )
    );

    await expect(listEligibleConversations(ctx())).resolves.toEqual([]);
  });

  it("returns the eligible rows when only one discovery request is denied", async () => {
    server.use(
      http.get(`${API}/me/teamwork/associatedTeams`, () =>
        HttpResponse.json({ value: [{ id: "teamA", displayName: "Team A" }] })
      ),
      teamChannelsHandler([
        {
          id: "chanShared",
          displayName: "Shared",
          membershipType: "shared",
        },
      ]),
      http.get(`${API}/teams/teamA/channels/chanShared/allMembers`, () =>
        HttpResponse.json({ error: { code: "Forbidden" } }, { status: 403 })
      ),
      http.get(`${API}/me/chats`, () =>
        HttpResponse.json({ value: [{ id: CHAT_ID, chatType: "oneOnOne" }] })
      ),
      http.get(`${API}/chats/${ENCODED_CHAT_ID}/members`, () =>
        HttpResponse.json({ value: MEMBERS[`chats/${ENCODED_CHAT_ID}/members`] })
      )
    );

    const conversations = await listEligibleConversations(ctx());

    expect(conversations.map((conversation) => conversation.conversationId)).toEqual([
      `chat:${CHAT_ID}`,
    ]);
  });

  it("encodes an explicit membership-type filter on the channel list", () => {
    const url = teamChannelsUrl("teamA", "private");
    expect(url).toContain(
      `$filter=${encodeURIComponent("membershipType eq 'private'")}`
    );
    expect(teamChannelsUrl("teamA")).not.toContain("$filter");
  });

  it("offers a private channel returned only by the filtered request", async () => {
    serveListing();
    server.use(
      teamChannelsHandler(
        [
          {
            id: "chanGeneral",
            displayName: "General",
            membershipType: "standard",
          },
        ],
        {
          private: [
            {
              id: "chanPrivateGuest",
              displayName: "Private Guest",
              membershipType: "private",
            },
          ],
        }
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    const conversations = await listEligibleConversations(ctx());

    expect(conversations.map((conversation) => conversation.conversationId)).toEqual([
      "channel:teamA:chanPrivateGuest",
    ]);
  });

  it("counts a channel repeated in the filtered response once", async () => {
    serveListing();
    server.use(
      teamChannelsHandler(
        [{ id: "chanPrivateGuest", displayName: "Private Guest" }],
        {
          private: [
            {
              id: "chanPrivateGuest",
              displayName: "Private Guest",
              membershipType: "private",
            },
          ],
        }
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    const conversations = await listEligibleConversations(ctx());

    expect(conversations).toHaveLength(1);
    expect(conversations[0]).toMatchObject({
      conversationId: "channel:teamA:chanPrivateGuest",
      conversationKind: "private_channel",
      isPrivate: true,
    });
  });

  it("keeps the unfiltered result when a filter is rejected with 400", async () => {
    serveListing();
    server.use(
      teamChannelsHandler(
        [
          {
            id: "chanGeneral",
            displayName: "General",
            membershipType: "standard",
          },
        ],
        { privateStatus: 400, sharedStatus: 400 }
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    await expect(listEligibleConversations(ctx())).resolves.toEqual([]);
  });

  it("uses the channel detail when the list omits membershipType", async () => {
    serveListing();
    server.use(
      teamChannelsHandler([{ id: "chanPrivateGuest", displayName: "Private Guest" }]),
      http.get(`${API}/teams/teamA/channels/chanPrivateGuest`, () =>
        HttpResponse.json({
          id: "chanPrivateGuest",
          displayName: "Private Guest",
          membershipType: "private",
        })
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    const conversations = await listEligibleConversations(ctx());

    expect(conversations.map((conversation) => conversation.conversationId)).toEqual([
      "channel:teamA:chanPrivateGuest",
    ]);
  });

  it("skips a channel whose type is missing from both list and detail", async () => {
    serveListing();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    server.use(
      teamChannelsHandler([{ id: "chanPrivateGuest", displayName: "Private Guest" }]),
      http.get(`${API}/teams/teamA/channels/chanPrivateGuest`, () =>
        HttpResponse.json({
          id: "chanPrivateGuest",
          displayName: "Private Guest",
        })
      ),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    await expect(listEligibleConversations(ctx())).resolves.toEqual([]);

    const summary = warn.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes("[teams] discovery"));
    expect(summary).toContain("rawChannels: 1");
    expect(summary).toContain("unknownType: 1");
    expect(summary).toContain("channels: 0");
  });

  it("logs raw channel and membership-type counts in the summary", async () => {
    serveListing();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    server.use(
      teamChannelsHandler([
        {
          id: "chanGeneral",
          displayName: "General",
          membershipType: "standard",
        },
      ]),
      http.get(`${API}/me/chats`, () => HttpResponse.json({ value: [] }))
    );

    await listEligibleConversations(ctx());

    const summary = warn.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes("[teams] discovery"));
    expect(summary).toContain("rawChannels: 1");
    expect(summary).toContain("standard: 1");
    expect(summary).toContain("private: 0");
    expect(summary).toContain("shared: 0");
    expect(summary).toContain("eligible: 0");
  });
});
