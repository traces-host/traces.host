export const DISCLAIMER_LINES = [
  "traces.host redacts your sessions only on this machine, before upload (the server does not",
  "scan them again). Automated redaction can miss things: review every trace before you publish it.",
  "",
  "• Use at your own risk: you are responsible for what you upload and publish.",
  "• Uploads start as private drafts unless you use --publish (or choose publish in the TUI).",
  "  Publishing releases the trace under CC0-1.0 (public domain): anyone may copy, use and",
  "  redistribute it, including for AI training, and downloaded copies can't be recalled.",
];

export const DISCLAIMER_TEXT = DISCLAIMER_LINES.join("\n");
