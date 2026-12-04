/**
 * Suggested Slack communication mappings.
 *
 * Slack uses the provider-neutral conversation defaults: a Slack message has no
 * separate To/Cc lists and no subject, and the conversation is the recipient.
 */

import { conversationCommunicationDefaults } from "../../communication/defaults";
import type { FieldMappingRule } from "../../types/mapping";

export const slackCommunicationDefaults: FieldMappingRule[] =
  conversationCommunicationDefaults;
