import { useEffect, useRef, useState } from "react";
import { ScanSearch } from "lucide-react";
import type { Agent, HealthSchedule, Settings } from "./core";
import "./RoutePreview.css";

export type PreviewInput = {
  draft: Settings;
  text: string;
  sample: "none" | "document" | "picture" | "project";
  imageCount?: number;
  agent: string;
  multi: boolean;
};

type Candidates = {
  choices: string[];
  excluded: { agent: string; reason: string }[];
};

type Stage = Candidates & {
  type: string;
  title: string;
  trigger: string;
  keywords: string[];
  recommended: string | null;
  reason: string;
  order: string[];
  cooldown: string[];
  error: string | null;
};

const priority = {
  multi: "多任务",
  manual: "单次指定",
  smart: "LLM 智能路由",
  rules: "本地规则",
};
const strategy = {
  planner: "跟随模型推荐",
  specialist: "按任务类型分工",
  balanced: "均衡分配",
  providers: "跨服务商均衡",
  auto: "综合优先",
  speed: "速度优先",
  quality: "质量优先",
  cost: "成本优先",
};
const scoreTypes = { simple: "文本", vision: "图片理解", image: "图片生成" };

export type PreviewResult = {
  mode: keyof typeof priority;
  imageLimits: Record<string, number>;
  manualFailed: string[];
  listChecks: (Pick<
    NonNullable<HealthSchedule["last"]>,
    "status" | "at" | "expiresAt"
  > & { agent: string; revision: string | null })[];
  issues: string[];
  notes: string[];
  stages: Stage[];
  llm:
    | (Candidates & {
        planner: string;
        strategy: Settings["distribution"];
        vision: Candidates | null;
        scores: {
          type: keyof typeof scoreTypes;
          leader: string | null;
          reason: string;
        }[];
      })
    | null;
};

type Props = {
  draft: Settings;
  agents: Agent[];
  runPreview: (input: PreviewInput) => Promise<PreviewResult>;
};

function Explanation({
  result,
  agents,
}: {
  result: PreviewResult;
  agents: Agent[];
}) {
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const name = (id: string) => names.get(id) ?? "连接已移除";
  const { llm, stages } = result;
  const limits = Object.entries(result.imageLimits).filter(
    ([, limit]) => limit > 0,
  );
  const [now, setNow] = useState(Date.now);
  const checks = result.listChecks.filter((row) => {
    const agent = agents.find((a) => a.id === row.agent);
    return (
      agent &&
      (agent.revision ?? null) === row.revision &&
      row.at * 1000 <= now &&
      now < row.expiresAt * 1000
    );
  });
  const expiry = Math.min(...checks.map((row) => row.expiresAt * 1000));
  useEffect(() => {
    if (!Number.isFinite(expiry)) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(1, Math.ceil(expiry - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [expiry, now]);

  function candidates({ choices, excluded }: Candidates, label = "候选") {
    return (
      <>
        <div>
          {label}　{choices.map(name).join("、") || "无"}
        </div>
        {excluded.length > 0 && (
          <details>
            <summary>查看 {excluded.length} 个排除原因</summary>
            <ul>
              {excluded.map((item) => (
                <li key={item.agent}>
                  {name(item.agent)}　{item.reason}
                </li>
              ))}
            </ul>
          </details>
        )}
      </>
    );
  }

  return (
    <div className="rp-explanation">
      <div className="rp-priority">
        <strong>判断优先级</strong>
        {Object.entries(priority).map(([key, label]) => (
          <span
            key={key}
            aria-current={key === result.mode ? "step" : undefined}
          >
            {label}
          </span>
        ))}
      </div>
      {result.issues.map((issue) => (
        <p className="rp-error" key={issue}>
          {issue}
        </p>
      ))}
      {result.notes.map((note) => (
        <small key={note}>{note}</small>
      ))}
      {limits.length > 0 && (
        <small>
          每项图片接收上限{"　"}
          {limits
            .map(([id, limit]) => name(id) + " " + limit + " 张")
            .join("、")}
          。实际能力还取决于模型。
        </small>
      )}
      {llm && (
        <div className="rp-planner">
          <strong>
            {result.mode === "multi" ? "拆分模型　" : "路由模型　"}
            {llm.planner ? name(llm.planner) : "未指定"}
          </strong>
          <div>分配策略　{strategy[llm.strategy]}</div>
          {candidates(llm, "规划模型可见的候选")}
          {llm.vision && candidates(llm.vision, "图片理解执行候选")}
          {llm.scores.length > 0 && (
            <>
              <strong>各类型首项评分参考</strong>
              <small>
                仅比较假设该类型排在首项时的得分，实际任务和分配仍未知。
              </small>
              {llm.scores.map((score) => (
                <div key={score.type}>
                  {scoreTypes[score.type] + "　"}
                  {score.leader && <b>{name(score.leader)}　</b>}
                  {score.reason}
                </div>
              ))}
            </>
          )}
        </div>
      )}
      {stages.some((stage) => stage.error) && (
        <p className="rp-error">
          有阶段无法分配。请先处理下方提示，再核对整条路由。
        </p>
      )}
      {stages.length > 0 && (
        <ol className="rp-stages">
          {stages.map((stage, index) => (
            <li key={index}>
              <strong>{stage.title}</strong>
              <span className="rp-trigger">{stage.trigger}</span>
              {stage.keywords.length > 0 && (
                <span className="rp-trigger">
                  命中
                  {stage.keywords.map((word) => (
                    <mark key={word}>{word}</mark>
                  ))}
                </span>
              )}
              {stage.error && <div className="rp-error">{stage.error}</div>}
              {stage.recommended && (
                <>
                  <div>
                    推荐　<b>{name(stage.recommended)}</b>　{stage.reason}
                  </div>
                  <div>
                    尝试顺序　{stage.order.map(name).join(" → ")}
                    {stage.order.length === 1 && "（无备用）"}
                  </div>
                  {stage.cooldown.length > 0 && (
                    <div className="rp-cooldown">
                      {stage.cooldown.join("，")}
                    </div>
                  )}
                </>
              )}
              {candidates(stage)}
            </li>
          ))}
        </ol>
      )}
      {result.manualFailed.length > 0 && (
        <small>
          手动测试失败的候选　{result.manualFailed.map(name).join("、")}。
          评分和均衡分配会尽量避开它们。若同一任务的候选全部失败，则仍保留全部候选。
        </small>
      )}
      {checks.length > 0 && (
        <div className="rp-checks">
          <strong>定时列表检查</strong>
          <small>
            仅显示有效期内的记录。列表结果不能证明推理可用，也不影响选模或冷却。
          </small>
          {checks.map((row) => (
            <small key={row.agent}>
              {name(row.agent) + "　"}
              {row.status === "listed"
                ? "列表包含此模型 ID"
                : row.status === "skipped"
                  ? "已跳过"
                  : "列表检查失败"}
              {" · 有效至 "}
              {new Date(row.expiresAt * 1000).toLocaleString("zh-CN", {
                hour12: false,
              })}
            </small>
          ))}
        </div>
      )}
    </div>
  );
}

export function RoutePreview({ draft, agents, runPreview }: Props) {
  const [text, setText] = useState("请用 Python 写一个函数，并给出摘要。");
  const [sample, setSample] = useState<PreviewInput["sample"]>("none");
  const [imageCount, setImageCount] = useState(1);
  const [agent, setAgent] = useState("");
  const [multi, setMulti] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PreviewResult>();
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const pool = agents.filter((a) => draft.pool.includes(a.id));
  const missing = !!agent && !pool.some((a) => a.id === agent);

  // A slow reply must never explain a newer sample or an edited draft.
  useEffect(() => {
    sequence.current++;
    setResult(undefined);
    setBusy(false);
    setError("");
  }, [draft, agents, text, sample, imageCount, agent, multi]);

  async function inspect() {
    const id = ++sequence.current;
    setError("");
    setBusy(true);
    setResult(undefined);
    try {
      const value = await runPreview({
        draft: structuredClone(draft),
        text,
        sample,
        ...(sample === "picture" ? { imageCount } : {}),
        agent,
        multi,
      });
      if (id === sequence.current) setResult(value);
    } catch (e) {
      if (id === sequence.current)
        setError(e instanceof Error ? e.message : "预演失败，请检查草稿");
    } finally {
      if (id === sequence.current) setBusy(false);
    }
  }

  return (
    <section className="route-preview" aria-label="离线路由预演">
      <h3>离线路由预演</h3>
      <small>
        按当前草稿判断。只模拟文件类型和图片数量，不上传文件、不调用模型，也不保存配置。
      </small>
      <label className="rp-text">
        样例任务
        <textarea
          rows={3}
          maxLength={60000}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <div
        className={sample === "picture" ? "rp-inputs rp-pictures" : "rp-inputs"}
      >
        <label>
          文件类型
          <select
            value={sample}
            onChange={(e) =>
              setSample(e.target.value as PreviewInput["sample"])
            }
          >
            <option value="none">纯文本</option>
            <option value="document">文档</option>
            <option value="picture">图片</option>
            <option value="project">项目文件</option>
          </select>
        </label>
        {sample === "picture" && (
          <label>
            图片数量
            <select
              value={imageCount}
              onChange={(e) => setImageCount(Number(e.target.value))}
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n} 张
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          单次指定
          <select
            disabled={multi}
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
          >
            <option value="">按草稿路由</option>
            {missing && (
              <option value={agent} disabled>
                已移出名单，请重选
              </option>
            )}
            {pool.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className="rp-multi">
          <input
            type="checkbox"
            checked={multi}
            onChange={(e) => setMulti(e.target.checked)}
          />
          多任务
        </label>
        <button
          className="primary"
          type="button"
          onClick={inspect}
          disabled={busy || !text.trim() || (missing && !multi)}
        >
          <ScanSearch aria-hidden="true" />
          {busy ? "预演中…" : "预演路由"}
        </button>
      </div>
      {multi && !result && (
        <small>多任务由 LLM 强制拆分，单次指定不生效。预演仅检查条件。</small>
      )}
      <div aria-live="polite" aria-busy={busy}>
        {error && <p className="rp-error">{error}</p>}
        {result && <Explanation result={result} agents={agents} />}
      </div>
    </section>
  );
}
