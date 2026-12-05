import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureLegacyUsersMigrated,
  getLeaderboard,
  getModerators,
  incrementUserMentionCount,
  markContentSeen,
  MODERATOR_CACHE_TTL_SECONDS,
  SEEN_CONTENT_TTL_SECONDS,
  storeModerators,
} from "./storage.js";
import type { Context, TriggerContext } from "@devvit/public-api";

describe("storage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("markContentSeen", () => {
    it("atomically sets seen:<id> with nx and 365-day expiration and returns true on first sight", async () => {
      const set = vi.fn().mockResolvedValue("OK");
      const mockContext = {
        redis: { set },
      } as unknown as TriggerContext;

      const before = Date.now();
      const result = await markContentSeen("t1_abc123", mockContext);
      const after = Date.now();

      expect(result).toBe(true);
      expect(set).toHaveBeenCalledWith("seen:t1_abc123", "1", {
        nx: true,
        expiration: expect.any(Date),
      });
      const expiration = set.mock.calls[0][2].expiration as Date;
      expect(expiration.getTime()).toBeGreaterThanOrEqual(before + SEEN_CONTENT_TTL_SECONDS * 1000);
      expect(expiration.getTime()).toBeLessThanOrEqual(after + SEEN_CONTENT_TTL_SECONDS * 1000);
    });

    it("returns false when seen:<id> already exists", async () => {
      const set = vi.fn().mockResolvedValue("");
      const mockContext = {
        redis: { set },
      } as unknown as TriggerContext;

      expect(await markContentSeen("t1_seen", mockContext)).toBe(false);
    });

    it("logs error and fails open (returns true) on Redis set failure", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const err = new Error("Redis set failed");
      const set = vi.fn().mockRejectedValue(err);
      const mockContext = {
        redis: { set },
      } as unknown as TriggerContext;

      expect(await markContentSeen("t1_err", mockContext)).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith("[storage] Error marking t1_err as seen in Redis", err);
    });
  });

  describe("incrementUserMentionCount", () => {
    it("atomically increments user score in leaderboard sorted set", async () => {
      const zIncrBy = vi.fn().mockResolvedValue(4);
      const mockContext = {
        redis: { zIncrBy },
      } as unknown as TriggerContext;

      const count = await incrementUserMentionCount("testuser", mockContext);
      expect(zIncrBy).toHaveBeenCalledWith("leaderboard", "testuser", 1);
      expect(count).toBe(4);
    });

    it("logs error and falls back to 1 on Redis zIncrBy failure", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const err = new Error("Redis zIncrBy failed");
      const zIncrBy = vi.fn().mockRejectedValue(err);
      const mockContext = {
        redis: { zIncrBy },
      } as unknown as TriggerContext;

      expect(await incrementUserMentionCount("testuser", mockContext)).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(
        "[storage] Error incrementing mention count for u/testuser in Redis",
        err
      );
    });
  });

  describe("getLeaderboard", () => {
    it("returns top users sorted descending and total user count", async () => {
      const zRange = vi.fn().mockResolvedValue([
        { member: "bob", score: 10 },
        { member: "charlie", score: 5 },
        { member: "alice", score: 2 },
      ]);
      const zCard = vi.fn().mockResolvedValue(42);
      const mockContext = {
        redis: { zRange, zCard },
      } as unknown as Context;

      const result = await getLeaderboard(mockContext);
      expect(zRange).toHaveBeenCalledWith("leaderboard", 0, 9, {
        by: "rank",
        reverse: true,
      });
      expect(zCard).toHaveBeenCalledWith("leaderboard");
      expect(result).toEqual({
        topUsers: [
          ["bob", 10],
          ["charlie", 5],
          ["alice", 2],
        ],
        totalUsers: 42,
      });
    });

    it("respects custom limit parameter", async () => {
      const zRange = vi.fn().mockResolvedValue([{ member: "bob", score: 10 }]);
      const zCard = vi.fn().mockResolvedValue(1);
      const mockContext = {
        redis: { zRange, zCard },
      } as unknown as Context;

      await getLeaderboard(mockContext, 5);
      expect(zRange).toHaveBeenCalledWith("leaderboard", 0, 4, {
        by: "rank",
        reverse: true,
      });
    });

    it("logs error and returns empty leaderboard on Redis failure", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const err = new Error("Redis zRange failed");
      const mockContext = {
        redis: {
          zRange: vi.fn().mockRejectedValue(err),
          zCard: vi.fn().mockResolvedValue(0),
        },
      } as unknown as Context;

      expect(await getLeaderboard(mockContext)).toEqual({
        topUsers: [],
        totalUsers: 0,
      });
      expect(errorSpy).toHaveBeenCalledWith("[storage] Error reading leaderboard from Redis", err);
    });
  });

  describe("ensureLegacyUsersMigrated", () => {
    it("returns immediately when already migrated", async () => {
      const get = vi.fn().mockResolvedValue("1");
      const set = vi.fn();
      const hScan = vi.fn();
      const mockContext = {
        redis: { get, set, hScan },
      } as unknown as TriggerContext;

      await ensureLegacyUsersMigrated(mockContext);

      expect(get).toHaveBeenCalledWith("leaderboard_migrated");
      expect(set).not.toHaveBeenCalled();
      expect(hScan).not.toHaveBeenCalled();
    });

    it("logs error and returns if migration status check fails", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const err = new Error("Redis get failed");
      const mockContext = {
        redis: { get: vi.fn().mockRejectedValue(err) },
      } as unknown as TriggerContext;

      await ensureLegacyUsersMigrated(mockContext);

      expect(errorSpy).toHaveBeenCalledWith(
        "[storage] Error checking legacy user migration status in Redis",
        err
      );
    });

    it("logs error and returns if acquiring migration lock fails", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const err = new Error("Redis lock failed");
      const mockContext = {
        redis: {
          get: vi.fn().mockResolvedValue(undefined),
          set: vi.fn().mockRejectedValue(err),
        },
      } as unknown as TriggerContext;

      await ensureLegacyUsersMigrated(mockContext);

      expect(errorSpy).toHaveBeenCalledWith(
        "[storage] Error acquiring legacy user migration lock in Redis",
        err
      );
    });

    it("skips migration when another invocation holds the migration lock", async () => {
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      const hScan = vi.fn();
      const mockContext = {
        redis: {
          get: vi.fn().mockResolvedValue(undefined),
          set: vi.fn().mockResolvedValue(""),
          hScan,
        },
      } as unknown as TriggerContext;

      await ensureLegacyUsersMigrated(mockContext);

      expect(hScan).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledWith(
        "[debug] [storage] Legacy user migration already in progress; skipping"
      );
    });

    it("migrates legacy users across multiple hScan batches, seeds seen keys, and deletes legacy hash", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const get = vi.fn().mockResolvedValue(undefined);
      const set = vi.fn().mockResolvedValue("OK");
      const del = vi.fn().mockResolvedValue(1);
      const zAdd = vi.fn().mockResolvedValue(2);
      const hScan = vi
        .fn()
        .mockResolvedValueOnce({
          cursor: 42,
          fieldValues: [
            { field: "alice", value: JSON.stringify({ count: 5, objects: ["t1_1", "t3_2"] }) },
            { field: "badJson", value: "{corrupt" },
            { field: "zeroUser", value: JSON.stringify({ count: 0, objects: ["", 123] }) },
          ],
        })
        .mockResolvedValueOnce({
          cursor: 0,
          fieldValues: [
            { field: "bob", value: JSON.stringify({ count: 2, objects: ["t1_3"] }) },
            { field: "charlie", value: JSON.stringify({ count: 1 }) },
          ],
        });

      const mockContext = {
        redis: { get, set, del, zAdd, hScan },
      } as unknown as TriggerContext;

      await ensureLegacyUsersMigrated(mockContext);

      expect(hScan).toHaveBeenNthCalledWith(1, "users", 0, undefined, 100);
      expect(hScan).toHaveBeenNthCalledWith(2, "users", 42, undefined, 100);
      expect(zAdd).toHaveBeenNthCalledWith(1, "leaderboard", { member: "alice", score: 5 });
      expect(zAdd).toHaveBeenNthCalledWith(
        2,
        "leaderboard",
        { member: "bob", score: 2 },
        { member: "charlie", score: 1 }
      );

      expect(set).toHaveBeenCalledWith("seen:t1_1", "1", { nx: true, expiration: expect.any(Date) });
      expect(set).toHaveBeenCalledWith("seen:t3_2", "1", { nx: true, expiration: expect.any(Date) });
      expect(set).toHaveBeenCalledWith("seen:t1_3", "1", { nx: true, expiration: expect.any(Date) });
      expect(set).toHaveBeenCalledWith("leaderboard_migrated", "1");
      expect(del).toHaveBeenCalledWith("users");
      expect(del).toHaveBeenCalledWith("leaderboard_migrating");
      expect(errorSpy).toHaveBeenCalledWith(
        "[storage] Error parsing legacy Redis data for u/badJson during migration",
        expect.any(SyntaxError)
      );
      expect(logSpy).toHaveBeenCalledWith(
        "[storage] Migrated 3 legacy users and 3 tracked content IDs to sorted set"
      );
    });

    it("marks migrated cleanly when legacy hash is empty", async () => {
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      const zAdd = vi.fn();
      const set = vi.fn().mockResolvedValue("OK");
      const del = vi.fn().mockResolvedValue(0);
      const mockContext = {
        redis: {
          get: vi.fn().mockResolvedValue(undefined),
          set,
          del,
          zAdd,
          hScan: vi.fn().mockResolvedValue({ cursor: 0, fieldValues: [] }),
        },
      } as unknown as TriggerContext;

      await ensureLegacyUsersMigrated(mockContext);

      expect(zAdd).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith("leaderboard_migrated", "1");
      expect(del).toHaveBeenCalledWith("users");
      expect(del).toHaveBeenCalledWith("leaderboard_migrating");
      expect(debugSpy).toHaveBeenCalledWith("[debug] [storage] No legacy users found to migrate");
    });

    it("logs migration error without marking migrated and handles lock cleanup failure", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const scanErr = new Error("hScan failed");
      const unlockErr = new Error("unlock failed");
      const set = vi.fn().mockResolvedValue("OK");
      const del = vi.fn().mockRejectedValue(unlockErr);
      const mockContext = {
        redis: {
          get: vi.fn().mockResolvedValue(undefined),
          set,
          del,
          hScan: vi.fn().mockRejectedValue(scanErr),
        },
      } as unknown as TriggerContext;

      await ensureLegacyUsersMigrated(mockContext);

      expect(set).not.toHaveBeenCalledWith("leaderboard_migrated", "1");
      expect(errorSpy).toHaveBeenCalledWith(
        "[storage] Error migrating legacy users to leaderboard sorted set",
        scanErr
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[storage] Error releasing legacy user migration lock",
        unlockErr
      );
    });
  });

  describe("getModerators", () => {
    it("returns array of moderator usernames when cached", async () => {
      const get = vi.fn().mockResolvedValue("mod1,mod2,testsub-ModTeam");
      const mockContext = {
        redis: { get },
      } as unknown as TriggerContext;

      const result = await getModerators(mockContext);
      expect(get).toHaveBeenCalledWith("mods");
      expect(result).toEqual(["mod1", "mod2", "testsub-ModTeam"]);
    });

    it("returns undefined when cache is empty or missing", async () => {
      const get = vi.fn().mockResolvedValue(undefined);
      const mockContext = {
        redis: { get },
      } as unknown as TriggerContext;

      expect(await getModerators(mockContext)).toBeUndefined();

      get.mockResolvedValue("");
      expect(await getModerators(mockContext)).toBeUndefined();
    });

    it("logs error and returns undefined on Redis get error", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const err = new Error("Redis get failed");
      const get = vi.fn().mockRejectedValue(err);
      const mockContext = {
        redis: { get },
      } as unknown as TriggerContext;

      expect(await getModerators(mockContext)).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        "[modlist] Error fetching cached modlist from Redis",
        err
      );
    });
  });

  describe("storeModerators", () => {
    it("writes comma-separated moderator list to Redis with atomic 24-hour TTL", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const set = vi.fn().mockResolvedValue("OK");
      const mockContext = {
        redis: { set },
      } as unknown as TriggerContext;

      const before = Date.now();
      await storeModerators(["mod1", "mod2"], mockContext);
      const after = Date.now();

      expect(set).toHaveBeenCalledWith("mods", "mod1,mod2", {
        expiration: expect.any(Date),
      });
      const expiration = set.mock.calls[0][2].expiration as Date;
      expect(expiration.getTime()).toBeGreaterThanOrEqual(before + MODERATOR_CACHE_TTL_SECONDS * 1000);
      expect(expiration.getTime()).toBeLessThanOrEqual(after + MODERATOR_CACHE_TTL_SECONDS * 1000);
      expect(logSpy).toHaveBeenCalledWith(
        `[modlist] Wrote 2 moderators to Redis with ${MODERATOR_CACHE_TTL_SECONDS}s TTL`
      );
    });

    it("logs an error if Redis set fails", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const error = new Error("Redis set failed");
      const set = vi.fn().mockRejectedValue(error);
      const mockContext = {
        redis: { set },
      } as unknown as TriggerContext;

      await storeModerators(["mod1"], mockContext);

      expect(errorSpy).toHaveBeenCalledWith("[modlist] Error writing moderators to Redis", error);
    });
  });
});
