import { useEffect, useRef, type ReactNode } from "react";
import type { ComparisonReport } from "./ModelComparison";
import { X, Boxes, Check } from "lucide-react";
import gpt from "@lobehub/icons-static-svg/icons/openai.svg";
import gemini from "@lobehub/icons-static-svg/icons/gemini-color.svg";
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg";
import deep from "@lobehub/icons-static-svg/icons/deepseek-color.svg";
import qwen from "@lobehub/icons-static-svg/icons/qwen-color.svg";
import codex from "@lobehub/icons-static-svg/icons/codex-color.svg";
import ollama from "@lobehub/icons-static-svg/icons/ollama.svg";
import kimi from "@lobehub/icons-static-svg/icons/kimi-color.svg";
import grok from "@lobehub/icons-static-svg/icons/grok.svg";
import glm from "@lobehub/icons-static-svg/icons/zhipu-color.svg";
import mini from "@lobehub/icons-static-svg/icons/minimax-color.svg";
import dou from "@lobehub/icons-static-svg/icons/doubao-color.svg";

export const catalog: Record<string, string[]> = {
  OpenAI: [gpt, "https://api.openai.com/v1"],
  Claude: [claude, "https://api.anthropic.com/v1"],
  Gemini: [gemini, "https://generativelanguage.googleapis.com/v1beta/openai"],
  DeepSeek: [deep, "https://api.deepseek.com"],
  Qwen: [qwen, "https://dashscope.aliyuncs.com/compatible-mode/v1"],
  Kimi: [kimi, "https://api.moonshot.cn/v1"],
  GLM: [glm, "https://open.bigmodel.cn/api/paas/v4"],
  Grok: [grok, "https://api.x.ai/v1"],
  MiniMax: [mini, "https://api.minimaxi.com/v1"],
  豆包: [dou, "https://ark.cn-beijing.volces.com/api/v3"],
  Ollama: [ollama, "http://127.0.0.1:11434/v1"],
  "LM Studio": ["", "http://127.0.0.1:1234/v1"],
  "Codex CLI": [codex, "", "codex"],
  "Codex + Ollama": [codex, "", "codex"],
  "Claude Code": [claude, "", "claude"],
  自定义: ["", ""],
};
export type Agent = {
  protocol: string;
  revision?: string | null;
  tools?: "off" | "read" | "check";
  id: string;
  hasKey?: boolean;
  health?: { ok: boolean; at: number; elapsed?: number; error?: string };
  name: string;
  provider: string;
  kind: string;
  model: string;
  url: string;
  history: boolean;
  files: boolean;
  priceIn: number | null;
  priceOut: number | null;
};
export type Rule = {
  title: string;
  type: string;
  words: string;
  agent: string;
  backup: string;
};
export type Preference = "planner" | "auto" | "quality" | "speed" | "cost";
export type Settings = {
  singlePreference: Preference;
  distribution: Preference | "specialist" | "balanced" | "providers";
  smart: boolean;
  pool: string[];
  router: string;
  planner: string;
  summary: string;
  merge: boolean;
  checkSmart: boolean;
  checkMulti: boolean;
  checkRule: boolean;
  concurrency: number;
  maximum: number;
  history: number;
  timeout: number;
  retries: number;
  fallback: string;
  extraFallbacks: string[];
  cooldown: number;
  tokenBudget: number;
  usdBudget: number;
  stopBudget: boolean;
  rules: Rule[];
};
export type Log = {
  agent?: string | null;
  revision?: string | null;
  protocol?: string;
  errorCode?: string | null;
  cancelled?: boolean;
  name: string;
  role: string;
  chat: string;
  ok: boolean;
  at: number;
  elapsed: number;
  input: number | null;
  output: number | null;
  cost: number | null;
};
export type HealthSchedule = {
  revision: string | null;
  minutes: number;
  nextAt: number;
  fresh: boolean;
  last: {
    role: "健康检查";
    status: "listed" | "failed" | "skipped";
    errorCode: string | null;
    elapsed: number;
    at: number;
    expiresAt: number;
  } | null;
};
export type State = {
  comparison: ComparisonReport;
  healthChecks: Record<string, HealthSchedule>;
  protocols: Record<
    string,
    {
      label: string;
      kinds: string[];
      discovery: boolean;
      streaming: boolean;
      endpoints: string[];
    }
  >;
  budget: {
    month: string;
    tokens: number;
    cost: number;
    missingTokens: number;
    missingCost: number;
    warning: boolean;
    reached: boolean;
    blocked: boolean;
  };
  weights: Record<string, number[]>;
  profiles: Record<
    string,
    {
      calls: number;
      successes: number;
      seconds: number | null;
      votes: number;
      likes: number;
      price: number | null;
    }
  >;
  agents: Agent[];
  settings: Settings;
  chats: { id: string; title: string }[];
  logs: Log[];
};
export type Task = {
  received?: number[];
  failover?: string[];
  toolPending?: boolean;
  tool?: { name: string; files: number };
  provider?: string;
  execution?: string;
  rating?: number;
  startMs?: number | null;
  endMs?: number | null;
  retried?: boolean;
  source?: string;
  recommended?: string;
  grants?: number[];
  target?: number;
  targets?: number[];
  title: string;
  instruction: string;
  type: string;
  choices: string[];
  agent: string;
  name: string;
  output: string;
  status: string;
  elapsed?: number;
};
export type Resources = {
  gpu?: {
    free: number;
    total: number;
    usedPercent?: number;
    low: boolean;
  } | null;
  cpu: number;
  free: number;
  memory: number;
  low: boolean;
};
export type Analysis = {
  lines: number;
  parser: string;
  problem: string;
  symbols: string[];
};
export type Project = {
  reports?: Analysis[];
  id: string;
  name: string;
  files: { path: string; digest: string }[];
  target: number | null;
  targets?: number[];
};
export type Attachment = {
  name: string;
  kind: "text" | "image";
  digest: string;
};
export type Plan = {
  attachments?: Attachment[];
  imageLimits?: Record<string, number>;
  project?: Project;
  distribution?: Settings["distribution"];
  id: string;
  mode: string;
  chat: string;
  tasks: Task[];
  confirm: boolean;
  reason: string;
  resources?: Resources;
  retry?: number;
};
export type Turn = Plan & {
  text: string;
  filename: string;
  summary: string;
  serial: boolean;
};
export type Chat = { id: string; title: string; turns: Turn[] };
export const modes: Record<string, string> = {
  smart: "LLM 智能路由",
  rules: "本地规则路由",
  manual: "指定模型",
  multi: "多任务",
};
export const kinds: Record<string, string> = {
  chat: "文本对话",
  vision: "文本与图片理解",
  image: "图片生成",
  claude: "Claude Code",
  codex: "Codex CLI",
};
export const headers = {
  "X-OmniRoute": "1",
  "Content-Type": "application/json",
};
export async function api(
  path: string,
  body?: unknown,
  method = body ? "POST" : "GET",
) {
  const file = body instanceof FormData;
  const r = await fetch("/api/" + path, {
    method,
    headers: file ? { "X-OmniRoute": "1" } : headers,
    body: file ? body : JSON.stringify(body),
  });
  if (!r.ok)
    throw Error((await r.json().catch(() => ({}))).detail || "服务暂时不可用");
  return r.json();
}
export function Icon({ name, size = 24 }: { name: string; size?: number }) {
  const src = catalog[name]?.[0];
  return src ? (
    <img
      className={["OpenAI", "Ollama", "Grok"].includes(name) ? "mono" : ""}
      alt=""
      src={src}
      width={size}
      height={size}
    />
  ) : (
    <Boxes size={size} />
  );
}
export function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header>
        <h2>{title}</h2>
        <button className="bare" aria-label="关闭" onClick={close}>
          <X />
        </button>
      </header>
      {children}
    </dialog>
  );
}
export function Toggle({
  label,
  on,
  change,
  desc,
}: {
  label: string;
  on: boolean;
  change: () => void;
  desc?: string;
}) {
  return (
    <div className="row">
      <div>
        <strong>{label}</strong>
        {desc && <small>{desc}</small>}
      </div>
      <button
        className="switch"
        role="switch"
        aria-label={label}
        aria-checked={on}
        onClick={change}
      >
        <i />
      </button>
    </div>
  );
}
export function Pick({
  list,
  id,
  set,
  placeholder = "自动匹配",
  label,
}: {
  list: Agent[];
  id: string;
  set: (v: string) => void;
  placeholder?: string;
  label?: string;
}) {
  return (
    <select
      aria-label={label || placeholder}
      value={id}
      onChange={(e) => set(e.target.value)}
    >
      <option value="">{placeholder}</option>
      {list.map((a) => (
        <option key={a.id} value={a.id}>
          {a.name}
        </option>
      ))}
    </select>
  );
}
export function RouteArt({ smart }: { smart: boolean }) {
  return (
    <svg viewBox="0 0 142 86" width="142" aria-hidden="true" fill="none">
      <defs>
        <pattern
          id={"dot" + smart}
          width="8"
          height="8"
          patternUnits="userSpaceOnUse"
        >
          <circle cx="4" cy="4" r=".85" fill="currentColor" opacity=".24" />
        </pattern>
      </defs>
      <rect width="140" height="86" fill={"url(#dot" + smart + ")"} />
      <g stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
        {smart ? (
          <>
            <path d="M21 43H112M74 43C95 43 84 17 105 17H116M74 43C95 43 84 69 105 69H116" />
            <path d="M21 43H112" strokeWidth="3" />
            <rect
              x="43"
              y="24"
              width="38"
              height="38"
              rx="11"
              fill="currentColor"
            />
            <path
              fill="white"
              stroke="none"
              d="M61 30Q62 41 73 43Q62 45 61 56Q59 45 49 43Q59 41 61 30M71 30Q71 34 76 35Q71 36 71 40Q70 36 66 35Q70 34 71 30"
            />
          </>
        ) : (
          <>
            <path d="M21 43H35Q42 43 42 36V24Q42 17 49 17H115M21 43H115M35 43Q42 43 42 50V62Q42 69 49 69H115" />
            {[17, 43, 69].map((y, i) => (
              <rect
                key={y}
                x={i === 1 ? 80 : 62}
                y={y - 6}
                width="12"
                height="12"
                rx="3"
                fill="var(--base)"
              />
            ))}
          </>
        )}
        {[17, 43, 69].map((y) => (
          <circle
            key={y}
            cx="117"
            cy={y}
            r="5"
            fill={y === 43 ? "currentColor" : "var(--base)"}
          />
        ))}
        <circle cx="19" cy="43" r="5" fill="var(--base)" />
      </g>
    </svg>
  );
}
export function Tick({ on }: { on: boolean }) {
  return (
    <i className={"tick " + (on ? "yes" : "")}>
      {on && <Check size={13} strokeWidth={3} />}
    </i>
  );
}
