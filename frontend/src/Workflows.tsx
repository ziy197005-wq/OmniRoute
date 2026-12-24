import { useState } from "react";
import {
  ArrowUp,
  BookmarkPlus,
  ListPlus,
  Play,
  Pause,
  LayoutTemplate,
  ListOrdered,
  Trash2,
  PencilLine,
} from "lucide-react";
import { Modal, type Agent } from "./core";

type Draft = { text: string; agent: string; multi: boolean };
export type Job = Draft & { id: string };
type Template = Job & { title: string };
type Workflow = { id: string; title: string; jobs: Job[] };
const workflowKey = "omni.workflows.1";
function loadWorkflows(): Workflow[] {
  try {
    const rows = JSON.parse(localStorage.getItem(workflowKey) || "[]");
    if (Array.isArray(rows))
      return rows.filter(
        (w) =>
          typeof w?.title === "string" &&
          Array.isArray(w.jobs) &&
          w.jobs.every(
            (j: Job) =>
              typeof j?.text === "string" &&
              typeof j.agent === "string" &&
              typeof j.multi === "boolean",
          ),
      );
  } catch {}
  return [];
}
const builtins: Template[] = [
  {
    id: "review",
    title: "代码审查",
    agent: "",
    multi: false,
    text: "审查本次授权的代码。按影响排序列出问题、所在文件和修复建议，补充需要覆盖的测试。",
  },
  {
    id: "brief",
    title: "会议纪要",
    agent: "",
    multi: false,
    text: "将下面的记录整理为会议结论、待办事项和未决问题。负责人或时间未知时标注待确认。\n\n",
  },
  {
    id: "research",
    title: "多角度评估",
    agent: "",
    multi: true,
    text: "请分别从用户需求、技术可行性和实施风险三个角度独立评估以下方案，每个角度列出证据和建议。\n\n",
  },
  {
    id: "writing",
    title: "文案与标题",
    agent: "",
    multi: true,
    text: "请根据同一份素材，独立生成三条标题、一个简短摘要和一段适合社交媒体的文案。\n\n",
  },
];
const queueKey = "omni.queue.1",
  templateKey = "omni.templates.1";
function read<T extends Job>(storage: Storage, key: string): T[] {
  try {
    const rows = JSON.parse(storage.getItem(key) || "[]");
    if (Array.isArray(rows))
      return rows.filter(
        (t) =>
          t &&
          typeof t.id === "string" &&
          typeof t.text === "string" &&
          typeof t.multi === "boolean" &&
          typeof t.agent === "string",
      );
  } catch {}
  return [];
}
export function useQueue() {
  const [items, set] = useState(() => read<Job>(sessionStorage, queueKey));
  const [playing, play] = useState(false);
  const [panel, open] = useState<"queue" | "templates" | null>(null);
  function update(rows: Job[]) {
    sessionStorage.setItem(queueKey, JSON.stringify(rows));
    set(rows);
    if (!rows.length) play(false);
  }
  return { items, playing, play, panel, open, update };
}

export function Workflows({
  queue: q,
  draft,
  fill,
  clear,
  attached,
  busy,
  pool,
  notice,
}: {
  queue: ReturnType<typeof useQueue>;
  draft: Draft;
  fill: (d: Draft) => void;
  clear: () => void;
  attached: boolean;
  busy: boolean;
  pool: Agent[];
  notice: (s: string) => void;
}) {
  const [templates, setTemplates] = useState(() =>
    read<Template>(localStorage, templateKey),
  );
  const [title, name] = useState("");
  const [editing, edit] = useState<Template>();
  const [flows, library] = useState(loadWorkflows);
  const [flowName, rename] = useState("");
  const [warning, warn] = useState("");
  function saveFlows(rows: Workflow[]) {
    try {
      localStorage.setItem(workflowKey, JSON.stringify(rows));
      library(rows);
      rename("");
      warn("");
    } catch {
      warn("浏览器存储空间不足，无法保存工作流");
    }
  }
  const clean = { ...draft, agent: draft.multi ? "" : draft.agent };
  const ready = !!draft.text.trim() && draft.text.length <= 60000;
  function save(rows: Template[]) {
    try {
      localStorage.setItem(templateKey, JSON.stringify(rows));
      setTemplates(rows);
      name("");
      edit(undefined);
    } catch {
      notice("浏览器存储空间不足，无法保存模板");
    }
  }
  function update(rows: Job[]) {
    try {
      q.update(rows);
      return true;
    } catch {
      notice("浏览器存储空间不足，无法更新队列");
      return false;
    }
  }
  function add() {
    if (!ready || attached || busy) return;
    if (q.items.length >= 50) return notice("队列最多可等待 50 项任务");
    if (update([...q.items, { ...clean, id: crypto.randomUUID() }])) {
      clear();
      q.open("queue");
    }
  }
  function mode(row: Draft) {
    return row.multi
      ? "多任务"
      : row.agent
        ? pool.find((a) => a.id === row.agent)?.name || "指定模型已移出名单"
        : "跟随路由";
  }
  function use(t: Template) {
    if (draft.text.trim() && !confirm("替换输入框中的草稿？")) return;
    fill(t);
    q.open(null);
  }
  function start() {
    if (q.playing) q.play(false);
    else if (q.items.length && !busy) {
      q.open(null);
      q.play(true);
    }
  }
  const toggle = (
    <button
      className={q.panel === "queue" ? "primary" : "bare"}
      disabled={!q.playing && (busy || !q.items.length)}
      onClick={start}
    >
      {q.playing ? (
        <>
          <Pause />
          暂停队列
        </>
      ) : (
        <>
          <Play />
          开始队列
        </>
      )}
    </button>
  );
  return (
    <div className="workflowBar">
      <button
        className="bare"
        disabled={busy}
        onClick={() => {
          edit(undefined);
          q.open("templates");
        }}
      >
        <LayoutTemplate />
        任务模板
      </button>
      <button
        className="bare"
        onClick={() => {
          warn("");
          q.open("queue");
        }}
      >
        <ListOrdered />
        队列{q.items.length ? " · " + q.items.length : ""}
      </button>
      {!!q.items.length && toggle}
      {ready && !attached && !busy && (
        <button className="bare enqueue" onClick={add}>
          <ListPlus />
          加入队列
        </button>
      )}
      {q.panel === "templates" && (
        <Modal title="任务模板" close={() => q.open(null)}>
          <small>
            模板只保存文本与选模方式。选用后可以继续编辑，文件需单独授权。
          </small>
          {editing ? (
            <div className="templateEdit">
              <input
                aria-label="编辑模板名称"
                maxLength={45}
                value={editing.title}
                onChange={(e) => edit({ ...editing, title: e.target.value })}
              />
              <textarea
                aria-label="编辑模板内容"
                value={editing.text}
                maxLength={60000}
                onChange={(e) => edit({ ...editing, text: e.target.value })}
              />
              <label>
                <input
                  type="checkbox"
                  checked={editing.multi}
                  onChange={(e) =>
                    edit({ ...editing, agent: "", multi: e.target.checked })
                  }
                />
                多任务
              </label>
              <footer>
                <button onClick={() => edit(undefined)}>返回</button>
                <button
                  className="primary"
                  disabled={!editing.title.trim() || !editing.text.trim()}
                  onClick={() =>
                    save(
                      templates.map((t) => (t.id === editing.id ? editing : t)),
                    )
                  }
                >
                  保存修改
                </button>
              </footer>
            </div>
          ) : (
            <>
              {ready ? (
                <div className="templateSave">
                  <input
                    aria-label="模板名称"
                    placeholder="为当前草稿命名"
                    maxLength={45}
                    value={title}
                    onChange={(e) => name(e.target.value)}
                  />
                  <button
                    disabled={!title.trim()}
                    onClick={() =>
                      save([
                        {
                          ...clean,
                          id: crypto.randomUUID(),
                          title: title.trim(),
                        },
                        ...templates,
                      ])
                    }
                  >
                    <BookmarkPlus />
                    保存模板
                  </button>
                </div>
              ) : (
                <p>在输入框写好任务后，可以在这里保存为模板。</p>
              )}
              {[...templates, ...builtins].map((t) => (
                <div className="jobRow" key={t.id}>
                  <button
                    className="bare jobText"
                    disabled={!!t.agent && !pool.some((a) => a.id === t.agent)}
                    onClick={() => use(t)}
                  >
                    <strong>
                      {t.title} · {mode(t)}
                    </strong>
                    <small>{t.text}</small>
                  </button>
                  {!builtins.includes(t) && (
                    <>
                      <button
                        className="bare"
                        aria-label={"编辑模板 " + t.title}
                        onClick={() => edit(t)}
                      >
                        <PencilLine />
                      </button>
                      <button
                        className="bare"
                        aria-label={"删除模板 " + t.title}
                        onClick={() => {
                          if (confirm("删除这个模板？"))
                            save(templates.filter((x) => x.id !== t.id));
                        }}
                      >
                        <Trash2 />
                      </button>
                    </>
                  )}
                </div>
              ))}
            </>
          )}
        </Modal>
      )}
      {q.panel === "queue" && (
        <Modal title="任务队列" close={() => q.open(null)}>
          <p>
            每项文本任务在独立新对话中按顺序执行，使用执行时的路由设置。需要确认时会停下来等你选择。暂停不打断已经发出的请求。
          </p>
          <small>
            仅保留在当前标签页，刷新后暂停，关闭标签页后可能丢失。项目和附件请单独发送。
          </small>
          {!q.items.length && <p>在输入框写好任务，点击「加入队列」。</p>}
          {q.items.map((t, i) => (
            <div className="jobRow" key={t.id}>
              <div className="jobText">
                <strong>
                  {i + 1}. {mode(t)}
                </strong>
                <small>{t.text}</small>
              </div>
              <button
                className="bare"
                disabled={!i || q.playing || busy}
                aria-label={"上移任务 " + (i + 1)}
                onClick={() => {
                  const rows = [...q.items];
                  [rows[i], rows[i - 1]] = [rows[i - 1], rows[i]];
                  update(rows);
                }}
              >
                <ArrowUp />
              </button>
              <button
                className="bare"
                disabled={q.playing || busy}
                aria-label={"移除任务 " + (i + 1)}
                onClick={() => update(q.items.filter((x) => x.id !== t.id))}
              >
                <Trash2 />
              </button>
            </div>
          ))}
          {!busy && !q.playing && !!q.items.length && (
            <div className="templateSave">
              <input
                aria-label="工作流名称"
                placeholder="为这组任务命名"
                maxLength={45}
                value={flowName}
                onChange={(e) => rename(e.target.value)}
              />
              <button
                disabled={!flowName.trim()}
                onClick={() => {
                  if (flows.some((f) => f.title === flowName.trim()))
                    return warn("名称已使用，请换一个名称");
                  saveFlows([
                    {
                      id: crypto.randomUUID(),
                      title: flowName.trim(),
                      jobs: q.items,
                    },
                    ...flows,
                  ]);
                }}
              >
                保存工作流
              </button>
            </div>
          )}
          {!!flows.length && (
            <>
              <h3>常用工作流</h3>
              <small>
                保存在当前浏览器。载入后任务会追加到队尾，等待你开始。
              </small>
              {flows.map((f) => (
                <div className="jobRow" key={f.id}>
                  <details className="jobText">
                    <summary>
                      {f.title} · {f.jobs.length} 项
                    </summary>
                    {f.jobs.map((job, i) => (
                      <p className="queuedText" key={i}>
                        {i + 1}. {mode(job)} · {job.text}
                      </p>
                    ))}
                  </details>
                  <button
                    disabled={busy || q.playing}
                    aria-label={"载入工作流 " + f.title}
                    onClick={() => {
                      if (f.jobs.length + q.items.length > 50)
                        return warn("等待任务合计不能超过 50 项");
                      if (
                        f.jobs.some(
                          (t) => t.agent && !pool.some((a) => a.id === t.agent),
                        )
                      )
                        return warn("工作流中的指定模型已移出调度名单");
                      if (
                        update([
                          ...q.items,
                          ...f.jobs.map((t) => ({
                            ...t,
                            id: crypto.randomUUID(),
                          })),
                        ])
                      )
                        warn("");
                    }}
                  >
                    载入
                  </button>
                  <button
                    className="bare"
                    aria-label={"删除工作流 " + f.title}
                    onClick={() => {
                      if (confirm("删除这个工作流？"))
                        saveFlows(flows.filter((x) => x.id !== f.id));
                    }}
                  >
                    <Trash2 />
                  </button>
                </div>
              ))}
            </>
          )}
          {warning && <small className="error">{warning}</small>}
          <footer>
            <button onClick={() => q.open(null)}>返回对话</button>
            {toggle}
          </footer>
        </Modal>
      )}
    </div>
  );
}
