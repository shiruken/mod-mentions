import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, logger } from "./logger.js";

describe("logger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefixes debug, info, warn, and error messages with the domain", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const log = createLogger("mention");
    const err = new Error("boom");

    log.debug("debug msg", 1);
    log.info("info msg", "extra");
    log.warn("warn msg");
    log.error("error msg", err);

    expect(debugSpy).toHaveBeenCalledWith("[debug] [mention] debug msg", 1);
    expect(logSpy).toHaveBeenCalledWith("[mention] info msg", "extra");
    expect(warnSpy).toHaveBeenCalledWith("[mention] warn msg");
    expect(errorSpy).toHaveBeenCalledWith("[mention] error msg", err);
  });

  it("exposes pre-configured domain loggers", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    logger.mention.info("a");
    logger.action.info("b");
    logger.notify.info("c");
    logger.modlist.info("d");
    logger.storage.info("e");
    logger.app.info("f");

    expect(logSpy).toHaveBeenNthCalledWith(1, "[mention] a");
    expect(logSpy).toHaveBeenNthCalledWith(2, "[action] b");
    expect(logSpy).toHaveBeenNthCalledWith(3, "[notify] c");
    expect(logSpy).toHaveBeenNthCalledWith(4, "[modlist] d");
    expect(logSpy).toHaveBeenNthCalledWith(5, "[storage] e");
    expect(logSpy).toHaveBeenNthCalledWith(6, "[app] f");
  });
});
