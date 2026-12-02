import type { CollectionChoice, DevicePrompt } from "@traces-host/sdk";
import { DISCLAIMER_LINES, type TermsLinks, termsNoticeLines } from "@traces-host/sdk";
import { Box, Text, useInput } from "ink";
import { KeyHint, useTheme } from "./theme.js";

export interface LoginState {
  running: boolean;
  prompt: DevicePrompt | null;
  error: string | null;
}

export interface TermsState {
  /** Set while the user is asked to accept the current Terms before publishing. */
  links: TermsLinks | null;
  /** Checking or recording acceptance. */
  busy: boolean;
  /** Shown on the Terms step or the upload options (an error, or why nothing was published). */
  message: string | null;
}

export const IDLE_TERMS: TermsState = { links: null, busy: false, message: null };

export interface ConfirmProps {
  count: number;
  needsDisclaimer: boolean;
  loggedIn: boolean;
  login: LoginState;
  publish: boolean;
  /** Publish is unavailable (name detection didn't run); shown instead of the toggle. */
  publishDisabledReason?: string | null;
  onAcceptDisclaimer(): void;
  onLogin(): void;
  onTogglePublish(): void;
  onStart(): void;
  onBack(): void;
  onQuit(): void;
  /** Target collection (null: none). */
  collection?: CollectionChoice | null;
  /** Collections to cycle through with `c` (null while loading; undefined: not offered). */
  collections?: CollectionChoice[] | null;
  onCycleCollection?(): void;
  /** Terms acceptance before publishing (see TermsState). */
  terms?: TermsState;
  onAcceptTerms?(): void;
  onDeclineTerms?(): void;
}

export function Confirm(props: ConfirmProps) {
  const { c } = useTheme();
  const terms = props.terms ?? IDLE_TERMS;
  const step = props.needsDisclaimer
    ? "disclaimer"
    : !props.loggedIn
      ? "login"
      : terms.links
        ? "terms"
        : "options";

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
    if (step === "terms") {
      if (terms.busy) return;
      if (input === "y") props.onAcceptTerms?.();
      else if (input === "n" || key.escape) props.onDeclineTerms?.();
      else if (input === "q") props.onQuit();
      return;
    }
    if (terms.busy) return;
    if (input === "c" && props.onCycleCollection) props.onCycleCollection();
    else if (key.tab || input === "p" || key.leftArrow || key.rightArrow) props.onTogglePublish();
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

  if (step === "terms" && terms.links) {
    return (
      <Box flexDirection="column">
        <Text bold>Accept the Terms to publish</Text>
        <Box flexDirection="column" marginY={1} borderStyle="round" paddingX={1}>
          {termsNoticeLines(terms.links).map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static lines
            <Text key={i}>{l || " "}</Text>
          ))}
        </Box>
        {terms.message ? <Text color={c("red")}>{terms.message}</Text> : null}
        {terms.busy ? (
          <Text dimColor>Saving…</Text>
        ) : (
          <Text>
            <KeyHint k="y" label="accept and publish" />
            <KeyHint k="n" label="don't accept" />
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
          <Text
            inverse={props.publish}
            dimColor={Boolean(props.publishDisabledReason)}
            color={c(props.publish ? "yellow" : "gray")}
          >
            {props.publish ? "› " : "  "}Publish now (public, CC0-1.0)
            {props.publishDisabledReason ? " (unavailable)" : ""}
          </Text>
        </Text>
        {props.publishDisabledReason ? (
          <Text color={c("yellow")}>{props.publishDisabledReason}</Text>
        ) : null}
        {props.publish ? (
          <Text color={c("yellow")}>
            Publishing skips the web review and releases the trace into the public domain (CC0-1.0).
          </Text>
        ) : null}
      </Box>
      {props.collections !== undefined || props.collection ? (
        <Box marginBottom={1} flexDirection="column">
          <Text>
            {"  "}Collection:{" "}
            {props.collection ? (
              <Text bold color={c("cyan")}>
                {props.collection.ref}
                <Text dimColor> · {props.collection.title}</Text>
              </Text>
            ) : (
              <Text dimColor>none</Text>
            )}
          </Text>
          {props.collections === null ? (
            <Text dimColor>{"  "}Loading your collections…</Text>
          ) : props.collections && props.collections.length === 0 && !props.collection ? (
            <Text dimColor>
              {"  "}No collections yet: create one on the website (+ → New collection).
            </Text>
          ) : null}
        </Box>
      ) : null}
      {terms.busy ? <Text dimColor>Checking the Terms…</Text> : null}
      {terms.message ? <Text color={c("yellow")}>{terms.message}</Text> : null}
      <Text>
        {props.publishDisabledReason ? null : <KeyHint k="tab" label="toggle draft/publish" />}
        {props.onCycleCollection && (props.collections?.length || props.collection) ? (
          <KeyHint k="c" label="change collection" />
        ) : null}
        <KeyHint k="enter" label="upload" />
        <KeyHint k="esc" label="back" />
        <KeyHint k="q" label="quit" />
      </Text>
    </Box>
  );
}
