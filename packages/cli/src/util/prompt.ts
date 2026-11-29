import { createInterface } from "node:readline/promises";

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** y/N prompt on stderr. Returns `fallback` when not interactive. */
export async function confirm(question: string, fallback = false): Promise<boolean> {
  if (!isInteractive()) return fallback;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const hint = fallback ? "[Y/n]" : "[y/N]";
    const answer = (await rl.question(`${question} ${hint} `)).trim().toLowerCase();
    if (!answer) return fallback;
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

/** Minimal stderr spinner/status line (no-op when stderr isn't a TTY). */
export class StatusLine {
  #timer: NodeJS.Timeout | null = null;
  #text = "";
  #frame = 0;
  readonly enabled: boolean;
  static readonly FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

  constructor(stream: NodeJS.WriteStream = process.stderr) {
    this.stream = stream;
    this.enabled = Boolean(stream.isTTY);
  }
  private readonly stream: NodeJS.WriteStream;

  start(text: string): void {
    this.#text = text;
    if (!this.enabled) return;
    this.#render();
    this.#timer ??= setInterval(() => this.#render(), 80);
    this.#timer.unref?.();
  }

  update(text: string): void {
    this.#text = text;
    if (this.enabled && !this.#timer) this.start(text);
  }

  stop(finalText?: string): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.enabled) this.stream.write("\r\u001b[2K");
    if (finalText) this.stream.write(`${finalText}\n`);
  }

  #render(): void {
    const f = StatusLine.FRAMES[this.#frame++ % StatusLine.FRAMES.length];
    const cols = this.stream.columns || 80;
    const line = `${f} ${this.#text}`.slice(0, Math.max(10, cols - 1));
    this.stream.write(`\r\u001b[2K${line}`);
  }
}
