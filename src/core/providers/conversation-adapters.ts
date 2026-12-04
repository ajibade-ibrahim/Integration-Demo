/**
 * Slack and Teams adapters for the generic conversation UI.
 *
 * Each provider exposes the same four operations the route and picker need, so
 * the API and pages can stay provider-neutral.
 */

import type { ConversationProviderAdapter } from "../registries/conversation-provider-registry";
import { connectHrefFor } from "./connect-url";
import { SLACK_PROVIDER_NAME } from "./slack/provider";
import {
  listConversationMembers as listSlackMembers,
  listEligibleConversations as listSlackConversations,
  validateConversationForMapping as validateSlackConversation,
} from "./slack/conversations";
import { TEAMS_PROVIDER_NAME } from "./teams/provider";
import {
  listConversationMembers as listTeamsMembers,
  listEligibleConversations as listTeamsConversations,
  validateConversationForMapping as validateTeamsConversation,
} from "./teams/conversations";

export const slackConversationAdapter: ConversationProviderAdapter = {
  providerName: SLACK_PROVIDER_NAME,
  label: "Slack",
  connectHref: (integrationId) => connectHrefFor(SLACK_PROVIDER_NAME, integrationId),
  kindLabels: {
    shared_channel: { singular: "Shared channel", plural: "Shared channels" },
    direct_chat: { singular: "Connect DM", plural: "Connect DMs" },
    group_chat: { singular: "Group DM", plural: "Group DMs" },
  },
  listEligibleConversations: listSlackConversations,
  validateConversationForMapping: validateSlackConversation,
  // The adapter's optional kind is Teams-only; Slack's third parameter is a
  // user cache, so wrap it to keep the shared interface honest.
  listConversationMembers: (ctx, conversationId) =>
    listSlackMembers(ctx, conversationId),
  emptyCopy:
    "No eligible Slack conversations were found. A shared channel, an external DM, or a group DM with an external person is required. Private shared channels the authorizing user is not in are not offered.",
};

export const teamsConversationAdapter: ConversationProviderAdapter = {
  providerName: TEAMS_PROVIDER_NAME,
  label: "Microsoft Teams",
  connectHref: (integrationId) => connectHrefFor(TEAMS_PROVIDER_NAME, integrationId),
  kindLabels: {
    shared_channel: { singular: "Shared channel", plural: "Shared channels" },
    private_channel: { singular: "Private channel", plural: "Private channels" },
    standard_channel: {
      singular: "Private-team channel",
      plural: "Private-team channels",
    },
    direct_chat: { singular: "Direct chat", plural: "Direct chats" },
    group_chat: { singular: "Group chat", plural: "Group chats" },
  },
  listEligibleConversations: listTeamsConversations,
  validateConversationForMapping: validateTeamsConversation,
  listConversationMembers: listTeamsMembers,
  emptyCopy:
    "No eligible Microsoft Teams conversations were found. Only private channels (lock icon), shared channels, private-team standard channels, and chats with external people are eligible. A standard channel is offered only inside a private team and only with an external person; a public-team standard channel (including General in a public team) is not eligible. Private channels the authorizing user is not in are not offered. Check the server log for a discovery summary.",
};
