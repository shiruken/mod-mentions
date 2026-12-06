import { describe, expect, it, vi } from "vitest";
import {
  configSettings,
  getValidatedSettings,
  hasEnabledActionOrNotification,
  parseExcludedMods,
  parseWebhookURLs,
} from "./settings.js";
import type { Devvit, SettingsFormField, TriggerContext } from "@devvit/public-api";

type NamedFormField = Extract<SettingsFormField, { name: string }>;

function flattenNamedFields(fields: SettingsFormField[]): NamedFormField[] {
  return fields.flatMap((field) =>
    field.type === "group" ? flattenNamedFields(field.fields) : [field]
  );
}

function findNamedField(name: string): NamedFormField | undefined {
  return flattenNamedFields(configSettings).find((field) => field.name === name);
}

describe("settings", () => {
  it("defines the expected configuration fields and defaults", () => {
    expect(configSettings).toHaveLength(6);
    expect(configSettings.map((field) => field.label)).toEqual([
      "Require u/ prefix",
      "Ignore Moderators",
      "Excluded Moderators",
      "Actions",
      "Modmail",
      "Slack or Discord",
    ]);

    const requirePrefix = findNamedField("requirePrefix");
    expect(requirePrefix).toBeDefined();
    expect(requirePrefix?.type).toBe("boolean");
    expect(requirePrefix?.defaultValue).toBe(true);

    const ignoreMods = findNamedField("ignoreMods");
    expect(ignoreMods).toBeDefined();
    expect(ignoreMods?.type).toBe("boolean");
    expect(ignoreMods?.defaultValue).toBe(false);

    const excludedMods = findNamedField("excludedMods");
    expect(excludedMods).toBeDefined();
    expect(excludedMods?.type).toBe("string");
    expect(excludedMods?.defaultValue).toBe("");

    const reportContent = findNamedField("reportContent");
    expect(reportContent).toBeDefined();
    expect(reportContent?.type).toBe("boolean");
    expect(reportContent?.defaultValue).toBe(false);

    const filterContent = findNamedField("filterContent");
    expect(filterContent).toBeDefined();
    expect(filterContent?.type).toBe("boolean");
    expect(filterContent?.defaultValue).toBe(false);

    const lockContent = findNamedField("lockContent");
    expect(lockContent).toBeDefined();
    expect(lockContent?.type).toBe("boolean");
    expect(lockContent?.defaultValue).toBe(false);

    const removeContent = findNamedField("removeContent");
    expect(removeContent).toBeDefined();
    expect(removeContent?.type).toBe("boolean");
    expect(removeContent?.defaultValue).toBe(false);

    const modmailContent = findNamedField("modmailContent");
    expect(modmailContent).toBeDefined();
    expect(modmailContent?.type).toBe("boolean");
    expect(modmailContent?.defaultValue).toBe(true);

    const modmailNotification = findNamedField("modmailNotification");
    expect(modmailNotification).toBeDefined();
    expect(modmailNotification?.type).toBe("boolean");
    expect(modmailNotification?.defaultValue).toBe(false);

    const webhookURL = findNamedField("webhookURL");
    expect(webhookURL).toBeDefined();
    expect(webhookURL?.type).toBe("string");
    expect(webhookURL?.defaultValue).toBe("");
  });

  describe("parseExcludedMods", () => {
    it("returns empty set for undefined, empty, or whitespace input", () => {
      expect(parseExcludedMods(undefined)).toEqual(new Set());
      expect(parseExcludedMods("")).toEqual(new Set());
      expect(parseExcludedMods(" ,  , ")).toEqual(new Set());
    });

    it("strips u/ prefixes, trims whitespace, lowercases, and ignores empty entries", () => {
      expect(parseExcludedMods(" u/ModOne , /u/ModTwo, ModThree , ")).toEqual(
        new Set(["modone", "modtwo", "modthree"])
      );
    });
  });

  describe("parseWebhookURLs", () => {
    it("returns empty array for empty, whitespace, or undefined input", () => {
      expect(parseWebhookURLs(undefined)).toEqual([]);
      expect(parseWebhookURLs("")).toEqual([]);
      expect(parseWebhookURLs("   ,  , ")).toEqual([]);
    });

    it("splits, trims, ignores empty entries, and deduplicates URLs", () => {
      expect(
        parseWebhookURLs(
          " https://hooks.slack.com/services/A/B/C , https://discord.com/api/webhooks/1/2, , https://hooks.slack.com/services/A/B/C "
        )
      ).toEqual([
        "https://hooks.slack.com/services/A/B/C",
        "https://discord.com/api/webhooks/1/2",
      ]);
    });
  });

  describe("validateWebhookURL", () => {
    const webhookSetting = findNamedField("webhookURL");
    const validator =
      webhookSetting && "onValidate" in webhookSetting ? webhookSetting.onValidate : undefined;
    const dummyContext = {} as Devvit.Context;

    it("accepts empty or undefined values", () => {
      expect(validator?.({ value: "" } as never, dummyContext)).toBeUndefined();
      expect(validator?.({ value: undefined } as never, dummyContext)).toBeUndefined();
    });

    it("accepts valid Slack webhook URLs", () => {
      expect(
        validator?.(
          { value: "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXX" } as never,
          dummyContext
        )
      ).toBeUndefined();
    });

    it("accepts valid Discord webhook URLs", () => {
      expect(
        validator?.(
          { value: "https://discord.com/api/webhooks/123456789/abcdef" } as never,
          dummyContext
        )
      ).toBeUndefined();
    });

    it("accepts multiple comma-separated valid Slack and Discord webhook URLs", () => {
      expect(
        validator?.(
          {
            value:
              "https://hooks.slack.com/services/T00/B00/XXX, https://discord.com/api/webhooks/123/abc",
          } as never,
          dummyContext
        )
      ).toBeUndefined();
    });

    it("rejects invalid webhook URLs including mixed valid and invalid lists", () => {
      expect(validator?.({ value: "https://example.com/webhook" } as never, dummyContext)).toBe(
        "Must be valid Slack or Discord webhook URL(s)"
      );
      expect(
        validator?.({ value: "http://hooks.slack.com/services/T00/B00/XXX" } as never, dummyContext)
      ).toBe("Must be valid Slack or Discord webhook URL(s)");
      expect(
        validator?.(
          {
            value: "https://hooks.slack.com/services/T00/B00/XXX, https://example.com/bad",
          } as never,
          dummyContext
        )
      ).toBe("Must be valid Slack or Discord webhook URL(s)");
    });
  });

  describe("hasEnabledActionOrNotification", () => {
    const baseSettings = {
      requirePrefix: true,
      ignoreMods: false,
      excludedMods: "",
      reportContent: false,
      filterContent: false,
      lockContent: false,
      removeContent: false,
      modmailContent: false,
      modmailNotification: false,
      webhookURL: "",
    };

    it("returns true when any action or notification is enabled", () => {
      expect(hasEnabledActionOrNotification({ ...baseSettings, reportContent: true })).toBe(true);
      expect(hasEnabledActionOrNotification({ ...baseSettings, filterContent: true })).toBe(true);
      expect(hasEnabledActionOrNotification({ ...baseSettings, lockContent: true })).toBe(true);
      expect(hasEnabledActionOrNotification({ ...baseSettings, removeContent: true })).toBe(true);
      expect(hasEnabledActionOrNotification({ ...baseSettings, modmailContent: true })).toBe(true);
      expect(
        hasEnabledActionOrNotification({
          ...baseSettings,
          webhookURL: "https://discord.com/api/webhooks/123/abc",
        })
      ).toBe(true);
    });

    it("returns false when no actions or notifications are enabled", () => {
      expect(hasEnabledActionOrNotification(baseSettings)).toBe(false);
      expect(hasEnabledActionOrNotification({ ...baseSettings, webhookURL: " ,  " })).toBe(false);
    });
  });

  describe("getValidatedSettings", () => {
    it("loads and returns all settings from context", async () => {
      const stored = {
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
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(stored),
        },
      } as unknown as TriggerContext;

      const result = await getValidatedSettings(mockContext);
      expect(result).toEqual(stored);
    });
  });
});
