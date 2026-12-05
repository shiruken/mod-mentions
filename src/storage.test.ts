import { describe, expect, it, vi } from "vitest";
import {
  clearModerators,
  getModerators,
  getUserData,
  getUsersCountSorted,
  storeModerators,
  storeUserData,
} from "./storage.js";
import type { Context, TriggerContext } from "@devvit/public-api";
import type { User } from "./types.js";

describe("storage", () => {
  describe("getUserData", () => {
    it("returns default user data when user does not exist in Redis", async () => {
      const hGet = vi.fn().mockResolvedValue(undefined);
      const mockContext = {
        redis: { hGet },
      } as unknown as TriggerContext;

      const user = await getUserData("testuser", mockContext);
      expect(hGet).toHaveBeenCalledWith("users", "testuser");
      expect(user).toEqual({ count: 0, objects: [] });
    });

    it("returns parsed user data when found in Redis", async () => {
      const stored: User = { count: 3, objects: ["t1_a", "t3_b", "t1_c"] };
      const hGet = vi.fn().mockResolvedValue(JSON.stringify(stored));
      const mockContext = {
        redis: { hGet },
      } as unknown as TriggerContext;

      const user = await getUserData("testuser", mockContext);
      expect(hGet).toHaveBeenCalledWith("users", "testuser");
      expect(user).toEqual(stored);
    });
  });

  describe("storeUserData", () => {
    it("writes user data to Redis hash", async () => {
      const hSet = vi.fn().mockResolvedValue(1);
      const mockContext = {
        redis: { hSet },
      } as unknown as TriggerContext;
      const user: User = { count: 2, objects: ["t1_1", "t3_2"] };

      await storeUserData("testuser", user, mockContext);
      expect(hSet).toHaveBeenCalledWith("users", {
        testuser: JSON.stringify(user),
      });
    });

    it("prunes user.objects to the 50 most recent IDs", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const hSet = vi.fn().mockResolvedValue(1);
      const mockContext = {
        redis: { hSet },
      } as unknown as TriggerContext;

      const objects = Array.from({ length: 52 }, (_, i) => `t1_id${i + 1}`);
      const user: User = { count: 52, objects };

      await storeUserData("repeat_user", user, mockContext);

      expect(user.objects).toHaveLength(50);
      expect(user.objects[0]).toBe("t1_id3");
      expect(user.objects[49]).toBe("t1_id52");
      expect(logSpy).toHaveBeenCalledWith("Dropped t1_id1 from u/repeat_user in Redis");
      expect(logSpy).toHaveBeenCalledWith("Dropped t1_id2 from u/repeat_user in Redis");
      expect(hSet).toHaveBeenCalledWith("users", {
        repeat_user: JSON.stringify(user),
      });
      logSpy.mockRestore();
    });

    it("logs an error if Redis hSet fails", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const error = new Error("Redis write failed");
      const hSet = vi.fn().mockRejectedValue(error);
      const mockContext = {
        redis: { hSet },
      } as unknown as TriggerContext;

      await storeUserData("testuser", { count: 1, objects: ["t1_1"] }, mockContext);

      expect(errorSpy).toHaveBeenCalledWith("Error writing u/testuser to Redis", error);
      errorSpy.mockRestore();
    });
  });

  describe("getUsersCountSorted", () => {
    it("returns usernames and counts sorted descending", async () => {
      const hGetAll = vi.fn().mockResolvedValue({
        alice: JSON.stringify({ count: 2, objects: ["t1_1", "t1_2"] }),
        bob: JSON.stringify({ count: 10, objects: ["t1_3"] }),
        charlie: JSON.stringify({ count: 5, objects: ["t1_4"] }),
      });
      const mockContext = {
        redis: { hGetAll },
      } as unknown as Context;

      const result = await getUsersCountSorted(mockContext);
      expect(hGetAll).toHaveBeenCalledWith("users");
      expect(result).toEqual([
        ["bob", 10],
        ["charlie", 5],
        ["alice", 2],
      ]);
    });

    it("returns empty array when no users are stored", async () => {
      const hGetAll = vi.fn().mockResolvedValue({});
      const mockContext = {
        redis: { hGetAll },
      } as unknown as Context;

      const result = await getUsersCountSorted(mockContext);
      expect(result).toEqual([]);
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
  });

  describe("storeModerators", () => {
    it("writes comma-separated moderator list to Redis and logs count", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const set = vi.fn().mockResolvedValue("OK");
      const mockContext = {
        redis: { set },
      } as unknown as TriggerContext;

      await storeModerators(["mod1", "mod2"], mockContext);

      expect(set).toHaveBeenCalledWith("mods", "mod1,mod2");
      expect(logSpy).toHaveBeenCalledWith("Wrote 2 moderators to Redis");
      logSpy.mockRestore();
    });

    it("logs an error if Redis set fails", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const error = new Error("Redis set failed");
      const set = vi.fn().mockRejectedValue(error);
      const mockContext = {
        redis: { set },
      } as unknown as TriggerContext;

      await storeModerators(["mod1"], mockContext);

      expect(errorSpy).toHaveBeenCalledWith("Error writing moderators to Redis", error);
      errorSpy.mockRestore();
    });
  });

  describe("clearModerators", () => {
    it("deletes mods key from Redis", async () => {
      const del = vi.fn().mockResolvedValue(1);
      const mockContext = {
        redis: { del },
      } as unknown as TriggerContext;

      await clearModerators(mockContext);
      expect(del).toHaveBeenCalledWith("mods");
    });
  });
});
