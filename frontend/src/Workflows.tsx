import { useEffect, useState } from "react";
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
import { Modal, Pick, api, type Agent } from "./core";

type Draft = { text: string; agent: string; multi: boolean };
export type Job = Draft & {
  id: string;
  after?: string[];
  status?: "pending" | "running" | "failed" | "interrupted";
  chat?: string;
};
type Template = Job & { title: string };
type Workflow = { id: string; title: string; jobs: Job[] };
const workflowKey = "omni.workflows.1";
function newNode(): Job {
  return {
    id: crypto.randomUUID(),
    text: "",
    agent: "",
    multi: false,
    after: [],
  };
}

function Designer({
  initial,
  pool,
  warning,
  close,
  save,
}: {
  initial: Workflow;
  pool: Agent[];
  warning: string;
  close: () => void;
  save: (w: Workflow) => void;
}) {
  const [title, rename] = useState(initial.title);
  const [jobs, setJobs] = useState<Job[]>(() => {
    const nodes: Job[] = [];
    for (const j of initial.jobs) {
      const after = nodes
        .filter((n) => j.after?.includes(n.id))
        .map((n) => n.id);
      nodes.push({
        ...j,
        id:
          j.id && !nodes.some((n) => n.id === j.id)
            ? j.id
            : crypto.randomUUID(),
        after,
      });
    }
    return nodes.length ? nodes : [newNode()];
  });
  const [active, select] = useState(0),
    [linking, link] = useState(false);
  const item = jobs[active];
  function patch(change: Partial<Job>) {
    setJobs(jobs.map((job, i) => (i === active ? { ...job, ...change } : job)));
  }
  function toggle(i: number) {
    if (i >= active) return;
    const after = new Set(item.after);
    const key = jobs[i].id;
    if (after.has(key)) after.delete(key);
    else after.add(key);
    patch({ after: jobs.filter((j) => after.has(j.id)).map((j) => j.id) });
  }
  function remove() {
    if (
      jobs.some((j) => j.after?.includes(item.id)) &&
      !confirm("删除该任务并解除相关依赖？")
    )
      return;
    setJobs(
      jobs
        .filter((j) => j !== item)
        .map((j) => ({ ...j, after: j.after?.filter((k) => k !== item.id) })),
    );
    select(Math.max(0, active - 1));
    link(false);
  }
  const invalid = jobs.findIndex(
    (j) =>
      !j.text.trim() ||
      j.text.length > 60000 ||
      (j.agent && !pool.some((a) => a.id === j.agent)),
  );
  return (
    <Modal title="工作流编辑器" close={close}>
      <label>
        工作流名称
        <input
          maxLength={45}
          value={title}
          onChange={(e) => rename(e.target.value)}
          placeholder="给这组任务命名"
        />
      </label>
      <div className="flowDesigner">
        <div>
          <div className="queueTitle">
            <strong>{jobs.length} 项任务</strong>
            <button
              disabled={!active}
              aria-pressed={linking}
              onClick={() => link(!linking)}
            >
              {linking ? "完成连线" : "连接前置任务"}
            </button>
            <button
              disabled={jobs.length >= 50}
              onClick={() => {
                setJobs([...jobs, newNode()]);
                select(jobs.length);
                link(false);
              }}
            >
              添加节点
            </button>
          </div>
          <Dependencies
            jobs={jobs}
            active={active}
            onNode={(i) => (linking ? toggle(i) : select(i))}
          />
          <small>
            {linking
              ? "点选序号更小的节点作为前置任务，再点一次可解除连线。"
              : "点击节点编辑。箭头表示执行顺序，任务之间不传递答案。"}
          </small>
        </div>
        <div className="nodeEditor">
          <header>
            <strong>任务 #{active + 1}</strong>
            <button
              disabled={jobs.length === 1}
              className="link"
              onClick={remove}
            >
              删除节点
            </button>
          </header>
          <textarea
            aria-label="节点任务"
            maxLength={60000}
            value={item.text}
            rows={4}
            placeholder="输入独立的任务内容"
            onChange={(e) => patch({ text: e.target.value })}
          />
          <Pick
            label="节点执行者"
            list={pool}
            id={item.agent}
            set={(agent) => patch({ agent, multi: false })}
            placeholder={item.multi ? "自动拆分" : "跟随路由"}
          />
          <label>
            <input
              type="checkbox"
              checked={item.multi}
              onChange={(e) => patch({ multi: e.target.checked, agent: "" })}
            />
            多任务拆分
          </label>
          {active > 0 && (
            <div>
              <strong>前置任务</strong>
              <div className="flowParents">
                {jobs.slice(0, active).map((j, i) => (
                  <button
                    key={j.id}
                    title={j.text}
                    aria-pressed={!!item.after?.includes(j.id)}
                    onClick={() => toggle(i)}
                  >
                    #{i + 1}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      {invalid !== -1 && (
        <small>请检查任务 #{invalid + 1} 的内容和执行者。</small>
      )}
      {warning && <p className="error">{warning}</p>}
      <footer>
        <button onClick={close}>取消</button>
        <button
          className="primary"
          disabled={!title.trim() || invalid !== -1}
          onClick={() => save({ id: initial.id, title: title.trim(), jobs })}
        >
          保存工作流
        </button>
      </footer>
    </Modal>
  );
}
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
  const [doc, set] = useState<{ version: string; items: Job[] }>({
    version: "",
    items: [],
  });
  const { items, version } = doc;
  const [saving, wait] = useState(false);
  const [error, fail] = useState("");
  const [playing, play] = useState(false);
  const [panel, open] = useState<"queue" | "templates" | null>(null);
  const running = items.some((t) => t.status === "running");
  const ready = items.find((t) => t.status === "pending" && !t.after?.length);
  const count = items.filter((t) => t.status === "pending").length;
  async function reload() {
    try {
      let next = await api("queue");
      const legacy = read<Job>(sessionStorage, queueKey);
      if (next.version === "0" && legacy.length) {
        next = await api("queue", { items: legacy, version: "0" }, "PUT");
        sessionStorage.removeItem(queueKey);
      }
      fail("");
      set(next);
      if (
        !next.items.some(
          (row: Job) => row.status === "pending" && !row.after?.length,
        )
      )
        play(false);
    } catch (e) {
      fail((e as Error).message);
      play(false);
    }
  }
  useEffect(() => {
    reload();
  }, []);
  useEffect(() => {
    if (!running || playing) return;
    const timer = window.setInterval(reload, 2500);
    return () => clearInterval(timer);
  }, [running, playing]);
  async function update(rows: Job[], retry = "") {
    if (saving || running || !version) return false;
    wait(true);
    try {
      const next = await api("queue", { version, items: rows, retry }, "PUT");
      set(next);
      fail("");
      return true;
    } catch (e) {
      play(false);
      fail((e as Error).message);
      open("queue");
      return false;
    } finally {
      wait(false);
    }
  }
  return {
    items,
    playing,
    play,
    panel,
    open,
    update,
    reload,
    version,
    count,
    ready,
    running,
    saving,
    error,
  };
}

function Dependencies({
  jobs,
  active,
  onNode,
}: {
  jobs: Job[];
  active?: number;
  onNode?: (i: number) => void;
}) {
  if (!onNode && !jobs.some((j) => j.after?.length)) return null;
  const points = new Map<string, { x: number; y: number }>();
  const slots = new Map<number, number>();
  for (const j of jobs) {
    const parents = (j.after || []).map((k) => points.get(k)!);
    const x = parents.length ? Math.max(...parents.map((p) => p.x)) + 144 : 8;
    const y = slots.get(x) ?? 8;
    slots.set(x, y + 42);
    points.set(j.id, { x, y });
  }
  const width = Math.max(...slots.keys()) + 122,
    height = Math.max(...slots.values());
  return (
    <div className="dependencyMap">
      <svg
        width={width}
        height={height}
        role={onNode ? "group" : "img"}
        aria-label="任务依赖图，箭头指向后续任务"
      >
        <defs>
          <marker
            id="tip"
            markerWidth="6"
            markerHeight="6"
            refX="5"
            refY="3"
            orient="auto"
          >
            <path d="M0 0 L6 3 L0 6Z" fill="var(--accent)" />
          </marker>
        </defs>
        {jobs.map((j) =>
          (j.after || []).map((key) => {
            const a = points.get(key)!,
              b = points.get(j.id)!;
            return (
              <path
                key={key + j.id}
                d={`M${a.x + 112} ${a.y + 16} C${a.x + 132} ${a.y + 16} ${b.x - 20} ${b.y + 16} ${b.x - 2} ${b.y + 16}`}
                stroke="var(--accent)"
                fill="none"
                strokeWidth="1.5"
                markerEnd="url(#tip)"
              />
            );
          }),
        )}
        {jobs.map((j, i) => {
          const p = points.get(j.id)!;
          const color = ["failed", "interrupted"].includes(j.status || "")
            ? "var(--red)"
            : "var(--accent)";
          return (
            <g
              key={j.id}
              transform={`translate(${p.x},${p.y})`}
              role={onNode ? "button" : undefined}
              tabIndex={onNode ? 0 : undefined}
              aria-label={onNode ? "任务节点 " + (i + 1) : undefined}
              aria-pressed={onNode ? active === i : undefined}
              onClick={() => onNode?.(i)}
              onKeyDown={(e) => {
                if (onNode && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  onNode(i);
                }
              }}
            >
              <title>{j.text.slice(0, 140)}</title>
              <rect
                width={112}
                height={32}
                rx="8"
                fill={active === i ? "var(--tint)" : "var(--base)"}
                strokeWidth={active === i ? 2.5 : 1}
                stroke={color}
              />
              <text x={7} y={20} fontSize="12" fill={color}>
                #{i + 1}
              </text>
              <text x={34} y={20} fontSize="12" fill="var(--text)">
                {Array.from(j.text.trim()).slice(0, 5).join("")}
                {j.text.length > 5 ? "…" : ""}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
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
  const [editingFlow, design] = useState<Workflow>();
  const [flowName, rename] = useState("");
  const [warning, warn] = useState("");
  function saveFlows(rows: Workflow[]) {
    try {
      localStorage.setItem(workflowKey, JSON.stringify(rows));
      library(rows);
      design(undefined);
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
  const update = q.update;
  const locked = q.saving || busy || q.running || q.playing;
  async function add() {
    if (!ready || attached || busy) return;
    if (q.items.length >= 50) return notice("队列最多可等待 50 项任务");
    if (await update([...q.items, { ...clean, id: crypto.randomUUID() }])) {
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
    else if (q.ready && !busy) {
      q.open(null);
      q.play(true);
    }
  }
  const toggle = (
    <button
      className={q.panel === "queue" ? "primary" : "bare"}
      disabled={!q.playing && (locked || !q.ready)}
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
        队列{q.count ? " · " + q.count : ""}
      </button>
      {!!q.count && toggle}
      {!!(q.items.length - q.count) && (
        <button className="bare recovery" onClick={() => q.open("queue")}>
          {q.running ? "执行中" : "待处理"} · {q.items.length - q.count}
        </button>
      )}
      {ready && !attached && !busy && (
        <button
          className="bare enqueue"
          disabled={locked || !q.version}
          onClick={add}
        >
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
      {q.panel === "queue" && editingFlow && (
        <Designer
          initial={editingFlow}
          pool={pool}
          warning={warning}
          close={() => {
            design(undefined);
            warn("");
          }}
          save={(value) => {
            if (flows.some((f) => f.id !== value.id && f.title === value.title))
              return warn("名称已使用，请换一个名称");
            saveFlows([value, ...flows.filter((f) => f.id !== value.id)]);
          }}
        />
      )}
      {q.panel === "queue" && !editingFlow && (
        <Modal title="任务队列" close={() => q.open(null)}>
          <p>
            每项文本任务在独立新对话中按顺序执行，使用执行时的路由设置。需要确认时会停下来等你选择。暂停不打断已经发出的请求。
          </p>
          <small>
            文本任务保存在本机，重新打开后手动开始。前置任务只控制执行顺序，不共享回答。项目和附件请单独发送。
          </small>
          <div className="queueTitle">
            <strong>执行依赖</strong>
            <button
              className="link"
              disabled={locked}
              onClick={() => {
                warn("");
                design({
                  id: crypto.randomUUID(),
                  title: "",
                  jobs: [newNode()],
                });
              }}
            >
              绘制工作流
            </button>
            <button
              className="link"
              disabled={q.saving || busy || q.playing}
              onClick={q.reload}
            >
              重新载入
            </button>
          </div>
          {q.error && <p className="error">{q.error}</p>}
          <Dependencies jobs={q.items} />
          {!q.items.length && <p>在输入框写好任务，点击「加入队列」。</p>}
          {q.items.map((t, i) => (
            <div className={"jobRow dependency " + t.status} key={t.id}>
              <div className="jobIndex">{i + 1}</div>
              <div className="jobText">
                <strong>
                  {mode(t)} ·{" "}
                  {t.status === "running"
                    ? "执行中"
                    : t.status === "failed"
                      ? "执行失败"
                      : t.status === "interrupted"
                        ? "结果未确认"
                        : t.after?.length
                          ? "等待前置任务"
                          : "可执行"}
                </strong>
                <small>{t.text}</small>
                {!!i && (
                  <details>
                    <summary>
                      {t.after?.length
                        ? "等待 " +
                          t.after
                            .map(
                              (id) =>
                                "#" +
                                (q.items.findIndex((x) => x.id === id) + 1),
                            )
                            .join("、") +
                          " → #" +
                          (i + 1)
                        : "设置前置任务"}
                    </summary>
                    {q.items.slice(0, i).map((prior, n) => (
                      <label key={prior.id}>
                        <input
                          type="checkbox"
                          aria-label={"任务 " + (i + 1) + " 等待 " + (n + 1)}
                          disabled={locked}
                          checked={!!t.after?.includes(prior.id)}
                          onChange={(e) =>
                            update(
                              q.items.map((row) =>
                                row.id !== t.id
                                  ? row
                                  : {
                                      ...row,
                                      after: e.target.checked
                                        ? [...(t.after || []), prior.id]
                                        : t.after?.filter(
                                            (k) => k !== prior.id,
                                          ),
                                    },
                              ),
                            )
                          }
                        />
                        #{n + 1} {prior.text.slice(0, 50)}
                      </label>
                    ))}
                  </details>
                )}
                {(t.status === "failed" || t.status === "interrupted") && (
                  <>
                    <small>请先核对历史会话，重试可能再次计费。</small>
                    <button
                      className="link"
                      disabled={locked}
                      onClick={() => {
                        if (
                          confirm("确认重新排入此任务？再次执行可能产生费用。")
                        )
                          q.update(q.items, t.id);
                      }}
                    >
                      重新排入
                    </button>
                  </>
                )}
              </div>
              <button
                className="bare"
                disabled={!i || locked || t.after?.includes(q.items[i - 1]?.id)}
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
                disabled={
                  locked || q.items.some((row) => row.after?.includes(t.id))
                }
                title={
                  q.items.some((row) => row.after?.includes(t.id))
                    ? "请先解除下游依赖"
                    : "移除任务"
                }
                aria-label={"移除任务 " + (i + 1)}
                onClick={() => update(q.items.filter((x) => x.id !== t.id))}
              >
                <Trash2 />
              </button>
            </div>
          ))}
          {!locked && !!q.items.length && (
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
                      jobs: q.items.map(
                        ({ id, text, multi, agent, after }) => ({
                          id,
                          text,
                          multi,
                          agent,
                          after,
                        }),
                      ),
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
                    disabled={locked}
                    className="bare"
                    aria-label={"编辑工作流 " + f.title}
                    onClick={() => {
                      warn("");
                      design(f);
                    }}
                  >
                    <PencilLine />
                  </button>
                  <button
                    disabled={locked}
                    aria-label={"载入工作流 " + f.title}
                    onClick={async () => {
                      if (f.jobs.length + q.items.length > 50)
                        return warn("等待任务合计不能超过 50 项");
                      if (
                        f.jobs.some(
                          (t) => t.agent && !pool.some((a) => a.id === t.agent),
                        )
                      )
                        return warn("工作流中的指定模型已移出调度名单");
                      const keys = new Map(
                        f.jobs.map((t) => [t.id, crypto.randomUUID()]),
                      );
                      if (
                        await update([
                          ...q.items,
                          ...f.jobs.map((t) => ({
                            ...t,
                            id: keys.get(t.id)!,
                            after: t.after?.map((k) => keys.get(k) || ""),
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
