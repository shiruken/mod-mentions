import type { Context, TriggerContext } from "@devvit/public-api";
import type { User } from "./types.js";
import { logger } from "./logger.js";

/** Time-to-live (in seconds) for cached moderator list to self-heal missed webhooks (24 hours) */
export const MODERATOR_CACHE_TTL_SECONDS = 60 * 60 * 24;

/**
 * Read {@link User} object for `username` from Redis hash.
 * Creates a new User if `username` does not already exist or cannot be read.
 * @param username A Reddit username
 * @param context A TriggerContext object
 * @returns A Promise that resolves to a {@link User} object
 */
export async function getUserData(username: string, context: TriggerContext): Promise<User> {
  let value: string | undefined;
  try {
    value = await context.redis.hGet("users", username);
  } catch (e) {
    logger.storage.error(`Error reading u/${username} from Redis`, e);
    return { count: 0, objects: [] };
  }

  if (!value) {
    return { count: 0, objects: [] };
  }

  try {
    const parsed = JSON.parse(value) as Partial<User>;
    return {
      count: typeof parsed.count === "number" ? parsed.count : 0,
      objects: Array.isArray(parsed.objects) ? parsed.objects : [],
    };
  } catch (e) {
    logger.storage.error(`Error parsing Redis data for u/${username}`, e);
    return { count: 0, objects: [] };
  }
}

/**
 * Write {@link User} object for `username` in Redis hash.
 * Automatically prunes `user.objects` to 50 most recent Reddit object ids.
 * @param username A Reddit username associated with `user`
 * @param user A {@link User} object
 * @param context A TriggerContext object
 */
export async function storeUserData(username: string, user: User, context: TriggerContext): Promise<void> {
  while (user.objects.length > 50) {
    const object = user.objects.shift();
    logger.storage.debug(`Dropped ${object} from u/${username} in Redis`);
  }
  await context.redis
    .hSet("users", { [username]: JSON.stringify(user) })
    .catch((e) => logger.storage.error(`Error writing u/${username} to Redis`, e));
}

/**
 * Get array of all usernames and associated counts from Redis hash sorted by count descending
 * @param context A Context object
 * @returns A promise that resolves to an array of `[username, count]` tuples
 */
export async function getUsersCountSorted(context: Context): Promise<[string, number][]> {
  let users: Record<string, string>;
  try {
    users = await context.redis.hGetAll("users");
  } catch (e) {
    logger.storage.error("Error reading users from Redis", e);
    return [];
  }

  const counts: [string, number][] = [];
  for (const username in users) {
    try {
      const user = JSON.parse(String(users[username])) as Partial<User>;
      if (typeof user.count === "number") {
        counts.push([username, user.count]);
      }
    } catch (e) {
      logger.storage.error(`Error parsing Redis data for u/${username}`, e);
    }
  }
  counts.sort((a, b) => b[1] - a[1]);
  return counts;
}

/**
 * Get array of cached moderator usernames from Redis
 * @param context A TriggerContext object
 * @returns A promise that resolves to an array of moderator usernames, or undefined if missing/unreadable
 */
export async function getModerators(context: TriggerContext): Promise<string[] | undefined> {
  let moderators: string | undefined;
  try {
    moderators = await context.redis.get("mods");
  } catch (e) {
    logger.modlist.error("Error fetching cached modlist from Redis", e);
    return undefined;
  }

  if (!moderators) {
    return undefined;
  }
  return moderators.split(",");
}

/**
 * Write array of moderator usernames in Redis with a 24-hour atomic expiration TTL
 * @param moderators Array of moderator usernames
 * @param context A TriggerContext object
 */
export async function storeModerators(moderators: string[], context: TriggerContext): Promise<void> {
  await context.redis
    .set("mods", moderators.toString(), {
      expiration: new Date(Date.now() + MODERATOR_CACHE_TTL_SECONDS * 1000),
    })
    .then(() =>
      logger.modlist.info(
        `Wrote ${moderators.length} moderators to Redis with ${MODERATOR_CACHE_TTL_SECONDS}s TTL`
      )
    )
    .catch((e) => logger.modlist.error("Error writing moderators to Redis", e));
}

/**
 * Clear cached modlist from Redis
 * @param context A TriggerContext object
 */
export async function clearModerators(context: TriggerContext): Promise<void> {
  await context.redis.del("mods");
}
