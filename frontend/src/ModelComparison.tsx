import { useState } from "react";
import "./ModelComparison.css";

type Metrics = {
  samples: number;
  successes: number;
  failures: number;
  cancelled: number;
  attempts: number;
  successRate: number | null;
  timed: number;
  seconds: number | null;
  cost: number | null;
  missingCost: number;
};

type Connection = {
  id: string;
  name: string;
  model: string;
  revision: string | null;
  price: number | null;
};

export type ComparisonReport = {
  agents: Connection[];
  windows: {
    limit: number;
    scanned: number;
    byRole: Record<string, Partial<Record<string, Metrics>>>;
  }[];
  empty: Metrics;
};

function dollars(value: number) {
  return "$" + Number(value.toPrecision(7));
}

function ComparisonRow({
  agent,
  stats,
}: {
  agent: Connection;
  stats: Metrics;
}) {
  const { revision, price } = agent;
  const { seconds, successRate, cost } = stats;
  return (
    <tr>
      <th scope="row">
        {agent.name}
        {agent.model && <small>{agent.model}</small>}
        <small title={revision ?? undefined}>
          {revision ? "修订 " + revision.slice(0, 8) : "无修订号"}
        </small>
      </th>
      <td className="mcSamples" data-label="样本数">
        {stats.samples ? stats.samples + " 次" : "暂无样本"}
        <small>
          失败 {stats.failures} · 取消 {stats.cancelled}
        </small>
      </td>
      <td data-label="成功率">
        <strong>
          {successRate == null
            ? "—"
            : Number((successRate * 100).toFixed(1)) + "%"}
        </strong>
        <small>
          {stats.attempts
            ? stats.successes + " / " + stats.attempts
            : "未取消 0 次"}
        </small>
      </td>
      <td data-label="成功耗时中位数">
        {seconds == null
          ? "—"
          : seconds.toLocaleString("zh-CN", { maximumFractionDigits: 4 }) +
            " 秒"}
        <small>{stats.timed} 次计时</small>
      </td>
      <td data-label="已知估算费用">
        {cost == null ? (stats.samples ? "未知" : "—") : dollars(cost)}
        <small>{stats.missingCost} 次未知</small>
      </td>
      <td data-label="参考单价">
        {price == null ? "无可比单价" : dollars(price)}
      </td>
    </tr>
  );
}

export function ModelComparison({ report }: { report: ComparisonReport }) {
  const { agents, windows, empty } = report;
  const [limit, setLimit] = useState(1000);
  const [role, setRole] = useState("执行");
  const [selection, setSelection] = useState<Set<string> | null>(null);
  const current = windows.find((w) => w.limit === limit) ?? windows.at(-1);
  if (!current || !agents.length) return null;
  const selected = agents.filter((a) => !selection || selection.has(a.id));
  const stats = current.byRole[role];

  return (
    <section className="modelComparison" aria-label="模型对比">
      <div className="mcFilters">
        <h3>模型对比</h3>
        <label>
          统计窗口
          <select
            value={current.limit}
            onChange={(e) => setLimit(Number(e.target.value))}
          >
            {windows.map((w) => (
              <option key={w.limit} value={w.limit}>
                最近 {w.limit.toLocaleString("zh-CN")} 条日志
              </option>
            ))}
          </select>
        </label>
        <label>
          用途
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            {Object.keys(current.byRole).map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="mcActions">
        <small role="status">
          共 {current.scanned} 条日志，已选 {selected.length} / {agents.length}{" "}
          个连接
        </small>
        <button
          type="button"
          className="link"
          disabled={selected.length === agents.length}
          onClick={() => setSelection(null)}
        >
          全选
        </button>
        <button
          type="button"
          className="link"
          disabled={!selected.length}
          onClick={() => setSelection(new Set())}
        >
          清空
        </button>
      </div>
      <div className="mcChoices" role="group" aria-label="选择对比连接">
        {agents.map((a) => (
          <label key={a.id}>
            <input
              type="checkbox"
              checked={!selection || selection.has(a.id)}
              onChange={(e) => {
                const next = new Set(selected.map((item) => item.id));
                if (e.target.checked) next.add(a.id);
                else next.delete(a.id);
                setSelection(next);
              }}
            />
            {a.name}
          </label>
        ))}
      </div>
      {selected.length ? (
        <>
          <table aria-label={role + "表现对比"}>
            <thead>
              <tr>
                <th scope="col">连接与版本</th>
                <th scope="col">样本数</th>
                <th scope="col">成功率</th>
                <th scope="col">成功耗时中位数</th>
                <th scope="col">已知估算费用</th>
                <th scope="col">参考单价</th>
              </tr>
            </thead>
            <tbody>
              {selected.map((a) => (
                <ComparisonRow
                  key={a.id}
                  agent={a}
                  stats={stats[a.id] ?? empty}
                />
              ))}
            </tbody>
          </table>
          <small>
            成功率按成功次数除以未取消次数计算。估算费用累计日志中的已知金额，含失败和取消。参考单价按输入、输出各
            1,000 Token 计算，金额均为美元。
          </small>
          <details>
            <summary>对比、自动选模和月度预算有什么区别？</summary>
            <small>
              对比先截取全局日志，再按当前连接版本和用途筛选，排除健康检查。测试只含能关联到该版本的手动测试。中位数仅使用有耗时记录的成功请求。
            </small>
            <small>
              自动选模从最近 1,000 条日志中为每个连接取最多 30
              次未取消执行。预算汇总本机自然月的完整日志。这里的筛选不影响选模和预算。
            </small>
          </details>
        </>
      ) : (
        <p>勾选连接以对比同一窗口内的表现。</p>
      )}
    </section>
  );
}
