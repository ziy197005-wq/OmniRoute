import { useEffect, useState } from "react";
import { ThumbsUp, ThumbsDown } from "lucide-react";
import { Icon, api, type State, type Task, type Turn } from "./core";

export const preferences = {
  auto: "综合优先",
  quality: "质量优先",
  speed: "速度优先",
  cost: "成本优先",
};

export function PreferenceOptions() {
  return (
    <optgroup label="按历史表现与单价分配">
      {Object.entries(preferences).map(([value, label]) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </optgroup>
  );
}

export function Weights({ state, mode }: { state: State; mode: string }) {
  const values = state.weights[mode];
  if (!values) return null;
  const names = ["用户评价", "响应速度", "参考成本", "调用成功率"];
  return (
    <div className="weightInfo">
      <div className="weightBar" aria-hidden="true">
        {values.map((v, i) => (
          <i key={i} style={{ flex: v }} />
        ))}
      </div>
      <div className="weightLabels">
        {values.map((v, i) => (
          <div key={i}>
            <i />
            {names[i]} {v}%
          </div>
        ))}
      </div>
      <small>
        LLM 判断任务类型后，系统按以上权重在可用模型中选择。
        {mode === "cost" ? "有可比价格时仅考虑已填写单价的模型。" : ""}
        可在「调用与费用」查看样本和参考价。
      </small>
    </div>
  );
}

export function Profiles({ state }: { state: State }) {
  if (!state.agents.length) return null;
  return (
    <>
      <h3>模型表现</h3>
      <div className="table">
        <table className="profiles">
          <thead>
            <tr>
              {[
                "Agent",
                "执行次数",
                "成功率",
                "用户好评",
                "中位耗时",
                "参考价",
              ].map((n) => (
                <th key={n}>{n}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {state.agents.map((a) => {
              const p = state.profiles[a.id];
              return (
                <tr key={a.id}>
                  <td>
                    <div>
                      <Icon name={a.provider} size={19} />
                      {a.name}
                    </div>
                  </td>
                  <td>{p.calls}</td>
                  <td>
                    {p.calls
                      ? Math.round((p.successes / p.calls) * 100) + "%"
                      : "—"}
                  </td>
                  <td>
                    {p.votes ? (
                      <div>
                        <meter
                          min="0"
                          max={p.votes}
                          value={p.likes}
                          aria-label={a.name + " 好评率"}
                        />
                        {p.likes} / {p.votes}
                      </div>
                    ) : (
                      "待评价"
                    )}
                  </td>
                  <td>
                    {p.seconds == null ? "—" : duration(p.seconds * 1000)}
                  </td>
                  <td>
                    {p.price == null
                      ? "—"
                      : "$" + Number(p.price.toPrecision(5))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <small>
        在最近 1,000 条记录中，每个连接取最近 30
        次执行，排除取消。耗时仅统计成功请求。好评按有帮助次数与总评价数展示，评价只保存在本机。
      </small>
      <small>
        参考价按输入和输出各 1,000 Token
        计算，单位为美元。实际用量和预估费用见下方明细。
      </small>
      <h3>调用明细</h3>
    </>
  );
}

export function duration(ms: number) {
  return ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s";
}

export function Timeline({
  turn,
  live,
  labels,
}: {
  turn: Turn;
  live: boolean;
  labels: Record<string, string>;
}) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!live) return;
    const base = performance.now();
    const tick = window.setInterval(
      () => setNow(performance.now() - base),
      150,
    );
    return () => clearInterval(tick);
  }, [live]);
  const tasks = turn.tasks;
  if (tasks.length < 2 || (!live && !tasks.some((t) => t.startMs != null)))
    return null;
  const offset =
    turn.retry == null
      ? 0
      : Math.max(
          0,
          ...tasks.map((t, i) => (i === turn.retry ? 0 : t.endMs || 0)),
        );
  const running = live && tasks.some((t) => t.status === "running");
  const total = Math.max(
    running ? offset + now : 0,
    ...tasks.map((t) => t.endMs ?? t.startMs ?? 0),
  );
  const scale = Math.max(total, 1);
  return (
    <div className="timeline" role="group" aria-label="任务执行时间轴">
      <header>
        <strong>执行时间轴</strong>
        <small>
          {tasks.some((t) => t.retried) ? "含重试 · " : ""}
          {duration(total)}
        </small>
      </header>
      {tasks.map((t, i) => {
        const start = t.startMs;
        const end = t.endMs ?? total;
        const width = start == null ? 0 : Math.max(0, end - start);
        const info = labels[t.status] || "等待中";
        return (
          <button
            key={i}
            className={"lane " + t.status}
            title={[t.title, t.name, info].join(" · ")}
            aria-label={"定位任务 " + (i + 1) + " " + t.title + " " + info}
            onClick={() =>
              document.getElementById("result-" + turn.id + "-" + i)?.focus()
            }
          >
            <span className="laneName">
              <Icon name={t.provider || ""} size={16} />
              <b>
                {i + 1}. {t.name || t.title}
              </b>
            </span>
            <span className="track">
              {start != null && (
                <i
                  style={{
                    left: (start / scale) * 100 + "%",
                    width: (width / scale) * 100 + "%",
                  }}
                />
              )}
            </span>
            <span className="laneStatus">
              {t.status === "done" && start != null ? duration(width) : info}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function Feedback({
  task,
  chat,
  disabled,
  onChange,
  notice,
}: {
  task: Task;
  chat: string;
  disabled: boolean;
  onChange: (v: number) => void;
  notice: (s: string) => void;
}) {
  const [sending, send] = useState(false);
  async function rate(value: number) {
    send(true);
    try {
      const res = await api("chats/" + chat + "/feedback", {
        execution: task.execution,
        rating: task.rating === value ? 0 : value,
      });
      onChange(res.rating);
    } catch (e) {
      notice((e as Error).message);
    } finally {
      send(false);
    }
  }
  return (
    <div
      className="feedback"
      role="group"
      aria-label={"评价 " + task.name + " 的回答"}
    >
      {[1, -1].map((value) => {
        const I = value === 1 ? ThumbsUp : ThumbsDown;
        const label = value === 1 ? "有帮助" : "没帮助";
        return (
          <button
            className="bare"
            key={value}
            disabled={sending || disabled}
            aria-pressed={task.rating === value}
            title={task.rating === value ? "撤销评价" : label}
            onClick={() => rate(value)}
          >
            <I size={15} />
            {label}
          </button>
        );
      })}
    </div>
  );
}
