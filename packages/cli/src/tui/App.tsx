import type { SessionRef } from "@traces-host/parsers";
import type { CollectionChoice } from "@traces-host/sdk";
import {
  approxMb,
  type DisplaySummary,
  mapPool,
  nerPartial,
  nerRequiredForPublish,
  type PreparedTrace,
  STRENGTH_INFO,
  sessionKey,
  TaskQueue,
  UPLOAD_CONCURRENCY,
} from "@traces-host/sdk";
import { Box, Text, useApp, useInput, useWindowSize } from "ink";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatBytes } from "../util/format.js";
import { Confirm, IDLE_TERMS, type LoginState, type TermsState } from "./Confirm.js";
import { Pager } from "./Pager.js";
import { Picker } from "./Picker.js";
import { Review, type ReviewItem, uploadable } from "./Review.js";
import { KeyHint, useTheme } from "./theme.js";
import type { SessionRow, TuiDeps } from "./types.js";
import { type UploadItem, Uploading } from "./Uploading.js";

type Screen = "picker" | "ner" | "review" | "confirm" | "uploading" | "pager";

interface PagerState {
  from: "picker" | "review";
  heading: string;
  trace: PreparedTrace["trace"] | null;
  message: string | null;
  reviewIndex?: number;
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Why Publish is unavailable for these traces, or null: name detection didn't run (or failed) on
 * one of them and the user didn't turn it off on purpose. Drafts stay available.
 */
export function publishBlockReason(items: PreparedTrace[]): string | null {
  const p = items.find((it) => nerRequiredForPublish(it));
  if (!p) return null;
  if (
    p.nerStatus === "loaded" &&
    nerPartial(p) &&
    !p.report.riskFlags.some((f) => f.code === "ner_failed")
  )
    return (
      "Publish is unavailable: a trace has more text than name detection scans (about 2 MB), so part of it was " +
      "checked by rules only. Upload private drafts and review them on traces.host, or run " +
      "`traces upload <session> --publish --allow-partial-ner`."
    );
  const why =
    p.nerStatus === "loaded"
      ? "it failed while redacting"
      : p.nerStatus === "declined"
        ? "you declined downloading it"
        : p.nerStatus === "not-downloaded"
          ? "its model isn't downloaded"
          : p.nerStatus === "unavailable"
            ? "it can't run on this computer"
            : "it was skipped";
  return (
    `Publish is unavailable: name detection didn't run (${why}), so names may remain. ` +
    "Upload private drafts and review them on traces.host, or run " +
    "`traces upload <session> --publish --download-ner` (or --no-ner to publish without it)."
  );
}

export function App({ deps }: { deps: TuiDeps }) {
  const { exit } = useApp();
  const { c } = useTheme();
  const { columns, rows: termRows } = useWindowSize();
  const width = Math.max(40, columns || 100);
  const height = Math.max(10, termRows || 24);
  const now = (deps.now ?? Date.now)();

  const [screen, setScreen] = useState<Screen>("picker");
  const [rows, setRows] = useState<SessionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [summaries, setSummaries] = useState<ReadonlyMap<string, DisplaySummary | Error>>(
    new Map(),
  );
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [reviewItems, setReviewItems] = useState<ReviewItem[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [pager, setPager] = useState<PagerState | null>(null);
  const [publish, setPublish] = useState(Boolean(deps.initialPublish));
  const [collection, setCollection] = useState<CollectionChoice | null>(
    deps.initialCollection ?? null,
  );
  const [collections, setCollections] = useState<CollectionChoice[] | null | undefined>(
    deps.listCollections ? null : undefined,
  );
  const collectionsRequested = useRef(false);
  const [needsDisclaimer, setNeedsDisclaimer] = useState(false);
  const [loggedIn, setLoggedIn] = useState(false);
  const [login, setLogin] = useState<LoginState>({ running: false, prompt: null, error: null });
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [terms, setTerms] = useState<TermsState>(IDLE_TERMS);

  const queue = useRef(new TaskQueue(4));
  const requested = useRef(new Set<string>());
  const pendingSummaries = useRef(new Map<string, DisplaySummary | Error>());
  const flushTimer = useRef<NodeJS.Timeout | null>(null);
  const prepared = useRef(new Map<string, Promise<PreparedTrace>>());
  const redactionReady = useRef<Promise<void> | null>(null);
  const afterNer = useRef<(() => void) | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    deps
      .loadSessions()
      .then((refs) => {
        if (!mounted.current) return;
        setRows(refs.map((ref) => ({ ref, key: sessionKey(ref), state: deps.sessionState(ref) })));
      })
      .catch((e) => mounted.current && setLoadError(errMessage(e)))
      .finally(() => mounted.current && setLoading(false));
    return () => {
      mounted.current = false;
      queue.current.clear();
      if (flushTimer.current) clearTimeout(flushTimer.current);
    };
  }, [deps]);

  const byKey = useMemo(() => new Map(rows.map((r) => [r.key, r])), [rows]);

  const flushSummaries = useCallback(() => {
    flushTimer.current = null;
    if (!mounted.current || pendingSummaries.current.size === 0) return;
    const batch = pendingSummaries.current;
    pendingSummaries.current = new Map();
    setSummaries((prev) => {
      const next = new Map(prev);
      for (const [k, v] of batch) next.set(k, v);
      return next;
    });
  }, []);

  const onVisible = useCallback(
    (refs: SessionRef[], all: boolean) => {
      const enqueue = (ref: SessionRef) => {
        const key = sessionKey(ref);
        if (requested.current.has(key)) return;
        requested.current.add(key);
        queue.current.push(async () => {
          let v: DisplaySummary | Error;
          try {
            v = await deps.summarize(ref);
          } catch (e) {
            v = e instanceof Error ? e : new Error(String(e));
          }
          pendingSummaries.current.set(key, v);
          flushTimer.current ??= setTimeout(flushSummaries, 50);
        });
      };
      refs.forEach(enqueue);
      if (all) for (const r of rows) enqueue(r.ref);
    },
    [deps, rows, flushSummaries],
  );

  const titleFor = (row: SessionRow) => {
    const s = summaries.get(row.key);
    return s && !(s instanceof Error) ? s.title : row.ref.sessionId;
  };

  // ---- redaction ----
  const ensureRedaction = useCallback(
    (then: () => void) => {
      if (redactionReady.current) {
        void redactionReady.current.then(then, then);
        return;
      }
      void deps.nerReadiness().then((r) => {
        if (r === "needs-download") {
          afterNer.current = then;
          setScreen("ner");
        } else {
          redactionReady.current = deps.initRedaction(false, () => {});
          void redactionReady.current.then(then, then);
        }
      });
    },
    [deps],
  );

  const answerNer = (allow: boolean) => {
    const then = afterNer.current;
    afterNer.current = null;
    setScreen(pager ? "pager" : "review");
    redactionReady.current = deps
      .initRedaction(allow, (done, total) =>
        setStatus(
          `Downloading NER ${(deps.nerStrength?.models.length ?? 1) === 1 ? "model" : "models"} ${formatBytes(done)}${total ? ` / ${formatBytes(total)}` : ""}`,
        ),
      )
      .finally(() => setStatus(null));
    void redactionReady.current.then(
      () => then?.(),
      () => then?.(),
    );
  };

  const prepare = useCallback(
    (ref: SessionRef) => {
      const key = sessionKey(ref);
      let p = prepared.current.get(key);
      if (!p) {
        p = deps.prepare(ref);
        p.catch(() => prepared.current.delete(key));
        prepared.current.set(key, p);
      }
      return p;
    },
    [deps],
  );

  const runReview = useCallback(
    async (items: ReviewItem[]) => {
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        if (!mounted.current) return;
        setReviewItems((prev) =>
          prev.map((it, j) =>
            j === i && it.status === "pending" ? { ...it, status: "running" } : it,
          ),
        );
        try {
          const p = await prepare(item.row.ref);
          setReviewItems((prev) =>
            prev.map((it, j) => (j === i ? { ...it, status: "done", prepared: p } : it)),
          );
        } catch (e) {
          setReviewItems((prev) =>
            prev.map((it, j) => (j === i ? { ...it, status: "error", error: errMessage(e) } : it)),
          );
        }
      }
    },
    [prepare],
  );

  const startReview = (keys: string[]) => {
    const items: ReviewItem[] = keys
      .map((k) => byKey.get(k))
      .filter((r): r is SessionRow => Boolean(r))
      .map((row) => ({ row, title: titleFor(row), status: "pending", excluded: false }));
    setReviewItems(items);
    setScreen("review");
    ensureRedaction(() => void runReview(items));
  };

  const openPreview = (ref: SessionRef) => {
    const row = byKey.get(sessionKey(ref));
    const heading = row ? titleFor(row) : ref.sessionId;
    setPager({ from: "picker", heading, trace: null, message: "Redacting…" });
    setScreen("pager");
    ensureRedaction(() => {
      prepare(ref).then(
        (p) =>
          setPager((s) =>
            s && s.from === "picker"
              ? { ...s, trace: p.trace, heading: p.trace.title, message: null }
              : s,
          ),
        (e) =>
          setPager((s) => (s ? { ...s, message: `Could not read session: ${errMessage(e)}` } : s)),
      );
    });
  };

  const viewReview = (index: number) => {
    const item = reviewItems[index];
    if (!item?.prepared) return;
    setPager({
      from: "review",
      heading: item.prepared.trace.title,
      trace: item.prepared.trace,
      message: null,
      reviewIndex: index,
    });
    setScreen("pager");
  };

  const stepReviewPager = (dir: 1 | -1) => {
    if (!pager || pager.reviewIndex === undefined) return;
    const withContent = reviewItems.map((it, i) => (it.prepared ? i : -1)).filter((i) => i >= 0);
    const pos = withContent.indexOf(pager.reviewIndex);
    const nextIdx = withContent[(pos + dir + withContent.length) % withContent.length];
    if (nextIdx !== undefined) viewReview(nextIdx);
  };

  // ---- confirm & upload ----
  const goConfirm = async () => {
    const [accepted, li] = await Promise.all([deps.disclaimerAccepted(), deps.isLoggedIn()]);
    setNeedsDisclaimer(!accepted);
    setLoggedIn(li);
    setScreen("confirm");
  };

  const doLogin = () => {
    setLogin({ running: true, prompt: null, error: null });
    deps
      .login((prompt) => setLogin((s) => ({ ...s, prompt })))
      .then(async () => {
        setLogin({ running: false, prompt: null, error: null });
        setLoggedIn(await deps.isLoggedIn());
      })
      .catch((e) => setLogin({ running: false, prompt: null, error: errMessage(e) }));
  };

  // Load the user's collections once they reach the upload options (logged in).
  useEffect(() => {
    if (screen !== "confirm" || !loggedIn || !deps.listCollections) return;
    if (collectionsRequested.current) return;
    collectionsRequested.current = true;
    deps
      .listCollections()
      .then((list) => {
        if (!mounted.current) return;
        const initial = deps.initialCollection;
        setCollections(
          initial && !list.some((x) => x.id === initial.id) ? [initial, ...list] : list,
        );
      })
      .catch(() => mounted.current && setCollections([]));
  }, [screen, loggedIn, deps]);

  const cycleCollection = () => {
    const list = collections ?? [];
    const options: (CollectionChoice | null)[] = [null, ...list];
    const i = options.findIndex((o) => (o?.id ?? null) === (collection?.id ?? null));
    setCollection(options[(i + 1) % options.length] ?? null);
  };

  const nerBlock = useMemo(
    () => publishBlockReason(uploadable(reviewItems).flatMap((it) => it.prepared ?? [])),
    [reviewItems],
  );
  useEffect(() => {
    if (nerBlock && publish && screen === "confirm") setPublish(false);
  }, [nerBlock, publish, screen]);

  const startUpload = () => {
    const ready = uploadable(reviewItems);
    const items: UploadItem[] = ready.map((it) => ({
      row: it.row,
      title: it.prepared!.trace.title,
      fraction: 0,
      phase: "queued",
    }));
    setUploads(items);
    setScreen("uploading");
    const update = (i: number, patch: Partial<UploadItem>) =>
      mounted.current &&
      setUploads((prev) => prev.map((u, j) => (j === i ? { ...u, ...patch } : u)));
    void mapPool(ready, UPLOAD_CONCURRENCY, async (it, i) => {
      let last = -1;
      let lastPhase = "";
      try {
        const result = await deps.upload(
          it.prepared!,
          publish,
          (p) => {
            const pct = Math.floor(p.fraction * 100);
            if (pct !== last || p.phase !== lastPhase) {
              last = pct;
              lastPhase = p.phase;
              update(i, { fraction: p.fraction, phase: p.phase });
            }
          },
          collection,
        );
        update(i, { fraction: 1, phase: "done", result });
      } catch (e) {
        update(i, { error: errMessage(e) });
      }
    });
  };

  // Publishing needs the current Terms accepted: check (fresh GET /me) before any upload starts.
  const requestStart = () => {
    if (publish && nerBlock) return;
    if (!publish || !deps.termsToAccept) {
      startUpload();
      return;
    }
    setTerms({ links: null, busy: true, message: null });
    deps.termsToAccept().then(
      (links) => {
        if (!mounted.current) return;
        if (links) {
          setTerms({ links, busy: false, message: null });
        } else {
          setTerms(IDLE_TERMS);
          startUpload();
        }
      },
      (e) =>
        mounted.current &&
        setTerms({
          links: null,
          busy: false,
          message: `Could not check whether you accepted the Terms: ${errMessage(e)}`,
        }),
    );
  };

  const acceptTermsAndStart = () => {
    if (!deps.acceptTerms) return;
    setTerms((s) => ({ ...s, busy: true, message: null }));
    deps.acceptTerms().then(
      () => {
        if (!mounted.current) return;
        setTerms(IDLE_TERMS);
        startUpload();
      },
      (e) => mounted.current && setTerms((s) => ({ ...s, busy: false, message: errMessage(e) })),
    );
  };

  const declineTerms = () =>
    setTerms({
      links: null,
      busy: false,
      message:
        "Terms not accepted; nothing was published. Switch to Private draft (tab) to upload drafts.",
    });

  // ---- NER prompt screen input ----
  useInput(
    (input, key) => {
      if (input === "y" || key.return) answerNer(true);
      else if (input === "n" || key.escape) answerNer(false);
    },
    { isActive: screen === "ner" },
  );

  useInput(
    (input) => {
      if (input === "q") exit();
    },
    { isActive: Boolean(loadError) },
  );

  if (loadError) {
    return (
      <Box flexDirection="column">
        <Text color={c("red")}>Could not list sessions: {loadError}</Text>
        <KeyHint k="q" label="quit" />
      </Box>
    );
  }

  switch (screen) {
    case "picker":
      return (
        <Picker
          rows={rows}
          summaries={summaries}
          selected={selected}
          width={width}
          height={height}
          loading={loading}
          notice={deps.notice}
          initialAgent={deps.initialAgent}
          now={now}
          onToggle={(k) =>
            setSelected((prev) => {
              const next = new Set(prev);
              if (next.has(k)) next.delete(k);
              else next.add(k);
              return next;
            })
          }
          onSetSelected={(keys, on) =>
            setSelected((prev) => {
              const next = new Set(prev);
              for (const k of keys) {
                if (on) next.add(k);
                else next.delete(k);
              }
              return next;
            })
          }
          onContinue={startReview}
          onPreview={openPreview}
          onQuit={exit}
          onVisible={onVisible}
        />
      );
    case "ner": {
      const info = deps.nerStrength ?? STRENGTH_INFO.low;
      const one = info.models.length === 1;
      const names = info.models.map((m) => `${m.name} (about ${m.approxMb} MB)`).join(" and ");
      const title = `Download the local NER ${one ? "model" : "models"} for ${info.strength} redaction strength?`;
      const body =
        `traces can detect ${info.detects} on this machine. ${one ? "This uses" : "This needs both"} ${names}, ` +
        "downloaded once to ~/.cache/traces/models and checksum-verified" +
        (one
          ? "."
          : `. That is about ${approxMb(info.models)} MB in all; a model already downloaded is reused.`);
      return (
        <Box flexDirection="column">
          <Text bold>{title}</Text>
          <Box marginY={1} flexDirection="column">
            <Text>{body}</Text>
            {info.models.flatMap((m) =>
              m.resourceNote ? [<Text key={m.key}>{m.resourceNote}</Text>] : [],
            )}
            <Text dimColor>
              {`Redaction happens only on your machine. Without ${one ? "the model" : "both models"}, names are caught only by identity hints and your deny list.`}
            </Text>
          </Box>
          <Text>
            <KeyHint k="y" label="download" />
            <KeyHint k="n" label="skip" />
          </Text>
        </Box>
      );
    }
    case "review":
      return (
        <Review
          items={reviewItems}
          width={width}
          height={height}
          status={status}
          onView={viewReview}
          onToggleExclude={(i) =>
            setReviewItems((prev) =>
              prev.map((it, j) => (j === i ? { ...it, excluded: !it.excluded } : it)),
            )
          }
          onContinue={() => void goConfirm()}
          onBack={() => setScreen("picker")}
          onQuit={exit}
        />
      );
    case "pager":
      return (
        <Pager
          trace={pager?.trace ?? null}
          heading={pager?.heading ?? ""}
          message={status ?? pager?.message ?? null}
          width={width}
          height={height}
          onClose={() => {
            setScreen(pager?.from ?? "picker");
            setPager(null);
          }}
          onNext={pager?.from === "review" ? () => stepReviewPager(1) : undefined}
          onPrev={pager?.from === "review" ? () => stepReviewPager(-1) : undefined}
        />
      );
    case "confirm":
      return (
        <Confirm
          count={uploadable(reviewItems).length}
          needsDisclaimer={needsDisclaimer}
          loggedIn={loggedIn}
          login={login}
          publish={publish && !nerBlock}
          publishDisabledReason={nerBlock}
          onAcceptDisclaimer={() => {
            void deps.acceptDisclaimer().then(() => setNeedsDisclaimer(false));
          }}
          onLogin={doLogin}
          onTogglePublish={() => {
            if (nerBlock) return;
            setPublish((p) => !p);
            setTerms(IDLE_TERMS);
          }}
          collection={collection}
          collections={collections}
          onCycleCollection={deps.listCollections ? cycleCollection : undefined}
          onStart={requestStart}
          terms={terms}
          onAcceptTerms={acceptTermsAndStart}
          onDeclineTerms={declineTerms}
          onBack={() => {
            setTerms(IDLE_TERMS);
            setScreen("review");
          }}
          onQuit={exit}
        />
      );
    case "uploading":
      return (
        <Uploading
          items={uploads}
          width={width}
          onQuit={exit}
          collectionRef={collection?.ref ?? null}
        />
      );
  }
}
