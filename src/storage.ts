import type { Context, TriggerContext } from "@devvit/public-api";
import type { LeaderboardResult } from "./types.js";
import { logger } from "./logger.js";

/** Time-to-live (in seconds) for cached moderator list to self-heal missed webhooks (24 hours) */
export const MODERATOR_CACHE_TTL_SECONDS = 60 * 60 * 24;

/** Time-to-live (in seconds) for per-content deduplication keys (365 days) */
export const SEEN_CONTENT_TTL_SECONDS = 60 * 60 * 24 * 365;

const LEADERBOARD_KEY = "leaderboard";
const LEGACY_USERS_KEY = "users";
const MIGRATION_KEY = "leaderboard_migrated";
const MIGRATION_LOCK_KEY = "leaderboard_migrating";
const MIGRATION_LOCK_TTL_SECONDS = 60;
const MIGRATION_SCAN_COUNT = 100;
const SEEN_KEY_PREFIX = "seen:";

type LegacyUserRecord = {
  count?: unknown;
  objects?: unknown;
};

/**
 * Atomically claim a post or comment ID as seen so edits and concurrent triggers do not re-fire.
 * @param id Reddit post (`t3_`) or comment (`t1_`) fullname
 * @param context A TriggerContext object
 * @returns `true` if this is the first time seeing `id` (or on Redis error, failing open), `false` if already seen
 */
export async function markContentSeen(id: string, context: TriggerContext): Promise<boolean> {
  const key = `${SEEN_KEY_PREFIX}${id}`;
  try {
    const written = await context.redis.set(key, "1", {
      nx: true,
      expiration: new Date(Date.now() + SEEN_CONTENT_TTL_SECONDS * 1000),
    });
    return Boolean(written);
  } catch (e) {
    logger.storage.error(`Error marking ${id} as seen in Redis`, e);
    return true;
  }
}

/**
 * Atomically increment a user's all-time moderator mention count in the leaderboard sorted set.
 * @param username Reddit username
 * @param context A TriggerContext object
 * @returns New all-time mention count for `username` (falls back to `1` on Redis error)
 */
export async function incrementUserMentionCount(
  username: string,
  context: TriggerContext
): Promise<number> {
  try {
    return await context.redis.zIncrBy(LEADERBOARD_KEY, username, 1);
  } catch (e) {
    logger.storage.error(`Error incrementing mention count for u/${username} in Redis`, e);
    return 1;
  }
}

/**
 * Fetch the top users and total tracked user count from the leaderboard sorted set.
 * @param context A Context object
 * @param limit Maximum number of top users to return (default 10)
 * @returns Top users sorted descending by count and total tracked user count
 */
export async function getLeaderboard(
  context: Context,
  limit = 10
): Promise<LeaderboardResult> {
  try {
    const [entries, totalUsers] = await Promise.all([
      context.redis.zRange(LEADERBOARD_KEY, 0, limit - 1, {
        by: "rank",
        reverse: true,
      }),
      context.redis.zCard(LEADERBOARD_KEY),
    ]);
    return {
      topUsers: entries.map(({ member, score }) => [member, score]),
      totalUsers,
    };
  } catch (e) {
    logger.storage.error("Error reading leaderboard from Redis", e);
    return { topUsers: [], totalUsers: 0 };
  }
}

/**
 * One-time idempotent migration from the legacy `"users"` hash to the `"leaderboard"` sorted set
 * and `"seen:<id>"` deduplication keys. Safe to call on `AppUpgrade`, before mentions, and before
 * leaderboard generation; becomes a single O(1) Redis check once completed.
 * @param context A Context or TriggerContext object
 */
export async function ensureLegacyUsersMigrated(context: Context | TriggerContext): Promise<void> {
  try {
    const migrated = await context.redis.get(MIGRATION_KEY);
    if (migrated) {
      return;
    }
  } catch (e) {
    logger.storage.error("Error checking legacy user migration status in Redis", e);
    return;
  }

  let lockAcquired: string | undefined;
  try {
    lockAcquired = await context.redis.set(MIGRATION_LOCK_KEY, "1", {
      nx: true,
      expiration: new Date(Date.now() + MIGRATION_LOCK_TTL_SECONDS * 1000),
    });
  } catch (e) {
    logger.storage.error("Error acquiring legacy user migration lock in Redis", e);
    return;
  }

  if (!lockAcquired) {
    logger.storage.debug("Legacy user migration already in progress; skipping");
    return;
  }

  try {
    let cursor = 0;
    let migratedUsers = 0;
    let migratedObjects = 0;
    const seenExpiration = new Date(Date.now() + SEEN_CONTENT_TTL_SECONDS * 1000);

    do {
      const scanResult = await context.redis.hScan(
        LEGACY_USERS_KEY,
        cursor,
        undefined,
        MIGRATION_SCAN_COUNT
      );
      cursor = scanResult.cursor;

      const members: { member: string; score: number }[] = [];
      const seenIds: string[] = [];

      for (const { field: username, value } of scanResult.fieldValues) {
        try {
          const parsed = JSON.parse(value) as LegacyUserRecord;
          if (typeof parsed.count === "number" && parsed.count > 0) {
            members.push({ member: username, score: parsed.count });
          }
          if (Array.isArray(parsed.objects)) {
            for (const objId of parsed.objects) {
              if (typeof objId === "string" && objId.length > 0) {
                seenIds.push(objId);
              }
            }
          }
        } catch (e) {
          logger.storage.error(`Error parsing legacy Redis data for u/${username} during migration`, e);
        }
      }

      if (members.length > 0) {
        await context.redis.zAdd(LEADERBOARD_KEY, ...members);
        migratedUsers += members.length;
      }

      if (seenIds.length > 0) {
        await Promise.all(
          seenIds.map((objId) =>
            context.redis.set(`${SEEN_KEY_PREFIX}${objId}`, "1", {
              nx: true,
              expiration: seenExpiration,
            })
          )
        );
        migratedObjects += seenIds.length;
      }
    } while (cursor !== 0);

    await context.redis.set(MIGRATION_KEY, "1");
    await context.redis.del(LEGACY_USERS_KEY);

    if (migratedUsers > 0 || migratedObjects > 0) {
      logger.storage.info(
        `Migrated ${migratedUsers} legacy users and ${migratedObjects} tracked content IDs to sorted set`
      );
    } else {
      logger.storage.debug("No legacy users found to migrate");
    }
  } catch (e) {
    logger.storage.error("Error migrating legacy users to leaderboard sorted set", e);
  } finally {
    await context.redis
      .del(MIGRATION_LOCK_KEY)
      .catch((e) => logger.storage.error("Error releasing legacy user migration lock", e));
  }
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
