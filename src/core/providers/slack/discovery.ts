/**
 * Static Slack field discovery.
 *
 * Slack reuses the provider-neutral conversation field list; the raw record
 * shape is produced entirely by the Slack handler.
 */

import {
  CONVERSATION_MESSAGE_FIELDS,
  conversationFieldDiscovery,
} from "../../communication/discovery";

export const SLACK_MESSAGE_FIELDS = CONVERSATION_MESSAGE_FIELDS;
export const slackFieldDiscovery = conversationFieldDiscovery;
