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
import { XIcon } from "./icons";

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

/**
 * Toast provider rendering M3 snackbars: a polite live region (errors use role="alert"),
 * bottom-center on compact windows and bottom-start from the small breakpoint up.
 */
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
        className="pointer-events-none fixed bottom-4 left-1/2 z-[100] flex w-[min(24rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2 sm:left-6 sm:translate-x-0"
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
      className="pointer-events-auto flex min-h-12 items-center gap-2 rounded-xs bg-inverse-surface py-2 pr-2 pl-4 text-inverse-on-surface shadow-elevation-3 animate-fade-in"
    >
      <div className="min-w-0 flex-1 py-1.5">
        <p className="text-body-medium">{item.title}</p>
        {item.description ? (
          <p className="mt-0.5 text-body-medium break-words opacity-80">{item.description}</p>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="state-layer inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
        aria-label="Dismiss notification"
      >
        <XIcon className="h-5 w-5" />
      </button>
    </div>
  );
}
