import { Box, Text, useInput } from "ink";
import type { DevicePrompt } from "../api/oauth.js";
import { DISCLAIMER_LINES } from "../core/disclaimer.js";
import { KeyHint, useTheme } from "./theme.js";

export interface LoginState {
  running: boolean;
  prompt: DevicePrompt | null;
  error: string | null;
}

export interface ConfirmProps {
  count: number;
  needsDisclaimer: boolean;
  loggedIn: boolean;
  login: LoginState;
  publish: boolean;
  onAcceptDisclaimer(): void;
  onLogin(): void;
  onTogglePublish(): void;
  onStart(): void;
  onBack(): void;
  onQuit(): void;
}

export function Confirm(props: ConfirmProps) {
  const { c } = useTheme();
  const step = props.needsDisclaimer ? "disclaimer" : !props.loggedIn ? "login" : "options";

  useInput((input, key) => {
    if (step === "disclaimer") {
      if (input === "y") props.onAcceptDisclaimer();
      else if (input === "n" || input === "q") props.onQuit();
      else if (key.escape) props.onBack();
      return;
    }
    if (step === "login") {
      if (props.login.running) return;
      if (input === "l" || key.return) props.onLogin();
      else if (input === "q") props.onQuit();
      else if (key.escape) props.onBack();
      return;
    }
    if (key.tab || input === "p" || key.leftArrow || key.rightArrow) props.onTogglePublish();
    else if (key.return) props.onStart();
    else if (key.escape) props.onBack();
    else if (input === "q") props.onQuit();
  });

  if (step === "disclaimer") {
    return (
      <Box flexDirection="column">
        <Text bold>Before your first upload</Text>
        <Box flexDirection="column" marginY={1} borderStyle="round" paddingX={1}>
          {DISCLAIMER_LINES.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static lines
            <Text key={i}>{l || " "}</Text>
          ))}
        </Box>
        <Text>
          <KeyHint k="y" label="accept" />
          <KeyHint k="n" label="quit" />
          <KeyHint k="esc" label="back" />
        </Text>
      </Box>
    );
  }

  if (step === "login") {
    const p = props.login.prompt;
    return (
      <Box flexDirection="column">
        <Text bold>Log in to upload</Text>
        <Box marginY={1} flexDirection="column">
          {p ? (
            <>
              <Text>
                Your one-time code:{" "}
                <Text bold color={c("cyan")}>
                  {p.userCode}
                </Text>
              </Text>
              <Text>
                Approve this device at{" "}
                <Text color={c("cyan")}>{p.verificationUriComplete ?? p.verificationUri}</Text>
              </Text>
              <Text dimColor>Waiting for approval… (the browser should have opened)</Text>
            </>
          ) : props.login.running ? (
            <Text dimColor>Starting login…</Text>
          ) : (
            <Text>You're not logged in. Your selection is kept while you log in.</Text>
          )}
          {props.login.error ? <Text color={c("red")}>{props.login.error}</Text> : null}
        </Box>
        {props.login.running ? null : (
          <Text>
            <KeyHint k="l" label="log in (opens browser)" />
            <KeyHint k="esc" label="back" />
            <KeyHint k="q" label="quit" />
          </Text>
        )}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text bold>
        Upload {props.count} trace{props.count === 1 ? "" : "s"}
      </Text>
      <Box marginY={1} flexDirection="column">
        <Text>
          {"  "}
          <Text inverse={!props.publish} color={c(!props.publish ? "green" : "gray")}>
            {props.publish ? "  " : "› "}Private draft (review on the web, then publish)
          </Text>
        </Text>
        <Text>
          {"  "}
          <Text inverse={props.publish} color={c(props.publish ? "yellow" : "gray")}>
            {props.publish ? "› " : "  "}Publish now (public, CC0-1.0)
          </Text>
        </Text>
        {props.publish ? (
          <Text color={c("yellow")}>
            Publishing skips the web review and releases the trace into the public domain (CC0-1.0).
          </Text>
        ) : null}
      </Box>
      <Text>
        <KeyHint k="tab" label="toggle draft/publish" />
        <KeyHint k="enter" label="upload" />
        <KeyHint k="esc" label="back" />
        <KeyHint k="q" label="quit" />
      </Text>
    </Box>
  );
}
