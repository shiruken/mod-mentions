import { describe, expect, it, vi } from "vitest";
import { configSettings, getValidatedSettings } from "./settings.js";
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
    expect(configSettings).toHaveLength(4);
    expect(configSettings.map((field) => field.label)).toEqual([
      "Require u/ prefix",
      "Excluded Moderators",
      "Actions",
      "Notifications",
    ]);

    const requirePrefix = findNamedField("requirePrefix");
    expect(requirePrefix).toBeDefined();
    expect(requirePrefix?.type).toBe("boolean");
    expect(requirePrefix?.defaultValue).toBe(true);

    const excludedMods = findNamedField("excludedMods");
    expect(excludedMods).toBeDefined();
    expect(excludedMods?.type).toBe("string");
    expect(excludedMods?.defaultValue).toBe("");

    const reportContent = findNamedField("reportContent");
    expect(reportContent).toBeDefined();
    expect(reportContent?.type).toBe("boolean");
    expect(reportContent?.defaultValue).toBe(false);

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

    const webhookURL = findNamedField("webhookURL");
    expect(webhookURL).toBeDefined();
    expect(webhookURL?.type).toBe("string");
    expect(webhookURL?.defaultValue).toBe("");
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

    it("rejects invalid webhook URLs", () => {
      expect(validator?.({ value: "https://example.com/webhook" } as never, dummyContext)).toBe(
        "Must be valid Slack or Discord webhook URL"
      );
      expect(
        validator?.({ value: "http://hooks.slack.com/services/T00/B00/XXX" } as never, dummyContext)
      ).toBe("Must be valid Slack or Discord webhook URL");
      expect(
        validator?.({ value: "https://discord.com/webhooks/123/abc" } as never, dummyContext)
      ).toBe("Must be valid Slack or Discord webhook URL");
    });
  });

  describe("getValidatedSettings", () => {
    const baseSettings = {
      requirePrefix: true,
      excludedMods: "",
      reportContent: false,
      lockContent: false,
      removeContent: false,
      modmailContent: false,
      webhookURL: "",
    };

    it("returns settings when reportContent is enabled", async () => {
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({ ...baseSettings, reportContent: true }),
        },
      } as unknown as TriggerContext;

      const result = await getValidatedSettings(mockContext);
      expect(result.reportContent).toBe(true);
    });

    it("returns settings when lockContent is enabled", async () => {
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({ ...baseSettings, lockContent: true }),
        },
      } as unknown as TriggerContext;

      const result = await getValidatedSettings(mockContext);
      expect(result.lockContent).toBe(true);
    });

    it("returns settings when removeContent is enabled", async () => {
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({ ...baseSettings, removeContent: true }),
        },
      } as unknown as TriggerContext;

      const result = await getValidatedSettings(mockContext);
      expect(result.removeContent).toBe(true);
    });

    it("returns settings when modmailContent is enabled", async () => {
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({ ...baseSettings, modmailContent: true }),
        },
      } as unknown as TriggerContext;

      const result = await getValidatedSettings(mockContext);
      expect(result.modmailContent).toBe(true);
    });

    it("returns settings when webhookURL is configured", async () => {
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            ...baseSettings,
            webhookURL: "https://discord.com/api/webhooks/123/abc",
          }),
        },
      } as unknown as TriggerContext;

      const result = await getValidatedSettings(mockContext);
      expect(result.webhookURL).toBe("https://discord.com/api/webhooks/123/abc");
    });

    it("throws when no actions or notifications are enabled", async () => {
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
      } as unknown as TriggerContext;

      await expect(getValidatedSettings(mockContext)).rejects.toThrow(
        "No actions or notifications are enabled in app configuration"
      );
    });
  });
});
