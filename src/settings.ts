import type { SettingsFormField, SettingsFormFieldValidatorEvent, TriggerContext } from '@devvit/public-api';
import type { Settings } from './types.js';

export const configSettings: SettingsFormField[] = [
  {
    type: 'boolean',
    name: 'requirePrefix',
    label: 'Require u/ prefix',
    helpText: 'Mentions must contain the u/ username-linking prefix. Disable to check for any match.',
    defaultValue: true,
  },
  {
    type: 'boolean',
    name: 'ignoreMods',
    label: 'Ignore Moderators',
    helpText: 'Ignore mentions made by subreddit moderators',
    defaultValue: false,
  },
  {
    type: 'string',
    name: 'excludedMods',
    label: 'Excluded Moderators',
    helpText: 'Ignore mentions of these moderators, entered as a comma-separated list (AutoModerator and app account automatically excluded)',
    defaultValue: '',
  },
  {
    type: 'group',
    label: 'Actions',
    fields: [
      {
        type: 'boolean',
        name: 'reportContent',
        label: 'Report Content',
        helpText: 'Submit report on content that mentions a subreddit moderator',
        defaultValue: false,
      },
      {
        type: 'boolean',
        name: 'filterContent',
        label: 'Filter Content',
        helpText: 'Filter content that mentions a subreddit moderator to the ModQueue for review (ignored if Remove Content is enabled)',
        defaultValue: false,
      },
      {
        type: 'boolean',
        name: 'lockContent',
        label: 'Lock Content',
        helpText: 'Lock content that mentions a subreddit moderator',
        defaultValue: false,
      },
      {
        type: 'boolean',
        name: 'removeContent',
        label: 'Remove Content',
        helpText: 'Remove content that mentions a subreddit moderator',
        defaultValue: false,
      },
    ],
  },
  {
    type: 'group',
    label: 'Modmail',
    fields: [
      {
        type: 'boolean',
        name: 'modmailContent',
        label: 'Send Modmail',
        helpText: 'Send modmail about content that mentions a subreddit moderator',
        defaultValue: true,
      },
      {
        type: 'boolean',
        name: 'modmailNotification',
        label: 'Send to Notifications Folder',
        helpText: 'Route Modmail alerts into the Modmail Notifications folder',
        defaultValue: false,
      },
    ],
  },
  {
    type: 'group',
    label: 'Slack or Discord',
    fields: [
      {
        type: 'string',
        name: 'webhookURL',
        label: 'Webhook URLs',
        helpText: 'Enter one or more comma-separated Slack or Discord webhook URLs',
        defaultValue: '',
        onValidate: validateWebhookURL,
      },
    ],
  },
];

/**
 * Parse comma-separated excluded moderator usernames, stripping u/ prefixes, whitespace, and empty entries
 * @param excludedMods Optional comma-separated moderator username string
 * @returns Set of lowercase moderator usernames
 */
export function parseExcludedMods(excludedMods?: string): Set<string> {
  if (!excludedMods) {
    return new Set();
  }
  return new Set(
    excludedMods
      .replace(/(\/?u\/)|\s/g, "")
      .toLowerCase()
      .split(",")
      .filter(Boolean)
  );
}

/**
 * Parse comma-separated webhook URLs, trimming whitespace and removing empty/duplicate entries
 * @param webhookURL Optional comma-separated webhook URL string
 * @returns Array of unique non-empty webhook URL strings
 */
export function parseWebhookURLs(webhookURL?: string): string[] {
  if (!webhookURL) {
    return [];
  }
  return [
    ...new Set(
      webhookURL
        .split(",")
        .map((url) => url.trim())
        .filter((url) => url.length > 0)
    ),
  ];
}

/**
 * Validates webhook URL string(s) from app configuration
 * @param event A SettingsFormFieldValidatorEvent object
 * @returns Returns a string containing an error message if invalid
 */
function validateWebhookURL(event: SettingsFormFieldValidatorEvent<string>): void | string {
  const urls = parseWebhookURLs(event.value);
  if (
    urls.some(
      (url) =>
        !(
          url.startsWith("https://hooks.slack.com/") ||
          url.startsWith("https://discord.com/api/webhooks/")
        )
    )
  ) {
    return "Must be valid Slack or Discord webhook URL(s)";
  }
}

/**
 * Returns true if at least one action or notification is enabled in app settings
 * @param settings App installation settings
 */
export function hasEnabledActionOrNotification(settings: Settings): boolean {
  return Boolean(
    settings.reportContent ||
      settings.filterContent ||
      settings.lockContent ||
      settings.removeContent ||
      settings.modmailContent ||
      parseWebhookURLs(settings.webhookURL).length > 0
  );
}

/**
 * Load and return current app configuration settings
 * @param context A TriggerContext object
 * @returns A Promise that resolves to a {@link Settings} object
 */
export async function getValidatedSettings(context: TriggerContext): Promise<Settings> {
  return (await context.settings.getAll()) as Settings;
}
