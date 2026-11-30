"use client";

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CircleCheckIcon, CircleXIcon, InfoIcon, XIcon } from "./icons";

export type ToastTone = "default" | "success" | "error";
interface ToastItem {
  id: number;
  title: string;
  description?: string;
  tone: ToastTone;
}

interface ToastApi {
  toast: (t: { title: string; description?: string; tone?: ToastTone }) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  // Outside the provider (tests, isolated renders) toasts are a no-op.
  return ctx ?? { toast: () => {} };
}

/** Toast provider with a polite live region (errors use role="alert"). */
export function Toaster({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);

  const dismiss = useCallback((id: number) => {
    setItems((xs) => xs.filter((x) => x.id !== id));
  }, []);

  const toast = useCallback<ToastApi["toast"]>((t) => {
    const id = ++seq.current;
    setItems((xs) => [...xs.slice(-3), { id, tone: t.tone ?? "default", ...t }]);
  }, []);

  const api = useMemo(() => ({ toast }), [toast]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <section
        aria-label="Notifications"
        aria-live="polite"
        className="pointer-events-none fixed right-4 bottom-4 z-[100] flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2"
      >
        {items.map((t) => (
          <ToastView key={t.id} item={t} onDismiss={() => dismiss(t.id)} />
        ))}
      </section>
    </ToastContext.Provider>
  );
}

function ToastView({ item, onDismiss }: { item: ToastItem; onDismiss: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onDismiss, item.tone === "error" ? 8000 : 4500);
    return () => clearTimeout(timer);
  }, [item.tone, onDismiss]);
  return (
    <div
      role={item.tone === "error" ? "alert" : "status"}
      className="pointer-events-auto flex items-start gap-3 rounded-lg bg-bg py-3 pr-3 pl-3.5 shadow-overlay animate-fade-in"
    >
      {item.tone === "error" ? (
        <CircleXIcon className="mt-0.5 text-danger" />
      ) : item.tone === "success" ? (
        <CircleCheckIcon className="mt-0.5 text-success" />
      ) : (
        <InfoIcon className="mt-0.5 text-fg-subtle" />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{item.title}</p>
        {item.description ? (
          <p className="mt-0.5 text-[13px] leading-5 break-words text-fg-muted">
            {item.description}
          </p>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="-mt-0.5 rounded p-0.5 text-fg-subtle transition-colors hover:text-fg"
        aria-label="Dismiss notification"
      >
        <XIcon />
      </button>
    </div>
  );
}
