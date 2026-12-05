# Privacy Policy

*Last updated: December 5, 2026*

Moderator Mentions is a Reddit Devvit app installed by subreddit moderators to detect moderator username mentions in their subreddit, optionally action the content, and send notifications. Data on Reddit is governed by the [Reddit Privacy Policy](https://www.reddit.com/policies/privacy-policy).

## Data Stored on Reddit (Devvit Redis)

Moderator Mentions stores its data in Reddit's per-subreddit Devvit Redis store. Each subreddit installation is isolated. Data is never shared across subreddits or sent to any server controlled by the developer.

| Data | Purpose | Retention |
|---|---|---|
| **Moderator mention counts and recent content IDs per user** (username, total mention count, and up to 50 most recent post or comment IDs) | Avoid duplicate actions or notifications when content is edited, display repeat mention counts in notifications, and generate the Top 10 leaderboard via Modmail | Recent content IDs are pruned to the 50 most recent items per user; usernames and mention counts are kept until the app is uninstalled |
| **Moderator list cache** (subreddit moderator usernames and `<subreddit>-ModTeam`) | Match mentions against the current subreddit moderator list without fetching it on every post or comment | Refreshed on app install/upgrade and moderator list changes; kept until updated or the app is uninstalled |

Moderator Mentions does not store post or comment text in Redis.

Runtime logs on Reddit's Devvit platform record basic event details (such as content IDs, usernames, mention counts, and actions taken) and do not log raw post or comment text.

## Data Sent to Third-Party Services

By default, Moderator Mentions only sends notifications via Reddit Modmail (and performs any enabled moderation actions on Reddit) and does not send data outside Reddit.

If subreddit moderators configure a **Slack** (`hooks.slack.com`) or **Discord** (`discord.com`) webhook URL, Moderator Mentions sends notifications directly to that URL. Webhook messages may include:

* Mentioned moderator username(s) and content type (post or comment)
* Permalink to the post or comment
* Author username (along with subreddit repeat mention count, if more than once)
* Post title, post body, or comment text

Depending on the destination, the [Slack Privacy Policy](https://slack.com/trust/privacy/privacy-policy) or [Discord Privacy Policy](https://discord.com/privacy) applies to sent messages. Moderator Mentions does not sell data, track users across subreddits, or share data with any other third parties.

## Data Deletion

* Recent tracked content IDs per user are automatically pruned to the 50 most recent items.
* Uninstalling Moderator Mentions from a subreddit stops all collection and lets Reddit clear the installation's Redis data.
* Moderator Mentions cannot modify or delete messages once they have been delivered to an external Slack or Discord channel.
* To request deletion of your Reddit account or content, contact Reddit directly under the [Reddit Privacy Policy](https://www.reddit.com/policies/privacy-policy).

## Changes and Contact

This policy may be updated when the app changes. If you have questions or concerns, open an issue on [GitHub](https://github.com/shiruken/mod-mentions/issues).

See also: [Terms of Service](TERMS.md)
