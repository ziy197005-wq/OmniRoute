import { useEffect, useRef, useState } from "react";
import { api, type Agent, type State } from "./core";
import "./HealthChecks.css";

const reasons: Record<string, string> = {
  not_listed: "列表未包含此模型 ID",
  auth: "列表访问未获授权",
  rate_limit: "列表请求受限",
  timeout: "列表请求超时",
  network: "无法连接到列表服务",
  budget: "已达预算，本次跳过",
  configuration: "协议或地址不可用",
  invalid_response: "无法读取列表结果",
};

export function useHealthChecks(
  active: boolean,
  initial: State["healthChecks"],
) {
  const [checks, setChecks] = useState(initial);
  const [offline, setOffline] = useState(false);
  const version = useRef(0);
  useEffect(() => {
    version.current++;
    setChecks(initial);
  }, [initial]);

  // One lightweight poll for the whole tab. Never overwrite route drafts.
  useEffect(() => {
    if (!active) return;
    let closed = false;
    let timer: number;
    async function poll() {
      const start = version.current;
      try {
        if (!document.hidden) {
          const next = await api("health-checks");
          if (!closed && start === version.current) {
            setChecks(next);
            setOffline(false);
          }
        }
      } catch {
        if (!closed) setOffline(true);
      } finally {
        if (!closed) timer = window.setTimeout(poll, 5000);
      }
    }
    poll();
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [active]);

  async function update(agent: Agent, minutes: number) {
    const next = await api("agents/" + agent.id + "/health-check", {
      revision: agent.revision ?? null,
      enabled: minutes > 0,
      minutes: minutes || 15,
    });
    version.current++;
    setChecks((prev) => {
      const copy = { ...prev };
      if (next[agent.id]) copy[agent.id] = next[agent.id];
      else delete copy[agent.id];
      return copy;
    });
  }
  return { checks, update, offline };
}

export function HealthHelp({ offline }: { offline: boolean }) {
  return (
    <div className="healthHelp">
      <small>定时检查只查模型列表，不验证推理能力。选择频率后立即生效。</small>
      <details>
        <summary>检查时间、费用与恢复方式</summary>
        <small>
          启用或调整频率后立即检查，每次结束后按所选间隔再查。服务重启时，已到期的连接补查一次。
          最长等待 12
          秒，结果有效一个周期。失败后下次自动重试。停用或编辑连接会清除定时设置和结果。
        </small>
        <small>
          只核对列表中是否有完全一致的模型 ID。别名或不完整的列表可能导致找不到
          ID，结果不影响选模。
          检查不生成文字或图片。列表请求可能占用配额，费用以服务商为准。触发预算拦截时跳过。
        </small>
        <small>
          手动复测会请求非空文本回复，图片生成模型会实际生成一张图。复测不验证图片理解或流式输出，可能计费，不受预算拦截。
          失败记录会影响部分自动排序，直到复测通过或重新测试并保存连接。
        </small>
      </details>
      {offline && <small className="error">定时状态刷新失败，正在重试</small>}
    </div>
  );
}

function stamp(seconds: number) {
  return new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false });
}

export function HealthChecks({
  agent,
  supported,
  checks,
  update,
  notice,
}: {
  agent: Agent;
  supported: boolean;
  notice: (text: string) => void;
} & ReturnType<typeof useHealthChecks>) {
  const [pending, setPending] = useState(false);
  const entry = checks?.[agent.id];
  const row = entry?.revision === (agent.revision ?? null) ? entry : undefined;
  const last = row?.last;
  const fresh = row?.fresh && last && Date.now() < last.expiresAt * 1000;
  async function change(minutes: number) {
    setPending(true);
    try {
      await update(agent, minutes);
      notice(minutes ? "已设置定时列表检查" : "已停用定时列表检查");
    } catch (error) {
      notice((error as Error).message);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="healthCheck">
      {agent.health && (
        <small className={agent.health.ok ? "success" : "error"}>
          {agent.health.ok
            ? "上次测试通过 · " + agent.health.elapsed + " 秒"
            : "上次测试失败 · " + agent.health.error}{" "}
          · {stamp(agent.health.at)}
        </small>
      )}
      {supported || row ? (
        <label>
          定时查列表
          <select
            aria-label={"定时查列表 " + agent.name}
            value={row?.minutes || 0}
            disabled={pending}
            onChange={(event) => change(Number(event.target.value))}
          >
            <option value={0}>关闭</option>
            {[5, 15, 30, 60].map((n) => (
              <option key={n} value={n} disabled={!supported}>
                每 {n} 分钟
              </option>
            ))}
          </select>
        </label>
      ) : (
        <small>此协议不提供模型列表，仅支持手动复测。</small>
      )}
      {row && (
        <small aria-live="polite">
          {last && (
            <span className={fresh && last.status === "failed" ? "error" : ""}>
              {!fresh && "已过期 · "}
              {last.status === "listed"
                ? "列表包含此模型 ID"
                : reasons[last.errorCode || ""] || "列表检查失败"}
              {" · "}
              {stamp(last.at)}
              {" · "}
            </span>
          )}
          {row.nextAt * 1000 <= Date.now()
            ? "等待检查结果"
            : "下次检查 " + stamp(row.nextAt)}
        </small>
      )}
    </div>
  );
}
