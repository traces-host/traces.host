let debugEnabled = false;

export function setDebug(on: boolean): void {
  debugEnabled = on;
}

export function isDebug(): boolean {
  return debugEnabled;
}

/** Debug output goes to stderr and never includes trace content or tokens. */
export function debug(...args: unknown[]): void {
  if (debugEnabled) process.stderr.write(`[debug] ${args.map(String).join(" ")}\n`);
}
