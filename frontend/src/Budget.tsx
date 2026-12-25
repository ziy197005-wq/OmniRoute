import type { State, Settings } from "./core";
import { Toggle } from "./core";

export function Budget({
  state,
  draft,
  patch,
}: {
  state: State;
  draft?: Settings;
  patch?: (s: Partial<Settings>) => void;
}) {
  const b = state.budget,
    s = draft ?? state.settings;
  const metrics = [
    {
      key: "tokenBudget",
      label: "Token",
      value: b.tokens,
      display: b.tokens.toLocaleString(),
      step: 1,
    },
    {
      key: "usdBudget",
      label: "费用（美元）",
      value: b.cost,
      display:
        "$" + b.cost.toLocaleString("en-US", { maximumFractionDigits: 8 }),
      step: "any",
    },
  ] as const;
  return (
    <section className="limits">
      <h3>{b.month} 用量与预算</h3>
      {metrics.map((m) => {
        const limit = s[m.key],
          percent = limit ? (m.value / limit) * 100 : 0;
        return (
          <div className="row" key={m.key}>
            <div className="grow">
              <strong>{m.label}</strong>
              <small>
                {m.display}
                {limit
                  ? " / " +
                    limit.toLocaleString("en-US", {
                      maximumFractionDigits: 8,
                    }) +
                    " · " +
                    Math.floor(percent) +
                    "%"
                  : " · 未设限额"}
              </small>
              {!!limit && (
                <progress
                  aria-label={m.label + " 预算使用率"}
                  className={percent >= 80 ? "near" : ""}
                  value={Math.min(100, percent)}
                  max={100}
                />
              )}
            </div>
            {patch && (
              <input
                type="number"
                aria-label={"每月" + m.label + "预算"}
                min={0}
                step={m.step}
                value={limit || ""}
                placeholder="不限"
                onChange={(e) => patch({ [m.key]: Number(e.target.value) })}
              />
            )}
          </div>
        );
      })}
      <small>
        按本机自然月统计，包含连接测试。{b.missingTokens} 次用量不全，
        {b.missingCost} 次费用未知，仅累计已知值。
      </small>
      {patch ? (
        <>
          <Toggle
            label="达到预算后暂停新请求"
            on={s.stopBudget}
            change={() => patch({ stopBudget: !s.stopBudget })}
            desc="任一预算达到 80% 时提醒。填 0 或留空表示不限。"
          />
          <small>
            保存后生效。不会中断在途请求或阻止连接测试。并行调用和缺失用量可能导致实际支出超出预算。
          </small>
        </>
      ) : (
        <small>可在高级设置调整限额。</small>
      )}
    </section>
  );
}
export function BudgetAlert({ state }: { state: State }) {
  const b = state.budget,
    s = state.settings;
  if (!b.warning) return null;
  const limits = [
    s.tokenBudget && b.tokens / s.tokenBudget >= (b.reached ? 1 : 0.8)
      ? "Token"
      : "",
    s.usdBudget && b.cost / s.usdBudget >= (b.reached ? 1 : 0.8) ? "费用" : "",
  ].filter(Boolean);
  return (
    <div className="budgetAlert" role="status">
      本月{limits.join("和")}预算{b.reached ? "已达限额" : "已用至少 80%"}。
      {b.blocked
        ? "已暂停新请求，请在高级设置调整预算。"
        : "可在调用与费用中核对。"}
    </div>
  );
}
