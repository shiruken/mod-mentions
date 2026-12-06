import { describe, expect, it } from "vitest";
import {
  formatMods,
  formatSlackText,
  quoteText,
  truncateSlackText,
  truncateText,
} from "./notifications.js";

describe("notifications", () => {
  describe("formatSlackText", () => {
    it("escapes Slack mrkdwn special characters and converts Markdown links", () => {
      expect(
        formatSlackText(
          "Check [u/mod1](https://www.reddit.com/user/mod1/) & <tag> > [docs](http://example.com?a=1&b=2)"
        )
      ).toBe(
        "Check <https://www.reddit.com/user/mod1/|u/mod1> &amp; &lt;tag&gt; &gt; <http://example.com?a=1&amp;b=2|docs>"
      );
    });
  });

  describe("quoteText", () => {
    it("indents lines under a Markdown list item and preserves blank lines", () => {
      expect(quoteText("  Line 1\n\nLine 2  ")).toBe("  > Line 1\n  >\n  > Line 2");
    });
  });

  describe("truncateText", () => {
    it("returns original text when within maxLength and appends notice when exceeded", () => {
      expect(truncateText("short", 20)).toBe("short");
      expect(truncateText("01234567890123456789", 18)).toBe("012345 [Truncated]");
    });
  });

  describe("truncateSlackText", () => {
    it("returns original text when within maxLength", () => {
      expect(truncateSlackText("short <https://example.com|link>", 100)).toBe(
        "short <https://example.com|link>"
      );
    });

    it("strips a dangling unclosed Slack link tag before appending truncation notice", () => {
      const text = "Hello <https://www.reddit.com/user/mod1/|u/mod1> world";
      // maxLength 30 -> slice length 18 -> "Hello <https://www" -> strip dangling "<..." -> "Hello"
      expect(truncateSlackText(text, 30)).toBe("Hello [Truncated]");
    });

    it("keeps completed Slack link tags intact when truncating after them", () => {
      const text = "Hi <https://example.com|ok> and some trailing words";
      expect(truncateSlackText(text, 43)).toBe("Hi <https://example.com|ok> and [Truncated]");
    });
  });

  describe("formatMods", () => {
    it("formats 1, 2, and 3+ moderators for Reddit, Slack, and Discord", () => {
      expect(formatMods(["mod1"], "reddit")).toBe("u/mod1");
      expect(formatMods(["mod1", "mod2"], "slack")).toBe(
        "<https://www.reddit.com/user/mod1|u/mod1> and <https://www.reddit.com/user/mod2|u/mod2>"
      );
      expect(formatMods(["mod1", "mod2", "mod3"], "discord")).toBe(
        "[u/mod1](https://www.reddit.com/user/mod1), [u/mod2](https://www.reddit.com/user/mod2), and [u/mod3](https://www.reddit.com/user/mod3)"
      );
    });
  });
});
