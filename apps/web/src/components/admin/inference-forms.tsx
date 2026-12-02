"use client";

import { type ReactNode, useId, useState } from "react";
import { inferenceAction } from "@/app/admin/inference/actions";
import { AdminDialog, AdminForm } from "@/components/admin/admin-form";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Input, Label, Select, Textarea } from "@/components/ui/input";
import { formatMicros } from "@/lib/format";

// ------------------------------------------------------------------ view types (serializable)

export interface InferenceSettingsView {
  enabled: boolean;
  defaultLimit5hMicros: number | null;
  defaultLimitWeekMicros: number | null;
  maxConcurrentRequests: number;
  globalLimitHourMicros: number | null;
  globalLimitDayMicros: number | null;
  /** The credit balance cap (set under Credit), shown beside the global caps. */
  creditMaxBalanceMicros: number | null;
  newAccountMinGithubAgeDays: number | null;
  newAccountLimit5hMicros: number | null;
  newAccountLimitWeekMicros: number | null;
  newAccountCreditEarnPercent: number;
  anthropicBetaAllowlist: string[];
}

export interface RouteView {
  modelId: string;
  providerId: string;
  providerName: string;
  upstreamModel: string;
  priority: number;
  weight: number;
  enabled: boolean;
}

export interface ModelView {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  isDefault: boolean;
  sortOrder: number;
  contextWindow: number;
  maxOutputTokens: number;
  reasoning: boolean;
  vision: boolean;
  priceInput: number;
  priceOutput: number;
  priceCacheRead: number;
  priceCacheWrite: number;
  routes: RouteView[];
}

export interface KeyView {
  id: string;
  label: string;
  last4: string;
  enabled: boolean;
  status: "active" | "invalid";
  lastError: string | null;
  lastUsedAt: string | null;
}

export interface ProviderView {
  id: string;
  name: string;
  format: "anthropic" | "openai";
  baseUrl: string;
  headers: Record<string, string>;
  enabled: boolean;
  routeCount: number;
  keys: KeyView[];
}

export interface ProviderOption {
  id: string;
  name: string;
}

export interface UserLimitView {
  userId: string;
  username: string;
  limit5hMicros: number | null;
  limitWeekMicros: number | null;
  blocked: boolean;
  note: string | null;
}

export interface CreditSettingsView {
  creditInputMicrosPerMtok: number | null;
  creditOutputMicrosPerMtok: number | null;
  creditMaxPerTraceMicros: number | null;
  creditMaxPerWeekMicros: number | null;
  creditMaxBalanceMicros: number | null;
}

export interface CreditUserView {
  userId: string;
  username: string;
  balanceMicros: number;
  /** Effective debt (what clearing would clear). */
  debtMicros: number;
}

/** Micro-USD → the plain USD string an input shows ("" for null). */
const usdInput = (micros: number | null) => (micros === null ? "" : String(micros / 1_000_000));

const action = inferenceAction;

// ------------------------------------------------------------------ small fields

function CheckField({
  name,
  label,
  defaultChecked,
  hint,
}: {
  name: string;
  label: ReactNode;
  defaultChecked?: boolean;
  hint?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-2.5">
      <Checkbox id={id} name={name} defaultChecked={defaultChecked} className="mt-0.5" />
      <div className="flex flex-col gap-0.5">
        <Label htmlFor={id} className="font-normal">
          {label}
        </Label>
        {hint ? <p className="text-xs leading-5 text-fg-subtle">{hint}</p> : null}
      </div>
    </div>
  );
}

function TextField({
  name,
  label,
  hint,
  defaultValue,
  required,
  type = "text",
  inputMode,
  placeholder,
  mono,
  step,
  maxLength,
}: {
  name: string;
  label: ReactNode;
  hint?: ReactNode;
  defaultValue?: string | number;
  required?: boolean;
  type?: string;
  inputMode?: "decimal" | "numeric" | "text";
  placeholder?: string;
  mono?: boolean;
  step?: string;
  maxLength?: number;
}) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <Input
        id={id}
        name={name}
        type={type}
        inputMode={inputMode}
        step={step}
        defaultValue={defaultValue}
        required={required}
        placeholder={placeholder}
        maxLength={maxLength}
        autoComplete="off"
        spellCheck={false}
        className={mono ? "font-mono" : undefined}
      />
    </Field>
  );
}

function UsdField(props: {
  name: string;
  label: ReactNode;
  micros: number | null;
  hint: ReactNode;
  placeholder?: string;
}) {
  return (
    <TextField
      name={props.name}
      label={props.label}
      hint={props.hint}
      defaultValue={usdInput(props.micros)}
      inputMode="decimal"
      placeholder={props.placeholder ?? "Unlimited"}
    />
  );
}

/** Confirmation for a destructive one-step action (same dialog the moderation tools use). */
function ConfirmDialog({
  op,
  hidden,
  title,
  description,
  submitLabel,
  open,
  onOpenChange,
}: {
  op: string;
  hidden: Record<string, string>;
  title: ReactNode;
  description: ReactNode;
  submitLabel: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <AdminDialog
      action={action}
      op={op}
      hidden={hidden}
      title={title}
      description={description}
      submitLabel={submitLabel}
      submitVariant="danger"
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}

/** Which dialog of a row is open. */
function useDialog<T extends string>() {
  const [open, setOpen] = useState<T | null>(null);
  return {
    open,
    show: (d: T) => () => setOpen(d),
    props: (d: T) => ({ open: open === d, onOpenChange: (o: boolean) => setOpen(o ? d : null) }),
  };
}

// ------------------------------------------------------------------ settings

export function InferenceSettingsForm({ settings }: { settings: InferenceSettingsView }) {
  const betasId = useId();
  return (
    <AdminForm action={action} op="settings" submitLabel="Save settings" variant="primary">
      {/* Full-width block inside AdminForm's wrapping row; the submit button goes below it. */}
      <div className="flex basis-full flex-col gap-6 pb-2">
        <CheckField
          name="enabled"
          label="Inference enabled"
          defaultChecked={settings.enabled}
          hint="Global switch. Off: the gateway refuses every request and Traces Code shows a notice. Turning it on needs both default limits and at least one global spend cap."
        />
        <div className="grid w-full gap-4 sm:grid-cols-3">
          <UsdField
            name="defaultLimit5hUsd"
            label="Default 5-hour limit (USD)"
            micros={settings.defaultLimit5hMicros}
            hint="Per user. Required while inference is on."
            placeholder="Not set"
          />
          <UsdField
            name="defaultLimitWeekUsd"
            label="Default weekly limit (USD)"
            micros={settings.defaultLimitWeekMicros}
            hint="Per user. Required while inference is on."
            placeholder="Not set"
          />
          <TextField
            name="maxConcurrentRequests"
            label="Max concurrent requests"
            hint="Per user, 1-64."
            type="number"
            inputMode="numeric"
            defaultValue={settings.maxConcurrentRequests}
            required
          />
        </div>
        <fieldset className="flex flex-col gap-3">
          <legend className="pb-1 text-sm font-medium">Global spend caps</legend>
          <div className="grid w-full gap-4 sm:grid-cols-3">
            <UsdField
              name="globalLimitHourUsd"
              label="Last hour (USD)"
              micros={settings.globalLimitHourMicros}
              hint="Everyone's spend, credit included. Blank = no cap."
              placeholder="No cap"
            />
            <UsdField
              name="globalLimitDayUsd"
              label="Last 24 hours (USD)"
              micros={settings.globalLimitDayMicros}
              hint="Everyone's spend, credit included. Blank = no cap."
              placeholder="No cap"
            />
            <div className="flex flex-col gap-1 text-sm">
              <span className="font-medium">Credit balance cap</span>
              <span className="tabular-nums">
                {settings.creditMaxBalanceMicros === null
                  ? "No cap"
                  : formatMicros(settings.creditMaxBalanceMicros)}
              </span>
              <span className="text-xs leading-5 text-fg-subtle">
                Set under Credit. Credit skips the per-user windows, so one user can spend this much
                in a burst: keep the caps well above it.
              </span>
            </div>
          </div>
          <p className="text-xs leading-5 text-fg-subtle">
            Over a cap the gateway pauses free inference (Traces Code shows a notice) until the
            window rolls past enough spend; it logs an error at 80%. At least one cap is required
            while inference is on.
          </p>
        </fieldset>
        <fieldset className="flex flex-col gap-3">
          <legend className="pb-1 text-sm font-medium">New accounts</legend>
          <div className="grid w-full gap-4 sm:grid-cols-2">
            <TextField
              name="newAccountMinGithubAgeDays"
              label="GitHub account younger than (days)"
              hint="Such accounts, and those whose GitHub age is unknown, get the limits and credit share below. Blank = no new-account rules."
              type="number"
              inputMode="numeric"
              defaultValue={settings.newAccountMinGithubAgeDays ?? ""}
              placeholder="Off"
            />
            <TextField
              name="newAccountCreditEarnPercent"
              label="Credit earned (% of normal)"
              hint="0-100. Below 100 (with an age set), the Traces Code page tells people."
              type="number"
              inputMode="numeric"
              defaultValue={settings.newAccountCreditEarnPercent}
              required
            />
            <UsdField
              name="newAccountLimit5hUsd"
              label="5-hour limit (USD)"
              micros={settings.newAccountLimit5hMicros}
              hint="Blank = the default limit. A per-user override still wins."
              placeholder="Default"
            />
            <UsdField
              name="newAccountLimitWeekUsd"
              label="Weekly limit (USD)"
              micros={settings.newAccountLimitWeekMicros}
              hint="Blank = the default limit. A per-user override still wins."
              placeholder="Default"
            />
          </div>
        </fieldset>
        <Field
          label="Allowed anthropic-beta values"
          htmlFor={betasId}
          hint="One per line. The gateway forwards only these to Anthropic upstreams and drops the rest; a value Traces Code needs that is missing here breaks that feature. Saving it blank keeps the current list."
        >
          <Textarea
            id={betasId}
            name="anthropicBetaAllowlist"
            rows={4}
            defaultValue={settings.anthropicBetaAllowlist.join("\n")}
            className="font-mono text-xs"
          />
        </Field>
      </div>
    </AdminForm>
  );
}

// ------------------------------------------------------------------ models

function ModelDialog({
  model,
  open,
  onOpenChange,
}: {
  model?: ModelView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const descId = useId();
  return (
    <AdminDialog
      action={action}
      op={model ? "updateModel" : "createModel"}
      hidden={model ? { id: model.id } : {}}
      title={model ? `Edit ${model.name}` : "Add model"}
      description="Prices are USD per 1M tokens; requests are charged against user budgets at these rates."
      submitLabel={model ? "Save model" : "Add model"}
      open={open}
      onOpenChange={onOpenChange}
    >
      {model ? null : (
        <TextField
          name="id"
          label="Id"
          hint="Public slug the agent sends, e.g. claude-sonnet-4-5. Lowercase letters, digits, '.', '_', '-'."
          required
          mono
          maxLength={64}
        />
      )}
      <TextField name="name" label="Name" defaultValue={model?.name} required maxLength={80} />
      <Field label="Description" htmlFor={descId} hint="Optional, shown in the model picker.">
        <Textarea
          id={descId}
          name="description"
          rows={2}
          maxLength={500}
          defaultValue={model?.description ?? ""}
          className="min-h-16"
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-3">
        <TextField
          name="sortOrder"
          label="Sort order"
          type="number"
          defaultValue={model?.sortOrder ?? 0}
        />
        <TextField
          name="contextWindow"
          label="Context window"
          type="number"
          defaultValue={model?.contextWindow ?? 200_000}
        />
        <TextField
          name="maxOutputTokens"
          label="Max output"
          type="number"
          defaultValue={model?.maxOutputTokens ?? 32_000}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-4">
        {(
          [
            ["priceInput", "Input"],
            ["priceOutput", "Output"],
            ["priceCacheRead", "Cache read"],
            ["priceCacheWrite", "Cache write"],
          ] as const
        ).map(([name, label]) => (
          <TextField
            key={name}
            name={name}
            label={`${label} $/1M`}
            type="number"
            step="any"
            inputMode="decimal"
            defaultValue={model?.[name] ?? 0}
            required
          />
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <CheckField name="enabled" label="Enabled" defaultChecked={model?.enabled ?? false} />
        <CheckField
          name="isDefault"
          label="Default model"
          defaultChecked={model?.isDefault ?? false}
        />
        <CheckField name="reasoning" label="Reasoning" defaultChecked={model?.reasoning ?? false} />
        <CheckField name="vision" label="Vision (images)" defaultChecked={model?.vision ?? false} />
      </div>
    </AdminDialog>
  );
}

export function NewModelButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Add model…
      </Button>
      <ModelDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

function RouteDialog({
  modelId,
  route,
  providers,
  open,
  onOpenChange,
}: {
  modelId: string;
  route?: RouteView;
  providers: ProviderOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const providerId = useId();
  return (
    <AdminDialog
      action={action}
      op="upsertRoute"
      hidden={route ? { modelId, providerId: route.providerId } : { modelId }}
      title={route ? `Edit route via ${route.providerName}` : "Add route"}
      description="Requests use the lowest priority tier with a usable key, split by weight within the tier."
      submitLabel={route ? "Save route" : "Add route"}
      open={open}
      onOpenChange={onOpenChange}
    >
      {route ? null : (
        <Field label="Provider" htmlFor={providerId}>
          <Select id={providerId} name="providerId" required defaultValue="">
            <option value="" disabled>
              Choose a provider
            </option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <TextField
        name="upstreamModel"
        label="Upstream model"
        hint="The model name the provider expects."
        defaultValue={route?.upstreamModel}
        required
        mono
        maxLength={200}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          name="priority"
          label="Priority"
          hint="Lower is preferred."
          type="number"
          defaultValue={route?.priority ?? 0}
        />
        <TextField
          name="weight"
          label="Weight"
          hint="1-1000."
          type="number"
          defaultValue={route?.weight ?? 1}
        />
      </div>
      <CheckField name="enabled" label="Enabled" defaultChecked={route?.enabled ?? true} />
    </AdminDialog>
  );
}

export function ModelActions({
  model,
  providers,
}: {
  model: ModelView;
  providers: ProviderOption[];
}) {
  const d = useDialog<"edit" | "route" | "delete">();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" onClick={d.show("edit")}>
        Edit…
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={d.show("route")}
        disabled={providers.length === 0}
        title={providers.length === 0 ? "Add a provider first" : undefined}
      >
        Add route…
      </Button>
      <Button size="sm" variant="danger-ghost" onClick={d.show("delete")}>
        Delete…
      </Button>
      <ModelDialog model={model} {...d.props("edit")} />
      <RouteDialog modelId={model.id} providers={providers} {...d.props("route")} />
      <ConfirmDialog
        op="deleteModel"
        hidden={{ id: model.id }}
        title={`Delete ${model.name}?`}
        description="The model and its routes are removed from the catalog. Usage history is kept."
        submitLabel="Delete model"
        {...d.props("delete")}
      />
    </div>
  );
}

export function RouteActions({ route }: { route: RouteView }) {
  const d = useDialog<"edit" | "delete">();
  return (
    <div className="flex items-center gap-1">
      <Button size="sm" variant="ghost" onClick={d.show("edit")}>
        Edit…
      </Button>
      <Button size="sm" variant="danger-ghost" onClick={d.show("delete")}>
        Delete…
      </Button>
      <RouteDialog modelId={route.modelId} route={route} providers={[]} {...d.props("edit")} />
      <ConfirmDialog
        op="deleteRoute"
        hidden={{ modelId: route.modelId, providerId: route.providerId }}
        title="Delete route?"
        description={`${route.modelId} will no longer be served by ${route.providerName}.`}
        submitLabel="Delete route"
        {...d.props("delete")}
      />
    </div>
  );
}

// ------------------------------------------------------------------ providers & keys

function ProviderDialog({
  provider,
  open,
  onOpenChange,
}: {
  provider?: ProviderView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const formatId = useId();
  const headersId = useId();
  const headers = provider
    ? Object.entries(provider.headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n")
    : "";
  return (
    <AdminDialog
      action={action}
      op={provider ? "updateProvider" : "createProvider"}
      hidden={provider ? { id: provider.id } : {}}
      title={provider ? `Edit ${provider.name}` : "Add provider"}
      description="An upstream that serves models. API keys are added separately and stored encrypted."
      submitLabel={provider ? "Save provider" : "Add provider"}
      open={open}
      onOpenChange={onOpenChange}
    >
      <TextField name="name" label="Name" defaultValue={provider?.name} required maxLength={80} />
      <Field label="Format" htmlFor={formatId} hint="The API the upstream speaks.">
        <Select id={formatId} name="format" defaultValue={provider?.format ?? "anthropic"}>
          <option value="anthropic">Anthropic Messages</option>
          <option value="openai">OpenAI Chat Completions</option>
        </Select>
      </Field>
      <TextField
        name="baseUrl"
        label="Base URL"
        hint="https only, e.g. https://api.anthropic.com/v1"
        defaultValue={provider?.baseUrl}
        required
        mono
        type="url"
        maxLength={500}
      />
      <Field
        label="Extra headers"
        htmlFor={headersId}
        hint="One “Name: value” per line. Not encrypted: never put API keys here."
      >
        <Textarea
          id={headersId}
          name="headers"
          rows={3}
          defaultValue={headers}
          spellCheck={false}
          className="min-h-20 font-mono text-[13px]"
        />
      </Field>
      <CheckField name="enabled" label="Enabled" defaultChecked={provider?.enabled ?? true} />
    </AdminDialog>
  );
}

export function NewProviderButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Add provider…
      </Button>
      <ProviderDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

function AddKeyDialog({
  provider,
  open,
  onOpenChange,
}: {
  provider: ProviderView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <AdminDialog
      action={action}
      op="addKey"
      hidden={{ providerId: provider.id }}
      title={`Add API key to ${provider.name}`}
      description="Stored encrypted; only the last 4 characters are ever shown again. New sessions are spread across keys round-robin."
      submitLabel="Add key"
      open={open}
      onOpenChange={onOpenChange}
    >
      <TextField name="label" label="Label" hint="Optional, e.g. the account it belongs to." />
      <TextField name="apiKey" label="API key" type="password" required mono maxLength={4096} />
    </AdminDialog>
  );
}

export function ProviderActions({ provider }: { provider: ProviderView }) {
  const d = useDialog<"edit" | "key" | "delete">();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" onClick={d.show("edit")}>
        Edit…
      </Button>
      <Button size="sm" variant="ghost" onClick={d.show("key")}>
        Add key…
      </Button>
      <Button size="sm" variant="danger-ghost" onClick={d.show("delete")}>
        Delete…
      </Button>
      <ProviderDialog provider={provider} {...d.props("edit")} />
      <AddKeyDialog provider={provider} {...d.props("key")} />
      <ConfirmDialog
        op="deleteProvider"
        hidden={{ id: provider.id }}
        title={`Delete ${provider.name}?`}
        description={`Its ${provider.keys.length} key${provider.keys.length === 1 ? "" : "s"} and ${provider.routeCount} route${provider.routeCount === 1 ? "" : "s"} are deleted too. Models served only by it stop working.`}
        submitLabel="Delete provider"
        {...d.props("delete")}
      />
    </div>
  );
}

export function KeyActions({ k }: { k: KeyView }) {
  const d = useDialog<"delete">();
  return (
    <div className="flex flex-wrap items-center gap-1">
      {k.status === "invalid" ? (
        <AdminForm
          action={action}
          op="reactivateKey"
          hidden={{ keyId: k.id }}
          submitLabel="Re-activate"
          variant="outline"
        />
      ) : null}
      <AdminForm
        action={action}
        op="setKeyEnabled"
        hidden={{ keyId: k.id, enabled: k.enabled ? "false" : "true" }}
        submitLabel={k.enabled ? "Disable" : "Enable"}
        variant="ghost"
      />
      <Button size="sm" variant="danger-ghost" onClick={d.show("delete")}>
        Delete…
      </Button>
      <ConfirmDialog
        op="deleteKey"
        hidden={{ keyId: k.id }}
        title={`Delete key …${k.last4}?`}
        description="Sessions pinned to it move to another key of the provider."
        submitLabel="Delete key"
        {...d.props("delete")}
      />
    </div>
  );
}

// ------------------------------------------------------------------ per-user limits

function LimitsDialog({
  limit,
  open,
  onOpenChange,
}: {
  limit?: UserLimitView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const noteId = useId();
  return (
    <AdminDialog
      action={action}
      op="setLimits"
      hidden={limit ? { username: limit.username } : {}}
      title={limit ? `Limits for @${limit.username}` : "Set user limits"}
      description="Overrides the default budgets for one user. Blank = use the default."
      submitLabel="Save limits"
      open={open}
      onOpenChange={onOpenChange}
    >
      {limit ? null : <TextField name="username" label="Username" required maxLength={100} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          name="limit5hUsd"
          label="5-hour limit (USD)"
          defaultValue={usdInput(limit?.limit5hMicros ?? null)}
          inputMode="decimal"
          placeholder="Default"
        />
        <TextField
          name="limitWeekUsd"
          label="Weekly limit (USD)"
          defaultValue={usdInput(limit?.limitWeekMicros ?? null)}
          inputMode="decimal"
          placeholder="Default"
        />
      </div>
      <CheckField
        name="blocked"
        label="Blocked"
        defaultChecked={limit?.blocked ?? false}
        hint="No inference at all for this user."
      />
      <Field label="Note" htmlFor={noteId} hint="Saved with the override (visible to admins).">
        <Textarea
          id={noteId}
          name="note"
          rows={2}
          maxLength={500}
          defaultValue={limit?.note ?? ""}
          className="min-h-16"
        />
      </Field>
    </AdminDialog>
  );
}

export function NewLimitButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Set user limits…
      </Button>
      <LimitsDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

export function LimitActions({ limit }: { limit: UserLimitView }) {
  const d = useDialog<"edit" | "reset" | "clear">();
  const hidden = { userId: limit.userId, username: limit.username };
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button size="sm" variant="outline" onClick={d.show("edit")}>
        Edit…
      </Button>
      <Button size="sm" variant="ghost" onClick={d.show("reset")}>
        Reset windows…
      </Button>
      <Button size="sm" variant="danger-ghost" onClick={d.show("clear")}>
        Clear…
      </Button>
      <LimitsDialog limit={limit} {...d.props("edit")} />
      <ConfirmDialog
        op="resetWindows"
        hidden={hidden}
        title={`Reset @${limit.username}'s usage windows?`}
        description="Their 5-hour and weekly spend start from zero with their next request. The usage history is kept."
        submitLabel="Reset windows"
        {...d.props("reset")}
      />
      <ConfirmDialog
        op="clearLimits"
        hidden={hidden}
        title={`Clear @${limit.username}'s override?`}
        description="They go back to the default limits (and are unblocked)."
        submitLabel="Clear override"
        {...d.props("clear")}
      />
    </div>
  );
}

// ------------------------------------------------------------------ credit

export function CreditSettingsForm({ settings }: { settings: CreditSettingsView }) {
  return (
    <AdminForm action={action} op="creditSettings" submitLabel="Save credit settings">
      <div className="flex basis-full flex-col gap-4 pb-2">
        <div className="grid w-full gap-4 sm:grid-cols-2">
          <TextField
            name="creditInputUsdPerMtok"
            label="Input earn rate (USD per 1M tokens)"
            hint="Uncached input tokens, bounded by the input the gateway served. Blank = input earns nothing."
            defaultValue={usdInput(settings.creditInputMicrosPerMtok)}
            inputMode="decimal"
            placeholder="Off"
          />
          <TextField
            name="creditOutputUsdPerMtok"
            label="Output earn rate (USD per 1M tokens)"
            hint="Output tokens (reasoning included), bounded by the output the gateway served. The two amounts add up; both blank = earning off."
            defaultValue={usdInput(settings.creditOutputMicrosPerMtok)}
            inputMode="decimal"
            placeholder="Off"
          />
          <UsdField
            name="creditMaxPerTraceUsd"
            label="Cap per trace (USD)"
            micros={settings.creditMaxPerTraceMicros}
            hint="Total one session can earn. Blank = no cap."
          />
          <UsdField
            name="creditMaxPerWeekUsd"
            label="Cap per rolling week (USD)"
            micros={settings.creditMaxPerWeekMicros}
            hint="Credit one user can earn in any 7 days. Blank = no cap."
          />
          <UsdField
            name="creditMaxBalanceUsd"
            label="Balance cap (USD)"
            micros={settings.creditMaxBalanceMicros}
            hint="Spendable balance after a grant. Blank = no cap."
          />
        </div>
      </div>
    </AdminForm>
  );
}

function NoteField({ hint }: { hint?: string }) {
  const id = useId();
  return (
    <Field
      label="Note"
      htmlFor={id}
      hint={hint ?? "Optional. Saved with the event and the audit log."}
    >
      <Textarea id={id} name="note" rows={2} maxLength={500} className="min-h-16" />
    </Field>
  );
}

/** Grant credit, revoke all of it, clear debt: the per-user credit panel's actions. */
export function CreditUserActions({ user }: { user: CreditUserView }) {
  const d = useDialog<"grant" | "revoke" | "debt">();
  const hidden = { userId: user.userId, username: user.username };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" onClick={d.show("grant")}>
        Grant credit…
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={d.show("debt")}
        disabled={user.debtMicros <= 0}
        title={user.debtMicros <= 0 ? "No debt to clear" : undefined}
      >
        Clear debt…
      </Button>
      <Button
        size="sm"
        variant="danger-ghost"
        onClick={d.show("revoke")}
        disabled={user.balanceMicros <= 0}
        title={user.balanceMicros <= 0 ? "No spendable credit" : undefined}
      >
        Revoke all…
      </Button>
      <AdminDialog
        action={action}
        op="creditGrant"
        hidden={hidden}
        title={`Grant credit to @${user.username}`}
        description="Adds a lot they spend before their usage windows. It doesn't repay debt; clear debt separately."
        submitLabel="Grant credit"
        {...d.props("grant")}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField name="usd" label="Amount (USD)" inputMode="decimal" required placeholder="5" />
          <TextField
            name="expiresInDays"
            label="Expires after (days)"
            hint="1-365."
            type="number"
            inputMode="numeric"
            defaultValue={30}
          />
        </div>
        <NoteField />
      </AdminDialog>
      <AdminDialog
        action={action}
        op="creditClearDebt"
        hidden={hidden}
        title={`Clear @${user.username}'s debt?`}
        description={`Their debt of ${formatMicros(user.debtMicros)} goes to zero. Future credit is no longer used to repay it.`}
        submitLabel="Clear debt"
        {...d.props("debt")}
      >
        <NoteField />
      </AdminDialog>
      <AdminDialog
        action={action}
        op="creditRevoke"
        hidden={hidden}
        title={`Revoke all of @${user.username}'s credit?`}
        description={`Every active lot (${formatMicros(user.balanceMicros)} in total) is revoked. Their debt is unchanged.`}
        submitLabel="Revoke credit"
        submitVariant="danger"
        {...d.props("revoke")}
      >
        <NoteField />
      </AdminDialog>
    </div>
  );
}

/** Revokes one active lot. */
export function CreditLotRevokeButton({
  user,
  lot,
}: {
  user: Pick<CreditUserView, "userId" | "username">;
  lot: { id: string; remainingMicros: number };
}) {
  const d = useDialog<"revoke">();
  return (
    <>
      <Button size="sm" variant="danger-ghost" onClick={d.show("revoke")}>
        Revoke…
      </Button>
      <AdminDialog
        action={action}
        op="creditRevoke"
        hidden={{ userId: user.userId, username: user.username, lotId: lot.id }}
        title="Revoke this lot?"
        description={`The ${formatMicros(lot.remainingMicros)} left in it can no longer be spent.`}
        submitLabel="Revoke lot"
        submitVariant="danger"
        {...d.props("revoke")}
      >
        <NoteField />
      </AdminDialog>
    </>
  );
}

/** Review or dismiss an open credit flag, with a note. */
export function CreditFlagActions({
  flag,
}: {
  flag: { id: string; label: string; username: string | null };
}) {
  const d = useDialog<"reviewed" | "dismissed">();
  const who = flag.username ? ` for @${flag.username}` : "";
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button size="sm" variant="outline" onClick={d.show("reviewed")}>
        Review…
      </Button>
      <Button size="sm" variant="ghost" onClick={d.show("dismissed")}>
        Dismiss…
      </Button>
      {(["reviewed", "dismissed"] as const).map((status) => (
        <AdminDialog
          key={status}
          action={action}
          op="creditFlagReview"
          hidden={{ flagId: flag.id, status }}
          title={
            status === "reviewed"
              ? `Mark “${flag.label}”${who} reviewed?`
              : `Dismiss “${flag.label}”${who}?`
          }
          description={
            status === "reviewed"
              ? "Use this once you've acted on it (blocked inference, revoked credit, cleared or kept debt). Flags never act on their own."
              : "Use this when it needs no action. A repeat raises a new flag."
          }
          submitLabel={status === "reviewed" ? "Mark reviewed" : "Dismiss flag"}
          {...d.props(status)}
        >
          <NoteField hint="Optional. Shown with the flag and in the audit log." />
        </AdminDialog>
      ))}
    </div>
  );
}
