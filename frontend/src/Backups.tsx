import { useEffect, useState, useRef } from "react";
import { Download, Upload, Archive, History } from "lucide-react";
import { api, Modal, type Agent, type Settings, type State } from "./core";
type Config = {
  format: string;
  settings: Settings;
  links: (Pick<Agent, "id" | "name" | "provider" | "kind" | "model"> & {
    protocol?: string | null;
  })[];
};
type ArchiveData = {
  current: Config;
  history: { id: string; at: number; config: Config }[];
};
export function Backups({
  protocols,
  agents,
  apply,
  notice,
}: {
  protocols: State["protocols"];
  agents: Agent[];
  apply: (s: Settings) => void;
  notice: (x: string) => void;
}) {
  const [data, set] = useState<ArchiveData>(),
    [config, show] = useState<Config>(),
    [mapping, map] = useState<Record<string, string>>({}),
    [error, fail] = useState(""),
    [pending, wait] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  async function reload() {
    try {
      set(await api("config"));
    } catch (e) {
      fail((e as Error).message);
    }
  }
  useEffect(() => {
    reload();
  }, []);
  async function create() {
    wait(true);
    try {
      await api("config/backup", {});
      await reload();
      notice("已备份保存的路由配置");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  function download(item: Config) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify(item, null, 2)], { type: "application/json" }),
    );
    link.download =
      "OmniRoute-routes-" + new Date().toISOString().slice(0, 10) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1500);
  }
  function preview(item: Config) {
    fail("");
    show(item);
    map(
      Object.fromEntries(
        item.links.map((l) => [
          l.id,
          agents.find(
            (a) =>
              a.id === l.id &&
              a.kind === l.kind &&
              a.provider === l.provider &&
              a.protocol === l.protocol &&
              a.model === l.model,
          )?.id || "",
        ]),
      ),
    );
  }
  async function load(f: File) {
    try {
      if (f.size > 1500000) throw Error("配置文件超过 1.5 MB");
      const raw = JSON.parse(await f.text());
      if (!raw || raw.format !== "OmniRoute.routes.1")
        throw Error("请使用 OmniRoute 导出的路由配置");
      preview(await api("config/inspect", raw));
    } catch (e) {
      fail((e as Error).message);
    }
  }
  async function stage() {
    wait(true);
    try {
      const settings = await api("config/preview", { config, mapping });
      apply(settings);
      show(undefined);
      notice("已载入草稿。核对后点击保存配置生效");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <section>
      <h3>路由备份与迁移</h3>
      <p>
        导出已保存的路由规则、角色和调度偏好，不含密钥、服务地址、连接权限或对话。保存变更前自动备份，保留最近
        10 份。
      </p>
      <div className="configButtons">
        <button disabled={!data || pending} onClick={create}>
          <Archive />
          立即备份
        </button>
        <button disabled={!data} onClick={() => download(data!.current)}>
          <Download />
          导出配置
        </button>
        <input
          ref={file}
          hidden
          aria-label="配置文件"
          type="file"
          accept=".json"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) load(f);
            e.target.value = "";
          }}
        />
        <button onClick={() => file.current?.click()}>
          <Upload />
          导入配置
        </button>
      </div>
      {!config && error && <p className="error">{error}</p>}
      {!!data?.history.length && (
        <details className="backupHistory">
          <summary>本机备份 · {data.history.length} 份</summary>
          {data.history.map((row) => (
            <div key={row.id} className="row">
              <div>
                {new Date(row.at * 1000).toLocaleString()}
                <small>
                  {row.config.settings.smart ? "智能路由" : "本地规则"} ·{" "}
                  {row.config.settings.pool.length} 个执行者
                </small>
              </div>
              <button onClick={() => preview(row.config)}>
                <History />
                预览恢复
              </button>
            </div>
          ))}
        </details>
      )}
      {config && (
        <Modal
          title="核对路由配置"
          close={() => {
            show(undefined);
            fail("");
          }}
        >
          <p>
            {config.settings.smart ? "LLM 智能路由" : "本地规则"} ·{" "}
            {config.settings.rules.length} 条规则 · 共享最近{" "}
            {config.settings.history} 轮历史
          </p>
          <small>
            为每条引用指定已测试保存的同类连接。不会创建连接或修改工具权限。载入会替换未保存的路由草稿，点击「保存配置」后才会生效。
          </small>
          {config.links.map((l) => (
            <div key={l.id} className="row">
              <div>
                <strong>{l.name}</strong>
                <small>
                  {l.provider} · {l.model} ·{" "}
                  {l.protocol
                    ? protocols[l.protocol]?.label
                    : "旧备份，请手动确认协议"}
                </small>
              </div>
              <select
                aria-label={"映射 " + l.name}
                value={mapping[l.id] || ""}
                onChange={(e) => map({ ...mapping, [l.id]: e.target.value })}
              >
                <option value="">选择本机连接</option>
                {agents
                  .filter(
                    (a) =>
                      a.kind === l.kind &&
                      (!l.protocol || l.protocol === a.protocol),
                  )
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} · {a.provider} · {protocols[a.protocol].label}
                    </option>
                  ))}
              </select>
            </div>
          ))}
          {error && <p className="error">{error}</p>}
          <footer>
            <button
              onClick={() => {
                show(undefined);
                fail("");
              }}
            >
              取消
            </button>
            <button
              className="primary"
              disabled={pending || config.links.some((l) => !mapping[l.id])}
              onClick={stage}
            >
              载入草稿
            </button>
          </footer>
        </Modal>
      )}
    </section>
  );
}
