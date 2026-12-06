import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateLeaderboard,
  onAppChanged,
  onCommentEvent,
  onModAction,
  onPostEvent,
} from "./handlers.js";
import type { Context, MenuItemOnPressEvent, TriggerContext } from "@devvit/public-api";
import type {
  AppInstall,
  AppUpgrade,
  CommentSubmit,
  CommentUpdate,
  ModAction,
  PostSubmit,
  PostUpdate,
} from "@devvit/protos";
import type { Settings } from "./types.js";

const DEFAULT_SETTINGS: Settings = {
  requirePrefix: true,
  ignoreMods: false,
  excludedMods: "",
  reportContent: false,
  filterContent: false,
  lockContent: false,
  removeContent: false,
  modmailContent: true,
  modmailNotification: false,
  webhookURL: "",
};

function makeAsyncIterable<T>(items: T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) {
        yield item;
      }
    },
  };
}

function makeMockPost(overrides: Record<string, unknown> = {}) {
  return {
    id: "t3_post123",
    title: "Post Title",
    body: "Post body mentioning u/mod1",
    authorName: "testuser",
    subredditName: "testsub",
    subredditId: "t5_sub123",
    permalink: "/r/testsub/comments/post123/post_title/",
    lock: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    filter: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function makeMockComment(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1_comm123",
    body: "Comment body mentioning u/mod1",
    authorName: "testuser",
    subredditName: "testsub",
    subredditId: "t5_sub123",
    permalink: "/r/testsub/comments/post123/post_title/comm123/",
    lock: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    filter: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

interface MockContextOptions {
  settings?: Partial<Settings>;
  mods?: string | undefined;
  alreadySeen?: boolean;
  mentionCount?: number;
  post?: ReturnType<typeof makeMockPost>;
  comment?: ReturnType<typeof makeMockComment>;
  subredditModerators?: Array<{ username: string }>;
}

function createMockContext(options: MockContextOptions = {}) {
  const settings: Settings = { ...DEFAULT_SETTINGS, ...options.settings };
  const post = options.post ?? makeMockPost();
  const comment = options.comment ?? makeMockComment();
  const modList = options.subredditModerators ?? [{ username: "mod1" }, { username: "mod2" }];
  const modsValue = "mods" in options ? options.mods : "mod1,mod2,mod3,testsub-ModTeam";

  const redis = {
    get: vi.fn().mockImplementation((key: string) => {
      if (key === "leaderboard_migrated") return Promise.resolve("1");
      if (key === "mods") return Promise.resolve(modsValue);
      return Promise.resolve(undefined);
    }),
    set: vi.fn().mockImplementation((key: string) => {
      if (key.startsWith("seen:") && options.alreadySeen) {
        return Promise.resolve("");
      }
      return Promise.resolve("OK");
    }),
    del: vi.fn().mockResolvedValue(1),
    zIncrBy: vi.fn().mockResolvedValue(options.mentionCount ?? 1),
    zRange: vi.fn().mockResolvedValue([]),
    zCard: vi.fn().mockResolvedValue(0),
    zAdd: vi.fn().mockResolvedValue(1),
    hScan: vi.fn().mockResolvedValue({ cursor: 0, fieldValues: [] }),
  };

  const subreddit = {
    id: "t5_sub123",
    name: "testsub",
    getModerators: vi.fn().mockReturnValue(makeAsyncIterable(modList)),
  };

  const reddit = {
    getPostById: vi.fn().mockResolvedValue(post),
    getCommentById: vi.fn().mockResolvedValue(comment),
    getCurrentSubreddit: vi.fn().mockResolvedValue(subreddit),
    getCurrentUsername: vi.fn().mockResolvedValue("requester_mod"),
    report: vi.fn().mockResolvedValue(undefined),
    modMail: {
      createModInboxConversation: vi.fn().mockResolvedValue({}),
    },
  };

  const ui = {
    showToast: vi.fn(),
  };

  const context = {
    redis,
    reddit,
    settings: {
      getAll: vi.fn().mockResolvedValue(settings),
    },
    ui,
  } as unknown as TriggerContext & Context;

  return { context, redis, reddit, subreddit, post, comment, ui };
}

describe("handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("ok", { status: 200 })));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("onPostEvent", () => {
    it("throws when authorName is missing", async () => {
      const { context } = createMockContext();

      await expect(onPostEvent({} as PostSubmit, context)).rejects.toThrow(
        "Missing authorName in onPostEvent"
      );
      await expect(onPostEvent({ author: {} } as PostSubmit, context)).rejects.toThrow(
        "Missing authorName in onPostEvent"
      );
    });

    it("ignores posts by AutoModerator and mod-mentions case-insensitively", async () => {
      const { context, redis } = createMockContext();

      for (const name of ["AutoModerator", "automoderator", "mod-mentions", "Mod-Mentions"]) {
        await onPostEvent(
          {
            author: { name },
            post: { id: "t3_auto", title: "u/mod1", selftext: "" },
          } as unknown as PostSubmit,
          context
        );
      }

      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
    });

    it("throws when post is missing", async () => {
      const { context } = createMockContext();

      await expect(
        onPostEvent({ author: { name: "testuser" } } as unknown as PostSubmit, context)
      ).rejects.toThrow("Missing post in onPostEvent");
    });

    it("ignores deleted posts", async () => {
      const { context, redis } = createMockContext();

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_del", title: "u/mod1", selftext: "", deleted: true },
        } as unknown as PostUpdate,
        context
      );

      expect(redis.get).not.toHaveBeenCalled();
    });

    it("handles missing post title or selftext gracefully", async () => {
      const { context, reddit } = createMockContext();

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: undefined, selftext: undefined },
        } as unknown as PostSubmit,
        context
      );

      expect(reddit.getPostById).not.toHaveBeenCalled();
    });

    it("detects mentions in post title and selftext for PostSubmit and PostUpdate", async () => {
      const { context, reddit } = createMockContext();

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: "Hey u/mod1", selftext: "nothing here" },
        } as unknown as PostSubmit,
        context
      );
      expect(reddit.getPostById).toHaveBeenCalledWith("t3_post123");

      const ctx2 = createMockContext();
      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post456", title: "Normal title", selftext: "Edited to ping /u/mod2" },
        } as unknown as PostUpdate,
        ctx2.context
      );
      expect(ctx2.reddit.getPostById).toHaveBeenCalledWith("t3_post456");
    });
  });

  describe("onCommentEvent", () => {
    it("throws when authorName is missing", async () => {
      const { context } = createMockContext();

      await expect(onCommentEvent({} as CommentSubmit, context)).rejects.toThrow(
        "Missing authorName in onCommentEvent"
      );
    });

    it("ignores comments by AutoModerator and mod-mentions case-insensitively", async () => {
      const { context, redis } = createMockContext();

      for (const name of ["AutoModerator", "AUTOMODERATOR", "mod-mentions"]) {
        await onCommentEvent(
          {
            author: { name },
            comment: { id: "t1_auto", body: "u/mod1" },
          } as unknown as CommentSubmit,
          context
        );
      }

      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
    });

    it("throws when comment is missing", async () => {
      const { context } = createMockContext();

      await expect(
        onCommentEvent({ author: { name: "testuser" } } as unknown as CommentSubmit, context)
      ).rejects.toThrow("Missing comment in onCommentEvent");
    });

    it("ignores deleted comments and handles missing body gracefully", async () => {
      const { context, redis, reddit } = createMockContext();

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_del", body: "u/mod1", deleted: true },
        } as unknown as CommentUpdate,
        context
      );
      expect(redis.get).not.toHaveBeenCalled();

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_empty", body: undefined },
        } as unknown as CommentSubmit,
        context
      );
      expect(reddit.getCommentById).not.toHaveBeenCalled();
    });

    it("detects mentions in CommentSubmit and CommentUpdate", async () => {
      const { context, reddit } = createMockContext();

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Calling u/mod1!" },
        } as unknown as CommentUpdate,
        context
      );

      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_comm123");
    });
  });

  describe("mention detection and filtering", () => {
    it("skips early with a warning when no actions or notifications are enabled", async () => {
      const { context, redis, reddit } = createMockContext({
        settings: {
          reportContent: false,
          lockContent: false,
          removeContent: false,
          modmailContent: false,
          webhookURL: "",
        },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Hello u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(
        "[mention] No actions or notifications are enabled in app configuration; skipping"
      );
    });

    it("fast-paths without reading modlist or dedup keys when requirePrefix is true and no u/ prefix exists", async () => {
      const { context, redis, reddit } = createMockContext();

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_nomention", body: "Just a normal comment" },
        } as unknown as CommentSubmit,
        context
      );

      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      expect(redis.zIncrBy).not.toHaveBeenCalled();
      expect(reddit.getCommentById).not.toHaveBeenCalled();
    });

    it("handles undefined excludedMods and trailing commas gracefully", async () => {
      const { context, reddit } = createMockContext({
        settings: { excludedMods: undefined as unknown as string },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Hello u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_comm123");
    });

    it("falls back to trigger authorName when fetched object authorName is [deleted]", async () => {
      const comment = makeMockComment({ authorName: "[deleted]" });
      const { context, redis, reddit } = createMockContext({
        comment,
        settings: { modmailContent: true },
      });

      await onCommentEvent(
        {
          author: { name: "real_author" },
          comment: { id: "t1_comm123", body: "Hello u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      expect(redis.zIncrBy).toHaveBeenCalledWith("leaderboard", "real_author", 1);
      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          bodyMarkdown: expect.stringContaining("* **User:** u/real_author"),
        })
      );
    });

    it("skips content already marked seen in Redis", async () => {
      const { context, redis, reddit } = createMockContext({
        alreadySeen: true,
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Hello u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      expect(redis.set).toHaveBeenCalledWith("seen:t1_comm123", "1", {
        nx: true,
        expiration: expect.any(Date),
      });
      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(redis.zIncrBy).not.toHaveBeenCalled();
      expect(console.debug).toHaveBeenCalledWith(
        "[debug] [mention] t1_comm123 by u/testuser already tracked; skipping"
      );
    });

    it("refreshes cached modlist when cache is empty and reuses refreshed list directly", async () => {
      const { context, redis, reddit, subreddit } = createMockContext({
        mods: undefined,
        subredditModerators: [{ username: "mod1" }],
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Hello u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      expect(subreddit.getModerators).toHaveBeenCalledWith({ pageSize: 500 });
      expect(redis.set).toHaveBeenCalledWith("mods", "mod1,testsub-ModTeam", {
        expiration: expect.any(Date),
      });
      // Reuses the refreshed array directly without a second Redis get for "mods"
      expect(redis.get.mock.calls.filter(([k]) => k === "mods")).toHaveLength(1);
      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_comm123");
    });

    it("throws when modlist refresh fails during cache miss", async () => {
      const { context, subreddit } = createMockContext({
        mods: undefined,
      });
      subreddit.getModerators.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          throw new Error("API down");
        },
      });

      await expect(
        onCommentEvent(
          {
            author: { name: "testuser" },
            comment: { id: "t1_comm123", body: "Hello u/mod1" },
          } as unknown as CommentSubmit,
          context
        )
      ).rejects.toThrow(/Error fetching modlist for r\/testsub after \d+ms \(0 fetched\): Error: API down/);
    });

    it("ignores mentions authored by subreddit moderators when ignoreMods is enabled", async () => {
      const { context, redis, reddit } = createMockContext({
        mods: "ModOne,mod2,testsub-ModTeam",
        settings: { ignoreMods: true },
      });

      await onCommentEvent(
        {
          author: { name: "modone" },
          comment: { id: "t1_modauthor", body: "Hey u/mod2" },
        } as unknown as CommentSubmit,
        context
      );

      expect(redis.set).not.toHaveBeenCalled();
      expect(redis.zIncrBy).not.toHaveBeenCalled();
      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(console.debug).toHaveBeenCalledWith(
        "[debug] [mention] Ignoring t1_modauthor by moderator u/modone"
      );

      // Non-moderator mentions still trigger when ignoreMods is enabled
      await onCommentEvent(
        {
          author: { name: "regular_user" },
          comment: { id: "t1_nonmod", body: "Hey u/mod2" },
        } as unknown as CommentSubmit,
        context
      );
      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_nonmod");
    });

    it("triggers on mentions authored by other moderators when ignoreMods is disabled", async () => {
      const { context, reddit } = createMockContext({
        mods: "mod1,mod2,testsub-ModTeam",
        settings: { ignoreMods: false },
      });

      await onCommentEvent(
        {
          author: { name: "mod1" },
          comment: { id: "t1_modping", body: "Hey u/mod2" },
        } as unknown as CommentSubmit,
        context
      );

      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_modping");
    });

    it("excludes configured mods, AutoModerator, mod-mentions, and self-mentions", async () => {
      const { context, reddit } = createMockContext({
        mods: "mod1,mod2,mod3,mod-mentions,AutoModerator",
        settings: { excludedMods: "u/Mod1, /u/otherMod " },
      });

      // Mentioning excluded mod1, self (mod2), AutoModerator, and mod-mentions should not trigger
      await onCommentEvent(
        {
          author: { name: "mod2" },
          comment: {
            id: "t1_comm123",
            body: "u/mod1 u/mod2 u/AutoModerator u/mod-mentions",
          },
        } as unknown as CommentSubmit,
        context
      );

      expect(reddit.getCommentById).not.toHaveBeenCalled();
    });

    it("skips cleanly when all moderators are excluded", async () => {
      const { context, reddit } = createMockContext({
        mods: "mod1,AutoModerator,mod-mentions",
        settings: { excludedMods: "u/mod1" },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Hello u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      expect(reddit.getCommentById).not.toHaveBeenCalled();
      expect(console.debug).toHaveBeenCalledWith(
        "[debug] [mention] All moderators are excluded for t1_comm123: mod1, mod-mentions, automoderator, testuser"
      );
    });

    it("enforces u/ prefix and exact boundaries (including hyphens) when requirePrefix is true", async () => {
      const { context, reddit } = createMockContext({
        mods: "mod1",
        settings: { requirePrefix: true },
      });

      // Should NOT match bare name, partial prefix, partial suffix, or hyphenated usernames
      for (const body of [
        "Hey mod1",
        "Hey u/mod1_bot",
        "Hey u/mod1-bot",
        "Hey foo_u/mod1",
        "Hey foo-u/mod1",
        "Hey u/mod1/extra",
      ]) {
        await onCommentEvent(
          {
            author: { name: "testuser" },
            comment: { id: "t1_nomatch", body },
          } as unknown as CommentSubmit,
          context
        );
      }
      expect(reddit.getCommentById).not.toHaveBeenCalled();

      // Should match case-insensitively with u/ or /u/ and punctuation
      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_match", body: "(hey /U/MOD1!)" },
        } as unknown as CommentSubmit,
        context
      );
      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_match");
    });

    it("matches bare usernames without prefix when requirePrefix is false", async () => {
      const { context, reddit } = createMockContext({
        mods: "mod1",
        settings: { requirePrefix: false },
      });

      // Still should not match partial or hyphenated usernames
      for (const body of ["mod1_bot", "mod1-bot", "non-mod1", "supermod1", "mod1/path"]) {
        await onCommentEvent(
          {
            author: { name: "testuser" },
            comment: { id: "t1_nomatch", body },
          } as unknown as CommentSubmit,
          context
        );
      }
      expect(reddit.getCommentById).not.toHaveBeenCalled();

      // Matches bare username
      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_match", body: "Hey mod1, check this out" },
        } as unknown as CommentSubmit,
        context
      );
      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_match");
    });

    it("detects mentions with Markdown-escaped underscores, hyphens, and slashes", async () => {
      const { context, reddit } = createMockContext({
        mods: "the_danish_dane,my-mod,testsub-ModTeam",
        settings: { requirePrefix: false },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: {
            id: "t1_escaped1",
            body: "okay the\\_danish\\_dane jeg kan også lyve på internettet",
          },
        } as unknown as CommentSubmit,
        context
      );
      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_escaped1");

      const ctx2 = createMockContext({
        mods: "the_danish_dane,my-mod",
        settings: { requirePrefix: true },
      });
      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: {
            id: "t1_escaped2",
            body: "Hey u\\/the\\_danish\\_dane and u/my\\-mod!",
          },
        } as unknown as CommentSubmit,
        ctx2.context
      );
      expect(ctx2.reddit.getCommentById).toHaveBeenCalledWith("t1_escaped2");
      expect(ctx2.reddit.modMail.createModInboxConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          bodyMarkdown: expect.stringContaining("u/the_danish_dane and u/my-mod"),
        })
      );

      // Escaped underscore suffix still does not false-match shorter mod name
      const ctx3 = createMockContext({
        mods: "mod1",
        settings: { requirePrefix: true },
      });
      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_escaped3", body: "Hey u/mod1\\_bot" },
        } as unknown as CommentSubmit,
        ctx3.context
      );
      expect(ctx3.reddit.getCommentById).not.toHaveBeenCalled();
    });

    it("detects subreddit-ModTeam mentions", async () => {
      const { context, reddit } = createMockContext({
        mods: "mod1,testsub-ModTeam",
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Paging u/testsub-ModTeam" },
        } as unknown as CommentSubmit,
        context
      );

      expect(reddit.getCommentById).toHaveBeenCalledWith("t1_comm123");
      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          bodyMarkdown: expect.stringContaining("u/testsub-ModTeam"),
        })
      );
    });
  });

  describe("moderation actions", () => {
    it("reports, locks, and removes content when all actions are enabled (remove takes precedence over filter)", async () => {
      const { context, reddit, post } = createMockContext({
        settings: {
          reportContent: true,
          filterContent: true,
          lockContent: true,
          removeContent: true,
          modmailContent: false,
        },
      });

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: "u/mod1 and u/mod2", selftext: "" },
        } as unknown as PostSubmit,
        context
      );

      expect(reddit.report).toHaveBeenCalledWith(post, {
        reason: "Mentions moderators u/mod1 and u/mod2",
      });
      expect(post.lock).toHaveBeenCalled();
      expect(post.remove).toHaveBeenCalledTimes(1);
      expect(post.filter).not.toHaveBeenCalled();
      expect(reddit.modMail.createModInboxConversation).not.toHaveBeenCalled();
    });

    it("filters content to ModQueue when filterContent is enabled and removeContent is disabled", async () => {
      const { context, post } = createMockContext({
        settings: {
          filterContent: true,
          removeContent: false,
          modmailContent: false,
        },
      });

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: "u/mod1 and u/mod2", selftext: "" },
        } as unknown as PostSubmit,
        context
      );

      expect(post.filter).toHaveBeenCalledWith({
        reason: "Mentions moderators u/mod1 and u/mod2",
      });
      expect(post.remove).not.toHaveBeenCalled();

      const ctx2 = createMockContext({
        settings: { filterContent: true, modmailContent: false },
      });
      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Hello u/mod1" },
        } as unknown as CommentSubmit,
        ctx2.context
      );
      expect(ctx2.comment.filter).toHaveBeenCalledWith({
        reason: "Mentions moderator u/mod1",
      });
    });

    it("truncates report and filter reasons to 100 characters on mass mentions", async () => {
      const manyMods = [
        "very_long_moderator_one",
        "very_long_moderator_two",
        "very_long_moderator_three",
        "very_long_moderator_four",
        "very_long_moderator_five",
      ];
      const body = manyMods.map((m) => `u/${m}`).join(" ");
      const { context, reddit, comment } = createMockContext({
        mods: manyMods.join(","),
        settings: { reportContent: true, filterContent: true, modmailContent: false },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_mass", body },
        } as unknown as CommentSubmit,
        context
      );

      const reportReason = reddit.report.mock.calls[0][1].reason as string;
      const filterReason = comment.filter.mock.calls[0][0].reason as string;
      expect(reportReason.length).toBeLessThanOrEqual(100);
      expect(reportReason.endsWith(" [Truncated]")).toBe(true);
      expect(filterReason).toBe(reportReason);
    });

    it("uses singular report reason for a single mentioned moderator", async () => {
      const { context, reddit, comment } = createMockContext({
        settings: { reportContent: true, modmailContent: false },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Hello u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      expect(reddit.report).toHaveBeenCalledWith(comment, {
        reason: "Mentions moderator u/mod1",
      });
    });

    it("retries remove once on transient error and succeeds", async () => {
      vi.useFakeTimers();
      const comment = makeMockComment({
        remove: vi
          .fn()
          .mockRejectedValueOnce(new Error("transient remove error"))
          .mockResolvedValueOnce(undefined),
      });
      const { context } = createMockContext({
        comment,
        settings: { removeContent: true, modmailContent: false },
      });

      const promise = onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "u/mod1" },
        } as unknown as CommentSubmit,
        context
      );
      await vi.runAllTimersAsync();
      await promise;

      expect(comment.remove).toHaveBeenCalledTimes(2);
      expect(console.error).toHaveBeenCalledWith(
        "[action] Error removing t1_comm123 (attempt 1/2)",
        expect.objectContaining({ message: "transient remove error" })
      );
      expect(console.log).toHaveBeenCalledWith("[action] Removed t1_comm123");
    });

    it("retries filter once on transient error and logs both attempts if both fail", async () => {
      vi.useFakeTimers();
      const filterErr = new Error("filter failed");
      const comment = makeMockComment({
        filter: vi.fn().mockRejectedValue(filterErr),
      });
      const { context } = createMockContext({
        comment,
        settings: { filterContent: true, modmailContent: false },
      });

      const promise = onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "u/mod1" },
        } as unknown as CommentSubmit,
        context
      );
      await vi.runAllTimersAsync();
      await promise;

      expect(comment.filter).toHaveBeenCalledTimes(2);
      expect(console.error).toHaveBeenCalledWith(
        "[action] Error filtering t1_comm123 (attempt 1/2)",
        filterErr
      );
      expect(console.error).toHaveBeenCalledWith(
        "[action] Error filtering t1_comm123 (attempt 2/2)",
        filterErr
      );
    });

    it("logs errors if report, lock, or remove fail on all attempts", async () => {
      vi.useFakeTimers();
      const reportErr = new Error("report failed");
      const lockErr = new Error("lock failed");
      const removeErr = new Error("remove failed");
      const comment = makeMockComment({
        lock: vi.fn().mockRejectedValue(lockErr),
        remove: vi.fn().mockRejectedValue(removeErr),
      });
      const { context, reddit } = createMockContext({
        comment,
        settings: {
          reportContent: true,
          lockContent: true,
          removeContent: true,
          modmailContent: false,
        },
      });
      reddit.report.mockRejectedValue(reportErr);

      const promise = onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "u/mod1" },
        } as unknown as CommentSubmit,
        context
      );
      await vi.runAllTimersAsync();
      await promise;

      expect(console.error).toHaveBeenCalledWith("[action] Error reporting t1_comm123", reportErr);
      expect(console.error).toHaveBeenCalledWith("[action] Error locking t1_comm123", lockErr);
      expect(console.error).toHaveBeenCalledWith(
        "[action] Error removing t1_comm123 (attempt 1/2)",
        removeErr
      );
      expect(console.error).toHaveBeenCalledWith(
        "[action] Error removing t1_comm123 (attempt 2/2)",
        removeErr
      );
    });
  });

  describe("notifications", () => {
    it("sends Modmail for a post with title, multiline body (including blank lines), repeat note, and footer", async () => {
      const post = makeMockPost({
        title: "Need help",
        body: "Line one\n\nLine two u/mod1 u/mod2 u/mod3",
      });
      const { context, reddit, redis } = createMockContext({
        post,
        mentionCount: 3,
        settings: { modmailContent: true, modmailNotification: true },
      });

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: post.title, selftext: post.body },
        } as unknown as PostSubmit,
        context
      );

      expect(redis.set).toHaveBeenCalledWith("seen:t3_post123", "1", {
        nx: true,
        expiration: expect.any(Date),
      });
      expect(redis.zIncrBy).toHaveBeenCalledWith("leaderboard", "testuser", 1);
      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledWith({
        subredditId: "t5_sub123",
        subject: "[Notification] Moderators Mentioned",
        bodyMarkdown:
          "The moderators u/mod1, u/mod2, and u/mod3 have been mentioned in a post:\n\n" +
          "* **Link:** https://www.reddit.com/r/testsub/comments/post123/post_title/\n" +
          "* **User:** u/testuser (3 moderator mentions)\n" +
          "* **Title:** Need help\n" +
          "* **Body:**\n  > Line one\n  >\n  > Line two u/mod1 u/mod2 u/mod3\n\n" +
          "*Notification generated by [Moderator Mentions](https://developers.reddit.com/apps/mod-mentions). " +
          "Configure settings [here](https://developers.reddit.com/r/testsub/apps/mod-mentions).*",
      });
    });

    it("sends Modmail for a link post without body and omits repeat note on first mention", async () => {
      const post = makeMockPost({ title: "Link post u/mod1", body: "" });
      const { context, reddit } = createMockContext({
        post,
        settings: { modmailContent: true, modmailNotification: false },
      });

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: "Link post u/mod1", selftext: "" },
        } as unknown as PostSubmit,
        context
      );

      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledWith({
        subredditId: "t5_sub123",
        subject: "Moderator Mentioned",
        bodyMarkdown:
          "The moderator u/mod1 has been mentioned in a post:\n\n" +
          "* **Link:** https://www.reddit.com/r/testsub/comments/post123/post_title/\n" +
          "* **User:** u/testuser\n" +
          "* **Title:** Link post u/mod1\n\n" +
          "*Notification generated by [Moderator Mentions](https://developers.reddit.com/apps/mod-mentions). " +
          "Configure settings [here](https://developers.reddit.com/r/testsub/apps/mod-mentions).*",
      });
    });

    it("sends Modmail for a comment using Comment label and logs errors on Modmail failure", async () => {
      const modmailErr = new Error("modmail failed");
      const { context, reddit } = createMockContext({
        settings: { modmailContent: true },
      });
      reddit.modMail.createModInboxConversation.mockRejectedValue(modmailErr);

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Comment body mentioning u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledWith({
        subredditId: "t5_sub123",
        subject: "Moderator Mentioned",
        bodyMarkdown:
          "The moderator u/mod1 has been mentioned in a comment:\n\n" +
          "* **Link:** https://www.reddit.com/r/testsub/comments/post123/post_title/comm123/\n" +
          "* **User:** u/testuser\n" +
          "* **Comment:**\n  > Comment body mentioning u/mod1\n\n" +
          "*Notification generated by [Moderator Mentions](https://developers.reddit.com/apps/mod-mentions). " +
          "Configure settings [here](https://developers.reddit.com/r/testsub/apps/mod-mentions).*",
      });
      expect(console.error).toHaveBeenCalledWith(
        "[notify] Error sending modmail about t1_comm123",
        modmailErr
      );
    });

    it("truncates oversized body in Modmail, Slack, and Discord notifications", async () => {
      const longBody = "u/mod1 " + "a".repeat(9500);
      const longTitle = "T".repeat(1100);
      const post = makeMockPost({ title: longTitle, body: longBody });
      const slackURL = "https://hooks.slack.com/services/T00/B00/XXX";
      const discordURL = "https://discord.com/api/webhooks/12345/token";
      const { context, reddit } = createMockContext({
        post,
        settings: {
          modmailContent: true,
          webhookURL: `${slackURL}, ${discordURL}`,
        },
      });

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: longTitle, selftext: longBody },
        } as unknown as PostSubmit,
        context
      );

      const modmailBody =
        reddit.modMail.createModInboxConversation.mock.calls[0][0].bodyMarkdown as string;
      expect(modmailBody).toContain(" [Truncated]");

      expect(fetch).toHaveBeenCalledTimes(2);
      const slackPayload = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
      const slackText = slackPayload.attachments[0].blocks[0].elements[0].text as string;
      expect(slackText.length).toBeLessThanOrEqual(3000);
      expect(slackText.endsWith(" [Truncated]")).toBe(true);

      const discordPayload = JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body));
      const titleField = discordPayload.embeds[0].fields.find(
        (f: { name: string }) => f.name === "Title"
      );
      const bodyField = discordPayload.embeds[0].fields.find(
        (f: { name: string }) => f.name === "Body"
      );
      expect(titleField.value.length).toBeLessThanOrEqual(1024);
      expect(titleField.value.endsWith(" [Truncated]")).toBe(true);
      expect(bodyField.value.length).toBeLessThanOrEqual(1024);
      expect(bodyField.value.endsWith(" [Truncated]")).toBe(true);
    });

    it("sends Slack webhook notifications to multiple URLs with Content-Type, fallback text, and converted Markdown links", async () => {
      const slackURL1 = "https://hooks.slack.com/services/T00/B00/ONE";
      const slackURL2 = "https://hooks.slack.com/services/T00/B00/TWO";
      const post = makeMockPost({
        title: "Slack & <Post>",
        body: "Ping [u/mod1](https://www.reddit.com/user/mod1/) and u/mod2",
      });
      const { context } = createMockContext({
        post,
        mentionCount: 5,
        settings: { modmailContent: false, webhookURL: `${slackURL1}, ${slackURL2}, ${slackURL1}` },
      });

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: post.title, selftext: post.body },
        } as unknown as PostSubmit,
        context
      );

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(vi.mocked(fetch).mock.calls[0][0]).toBe(slackURL1);
      expect(vi.mocked(fetch).mock.calls[1][0]).toBe(slackURL2);
      const [, init] = vi.mocked(fetch).mock.calls[0];
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({ "Content-Type": "application/json" });

      const payload = JSON.parse(String(init?.body));
      expect(payload.text).toBe("The moderators u/mod1 and u/mod2 have been mentioned in a post");
      expect(payload.blocks[0].text.text).toBe(
        "The moderators <https://www.reddit.com/user/mod1|u/mod1> and <https://www.reddit.com/user/mod2|u/mod2> have been mentioned in a post"
      );
      expect(payload.attachments[0].blocks[0].elements[0].text).toBe(
        "*Link:* https://www.reddit.com/r/testsub/comments/post123/post_title/\n" +
          "*User:* <https://www.reddit.com/user/testuser|u/testuser> (5 moderator mentions)\n" +
          "*Title:* Slack &amp; &lt;Post&gt;\n" +
          "*Body:* Ping <https://www.reddit.com/user/mod1/|u/mod1> and u/mod2"
      );
    });

    it("logs error on Slack non-OK HTTP status and fetch error for comments", async () => {
      const webhookURL = "https://hooks.slack.com/services/T00/B00/XXX";
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response("Bad Request", { status: 400, statusText: "Bad Request" })
      );

      const comment = makeMockComment({ body: "" });
      const { context } = createMockContext({
        comment,
        settings: { modmailContent: false, webhookURL },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      const [, init] = vi.mocked(fetch).mock.calls[0];
      const payload = JSON.parse(String(init?.body));
      expect(payload.text).toBe("The moderator u/mod1 has been mentioned in a comment");
      expect(payload.blocks[0].text.text).toBe(
        "The moderator <https://www.reddit.com/user/mod1|u/mod1> has been mentioned in a comment"
      );
      expect(payload.attachments[0].blocks[0].elements[0].text).toBe(
        "*Link:* https://www.reddit.com/r/testsub/comments/post123/post_title/comm123/\n" +
          "*User:* <https://www.reddit.com/user/testuser|u/testuser>"
      );
      expect(console.error).toHaveBeenCalledWith(
        "[notify] Error sending Slack message about t1_comm123",
        expect.objectContaining({ message: "HTTP 400 Bad Request" })
      );
    });

    it("sends Discord webhook notifications to multiple URLs with allowed_mentions and OrangeRed embed", async () => {
      const discordURL1 = "https://discord.com/api/webhooks/12345/one";
      const discordURL2 = "https://discord.com/api/webhooks/12345/two";
      const post = makeMockPost({ title: "Discord Post", body: "Hello u/mod1 u/mod2 u/mod3" });
      const { context } = createMockContext({
        post,
        mentionCount: 2,
        settings: { modmailContent: false, webhookURL: `${discordURL1}, ${discordURL2}` },
      });

      await onPostEvent(
        {
          author: { name: "testuser" },
          post: { id: "t3_post123", title: post.title, selftext: post.body },
        } as unknown as PostSubmit,
        context
      );

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(vi.mocked(fetch).mock.calls[0][0]).toBe(discordURL1);
      expect(vi.mocked(fetch).mock.calls[1][0]).toBe(discordURL2);
      const [, init] = vi.mocked(fetch).mock.calls[0];
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({ "Content-Type": "application/json" });

      const payload = JSON.parse(String(init?.body));
      expect(payload.username).toBe("Moderator Mentions");
      expect(payload.avatar_url).toBe(
        "https://raw.githubusercontent.com/shiruken/mod-mentions/main/assets/icon.png"
      );
      expect(payload.allowed_mentions).toEqual({ parse: [] });
      expect(payload.embeds[0].color).toBe(16729344);
      expect(payload.content).toBe(
        "The moderators [u/mod1](https://www.reddit.com/user/mod1), [u/mod2](https://www.reddit.com/user/mod2), and [u/mod3](https://www.reddit.com/user/mod3) have been mentioned in a post"
      );
      expect(payload.embeds[0].fields).toEqual([
        {
          name: "Link",
          value: "https://www.reddit.com/r/testsub/comments/post123/post_title/",
        },
        {
          name: "User",
          value: "[u/testuser](https://www.reddit.com/user/testuser) (2 moderator mentions)",
        },
        {
          name: "Title",
          value: "Discord Post",
        },
        {
          name: "Body",
          value: "Hello u/mod1 u/mod2 u/mod3",
        },
      ]);
      expect(payload.embeds[0].footer).toBeUndefined();
    });

    it("sends Discord webhook for comment using Comment label, omits footer on first mention, and logs non-OK HTTP status", async () => {
      const webhookURL = "https://discord.com/api/webhooks/12345/token";
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response("Rate Limited", { status: 429, statusText: "Too Many Requests" })
      );

      const comment = makeMockComment({ body: "Comment mentioning u/mod1" });
      const { context } = createMockContext({
        comment,
        settings: { modmailContent: false, webhookURL },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "Comment mentioning u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      const [, init] = vi.mocked(fetch).mock.calls[0];
      const payload = JSON.parse(String(init?.body));
      expect(payload.content).toBe(
        "The moderator [u/mod1](https://www.reddit.com/user/mod1) has been mentioned in a comment"
      );
      expect(payload.embeds[0].fields).toEqual([
        {
          name: "Link",
          value: "https://www.reddit.com/r/testsub/comments/post123/post_title/comm123/",
        },
        {
          name: "User",
          value: "[u/testuser](https://www.reddit.com/user/testuser)",
        },
        {
          name: "Comment",
          value: "Comment mentioning u/mod1",
        },
      ]);
      expect(payload.embeds[0].footer).toBeUndefined();
      expect(console.error).toHaveBeenCalledWith(
        "[notify] Error sending Discord message about t1_comm123",
        expect.objectContaining({ message: "HTTP 429 Too Many Requests" })
      );
    });

    it("omits empty body field in Discord webhook notification", async () => {
      const webhookURL = "https://discord.com/api/webhooks/12345/token";
      const comment = makeMockComment({ body: "" });
      const { context } = createMockContext({
        comment,
        settings: { modmailContent: false, webhookURL },
      });

      await onCommentEvent(
        {
          author: { name: "testuser" },
          comment: { id: "t1_comm123", body: "u/mod1" },
        } as unknown as CommentSubmit,
        context
      );

      const [, init] = vi.mocked(fetch).mock.calls[0];
      const payload = JSON.parse(String(init?.body));
      expect(payload.embeds[0].fields).toHaveLength(2);
    });
  });

  describe("generateLeaderboard", () => {
    it("generates top 10 leaderboard sorted descending and sends via Modmail", async () => {
      const { context, redis, reddit, ui } = createMockContext();
      const topTen = Array.from({ length: 10 }, (_, i) => ({
        member: `user${12 - i}`,
        score: (12 - i) * 2,
      }));
      redis.zRange.mockResolvedValue(topTen);
      redis.zCard.mockResolvedValue(12);

      await generateLeaderboard({} as MenuItemOnPressEvent, context);

      expect(redis.zRange).toHaveBeenCalledWith("leaderboard", 0, 9, {
        by: "rank",
        reverse: true,
      });
      expect(redis.zCard).toHaveBeenCalledWith("leaderboard");
      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledWith({
        subredditId: "t5_sub123",
        subject: "Moderator Mentions Leaderboard",
        bodyMarkdown: expect.stringContaining(
          "**Most Moderator Mentions in r/testsub**\n\n" +
            "|**Rank**|**Username**|**Count**|\n" +
            "|--:|:--|:--|\n" +
            "|1|u/user12|24|\n" +
            "|2|u/user11|22|\n"
        ),
      });

      const sentBody =
        reddit.modMail.createModInboxConversation.mock.calls[0][0].bodyMarkdown as string;
      expect(sentBody).toContain("|10|u/user3|6|\n");
      expect(sentBody).not.toContain("u/user2");
      expect(sentBody).not.toContain("u/user1|");
      expect(sentBody).toContain(
        "Tracking 12 users in r/testsub. Requested by u/requester_mod.\n\n" +
          "*Report generated by [Moderator Mentions](https://developers.reddit.com/apps/mod-mentions). " +
          "Configure settings [here](https://developers.reddit.com/r/testsub/apps/mod-mentions).*"
      );

      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "success",
        text: "Check Modmail for the leaderboard!",
      });
    });

    it("uses singular 'user' when exactly one user is tracked", async () => {
      const { context, redis, reddit } = createMockContext();
      redis.zRange.mockResolvedValue([{ member: "alice", score: 1 }]);
      redis.zCard.mockResolvedValue(1);

      await generateLeaderboard({} as MenuItemOnPressEvent, context);

      expect(reddit.modMail.createModInboxConversation).toHaveBeenCalledWith({
        subredditId: "t5_sub123",
        subject: "Moderator Mentions Leaderboard",
        bodyMarkdown:
          "**Most Moderator Mentions in r/testsub**\n\n" +
          "|**Rank**|**Username**|**Count**|\n" +
          "|--:|:--|:--|\n" +
          "|1|u/alice|1|\n\n" +
          "Tracking 1 user in r/testsub. Requested by u/requester_mod.\n\n" +
          "*Report generated by [Moderator Mentions](https://developers.reddit.com/apps/mod-mentions). " +
          "Configure settings [here](https://developers.reddit.com/r/testsub/apps/mod-mentions).*",
      });
    });

    it("shows neutral toast and returns without sending Modmail when no users are tracked yet", async () => {
      const { context, redis, reddit, ui } = createMockContext();
      redis.zRange.mockResolvedValue([]);
      redis.zCard.mockResolvedValue(0);

      await generateLeaderboard({} as MenuItemOnPressEvent, context);

      expect(console.warn).toHaveBeenCalledWith(
        "[app] Unable to generate leaderboard. No users tracked yet."
      );
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "No users tracked yet, unable to generate leaderboard!",
      });
      expect(reddit.modMail.createModInboxConversation).not.toHaveBeenCalled();
    });

    it("shows neutral toast and logs error when Modmail fails", async () => {
      const modmailErr = new Error("Modmail error");
      const { context, redis, reddit, ui } = createMockContext();
      redis.zRange.mockResolvedValue([{ member: "alice", score: 5 }]);
      redis.zCard.mockResolvedValue(1);
      reddit.modMail.createModInboxConversation.mockRejectedValue(modmailErr);

      await generateLeaderboard({} as MenuItemOnPressEvent, context);

      expect(console.error).toHaveBeenCalledWith(
        "[notify] Error sending leaderboard modmail",
        modmailErr
      );
      expect(ui.showToast).toHaveBeenCalledWith({
        appearance: "neutral",
        text: "Error generating leaderboard!",
      });
    });
  });

  describe("onAppChanged", () => {
    it("refreshes modlist without clearing existing cache on AppInstall and AppUpgrade", async () => {
      const { context, redis, subreddit } = createMockContext({
        subredditModerators: [{ username: "modA" }, { username: "modB" }],
      });

      await onAppChanged({} as AppInstall, context);

      expect(redis.del).not.toHaveBeenCalled();
      expect(subreddit.getModerators).toHaveBeenCalledWith({ pageSize: 500 });
      expect(redis.set).toHaveBeenCalledWith("mods", "modA,modB,testsub-ModTeam", {
        expiration: expect.any(Date),
      });

      vi.clearAllMocks();
      await onAppChanged({} as AppUpgrade, context);
      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.set).toHaveBeenCalledWith("mods", "modA,modB,testsub-ModTeam", {
        expiration: expect.any(Date),
      });
    });

    it("logs error and preserves existing cache when fetching modlist fails", async () => {
      const { context, redis, subreddit } = createMockContext();
      subreddit.getModerators.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          throw new Error("API down");
        },
      });

      await onAppChanged({} as AppInstall, context);

      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "[app] Error refreshing cached modlist on app change",
        expect.objectContaining({
          message: expect.stringMatching(
            /Error fetching modlist for r\/testsub after \d+ms \(0 fetched\): Error: API down/
          ),
        })
      );
    });

    it("logs error and skips cache update when fetched modlist is empty", async () => {
      const { context, redis } = createMockContext({ subredditModerators: [] });

      await onAppChanged({} as AppInstall, context);

      expect(redis.set).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "[app] Error refreshing cached modlist on app change",
        expect.objectContaining({
          message: "Fetched modlist for r/testsub is empty, skipping cache update",
        })
      );
    });
  });

  describe("onModAction", () => {
    it("throws when action is missing", async () => {
      const { context } = createMockContext();

      await expect(onModAction({} as ModAction, context)).rejects.toThrow(
        "Missing action in onModAction"
      );
    });

    it.each([
      "acceptmoderatorinvite",
      "addmoderator",
      "removemoderator",
      "reordermoderators",
    ])("refreshes cached modlist without clearing first on %s", async (action) => {
      const { context, redis } = createMockContext({
        subredditModerators: [{ username: "mod1" }],
      });

      await onModAction({ action } as ModAction, context);

      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.set).toHaveBeenCalledWith("mods", "mod1,testsub-ModTeam", {
        expiration: expect.any(Date),
      });
    });

    it("logs error without throwing if modlist refresh fails during ModAction", async () => {
      const { context, redis } = createMockContext({ subredditModerators: [] });

      await onModAction({ action: "addmoderator" } as ModAction, context);

      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        "[modlist] Error refreshing cached modlist on addmoderator",
        expect.any(Error)
      );
    });

    it("ignores unrelated mod actions", async () => {
      const { context, redis } = createMockContext();

      await onModAction({ action: "removelink" } as ModAction, context);

      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
    });
  });
});
