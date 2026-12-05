export type LogDomain = "mention" | "action" | "notify" | "modlist" | "storage" | "app";

export interface DomainLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

/**
 * Creates a domain-prefixed logger mapping to standard console methods.
 * - debug -> console.debug with `[debug]` tag (easily filtered via `grep -v '\[debug\]'`)
 * - info  -> console.log
 * - warn  -> console.warn
 * - error -> console.error
 *
 * @param domain Subsystem domain name (e.g. 'mention', 'action', 'notify', 'modlist', 'storage', 'app')
 * @returns DomainLogger instance
 */
export function createLogger(domain: LogDomain): DomainLogger {
  const prefix = `[${domain}]`;
  return {
    debug: (message: string, ...args: unknown[]) => console.debug(`[debug] ${prefix} ${message}`, ...args),
    info: (message: string, ...args: unknown[]) => console.log(`${prefix} ${message}`, ...args),
    warn: (message: string, ...args: unknown[]) => console.warn(`${prefix} ${message}`, ...args),
    error: (message: string, ...args: unknown[]) => console.error(`${prefix} ${message}`, ...args),
  };
}

export const logger = {
  mention: createLogger("mention"),
  action: createLogger("action"),
  notify: createLogger("notify"),
  modlist: createLogger("modlist"),
  storage: createLogger("storage"),
  app: createLogger("app"),
};
