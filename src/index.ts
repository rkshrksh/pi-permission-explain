/**
 * pi-permission-explain — on-demand plain-English explanations for
 * pi-permission-system permission prompts.
 *
 * While a permission dialog is open, a hint shows above the editor and a key
 * (Ctrl+E by default) asks the model to explain the pending action in one
 * sentence. The explanation is advisory only: this extension cannot allow,
 * deny, or change a decision, and it makes no model call until the key is
 * pressed.
 *
 * Requires @gotgenes/pi-permission-system. Without it the extension loads and
 * does nothing.
 *
 * Self-check (runs at load): PERMISSION_EXPLAIN_SELFCHECK=1 pi -e ./src/index.ts --help
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, type KeyId } from "@earendil-works/pi-tui";

const WIDGET_KEY = "permission-explain";
const HINT = "explain this action";
const DEFAULT_KEY = "ctrl+e";
const CONFIG_DIR = "permission-explain";
const CONFIG_FILE = "config.json";

/** User config, from `<agent-dir>/extensions/permission-explain/config.json`. */
interface ExplainConfig {
  /** Key identifier, e.g. "ctrl+e". Defaults to Ctrl+E. */
  key?: string;
  /** Model to explain with, "provider/model-id". Defaults to the session model. */
  model?: string;
}

/** Shape we read off the permission bus; every field is validated. */
interface UiPromptDecidingPath {
  path?: unknown;
  effect?: unknown;
  effectSource?: unknown;
}

interface UiPromptRequester {
  agentName?: unknown;
  forwarded?: unknown;
  sessionId?: unknown;
}

interface UiPromptRequestFacts {
  surface?: unknown;
  toolName?: unknown;
  invokedToolName?: unknown;
  value?: unknown;
  matchedPattern?: unknown;
  matchedSpelling?: unknown;
  commandContext?: unknown;
  executedUnit?: unknown;
  decidingPath?: UiPromptDecidingPath | null;
  otherAskingUnits?: unknown;
  requester?: UiPromptRequester | null;
}

/** Forwarding context for an ask raised by a subagent. */
interface ForwardedPromptContext {
  requesterAgentName?: unknown;
  requesterSessionId?: unknown;
}

interface UiPromptEvent {
  source?: unknown;
  agentName?: unknown;
  requestId?: unknown;
  surface?: unknown;
  value?: unknown;
  request?: UiPromptRequestFacts;
  forwarding?: ForwardedPromptContext | null;
}

type ExplainFacts = Record<string, string | string[]>;

const SYSTEM_PROMPT = [
  "You explain, in one sentence, an action an AI coding agent is about to take",
  "and that needs a human's permission. You are given the action's facts as JSON:",
  "the tool, what gates it, the target value, and the matched rule.",
  "If alsoCovers is present, the human's answer also covers those commands, so mention them.",
  "commandContext names where the command runs: a command substitution, process substitution, subshell, or a wrapper's payload or indirection.",
  "matchedSpelling is the spelling the rule matched.",
  "pathEffect (read, write, or unproven) is the filesystem effect that decided the ask.",
  "Reply with ONE short sentence (max 140 characters), plain English, no markdown,",
  "no code fences, no preamble. Say what the action does and what it changes.",
  "If it is destructive, irreversible, or touches the network, secrets, or remote",
  "state, say so. Describe the action; do not declare whether it is allowed or safe.",
].join(" ");

export default function permissionExplainExtension(pi: ExtensionAPI): void {
  let ctxRef: ExtensionContext | undefined;
  let unsubscribeInput: (() => void) | undefined;
  let config: { key: string; model?: string } = { key: DEFAULT_KEY };
  // The prompt currently on screen, if any, and what the key acts on.
  let activeRequestId: string | undefined;
  let activeFacts: ExplainFacts | undefined;
  // Why seq: a slow explanation for a prompt that is already answered must not
  // paint over the next one.
  let seq = 0;
  let explanation: string | undefined;
  let explanationModel: string | undefined;
  let visible = false;
  /** `seq` of the prompt whose explanation is being fetched, if any. */
  let inFlightTicket: number | undefined;

  const show = (lines: string[] | undefined) => {
    if (ctxRef?.hasUI) ctxRef.ui.setWidget(WIDGET_KEY, lines);
  };

  const reset = () => {
    activeRequestId = undefined;
    activeFacts = undefined;
    explanation = undefined;
    explanationModel = undefined;
    visible = false;
    inFlightTicket = undefined;
    show(undefined);
  };

  const showExplanation = (text: string, model: string) => {
    explanation = text;
    explanationModel = model;
    visible = true;
    show([`explain (AI · ${model})`, text]);
  };

  const onExplainKey = (): void => {
    const ctx = ctxRef;
    if (!ctx || !activeRequestId || !activeFacts) return;
    if (inFlightTicket === seq) return;
    if (visible) {
      visible = false;
      show([hint()]);
      return;
    }
    if (explanation && explanationModel) {
      showExplanation(explanation, explanationModel);
      return;
    }
    const model = resolveModel(ctx);
    if (!model) {
      ctx.ui.notify(
        'permission-explain: no model available to explain; select a session model or set "model" in the config',
        "warning",
      );
      show([hint()]);
      return;
    }
    const label = `${model.provider}/${model.id}`;
    const ticket = seq;
    const facts = activeFacts;
    inFlightTicket = ticket;
    show(["explain: thinking…"]);
    void explain(ctx, facts, model)
      .then((text) => {
        if (ticket !== seq || !activeRequestId) return;
        if (!text) {
          show([hint()]);
          return;
        }
        showExplanation(text, label);
      })
      .catch(() => {
        if (ticket === seq && activeRequestId) show([hint()]);
      })
      .finally(() => {
        // Clear only if no later prompt has taken over the slot.
        if (inFlightTicket === ticket) inFlightTicket = undefined;
      });
  };

  const hint = () => `${config.key}: ${HINT}`;

  /**
   * Pick the model to explain with: the configured one, or the session model.
   *
   * A configured model that cannot be resolved falls back to the session model
   * and warns every time, so it is not missed.
   */
  const resolveModel = (ctx: ExtensionContext) => {
    const usable = (model: ReturnType<typeof ctx.modelRegistry.find>) =>
      model && ctx.modelRegistry.hasConfiguredAuth(model) ? model : undefined;

    const configured = config.model;
    if (!configured) return usable(ctx.model);

    const slash = configured.indexOf("/");
    const provider = slash > 0 ? configured.slice(0, slash) : "";
    const id = slash > 0 ? configured.slice(slash + 1) : "";
    const found = usable(provider && id ? ctx.modelRegistry.find(provider, id) : undefined);
    if (found) return found;

    ctx.ui.notify(
      `permission-explain: model "${configured}" not found or not authenticated; using the session model`,
      "warning",
    );
    return usable(ctx.model);
  };

  pi.on("session_start", (_event, ctx) => {
    ctxRef = ctx;
    const loaded = loadConfig();
    config = resolveConfig(loaded.config);
    if (loaded.error) {
      ctx.ui.notify(`permission-explain: ignoring config (${loaded.error})`, "warning");
    }
    // A key pi-tui cannot parse would silently never fire; a typo like
    // "control+e" would be read as the plain key "e" and swallow every press.
    if (!isValidKeyId(config.key)) {
      ctx.ui.notify(
        `permission-explain: key "${config.key}" is not a valid key identifier; using ${DEFAULT_KEY}`,
        "warning",
      );
      config = { ...config, key: DEFAULT_KEY };
    }
    unsubscribeInput?.();
    // Consuming the key here is what makes it work while the permission dialog
    // holds focus: TUI input listeners run before the focused component.
    unsubscribeInput =
      ctx.hasUI && ctx.mode === "tui" ? ctx.ui.onTerminalInput(onInput) : undefined;
  });

  function onInput(data: string): { consume: boolean } | undefined {
    // Kitty/modifyOtherKeys can deliver a press and a release for one key, and
    // both match. Acting on either twice would fire two model calls.
    if (isKeyRelease(data) || isKeyRepeat(data)) return undefined;
    if (!activeRequestId || !matchesKey(data, config.key as KeyId)) return undefined;
    onExplainKey();
    return { consume: true };
  }

  pi.events.on("permissions:decision", (raw) => {
    const requestId = (raw as { requestId?: unknown } | null)?.requestId;
    if (requestId === activeRequestId) reset();
  });

  pi.events.on("permissions:ui_prompt", (raw) => {
    const event = (raw ?? {}) as UiPromptEvent;
    if (!ctxRef?.hasUI || ctxRef.mode !== "tui" || typeof event.requestId !== "string") return;

    const facts = describeRequest(event);
    if (!facts) return;

    activeRequestId = event.requestId;
    activeFacts = facts;
    explanation = undefined;
    visible = false;
    seq += 1;
    show([hint()]);
  });

  pi.on("session_shutdown", () => {
    unsubscribeInput?.();
    unsubscribeInput = undefined;
    ctxRef = undefined;
    reset();
  });
}

interface LoadedConfig {
  config: ExplainConfig;
  /** Present when a config file exists but could not be used. */
  error: string | undefined;
}

/** Read the config file. A missing file is normal; an unreadable one is reported. */
function loadConfig(): LoadedConfig {
  try {
    const path = join(getAgentDir(), "extensions", CONFIG_DIR, CONFIG_FILE);
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { config: {}, error: "not a JSON object" };
    }
    return { config: parsed as ExplainConfig, error: undefined };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { config: {}, error: undefined };
    }
    return { config: {}, error: error instanceof Error ? error.message : String(error) };
  }
}

const MODIFIER_NAMES = new Set(["ctrl", "shift", "alt", "super"]);

/**
 * Whether a config `key` string looks like a key identifier pi-tui can match.
 *
 * pi-tui does not export its parser, so this checks the part that matters: an
 * unknown modifier makes pi-tui treat "control+e" as the plain key "e", which
 * would swallow every "e" press while a prompt is open. An unrecognized final
 * key name simply never matches, so it needs no check.
 */
function isValidKeyId(keyId: string): boolean {
  const parts = keyId.toLowerCase().split("+");
  const key = parts[parts.length - 1] ?? "";
  return key !== "" && parts.slice(0, -1).every((part) => MODIFIER_NAMES.has(part));
}

/** Apply defaults and reject empty values. */
function resolveConfig(config: ExplainConfig): { key: string; model?: string } {
  const key = firstString(config.key) ?? DEFAULT_KEY;
  return { key, model: firstString(config.model) };
}

/** Ask the model for a one-sentence explanation; undefined on any failure. */
async function explain(
  ctx: ExtensionContext,
  facts: ExplainFacts,
  model: NonNullable<ReturnType<ExtensionContext["modelRegistry"]["find"]>>,
): Promise<string | undefined> {
  const response = await ctx.modelRegistry.complete(
    model,
    {
      systemPrompt: SYSTEM_PROMPT,
      messages: [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: JSON.stringify(facts) }],
          timestamp: Date.now(),
        },
      ],
    },
    {
      signal: ctx.signal,
      // Providers that route by session (opencode-go requires it: 400
      // MissingSessionID without this) reject a request that omits it.
      sessionId: ctx.sessionManager.getSessionId(),
      // The explanation is its own question, not a turn of the conversation:
      // never let it overwrite the session's server-side thread/continuation.
      disableContinuation: true,
    },
  );
  const text = response.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text || undefined;
}

/**
 * Turn the bus event's facts into a short JSON object for the model.
 *
 * One shape for every surface: a bash command, a path, an MCP target, or a
 * skill name.
 */
function describeRequest(event: UiPromptEvent): ExplainFacts | undefined {
  const request = event.request ?? {};
  const facts: ExplainFacts = {};

  const tool = firstString(request.toolName, event.surface);
  if (tool) facts.tool = tool;

  const gate = firstString(request.surface);
  if (gate && gate !== tool) facts.gatedBy = gate;

  const invokedAs = firstString(request.invokedToolName);
  if (invokedAs && invokedAs !== tool) facts.invokedAs = invokedAs;

  const value = firstString(request.executedUnit, request.value, event.value);
  if (value) facts[gate === "bash" ? "command" : "value"] = value;

  const rule = firstString(request.matchedPattern);
  if (rule) facts.matchedRule = rule;

  const matchedSpelling = firstString(request.matchedSpelling);
  if (matchedSpelling && matchedSpelling !== value) facts.matchedSpelling = matchedSpelling;

  const commandContext = firstString(request.commandContext);
  if (commandContext) facts.commandContext = commandContext;

  const decidingPath = request.decidingPath;
  const path = firstString(decidingPath?.path);
  if (path && path !== value) facts.path = path;
  const pathEffect = firstString(decidingPath?.effect);
  if (pathEffect) facts.pathEffect = pathEffect;

  if (Array.isArray(request.otherAskingUnits)) {
    const otherUnits = request.otherAskingUnits
      .filter((unit): unit is string => typeof unit === "string")
      .map((unit) => unit.trim())
      .filter((unit) => unit !== "");
    if (otherUnits.length > 0) facts.alsoCovers = otherUnits;
  }

  const source = firstString(event.source);
  if (source) facts.source = source;

  if (!event.forwarding) {
    const agent = firstString(request.requester?.agentName, event.agentName);
    if (agent) facts.agent = agent;
  }

  if (event.forwarding) {
    const requesterAgent = firstString(
      event.forwarding.requesterAgentName,
      request.requester?.agentName,
    );
    facts.requestedBy = `subagent ${requesterAgent ?? "unknown"}`;
  }

  return Object.keys(facts).length > 0 ? facts : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

if (process.env.PERMISSION_EXPLAIN_SELFCHECK) {
  const bash = describeRequest({
    surface: "bash",
    value: "git push",
    request: { surface: "bash", toolName: "bash", value: "git push", matchedPattern: "git push*" },
  });
  if (JSON.stringify(bash) !== '{"tool":"bash","command":"git push","matchedRule":"git push*"}') {
    throw new Error(`describeRequest(bash) = ${JSON.stringify(bash)}`);
  }
  const path = describeRequest({
    surface: "read",
    value: "/x/.ssh/id",
    request: { surface: "external_directory", toolName: "read", value: "/x/.ssh/id", matchedPattern: "~/.ssh/*" },
  });
  if (
    JSON.stringify(path) !==
    '{"tool":"read","gatedBy":"external_directory","value":"/x/.ssh/id","matchedRule":"~/.ssh/*"}'
  ) {
    throw new Error(`describeRequest(path) = ${JSON.stringify(path)}`);
  }
  if (describeRequest({}) !== undefined) {
    throw new Error("describeRequest(empty) should be undefined");
  }
  const forwarded = describeRequest({
    surface: "bash",
    value: "rm -rf /tmp/x",
    request: { surface: "bash", toolName: "bash", value: "rm -rf /tmp/x" },
    forwarding: { requesterAgentName: "Explore" },
  });
  if (forwarded?.requestedBy !== "subagent Explore") {
    throw new Error(`describeRequest(forwarded) = ${JSON.stringify(forwarded)}`);
  }
  if (describeRequest({ forwarding: null }) !== undefined) {
    throw new Error("describeRequest(null forwarding) should be undefined");
  }
  const otherUnits = describeRequest({
    surface: "bash",
    value: "npm test && git status",
    request: {
      surface: "bash",
      toolName: "bash",
      value: "npm test && git status",
      otherAskingUnits: ["npm test", "git status"],
    },
  });
  if (JSON.stringify(otherUnits?.alsoCovers) !== JSON.stringify(["npm test", "git status"])) {
    throw new Error(`describeRequest(otherAskingUnits) = ${JSON.stringify(otherUnits)}`);
  }
  for (const emptyUnits of [[], ["  "]]) {
    const withoutUnits = describeRequest({
      surface: "bash",
      value: "npm test",
      request: { surface: "bash", toolName: "bash", value: "npm test", otherAskingUnits: emptyUnits },
    });
    if (withoutUnits && "alsoCovers" in withoutUnits) {
      throw new Error(`describeRequest(empty otherAskingUnits) = ${JSON.stringify(withoutUnits)}`);
    }
  }
  const commandContext = describeRequest({
    surface: "bash",
    value: "cat $(id)",
    request: {
      surface: "bash",
      toolName: "bash",
      value: "cat $(id)",
      commandContext: "command_substitution",
    },
  });
  if (commandContext?.commandContext !== "command_substitution") {
    throw new Error(`describeRequest(commandContext) = ${JSON.stringify(commandContext)}`);
  }
  const decidingPath = describeRequest({
    surface: "write",
    value: "cat > /etc/hosts",
    request: {
      surface: "bash",
      toolName: "bash",
      value: "cat > /etc/hosts",
      decidingPath: { path: "/etc/hosts", effect: "write", effectSource: "syntax" },
    },
  });
  if (decidingPath?.path !== "/etc/hosts" || decidingPath.pathEffect !== "write") {
    throw new Error(`describeRequest(decidingPath) = ${JSON.stringify(decidingPath)}`);
  }
  const samePath = describeRequest({
    surface: "write",
    value: "/etc/hosts",
    request: {
      surface: "bash",
      toolName: "bash",
      value: "/etc/hosts",
      decidingPath: { path: "/etc/hosts", effect: "write", effectSource: "syntax" },
    },
  });
  if (!samePath || "path" in samePath || samePath.pathEffect !== "write") {
    throw new Error(`describeRequest(decidingPath same path) = ${JSON.stringify(samePath)}`);
  }
  const invokedAs = describeRequest({
    surface: "bash",
    value: "ls",
    request: {
      surface: "bash",
      toolName: "bash",
      invokedToolName: "exec_command",
      value: "ls",
    },
  });
  if (invokedAs?.invokedAs !== "exec_command") {
    throw new Error(`describeRequest(invokedToolName) = ${JSON.stringify(invokedAs)}`);
  }
  const sameInvokedAs = describeRequest({
    surface: "bash",
    value: "ls",
    request: {
      surface: "bash",
      toolName: "bash",
      invokedToolName: "bash",
      value: "ls",
    },
  });
  if (sameInvokedAs && "invokedAs" in sameInvokedAs) {
    throw new Error(`describeRequest(same invokedToolName) = ${JSON.stringify(sameInvokedAs)}`);
  }
  const matchedSpelling = describeRequest({
    surface: "bash",
    value: "~/secret",
    request: {
      surface: "bash",
      toolName: "bash",
      value: "~/secret",
      matchedSpelling: "/home/me/secret",
    },
  });
  if (matchedSpelling?.matchedSpelling !== "/home/me/secret") {
    throw new Error(`describeRequest(matchedSpelling) = ${JSON.stringify(matchedSpelling)}`);
  }
  const sameSpelling = describeRequest({
    surface: "bash",
    value: "/home/me/secret",
    request: {
      surface: "bash",
      toolName: "bash",
      value: "/home/me/secret",
      matchedSpelling: "/home/me/secret",
    },
  });
  if (sameSpelling && "matchedSpelling" in sameSpelling) {
    throw new Error(`describeRequest(same matchedSpelling) = ${JSON.stringify(sameSpelling)}`);
  }
  const skillSource = describeRequest({
    source: "skill_read",
    agentName: "Explore",
    request: { surface: "skill_read", toolName: "read", value: "SKILL.md" },
  });
  if (skillSource?.source !== "skill_read" || skillSource.agent !== "Explore") {
    throw new Error(`describeRequest(source/agent) = ${JSON.stringify(skillSource)}`);
  }
  const forwardedWithSource = describeRequest({
    source: "skill_read",
    agentName: "Explore",
    request: { surface: "skill_read", toolName: "read", value: "SKILL.md" },
    forwarding: { requesterAgentName: "Planner" },
  });
  if (
    forwardedWithSource?.requestedBy !== "subagent Planner" ||
    "agent" in (forwardedWithSource ?? {})
  ) {
    throw new Error(`describeRequest(forwarded source) = ${JSON.stringify(forwardedWithSource)}`);
  }
  const forwardedFallback = describeRequest({
    surface: "bash",
    value: "rm -rf /tmp/x",
    request: {
      surface: "bash",
      toolName: "bash",
      value: "rm -rf /tmp/x",
      requester: { agentName: "Explore" },
    },
    forwarding: { requesterAgentName: null },
  });
  if (forwardedFallback?.requestedBy !== "subagent Explore") {
    throw new Error(`describeRequest(forwarded fallback) = ${JSON.stringify(forwardedFallback)}`);
  }
  if (resolveConfig({}).key !== DEFAULT_KEY) {
    throw new Error("resolveConfig default key");
  }
  if (resolveConfig({ key: "  ", model: " openai/gpt " }).key !== DEFAULT_KEY) {
    throw new Error("resolveConfig should reject blank key");
  }
  if (resolveConfig({ model: " openai/gpt " }).model !== "openai/gpt") {
    throw new Error("resolveConfig should trim model");
  }
  if (!isValidKeyId("ctrl+e") || !isValidKeyId("ctrl+shift+x") || !isValidKeyId("f2")) {
    throw new Error("isValidKeyId should accept modifiers and named keys");
  }
  if (isValidKeyId("control+e") || isValidKeyId("")) {
    throw new Error("isValidKeyId should reject unknown modifiers and empty keys");
  }
  console.log("permission-explain selfcheck ok");
}
