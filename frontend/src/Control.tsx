import { useState, useEffect } from "react";
import { Backups } from "./Backups";
import { Budget } from "./Budget";
import { ModelComparison } from "./ModelComparison";
import { HealthChecks, HealthHelp, useHealthChecks } from "./HealthChecks";
import { PreferenceOptions, Profiles, Weights } from "./Performance";
import { RoutePreview } from "./RoutePreview";
import {
  Plus,
  Trash2,
  Check,
  LoaderCircle,
  PencilLine,
  FlaskConical,
  ChevronRight,
  ShieldCheck,
  SlidersHorizontal,
  Waypoints,
  Workflow,
  ChartNoAxesCombined,
  Boxes,
  RefreshCw,
  Cpu,
} from "lucide-react";
import {
  api,
  Modal,
  Pick,
  Toggle,
  Icon,
  RouteArt,
  Tick,
  catalog,
  kinds,
  type Agent,
  type Settings,
  type State,
  type Log,
  type Resources,
} from "./core";

type LocalModel = { model: string; kind: string; size: number };
type LocalState = { online: boolean; models: LocalModel[] };

function SystemUsage() {
  const [r, sample] = useState<Resources>();
  useEffect(() => {
    const get = () =>
      api("resources")
        .then(sample)
        .catch(() => sample(undefined));
    get();
    const timer = setInterval(() => {
      if (!document.hidden) get();
    }, 5000);
    return () => clearInterval(timer);
  }, []);
  if (!r) return null;
  const meters = [
    { label: "CPU", value: r.cpu, text: "" },
    { label: "内存", value: r.memory, text: "可用 " + r.free + " GiB" },
  ];
  if (r.gpu && r.gpu.total > 0 && r.gpu.free >= 0 && r.gpu.free <= r.gpu.total)
    meters.push({
      label: "显存",
      value:
        r.gpu.usedPercent ??
        Math.round(1000 * (1 - r.gpu.free / r.gpu.total)) / 10,
      text: "可用 " + r.gpu.free + " GiB，共 " + r.gpu.total + " GiB",
    });
  return (
    <div className="usage">
      <strong>
        <Cpu />
        本机资源
      </strong>
      <div>
        {meters.map((m) => (
          <div key={m.label}>
            <header>
              {m.label}
              <small>已占用 {m.value}%</small>
            </header>
            <progress
              aria-label={m.label}
              aria-valuetext={"已占用 " + m.value + "%"}
              max="100"
              value={m.value}
            />
            {m.text && <small>{m.text}</small>}
          </div>
        ))}
      </div>
    </div>
  );
}

function Connect({
  protocols,
  initial,
  existing,
  local,
  installed,
  close,
  added,
}: {
  protocols: State["protocols"];
  initial: string;
  existing?: Agent;
  local?: LocalModel;
  installed: LocalModel[];
  close: () => void;
  added: (id: string) => Promise<void>;
}) {
  const preset = (provider: string) => ({
    provider,
    protocol: catalog[provider]?.[2]
      ? "cli"
      : provider === "Ollama"
        ? "ollama"
        : "openai",
    kind: catalog[provider]?.[2] || "chat",
    url: catalog[provider]?.[1] || "",
    model: "",
    key: "",
    name: provider === "自定义" ? "" : provider,
    history: true,
    files: true,
    tools: "off",
    priceIn: null as number | null,
    priceOut: null as number | null,
  });
  const [form, set] = useState(() => {
      const base = preset(initial);
      if (existing) {
        const { name, kind, model, history, files, url, priceIn, priceOut } =
          existing;
        return {
          ...base,
          protocol: existing.protocol,
          name,
          kind,
          model,
          history,
          files,
          tools: existing.tools || "off",
          url,
          priceIn,
          priceOut,
        };
      }
      return local
        ? { ...base, model: local.model, name: local.model, kind: local.kind }
        : base;
    }),
    [ticket, proof] = useState(""),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const cli = form.protocol === "cli";
  const geminiCompatible = catalog.Gemini[1];
  const geminiNative = geminiCompatible.replace(/\/openai$/, "");
  function protocolUrl(id: string) {
    const url = form.url.replace(/\/+$/, "");
    if (id === "gemini" && url === geminiCompatible) return geminiNative;
    if (id === "openai" && form.protocol === "gemini" && url === geminiNative)
      return geminiCompatible;
    return form.url;
  }
  const supportsUrl = (id: string, url: string) => {
    const endpoints = protocols[id].endpoints;
    return !endpoints.length || endpoints.includes(url.replace(/\/+$/, ""));
  };
  const choices = Object.keys(protocols).filter(
    (id) =>
      protocols[id].kinds.includes(form.kind) &&
      supportsUrl(id, protocolUrl(id)) &&
      (id !== "gemini" ||
        form.provider === "Gemini" ||
        form.provider === "自定义" ||
        existing?.protocol === id),
  );
  const localCli = form.provider === "Codex + Ollama";
  const [models, list] = useState<string[]>([]);
  const [details, describe] = useState<LocalModel[]>([]);
  const [seconds, time] = useState(0);
  useEffect(() => {
    if (!ticket) return;
    const ttl = setTimeout(() => {
      proof("");
      fail("测试结果已过期，请重新测试连接");
    }, 300000);
    return () => clearTimeout(ttl);
  }, [ticket]);
  async function discover() {
    wait(true);
    fail("");
    try {
      const result = await api("models", {
        ...form,
        name: form.name || form.provider,
        model: form.model || "discovery",
      });
      list(result.models);
      describe(result.details || []);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  function change(fields: Partial<typeof form>) {
    if (
      "url" in fields ||
      "key" in fields ||
      "provider" in fields ||
      "protocol" in fields
    ) {
      list([]);
      describe([]);
    }
    const next = { ...form, ...fields };
    if (next.key && next.url !== form.url) {
      try {
        if (new URL(next.url).origin !== new URL(form.url).origin) next.key = "";
      } catch {
        next.key = "";
      }
    }
    if (!supportsUrl(next.protocol, next.url)) next.protocol = "openai";
    set(next);
    proof("");
    fail("");
  }
  async function submit(save: boolean) {
    wait(true);
    fail("");
    try {
      if (save) {
        const { id } = await api("agents", {
          connection: form,
          ticket,
          replace: existing?.id,
        });
        await added(id);
      } else {
        proof("");
        const res = await api("test", form);
        time(res.elapsed);
        proof(res.ticket);
      }
    } catch (e) {
      fail((e as Error).message);
      proof("");
    } finally {
      wait(false);
    }
  }
  return (
    <Modal
      title={existing ? "编辑连接" : "添加 Agent"}
      close={() => {
        if (!busy) close();
      }}
    >
      <fieldset disabled={busy}>
        <div className="split">
          <label>
            服务商
            <select
              value={form.provider}
              disabled={!!existing}
              onChange={(e) => change(preset(e.target.value))}
            >
              {!catalog[form.provider] && <option>{form.provider}</option>}
              {Object.keys(catalog).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          <label>
            显示名称
            <input
              value={form.name}
              placeholder="为这个 Agent 命名"
              onChange={(e) => change({ name: e.target.value })}
            />
          </label>
        </div>
        <label>
          传输协议
          <select
            value={form.protocol}
            disabled={choices.length < 2}
            onChange={(e) =>
              change({ protocol: e.target.value, url: protocolUrl(e.target.value) })
            }
          >
            {choices.map((id) => (
              <option key={id} value={id}>
                {protocols[id].label}
              </option>
            ))}
          </select>
        </label>
        {!cli && (
          <>
            <label>
              服务地址 · Base URL
              <input
                value={form.url}
                placeholder="https://api.example.com/v1"
                onChange={(e) => change({ url: e.target.value.trim() })}
              />
            </label>
            <label>
              API Key
              <input
                autoComplete="new-password"
                type="password"
                placeholder={
                  existing?.hasKey
                    ? "请重新填写密钥，不回显原密钥"
                    : form.protocol === "gemini" || form.protocol === "anthropic"
                      ? "请填写服务商的 API Key"
                      : "本机无鉴权服务可留空"
                }
                value={form.key}
                onChange={(e) => change({ key: e.target.value.trim() })}
              />
            </label>
            {protocols[form.protocol].discovery && (
              <button type="button" disabled={!form.url} onClick={discover}>
                获取可用模型
              </button>
            )}
            {models.length > 0 && (
              <label>
                可用模型
                <select
                  value={models.includes(form.model) ? form.model : ""}
                  onChange={(e) => {
                    const model = e.target.value;
                    const item = details.find((x) => x.model === model);
                    change(
                      item && !existing
                        ? {
                            model,
                            kind: item.kind,
                            name:
                              form.name === form.provider ||
                              form.name === form.model
                                ? model
                                : form.name,
                          }
                        : { model },
                    );
                  }}
                >
                  <option value="">从 {models.length} 个模型中选择</option>
                  {models.map((id) => (
                    <option key={id}>{id}</option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
        <div className="split">
          <label>
            模型 ID
            <input
              list={localCli ? "installed-models" : undefined}
              value={form.model}
              placeholder={
                localCli
                  ? "本机 Ollama 模型 ID"
                  : cli
                    ? "留空使用本机默认模型"
                    : "填写服务商提供的模型 ID"
              }
              onChange={(e) => change({ model: e.target.value.trim() })}
            />
            {localCli && (
              <datalist id="installed-models">
                {installed.map((m) => (
                  <option key={m.model} value={m.model} />
                ))}
              </datalist>
            )}
          </label>
          {!cli && (
            <label>
              模型能力
              <select
                value={form.kind}
                disabled={!!existing}
                onChange={(e) => change({ kind: e.target.value })}
              >
                {protocols[form.protocol].kinds.map((x) => (
                  <option key={x} value={x}>
                    {kinds[x]}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <details>
          <summary>上下文权限与计费设置</summary>
          <Toggle
            label="允许接收历史对话"
            on={form.history}
            change={() => change({ history: !form.history })}
          />
          <Toggle
            label="允许接收附件内容"
            on={form.files}
            change={() => change({ files: !form.files, tools: "off" })}
          />
          {form.files && form.kind !== "image" && (
            <label>
              项目工具权限上限
              <select
                value={form.tools}
                onChange={(e) => change({ tools: e.target.value })}
              >
                <option value="off">关闭</option>
                <option value="read">只读检索与结构提取</option>
                <option value="check">只读检索与静态检查</option>
              </select>
              <small>
                仍需逐任务授权。工具只处理勾选的文件，不执行代码或命令。
              </small>
            </label>
          )}
          <div className="split">
            {(["priceIn", "priceOut"] as const).map((k) => (
              <label key={k}>
                {k === "priceIn" ? "输入" : "输出"}美元 / 百万 Token
                <input
                  type="number"
                  min="0"
                  placeholder="未知"
                  value={form[k] ?? ""}
                  onChange={(e) =>
                    change({
                      [k]: e.target.value === "" ? null : +e.target.value,
                    })
                  }
                />
              </label>
            ))}
          </div>
        </details>
        <small>
          {local
            ? "已从本机 Ollama 读取模型能力。请先测试，再保存连接。"
            : localCli
              ? "通过 Codex CLI 调用本机已安装的 Ollama 对话模型，不使用云端登录。"
              : cli
                ? "使用本机 CLI 登录状态，在临时目录以受限模式执行。"
                : "请核对服务地址。密钥仅通过系统凭据保护后保存。"}
          测试会发起真实{form.kind === "image" ? "图片生成" : "模型"}
          请求，可能产生费用。
        </small>
        {error && <div className="error">{error}</div>}
        {ticket && (
          <div className="success">
            <Check />
            连接成功 · {seconds} 秒，5 分钟内可保存
          </div>
        )}
        <footer>
          <button
            onClick={() => submit(false)}
            disabled={
              !form.name.trim() ||
              (localCli && !form.model) ||
              (!cli && (!form.model || !form.url)) ||
              (!!existing?.hasKey && !form.key)
            }
          >
            {busy ? <LoaderCircle className="spin" /> : <FlaskConical />}
            测试连接
          </button>
          <button
            className="primary"
            disabled={!ticket}
            onClick={() => submit(true)}
          >
            {existing ? "保存修改" : "保存 Agent"}
          </button>
        </footer>
      </fieldset>
    </Modal>
  );
}
function Costs({ logs, chats }: { logs: Log[]; chats: State["chats"] }) {
  const [name, filter] = useState(""),
    [day, date] = useState(""),
    [chat, byChat] = useState("");
  const rows = logs.filter(
    (l) =>
      (!name || l.name === name) &&
      (!chat || chat === l.chat) &&
      (!day || new Date(l.at * 1000).toLocaleDateString("sv-SE") === day),
  );
  return (
    <>
      <div className="filters">
        <select
          aria-label="按模型筛选"
          onChange={(e) => filter(e.target.value)}
        >
          <option value="">所有模型</option>
          {Array.from(new Set(logs.map((l) => l.name))).map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <select
          aria-label="按会话筛选"
          onChange={(e) => byChat(e.target.value)}
        >
          <option value="">所有会话</option>
          {chats.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
        <input
          aria-label="日期"
          type="date"
          onChange={(e) => date(e.target.value)}
        />
      </div>
      <p>
        最近 1,000 次记录中匹配 {rows.length} 次，成功{" "}
        {rows.filter((l) => l.ok).length} 次。已知费用合计{" "}
        {rows.some((l) => l.cost != null)
          ? "$" + rows.reduce((n, l) => n + (l.cost || 0), 0).toFixed(6)
          : "—"}
      </p>
      <div className="table">
        <table>
          <thead>
            <tr>
              {["时间", "Agent", "用途", "耗时", "输入 / 输出", "预估费用"].map(
                (x) => (
                  <th key={x}>{x}</th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((l, i) => (
              <tr key={i}>
                <td>{new Date(l.at * 1000).toLocaleString()}</td>
                <td>{l.name}</td>
                <td>
                  {l.role}
                  {l.cancelled ? " · 已取消" : !l.ok && " · 失败"}
                </td>
                <td>{l.elapsed}s</td>
                <td>
                  {l.input ?? "—"} / {l.output ?? "—"}
                </td>
                <td>{l.cost == null ? "—" : "$" + l.cost.toFixed(6)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && <p>还没有匹配的调用记录。</p>}
      <small>费用按填写的单价估算。服务未返回用量或未配置单价时显示 —。</small>
    </>
  );
}
const tabs = [
  "路由策略",
  "模型与 Agent",
  "多任务设置",
  "调用与费用",
  "高级设置",
];
const icons = [
  Waypoints,
  Boxes,
  Workflow,
  ChartNoAxesCombined,
  SlidersHorizontal,
];
export function Control({
  state,
  s,
  patch,
  refresh,
  notice,
  save,
}: {
  state: State;
  s: Settings;
  patch: (x: Partial<Settings>) => void;
  refresh: () => Promise<State>;
  notice: (x: string) => void;
  save: () => void;
}) {
  const [tab, go] = useState(0),
    [adding, add] = useState(""),
    [editing, edit] = useState<string[] | null>(null);
  const all = state.agents,
    pool = all.filter((a) => s.pool.includes(a.id)),
    text = all.filter((a) => a.kind !== "image");
  const empty = !all.length;
  const [runtime, detected] = useState<LocalState>();
  const [scanning, scan] = useState(false);
  const [local, chooseLocal] = useState<LocalModel>();
  const [existing, modify] = useState<Agent>();
  const [testing, testId] = useState("");
  async function inspect() {
    scan(true);
    try {
      detected(await api("local"));
    } catch {
      detected({ online: false, models: [] });
    } finally {
      scan(false);
    }
  }
  useEffect(() => {
    inspect();
  }, []);
  function closeForm() {
    chooseLocal(undefined);
    modify(undefined);
    add("");
  }
  const health = useHealthChecks(tab === 1, state.healthChecks);
  async function checkConnection(a: Agent) {
    if (
      !confirm(
        "向 " +
          a.name +
          " 发起真实" +
          (a.kind === "image" ? "图片生成" : "文本生成") +
          "测试？可能产生费用，不受预算拦截。最长等待 " +
          state.settings.timeout +
          " 秒。" +
          (a.kind === "vision" ? "本次不验证图片理解。" : ""),
      )
    )
      return;
    testId(a.id);
    try {
      const h = await api("agents/" + a.id + "/check", {});
      await refresh();
      notice(h.ok ? "测试通过，用时 " + h.elapsed + " 秒" : h.error);
    } catch (e) {
      notice((e as Error).message);
    } finally {
      testId("");
    }
  }
  const found =
    runtime?.models.filter(
      (m) => !all.some((a) => a.protocol === "ollama" && a.model === m.model),
    ) || [];
  const localPanel = (
    <div className="localPanel">
      <header>
        <strong>
          <Icon name="Ollama" size={22} />
          本机 Ollama
        </strong>
        <button className="bare" onClick={inspect} disabled={scanning}>
          <RefreshCw className={scanning ? "spin" : ""} />
          重新检测
        </button>
      </header>
      {!runtime?.online ? (
        <small>
          {scanning
            ? "正在检测本机服务…"
            : "未连接。启动本机 Ollama 后重新检测。"}
        </small>
      ) : !found.length ? (
        <small>
          {runtime.models.length
            ? "已接入全部本机对话模型。"
            : "未检测到本机对话模型。"}
        </small>
      ) : (
        found.map((m) => (
          <div className="localModel" key={m.model}>
            <div>
              <strong>{m.model}</strong>
              <small>
                {kinds[m.kind]} · {(m.size / 2 ** 30).toFixed(1)} GiB
              </small>
            </div>
            <button
              onClick={() => {
                chooseLocal(m);
                add("Ollama");
              }}
            >
              <Plus />
              接入本机模型
            </button>
          </div>
        ))
      )}
    </div>
  );
  function updatePool(ids: string[]) {
    const keep = (k: string) => (ids.includes(k) ? k : "");
    patch({
      pool: ids,
      fallback: keep(s.fallback),
      extraFallbacks: s.extraFallbacks.filter(keep),
      rules: s.rules.map((r) => ({
        ...r,
        agent: keep(r.agent),
        backup: keep(r.backup),
      })),
    });
    edit(null);
  }
  async function added(id: string) {
    const next = await refresh();
    if (existing) {
      closeForm();
      notice("连接已更新，原路由分配已保留");
      return;
    }
    const agent = next.agents.find((a) => a.id === id)!;
    patch({
      pool: [...s.pool, id],
      router: s.router || (agent.kind !== "image" ? id : ""),
    });
    closeForm();
    go(0);
    notice("已添加到调度名单，请保存配置");
  }
  async function remove(a: Agent) {
    if (
      !confirm(
        "删除 " +
          a.name +
          " 的连接和凭据？这会重载配置，未保存的修改将丢失。仅移出调度名单请使用「编辑」。",
      )
    )
      return;
    try {
      await api("agents/" + a.id, undefined, "DELETE");
      const next = await refresh();
      patch(next.settings);
      notice("已删除连接，已重新载入保存的配置");
    } catch (e) {
      notice((e as Error).message);
    }
  }
  const choose = (
    key: "router" | "planner" | "summary" | "fallback",
    title: string,
    tip: string,
    hint: string,
  ) => (
    <div className="row">
      <div>
        <strong>{title}</strong>
        <small>{tip}</small>
      </div>
      {empty ? (
        <button onClick={() => add("OpenAI")}>
          <Plus />
          接入模型
        </button>
      ) : (
        <Pick
          label={title}
          list={key === "fallback" ? pool : text}
          id={s[key]}
          set={(v) =>
            patch(
              key === "fallback"
                ? {
                    fallback: v,
                    extraFallbacks: s.extraFallbacks.filter((k) => k !== v),
                  }
                : { [key]: v },
            )
          }
          placeholder={hint}
        />
      )}
    </div>
  );
  const num = (
    key:
      | "timeout"
      | "retries"
      | "history"
      | "concurrency"
      | "maximum"
      | "cooldown",
    title: string,
    min: number,
    max: number,
  ) => (
    <div className="row">
      <label htmlFor={key}>
        {title}
        <small>
          范围 {min} – {max}
        </small>
      </label>
      <input
        id={key}
        type="number"
        min={min}
        max={max}
        value={s[key]}
        onChange={(e) => patch({ [key]: +e.target.value })}
      />
    </div>
  );
  const check = (key: "checkRule" | "checkMulti" | "checkSmart") => (
    <Toggle
      label="执行前确认"
      desc="先展示任务计划，允许逐项修改执行模型"
      on={s[key]}
      change={() => patch({ [key]: !s[key] })}
    />
  );
  const providers = (
    <div className="providers">
      {Object.keys(catalog)
        .slice(0, tab === 0 ? 5 : -1)
        .map((k) => (
          <button key={k} onClick={() => add(k)}>
            <Icon name={k} />
            {k}
          </button>
        ))}
      {tab === 0 && (
        <button onClick={() => go(1)}>
          更多
          <ChevronRight />
        </button>
      )}
    </div>
  );
  return (
    <div className="control scroll">
      <div className="content">
        <header className="pageTitle">
          <div>
            <h1>路由控制</h1>
            <p>管理模型连接，设置任务分配方式。</p>
          </div>
          <button className="primary" disabled={empty} onClick={save}>
            <Check />
            保存配置
          </button>
        </header>
        <nav>
          {tabs.map((x, i) => {
            const I = icons[i];
            return (
              <button
                key={x}
                className={tab === i ? "active" : ""}
                onClick={() => go(i)}
              >
                <I />
                {x}
              </button>
            );
          })}
        </nav>
        {tab === 0 && (
          <>
            <h3>路由模式</h3>
            <div className="modes">
              {[true, false].map((v) => (
                <button
                  key={String(v)}
                  aria-pressed={s.smart === v}
                  onClick={() => patch({ smart: v })}
                >
                  <span>
                    <strong>
                      <i className="radio" />
                      {v ? "LLM 智能路由" : "本地规则路由"}
                    </strong>
                    <small>
                      {v
                        ? "由模型判断任务并选择 Agent"
                        : "按预设规则匹配执行模型"}
                    </small>
                  </span>
                  <RouteArt smart={v} />
                </button>
              ))}
            </div>
            {s.smart &&
              choose(
                "router",
                "路由模型",
                "负责分析任务并选择执行模型",
                "选择路由模型",
              )}
            {s.smart && (
              <>
                <div className="row">
                  <div>
                    <strong>单任务选模偏好</strong>
                    <small>
                      仅用于 LLM 智能路由。手动指定和本地规则保持原样。
                    </small>
                  </div>
                  <select
                    aria-label="单任务选模偏好"
                    value={s.singlePreference}
                    onChange={(e) =>
                      patch({
                        singlePreference: e.target
                          .value as Settings["singlePreference"],
                      })
                    }
                  >
                    <option value="planner">跟随路由模型</option>
                    <PreferenceOptions />
                  </select>
                </div>
                <Weights state={state} mode={s.singlePreference} />
              </>
            )}
            {check(s.smart ? "checkSmart" : "checkRule")}
            <section>
              <header>
                <h3>
                  允许参与调度的 Agent <em>{pool.length}</em>
                </h3>
                <button className="link" onClick={() => edit([...s.pool])}>
                  <PencilLine />
                  编辑
                </button>
              </header>
              {pool.length ? (
                <div className="pool">
                  {pool.map((a) => (
                    <button key={a.id} onClick={() => edit([...s.pool])}>
                      <Icon name={a.provider} />
                      {a.name}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="empty">
                  {empty
                    ? "先接入一个模型，测试通过后即可加入调度。"
                    : "尚未选择执行模型，请编辑调度名单。"}
                </div>
              )}
              {empty && found.length > 0 && localPanel}
              {empty && providers}
            </section>
            {!s.smart && (
              <section>
                <header>
                  <h3>任务规则</h3>
                  <button
                    className="link"
                    onClick={() =>
                      patch({
                        rules: [
                          ...s.rules,
                          {
                            title: "",
                            agent: "",
                            backup: "",
                            type: "custom",
                            words: "",
                          },
                        ],
                      })
                    }
                  >
                    <Plus />
                    添加规则
                  </button>
                </header>
                <small>
                  关键词以逗号分隔。自定义规则优先，留空的执行模型按可用能力匹配。
                </small>
                {s.rules.map((r, i) => {
                  const change = (x: Partial<typeof r>) =>
                    patch({
                      rules: s.rules.map((y, n) =>
                        i === n ? { ...y, ...x } : y,
                      ),
                    });
                  const avail = pool.filter((a) =>
                    ["image", "vision"].includes(r.type)
                      ? a.kind === r.type
                      : a.kind !== "image",
                  );
                  return (
                    <div className="rule" key={i}>
                      <div>
                        {r.type === "custom" ? (
                          <input
                            value={r.title}
                            placeholder="任务类型"
                            onChange={(e) => change({ title: e.target.value })}
                          />
                        ) : (
                          <strong>{r.title}</strong>
                        )}
                        <input
                          value={r.words}
                          placeholder="关键词"
                          aria-label={r.title + "关键词"}
                          onChange={(e) => change({ words: e.target.value })}
                        />
                      </div>
                      <Pick
                        label={r.title + "执行模型"}
                        list={avail}
                        id={r.agent}
                        set={(agent) => change({ agent })}
                      />
                      <Pick
                        placeholder="备用模型"
                        list={avail}
                        id={r.backup}
                        set={(backup) => change({ backup })}
                      />
                      {r.type === "custom" && (
                        <button
                          className="bare"
                          aria-label="移除规则"
                          onClick={() =>
                            patch({ rules: s.rules.filter((x) => x !== r) })
                          }
                        >
                          <Trash2 />
                        </button>
                      )}
                    </div>
                  );
                })}
              </section>
            )}
            <RoutePreview
              draft={s}
              agents={all}
              runPreview={(input) => api("route-preview", input)}
            />
          </>
        )}
        {tab === 1 && (
          <>
            <header>
              <h3>
                已接入的 Agent <em>{all.length}</em>
              </h3>
              <button className="link" onClick={() => add("自定义")}>
                <Plus />
                添加 Agent
              </button>
            </header>
            {!empty && <HealthHelp offline={health.offline} />}
            {all.map((a) => (
              <div key={a.id} className="row agentRow">
                <Icon name={a.provider} size={28} />
                <div className="grow">
                  <strong>{a.name}</strong>
                  <small>
                    {a.model || "本地默认"} ·{" "}
                    {state.protocols[a.protocol].label} · {kinds[a.kind]} ·{" "}
                    {a.history ? "允许历史" : "无历史"} ·{" "}
                    {a.files ? "允许附件" : "无附件"}
                  </small>
                  <HealthChecks
                    {...health}
                    agent={a}
                    supported={state.protocols[a.protocol].discovery}
                    notice={notice}
                  />
                </div>
                <div className="agentActions">
                  <button
                    onClick={() => checkConnection(a)}
                    disabled={!!testing}
                  >
                    {testing === a.id ? (
                      <LoaderCircle className="spin" />
                    ) : (
                      <FlaskConical />
                    )}
                    复测
                  </button>
                  <button
                    className="bare"
                    aria-label={"编辑连接 " + a.name}
                    title="编辑连接"
                    disabled={!!testing}
                    onClick={() => {
                      modify(a);
                      add(a.provider);
                    }}
                  >
                    <PencilLine />
                  </button>
                  <button
                    className="bare"
                    title="删除连接"
                    disabled={!!testing}
                    onClick={() => remove(a)}
                  >
                    <Trash2 />
                  </button>
                </div>
              </div>
            ))}
            {empty && (
              <p>
                暂无连接。选择下方服务商，或添加兼容 OpenAI 接口的自定义服务。
              </p>
            )}
            {localPanel}
            <section>
              <h3>快速接入</h3>
              {providers}
            </section>
            <p className="hint">
              <ShieldCheck />
              连接需要测试通过后才能保存。密钥保存在本机。
            </p>
          </>
        )}
        {tab === 2 && (
          <>
            <h3>任务拆分与执行</h3>
            <SystemUsage />
            {choose(
              "planner",
              "拆分模型",
              "多任务始终使用 LLM 规划",
              "跟随路由模型",
            )}
            {check("checkMulti")}
            <div className="row">
              <div>
                <strong>子任务分配策略</strong>
                <small>先由 LLM 拆分，再按策略分配，可在确认时改派。</small>
              </div>
              <select
                aria-label="子任务分配策略"
                value={s.distribution}
                onChange={(e) =>
                  patch({
                    distribution: e.target.value as Settings["distribution"],
                  })
                }
              >
                <option value="planner">跟随拆分模型</option>
                <option value="specialist">按任务类型分工</option>
                <option value="balanced">均衡分配</option>
                <option value="providers">跨服务商均衡</option>
                <PreferenceOptions />
              </select>
            </div>
            <Weights state={state} mode={s.distribution} />
            {s.distribution === "providers" && (
              <p className="hint">
                优先分给本轮任务较少的服务商，再平衡各自的
                Agent。自定义服务按主机和端口分组，本机 Ollama 和 Codex + Ollama
                归为同组。仅有一组时仍可执行。
              </p>
            )}
            {s.distribution === "balanced" && (
              <p className="hint">
                优先分配给本轮任务较少的可用
                Agent。数量相同时采用拆分模型的建议。
              </p>
            )}
            {s.distribution === "specialist" && (
              <div className="specialists">
                <small>
                  与本地规则共用执行模型和备用模型。未指定时采用拆分模型的建议。
                </small>
                {s.rules.map(
                  (r, i) =>
                    ["simple", "complex", "code", "vision", "image"].includes(
                      r.type,
                    ) && (
                      <div className="row" key={r.type}>
                        <strong>{r.title}</strong>
                        <Pick
                          label={r.title + "优先模型"}
                          list={pool.filter((a) =>
                            ["vision", "image"].includes(r.type)
                              ? a.kind === r.type
                              : a.kind !== "image",
                          )}
                          id={r.agent}
                          set={(agent) =>
                            patch({
                              rules: s.rules.map((rule, j) =>
                                j === i ? { ...rule, agent } : rule,
                              ),
                            })
                          }
                          placeholder="跟随拆分模型"
                        />
                      </div>
                    ),
                )}
              </div>
            )}
            {num("concurrency", "最大并发数", 2, 16)}
            {num("maximum", "最大子任务数", 2, 20)}
            <p className="hint">
              默认并行派发。CPU、内存或本机 Ollama
              所需显存紧张时，可继续并行或改用串行。模型服务可能自行排队。
            </p>
            <section>
              <h3>结果展示</h3>
              <Toggle
                label="使用 LLM 汇总"
                desc={
                  s.merge
                    ? "生成综合回答，同时保留原始结果"
                    : "直接展示各子任务的原始结果"
                }
                on={s.merge}
                change={() => patch({ merge: !s.merge })}
              />
              {s.merge &&
                choose(
                  "summary",
                  "汇总模型",
                  "接收已完成的子任务结果",
                  "跟随拆分模型",
                )}
            </section>
          </>
        )}
        {tab === 3 && (
          <>
            <Budget state={state} />
            <ModelComparison report={state.comparison} />
            <Profiles state={state} />
            <Costs logs={state.logs} chats={state.chats} />
          </>
        )}
        {tab === 4 && (
          <>
            <h3>调用策略</h3>
            {num("timeout", "调用超时（秒）", 10, 900)}
            {num("retries", "文本 API 失败重试次数", 0, 3)}
            {choose(
              "fallback",
              "全局备用模型",
              "依次尝试规则备用、全局备用和下方候选。仅使用具备所需能力和权限的模型。",
              "不自动切换",
            )}
            {Array.from(
              { length: Math.min(3, s.extraFallbacks.length + 1) },
              (_, i) => (
                <div className="row" key={i}>
                  <strong>后备顺位 {i + 1}</strong>
                  <Pick
                    label={"后备顺位 " + (i + 1)}
                    placeholder="不添加"
                    list={pool.filter(
                      (a) =>
                        a.id !== s.fallback &&
                        (!s.extraFallbacks.includes(a.id) ||
                          s.extraFallbacks[i] === a.id),
                    )}
                    id={s.extraFallbacks[i] || ""}
                    set={(v) => {
                      const extraFallbacks = [...s.extraFallbacks];
                      extraFallbacks.splice(i, 1, ...(v ? [v] : []));
                      patch({ extraFallbacks });
                    }}
                  />
                </div>
              ),
            )}
            {num("cooldown", "失败冷却（秒）", 0, 3600)}
            <small>
              有合适的候选时跳过近期执行失败的模型。到期后重新尝试。0
              表示不冷却。手动指定、改派及项目任务不自动切换。每次尝试都可能产生费用。
            </small>
            <Budget state={state} draft={s} patch={patch} />
            <Backups
              protocols={state.protocols}
              agents={all}
              apply={patch}
              notice={notice}
              key={JSON.stringify(state.settings)}
            />
            <section>
              <h3>数据与权限</h3>
              {num("history", "共享最近对话轮数", 0, 30)}
              <p>
                仅向已授权的模型传递历史内容，设为 0
                可关闭。调度器会读取任务描述，汇总模型会收到子任务结果。
              </p>
              <p>
                本地 CLI 在独立临时目录执行。Codex 使用只读模式，Claude Code
                关闭工具。项目文件仅在浏览器内由你确认写入，不能执行项目命令。
              </p>
            </section>
          </>
        )}
      </div>
      {editing && (
        <Modal title="编辑调度名单" close={() => edit(null)}>
          <p>移出名单会清除对应的规则分配，连接仍保留在「模型与 Agent」。</p>
          {all.map((a) => (
            <button
              key={a.id}
              className="item"
              aria-pressed={editing.includes(a.id)}
              onClick={() =>
                edit(
                  editing.includes(a.id)
                    ? editing.filter((x) => x !== a.id)
                    : [...editing, a.id],
                )
              }
            >
              <Icon name={a.provider} />
              <span className="grow">{a.name}</span>
              <Tick on={editing.includes(a.id)} />
            </button>
          ))}
          <button
            className="link"
            onClick={() => {
              updatePool(editing);
              add("自定义");
            }}
          >
            <Plus />
            接入新 Agent
          </button>
          <footer>
            <button onClick={() => edit(null)}>取消</button>
            <button className="primary" onClick={() => updatePool(editing)}>
              应用名单
            </button>
          </footer>
        </Modal>
      )}
      {adding && (
        <Connect
          protocols={state.protocols}
          installed={runtime?.models || []}
          initial={adding}
          close={closeForm}
          existing={existing}
          local={local}
          added={added}
        />
      )}
    </div>
  );
}
