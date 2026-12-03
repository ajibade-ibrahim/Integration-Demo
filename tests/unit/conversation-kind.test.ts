import { describe, expect, it } from "vitest";

import {
  conversationKindFilters,
  conversationKindLabel,
} from "@/app/customers/conversation-kind";
import {
  slackConversationAdapter,
  teamsConversationAdapter,
} from "@/core/providers/conversation-adapters";

describe("conversation kind filters", () => {
  it("includes private channels for Teams and the all-provider view", () => {
    expect(
      conversationKindFilters("teams").map((filter) => filter.kind)
    ).toContain("private_channel");
    expect(
      conversationKindFilters(undefined).map((filter) => filter.kind)
    ).toContain("private_channel");
  });

  it("omits the always-empty private-channel filter for Slack", () => {
    expect(
      conversationKindFilters("slack").map((filter) => filter.kind)
    ).not.toContain("private_channel");
  });

  it("labels a private channel for Teams and does not claim it for Slack", () => {
    expect(conversationKindLabel("teams", "private_channel")).toEqual({
      singular: "Private channel",
      plural: "Private channels",
    });
    expect(teamsConversationAdapter.kindLabels["private_channel"]).toEqual({
      singular: "Private channel",
      plural: "Private channels",
    });
    expect(
      slackConversationAdapter.kindLabels["private_channel"]
    ).toBeUndefined();
  });
});
