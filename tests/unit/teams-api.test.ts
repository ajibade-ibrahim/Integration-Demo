import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

import {
  channelMembersUrl,
  channelMessagesUrl,
  chatMembersUrl,
  chatMessagesUrl,
  pagedGraphValues,
  TEAMS_MESSAGE_HEADERS,
  teamsSession,
  teamUrl,
} from "@/core/providers/teams/api";
import { ProviderHttpError } from "@/core/sync/errors";
import type { SessionContext } from "@/core/providers/http";

const API = "https://graph.test/v1.0";
const server = setupServer();

function ctx(): SessionContext {
  return {
    integrationId: "integration-teams-api",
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

describe("Teams Graph URLs", () => {
  it("requests team visibility for the private-team standard-channel rule", () => {
    expect(teamUrl("team")).toContain("$select=id,displayName,visibility");
  });

  it("clamps $top to 50 even when the shared page size is larger", () => {
    expect(channelMessagesUrl("team", "channel", { top: 500 })).toContain(
      "$top=50"
    );
    expect(chatMessagesUrl("chat", { top: 500 })).toContain("$top=50");
  });

  it("pairs the chat $filter with a matching $orderby", () => {
    const url = chatMessagesUrl("chat", {
      overlapStart: new Date("2026-01-01T00:00:00Z"),
    });
    expect(url).toContain("$orderby=lastModifiedDateTime%20desc");
    expect(decodeURIComponent(url)).toContain(
      "lastModifiedDateTime ge 2026-01-01T00:00:00.000Z"
    );
  });

  it("does not project derived fields from conversationMember collections", () => {
    const privateUrl = channelMembersUrl("team", "channel", { direct: true });
    expect(privateUrl).toContain("/members?$top=100");
    expect(privateUrl).not.toContain("$select");
    expect(privateUrl).not.toContain("userId");

    const sharedUrl = channelMembersUrl("team", "channel");
    expect(sharedUrl).toContain("/allMembers");
    expect(sharedUrl).not.toContain("$top");
    expect(sharedUrl).not.toContain("$select");

    const chatUrl = chatMembersUrl("chat");
    expect(chatUrl).toContain("/members?$top=100");
    expect(chatUrl).not.toContain("$select");
    expect(chatUrl).not.toContain("userId");
  });
});

describe("pagedGraphValues", () => {
  it("follows @odata.nextLink and sends the Teams enum header", async () => {
    let seenPrefer: string | null = null;

    server.use(
      http.get(`${API}/items`, ({ request }) => {
        seenPrefer = request.headers.get("prefer");
        return HttpResponse.json({
          value: [{ id: "one" }],
          "@odata.nextLink": `${API}/items/page-2`,
        });
      }),
      http.get(`${API}/items/page-2`, () =>
        HttpResponse.json({ value: [{ id: "two" }] })
      )
    );

    const ids: unknown[] = [];
    for await (const item of pagedGraphValues(
      teamsSession(ctx()),
      `${API}/items`,
      { headers: TEAMS_MESSAGE_HEADERS, guard: () => false }
    )) {
      ids.push(item["id"]);
    }

    expect(ids).toEqual(["one", "two"]);
    expect(seenPrefer).toBe("include-unknown-enum-members");
  });

  it("surfaces a Graph 403 as a non-retryable ProviderHttpError", async () => {
    server.use(
      http.get(`${API}/forbidden`, () =>
        HttpResponse.json(
          { error: { code: "Forbidden", message: "Missing consent" } },
          { status: 403 }
        )
      )
    );

    await expect(
      teamsSession(ctx()).getJson(`${API}/forbidden`)
    ).rejects.toMatchObject({
      name: "ProviderHttpError",
      status: 403,
    });

    await expect(
      teamsSession(ctx()).getJson(`${API}/forbidden`)
    ).rejects.toBeInstanceOf(ProviderHttpError);
  });
});
