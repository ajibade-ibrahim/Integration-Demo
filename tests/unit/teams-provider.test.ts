import { describe, expect, it } from "vitest";

import {
  teamsProvider,
  TEAMS_COMMUNICATION_SCOPES,
} from "@/core/providers/teams/provider";
import { normalizeGrantedScopes } from "@/core/providers/outlook/api";

function idToken(payload: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value))
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode(payload)}.signature`;
}

describe("Microsoft Teams provider", () => {
  it("decodes tid and oid from the id token", () => {
    const auth = teamsProvider.auth;
    if (auth.kind !== "oauth") throw new Error("expected oauth");

    const parsed = auth.parseTokenResponse({
      access_token: "token",
      refresh_token: "refresh",
      expires_in: "3600",
      scope: "openid offline_access User.Read",
      id_token: idToken({
        tid: "tenant-1",
        oid: "object-1",
        preferred_username: "me@our-company.example",
      }),
    });

    expect(parsed.metadata).toMatchObject({
      tid: "tenant-1",
      oid: "object-1",
      preferred_username: "me@our-company.example",
    });
  });

  it("scopes the account by tenant and object id, using the metadata keys Outlook stores", () => {
    expect(
      teamsProvider.tenantScopeValue?.({
        tid: "tenant-1",
        oid: "object-1",
      })
    ).toBe("tenant-1:object-1");

    expect(teamsProvider.tenantScopeValue?.({ oid: "object-1" })).toBe(
      "object-1"
    );
    expect(teamsProvider.tenantScopeValue?.({ tid: "tenant-1" })).toBeUndefined();
  });

  it("canonicalizes Graph permission names returned in any casing", () => {
    const granted = normalizeGrantedScopes(
      "openid offline_access user.read team.readbasic.all channel.readbasic.all channelmember.read.all channelmessage.read.all chat.read user.read.all",
      { hasIdToken: true, hasRefreshToken: true }
    );

    expect(granted).toEqual(
      expect.arrayContaining(
        TEAMS_COMMUNICATION_SCOPES.map((scope) =>
          scope.startsWith("https://graph.microsoft.com/")
            ? scope
            : scope
        )
      )
    );
    expect(granted).toContain(
      "https://graph.microsoft.com/ChannelMessage.Read.All"
    );
  });

  it("requests exactly the selected bundle, not TeamMember.Read.All", () => {
    expect(TEAMS_COMMUNICATION_SCOPES).toContain(
      "https://graph.microsoft.com/ChannelMember.Read.All"
    );
    expect(TEAMS_COMMUNICATION_SCOPES).not.toContain(
      "https://graph.microsoft.com/TeamMember.Read.All"
    );
  });
});
