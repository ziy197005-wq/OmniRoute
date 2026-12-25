import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Paperclip,
  Waypoints,
  Workflow,
  LoaderCircle,
  Square,
  X,
  RotateCcw,
  FileText,
  ChevronDown,
  FolderOpen,
} from "lucide-react";
import Markdown from "react-markdown";
import { BudgetAlert } from "./Budget";
import remarkGfm from "remark-gfm";
import { Projects, contents, Proposal, targets, Report } from "./workspace";
import { duration, Feedback, Timeline } from "./Performance";
import { Workflows, useQueue, type Job } from "./Workflows";
import {
  Modal,
  Pick,
  api,
  headers,
  modes,
  type State,
  type Turn,
  type Plan,
  type Project,
  type Agent,
  type Chat as Conversation,
} from "./core";
const blank = { picture: "", document: "", filename: "" };
function destination(agent?: Agent) {
  if (!agent) return "未选择接收者";
  if (agent.kind === "codex" || agent.kind === "claude")
    return agent.provider === "Codex + Ollama"
      ? "本机 Codex + Ollama"
      : agent.provider + " · 可能发送至云端";
  try {
    return agent.provider + " · " + new URL(agent.url).host;
  } catch {
    return agent.provider;
  }
}
const statuses: Record<string, string> = {
  running: "执行中",
  done: "已完成",
  waiting: "等待中",
  error: "失败",
  cancelled: "已停止",
};
function Answer({ text }: { text: string }) {
  return (
    <div className="answer">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ href, children }) => (
            <a target="_blank" rel="noopener noreferrer" href={href}>
              {children}
            </a>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
export function Chat({
  state,
  chat,
  setChat,
  busy,
  lock,
  notice,
  refresh,
  configure,
}: {
  state: State;
  chat: Conversation;
  setChat: React.Dispatch<React.SetStateAction<Conversation>>;
  busy: boolean;
  lock: (x: boolean) => void;
  notice: (x: string) => void;
  refresh: () => Promise<State>;
  configure: () => void;
}) {
  const [text, write] = useState(""),
    [agent, pick] = useState(""),
    [multi, toggle] = useState(false),
    [file, attach] = useState(blank),
    [plan, show] = useState<Plan & { queued?: Job }>(),
    [ids, select] = useState<string[]>([]),
    [remember, keep] = useState(false),
    [current, live] = useState<Turn>(),
    [merging, merge] = useState(false);
  const input = useRef<HTMLInputElement>(null),
    follow = useRef(true),
    area = useRef<HTMLDivElement>(null);
  const [directory, browse] = useState(false),
    [project, choose] = useState<Project>();
  const [grants, permit] = useState<number[][]>([]),
    [access, setAccess] = useState<string[]>([]),
    [writers, assign] = useState<Record<number, number>>({}),
    [share, allow] = useState(false);
  const s = state.settings,
    pool = state.agents.filter((a) => s.pool.includes(a.id));
  const queue = useQueue();
  const [paused, pause] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    if (
      !queue.playing ||
      queue.panel ||
      busy ||
      plan ||
      pending.current ||
      queue.running ||
      !queue.ready
    )
      return;
    const job = queue.ready;
    if (!pool.length || (job.agent && !pool.some((a) => a.id === job.agent))) {
      queue.play(false);
      notice("队列已暂停，请检查调度名单或移除失效任务");
      return;
    }
    pending.current = true;
    submit(undefined, job).finally(() => {
      pending.current = false;
    });
  }, [queue.playing, queue.items, queue.panel, busy, plan]);
  function cancelPlan() {
    if (busy) return;
    if (plan?.queued) queue.play(false);
    show(undefined);
  }
  async function toggleDispatch() {
    if (!current) return;
    try {
      const res = await api(
        "dispatch/" + current.id + "/" + (paused ? "resume" : "pause"),
        {},
      );
      pause(res.paused);
    } catch (e) {
      notice((e as Error).message);
    }
  }
  useEffect(() => {
    if (area.current && follow.current)
      area.current.scrollTop = area.current.scrollHeight;
  }, [current, chat.id, chat.turns.length, merging]);
  async function upload(f: File) {
    if (f.size > 5500000) return notice("请选择 5 MB 以内的文件");
    try {
      if (/^image\/(png|jpeg|webp)$/.test(f.type)) {
        const reader = new FileReader();
        reader.onload = () =>
          attach({
            ...blank,
            filename: f.name,
            picture: reader.result as string,
          });
        reader.readAsDataURL(f);
      } else {
        let document = "";
        if (f.name.toLowerCase().endsWith(".pdf")) {
          const fd = new FormData();
          fd.set("file", f);
          document = (await api("pdf", fd)).text;
          notice("PDF 最多提取前 50 页、6 万字符");
        } else document = await f.text();
        if (!document || document.includes("\0") || document.length > 60000)
          throw Error("请选择 6 万字符以内的文本文件");
        attach({ ...blank, filename: f.name, document });
      }
    } catch (e) {
      notice((e as Error).message);
    }
  }
  async function submit(retry?: number, queued?: Job) {
    if (busy || (!queued && !text.trim() && retry == null)) return;
    lock(true);
    keep(false);
    allow(false);
    assign({});
    try {
      const p: Plan & { queued?: Job } = await api(
        "plan",
        queued
          ? {
              text: queued.text,
              agent: queued.agent,
              multi: queued.multi,
              queueId: queued.id,
              queueVersion: queue.version,
            }
          : {
              text: retry == null ? text.trim() : "重试",
              chat: chat.id,
              multi,
              agent,
              project:
                retry == null && project
                  ? { ...project, reports: undefined }
                  : undefined,
              ...(retry == null ? file : blank),
              retry,
            },
      );
      if (queued) p.queued = queued;
      const assigned = p.tasks.map((t) => t.agent);
      permit(p.tasks.map(() => []));
      setAccess(p.tasks.map(() => "off"));
      if (p.confirm || p.resources?.low) {
        show(p);
        select(assigned);
        lock(false);
      } else await run(p, assigned, "", false);
    } catch (e) {
      if (queued) queue.play(false);
      notice((e as Error).message);
      refresh().catch(() => {});
      lock(false);
    }
  }
  async function run(
    p: Plan & { queued?: Job },
    assigned: string[],
    decision = "",
    save = remember,
  ) {
    lock(true);
    pause(false);
    try {
      const grant = p.project
        ? {
            contents: await contents(p.project),
            grants,
            tools: access,
            writers: targets(p.project).map((i) => writers[i]),
            merge: share,
          }
        : undefined;
      show(undefined);
      const r = await fetch("/api/run", {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: p.id,
          agents: assigned,
          decision,
          remember: save,
          grant,
        }),
      });
      if (r.status === 409) {
        show({ ...p, resources: (await r.json()).resources });
        select(assigned);
        return;
      }
      if (!r.ok) throw Error((await r.json()).detail);
      let draft: Turn = {
        ...p,
        tasks: p.tasks.map((t, i) =>
          p.retry != null && p.retry !== i
            ? t
            : {
                ...t,
                agent: assigned[i],
                status: "waiting",
                startMs: null,
                endMs: null,
                output: "",
              },
        ),
        text:
          p.queued?.text ?? (p.retry == null ? text : chat.turns.at(-1)!.text),
        filename: !p.queued && p.retry == null ? file.filename : "",
        summary: "",
        serial: decision === "serial",
      };
      follow.current = true;
      live(draft);
      const stream = r.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "",
        finished = false;
      while (true) {
        const part = await stream.read();
        if (part.done) break;
        buffer += part.value;
        const lines = buffer.split("\n\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          const ev = JSON.parse(line.slice(6));
          if (ev.done) {
            finished = true;
            continue;
          }
          if (ev.merging) {
            merge(true);
            continue;
          }
          draft = {
            ...draft,
            tasks: draft.tasks.map((t, i) =>
              i !== ev.index
                ? t
                : ev.delta
                  ? { ...t, output: (t.output || "") + ev.delta }
                  : { ...t, ...ev },
            ),
          };
          live(draft);
        }
      }
      if (!finished) throw Error("连接中断，请从历史会话检查结果");
      if (p.retry == null && !p.queued) {
        write("");
        pick("");
        toggle(false);
        attach(blank);
        choose(undefined);
      }
      const next: Conversation = await api("chats/" + p.chat);
      setChat(next);
      if (
        p.queued &&
        next.turns.at(-1)?.tasks.some((x) => x.status !== "done")
      ) {
        queue.play(false);
        notice("队列任务未全部完成，请检查本轮结果");
      }
      await refresh();
    } catch (e) {
      if (p.queued) queue.play(false);
      show(undefined);
      notice((e as Error).message);
      refresh().catch(() => {});
    } finally {
      if (p.queued) await queue.reload();
      lock(false);
      live(undefined);
      merge(false);
    }
  }
  const stop = (index = -1) => {
    queue.play(false);
    if (current)
      api("stop/" + current.id + "/" + index, {}).catch((e) =>
        notice(e.message),
      );
  };
  const turns = current
    ? [
        ...(current.chat !== chat.id
          ? []
          : current.retry == null
            ? chat.turns
            : chat.turns.slice(0, -1)),
        current,
      ]
    : chat.turns;
  const res = plan?.resources;
  const summary = state.agents.find(
    (a) => a.id === (s.summary || s.planner || s.router),
  );
  const valid =
    !ids.includes("") &&
    (!plan?.project ||
      (plan.project.files.every((_, j) =>
        grants.some((row) => row.includes(j)),
      ) &&
        targets(plan.project).every((j) => grants[writers[j]]?.includes(j))));
  function resetFiles(count: number) {
    permit(Array.from({ length: count }, () => []));
    setAccess(Array(count).fill("off"));
    assign({});
    allow(false);
  }
  return (
    <div className={"chat " + (turns.length ? "" : "start")}>
      <div
        className="scroll"
        ref={area}
        onScroll={(e) => {
          const a = e.currentTarget;
          follow.current = a.scrollHeight - a.scrollTop - a.clientHeight < 48;
        }}
      >
        <div className="thread">
          {!turns.length && (
            <div className="hello">
              <img src="/mark.svg" width="54" />
              <h1>今天想完成什么任务？</h1>
              <p>
                {pool.length
                  ? "使用" +
                    modes[s.smart ? "smart" : "rules"] +
                    "，或为本次任务指定 Agent。"
                  : "先接入模型并保存路由配置，再开始对话。"}
              </p>
              {!pool.length && (
                <button className="primary" onClick={configure}>
                  前往路由控制
                </button>
              )}
            </div>
          )}
          {turns.map((t, j) => (
            <article key={t.id}>
              <div className="question">
                {t.project && (
                  <small>
                    {t.project.name} · {t.project.files.length} 个文件
                  </small>
                )}
                {t.filename && <small>{t.filename}</small>}
                {t.text}
              </div>
              <div className="meta">
                <Waypoints />
                {modes[t.mode]}{" "}
                {t.mode === "multi" && (t.serial ? " · 串行" : " · 并行")}{" "}
                {t.tasks.length > 1 &&
                  " · " +
                    t.tasks.filter((x) => x.status === "done").length +
                    " / " +
                    t.tasks.length}
                {t === current &&
                  t.tasks.length > 1 &&
                  t.tasks.some((x) => x.status === "waiting") && (
                    <button
                      className="link"
                      onClick={toggleDispatch}
                      title="已发出的请求继续执行"
                    >
                      {paused ? "恢复派发" : "暂停派发"}
                    </button>
                  )}
              </div>
              {t.reason && (
                <details>
                  <summary>路由详情</summary>
                  <p>{t.reason}</p>
                </details>
              )}
              <Timeline turn={t} live={t === current} labels={statuses} />
              {t.tasks.map((x, i) => (
                <div
                  key={i}
                  tabIndex={-1}
                  id={"result-" + t.id + "-" + i}
                  className={"result " + x.status}
                >
                  <header>
                    <strong>
                      {x.title} ·{" "}
                      {x.name || pool.find((a) => a.id === x.agent)?.name}
                    </strong>
                    <span>
                      {x.status === "running" && (
                        <LoaderCircle className="spin" />
                      )}
                      {statuses[x.status] || "等待中"}{" "}
                      {x.elapsed != null && duration(x.elapsed * 1000)}
                      {t === current &&
                        t.mode === "multi" &&
                        ["running", "waiting"].includes(x.status) && (
                          <button className="bare" onClick={() => stop(i)}>
                            停止
                          </button>
                        )}
                      {t.mode === "multi" &&
                        !t.project &&
                        !busy &&
                        j === turns.length - 1 &&
                        !t.filename &&
                        ["error", "cancelled"].includes(x.status) && (
                          <button onClick={() => submit(i)}>
                            <RotateCcw />
                            重试
                          </button>
                        )}
                    </span>
                  </header>
                  {x.source && (
                    <small>
                      {x.agent !== x.recommended
                        ? "已改派 · 原推荐依据为 "
                        : ""}
                      {x.source}
                    </small>
                  )}
                  {!!x.failover?.length && (
                    <small className="routeTrace">
                      {[...x.failover, x.name].join(" → ")}
                    </small>
                  )}
                  {!!x.grants?.length && t.project && (
                    <small>
                      已授权{" "}
                      {x.grants.map((j) => t.project!.files[j].path).join("、")}
                    </small>
                  )}
                  {x.tool && (
                    <small className="analysisLine">
                      已调用{x.tool.name} · {x.tool.files} 个授权文件
                    </small>
                  )}
                  {x.status === "running" && x.toolPending && (
                    <small>正在选择项目工具…</small>
                  )}
                  {x.type === "image" && x.status === "done" ? (
                    x.output.startsWith("data:") ? (
                      <a href={x.output} download="OmniRoute.png">
                        <img
                          className="picture"
                          src={x.output}
                          alt="生成图片，点击下载"
                        />
                      </a>
                    ) : (
                      <a href={x.output} target="_blank" rel="noreferrer">
                        查看生成图片
                      </a>
                    )
                  ) : (
                    <Answer text={x.output || ""} />
                  )}
                  {t !== current && x.status === "done" && x.execution && (
                    <Feedback
                      task={x}
                      chat={chat.id}
                      disabled={busy}
                      notice={notice}
                      onChange={(rating) => {
                        setChat((prev) =>
                          prev.id !== chat.id
                            ? prev
                            : {
                                ...prev,
                                turns: prev.turns.map((turn) =>
                                  turn.id !== t.id
                                    ? turn
                                    : {
                                        ...turn,
                                        tasks: turn.tasks.map((task) =>
                                          task.execution === x.execution
                                            ? { ...task, rating }
                                            : task,
                                        ),
                                      },
                                ),
                              },
                        );
                        refresh().catch(() =>
                          notice("评价已保存，刷新后查看统计"),
                        );
                      }}
                    />
                  )}
                </div>
              ))}
              {t !== current &&
                t.project &&
                t.tasks.some(
                  (x) => x.status === "done" && targets(x).length > 0,
                ) && (
                  <Proposal key={t.id} tasks={t.tasks} project={t.project} />
                )}
              {t.summary && (
                <>
                  <h3>汇总回答</h3>
                  <Answer text={t.summary} />
                </>
              )}
            </article>
          ))}
          {busy && (!current || merging) && (
            <p className="meta">
              <LoaderCircle className="spin" />
              {merging ? "正在汇总结果" : "正在规划任务…"}
            </p>
          )}
        </div>
      </div>
      <BudgetAlert state={state} />
      {pool.length > 0 && (
        <Workflows
          queue={queue}
          draft={{ text, agent, multi }}
          busy={busy}
          pool={pool}
          notice={notice}
          attached={!!project || !!file.filename}
          fill={(d) => {
            write(d.text);
            pick(d.agent);
            toggle(d.multi);
          }}
          clear={() => {
            write("");
            pick("");
            toggle(false);
          }}
        />
      )}
      {pool.length > 0 && (
        <div className="compose">
          {!!project?.reports && (
            <details className="projectReport">
              <summary>
                本机代码分析 · {project.reports.length} 个文件 ·{" "}
                {project.reports.filter((r) => r.problem).length} 项异常
              </summary>
              {project.reports.map((r, i) => (
                <div key={i}>
                  <strong>{project.files[i].path}</strong>
                  <Report value={r} />
                </div>
              ))}
            </details>
          )}
          {project && (
            <div className="pickedProject">
              <button disabled={busy} onClick={() => browse(true)}>
                <FolderOpen />
                {project.name} · {project.files.length} 个文件 ·{" "}
                {!targets(project).length ? "只读" : "生成修改建议"}
              </button>
              <button
                disabled={busy}
                className="bare"
                aria-label="取消项目"
                onClick={() => choose(undefined)}
              >
                <X />
              </button>
            </div>
          )}
          {!!file.filename && (
            <button disabled={busy} onClick={() => attach(blank)}>
              <FileText />
              {file.filename}
              <X />
            </button>
          )}
          <textarea
            aria-label="输入任务"
            placeholder="输入任务，Shift + Enter 换行"
            disabled={busy}
            value={text}
            onChange={(e) => write(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className="tools">
            <input
              hidden
              type="file"
              ref={input}
              accept=".pdf,.md,.txt,.csv,.json,.py,.ts,.js,image/jpeg,image/png,image/webp"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) upload(f);
                e.target.value = "";
              }}
            />
            <button
              className="bare"
              aria-label="上传附件"
              disabled={busy || !!project}
              onClick={() => input.current?.click()}
            >
              <Paperclip />
            </button>
            <button
              className={"bare projectButton " + (project ? "active" : "")}
              disabled={busy || !!file.filename}
              aria-label="项目"
              title="选择项目文件"
              onClick={() => browse(true)}
            >
              <FolderOpen />
              <span>项目</span>
            </button>
            {!multi && (
              <label className="selector">
                <Waypoints />
                <select
                  disabled={busy}
                  value={agent}
                  onChange={(e) => pick(e.target.value)}
                  aria-label="本次执行模型"
                >
                  <option value="">{s.smart ? "智能路由" : "规则路由"}</option>
                  {pool.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <ChevronDown />
              </label>
            )}
            <button
              className={"bare " + (multi ? "active" : "")}
              disabled={busy}
              aria-pressed={multi}
              onClick={() => toggle(!multi)}
            >
              <Workflow />
              多任务
            </button>
            {busy ? (
              <button
                className="primary send"
                aria-label="停止全部"
                disabled={!current}
                onClick={() => stop()}
              >
                <Square />
              </button>
            ) : (
              <button
                className="primary send"
                aria-label="发送"
                disabled={!text.trim()}
                onClick={() => submit()}
              >
                <ArrowUp />
              </button>
            )}
          </div>
        </div>
      )}
      {directory && (
        <Projects
          close={() => browse(false)}
          initial={project}
          select={choose}
        />
      )}
      {plan && (
        <Modal
          title={plan.retry != null ? "重试子任务" : "确认任务分配"}
          close={cancelPlan}
        >
          {plan.queued && (
            <p className="queuedText">队列任务 · {plan.queued.text}</p>
          )}
          <p>
            {modes[plan.mode]}
            {plan.mode === "multi" && plan.retry == null
              ? " · 默认并行执行"
              : ""}{" "}
            {plan.reason}
          </p>
          {plan.project && (
            <p className="hint">
              仅勾选的文件会交给对应的执行者。本次关闭备用模型，回答会保存在本机会话中。
              {targets(plan.project).length
                ? "请为每个修改目标指定一项负责的任务。"
                : ""}
            </p>
          )}
          {plan.tasks.map((x, i) =>
            plan.retry != null && i !== plan.retry ? null : (
              <div className="allocation" key={i}>
                <div className="row">
                  <div>
                    <strong>
                      {i + 1}. {x.title}
                    </strong>
                    <small>{x.instruction}</small>
                    {x.source && (
                      <small>
                        {ids[i] !== x.recommended ? "本次手动改派" : x.source}
                      </small>
                    )}
                    <small>
                      {destination(pool.find((a) => a.id === ids[i]))}
                    </small>
                  </div>
                  <Pick
                    placeholder="选择执行者"
                    list={pool.filter((a) => x.choices.includes(a.id))}
                    id={ids[i]}
                    set={(v) => {
                      select(ids.map((id, j) => (i === j ? v : id)));
                      permit(grants.map((g, j) => (j === i ? [] : g)));
                      setAccess(access.map((v, k) => (i === k ? "off" : v)));
                      assign(
                        Object.fromEntries(
                          Object.entries(writers).filter(([, v]) => v !== i),
                        ),
                      );
                    }}
                  />
                </div>
                {plan.project &&
                  (pool.find((a) => a.id === ids[i])?.files ? (
                    <div className="grants">
                      {plan.project.files.map((f, j) => (
                        <label key={f.path}>
                          <input
                            type="checkbox"
                            checked={!!grants[i]?.includes(j)}
                            onChange={(e) => {
                              setAccess(
                                access.map((v, k) => (i === k ? "off" : v)),
                              );
                              permit(
                                grants.map((g, k) =>
                                  k !== i
                                    ? g
                                    : e.target.checked
                                      ? [...g, j]
                                      : g.filter((n) => n !== j),
                                ),
                              );
                              if (!e.target.checked && writers[j] === i) {
                                const next = { ...writers };
                                delete next[j];
                                assign(next);
                              }
                            }}
                          />
                          {f.path}
                        </label>
                      ))}
                      {targets(plan.project).map((j) => (
                        <label key={j}>
                          <input
                            type="radio"
                            name={"writer-" + j}
                            checked={writers[j] === i}
                            disabled={!grants[i]?.includes(j)}
                            onChange={() => assign({ ...writers, [j]: i })}
                          />
                          为 {plan.project!.files[j].path} 生成修改建议
                        </label>
                      ))}
                      {!!grants[i]?.length &&
                        pool.find((a) => a.id === ids[i])?.tools &&
                        pool.find((a) => a.id === ids[i])?.tools !== "off" && (
                          <>
                            <label>
                              本次工具授权
                              <select
                                value={access[i]}
                                onChange={(e) =>
                                  setAccess(
                                    access.map((v, k) =>
                                      i === k ? e.target.value : v,
                                    ),
                                  )
                                }
                              >
                                <option value="off">关闭</option>
                                <option value="read">检索与结构提取</option>
                                {pool.find((a) => a.id === ids[i])?.tools ===
                                  "check" && (
                                  <option value="check">
                                    检索、结构提取与静态检查
                                  </option>
                                )}
                              </select>
                            </label>
                            <small>
                              允许该 Agent
                              从授权范围内选用一个工具，会多调用一次模型。静态检查支持
                              Python、JSON 和 TOML，其他格式检查冲突标记。
                            </small>
                          </>
                        )}
                    </div>
                  ) : (
                    <small>此模型未授权读取文件，仍可执行纯文本任务。</small>
                  ))}
              </div>
            ),
          )}
          {plan.project && !valid && (
            <small>
              每个文件至少分给一个任务。若需要改代码，请分别指定修改任务。
            </small>
          )}
          {plan.project && plan.mode === "multi" && s.merge && (
            <label className="remember">
              <input
                type="checkbox"
                checked={share}
                disabled={!summary?.files}
                onChange={(e) => allow(e.target.checked)}
              />
              将结果交给 {summary?.name} 汇总（{destination(summary)}
              ，可能包含文件内容）
            </label>
          )}
          {plan.mode === "rules" && (
            <label className="remember">
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => keep(e.target.checked)}
              />
              将本次选择保存为默认规则
            </label>
          )}
          {res?.low && (
            <div className="warn">
              <strong>电脑资源紧张，是否改用串行？</strong>
              <p>
                CPU {res.cpu}% · 内存占用 {res.memory}% · 可用 {res.free} GiB
                {res.gpu && " · 显存可用 " + res.gpu.free + " GiB"}
              </p>
              继续并行可能影响其他应用。串行将依次执行各项任务。
            </div>
          )}
          <footer>
            <button className="bare" onClick={cancelPlan}>
              取消
            </button>
            {res?.low ? (
              <>
                <button
                  disabled={!valid || busy}
                  onClick={() => run(plan, ids, "parallel")}
                >
                  继续并行
                </button>
                <button
                  className="primary"
                  disabled={!valid || busy}
                  onClick={() => run(plan, ids, "serial")}
                >
                  改用串行
                </button>
              </>
            ) : (
              <>
                <button
                  onClick={() => {
                    select(plan.tasks.map((t) => t.agent));
                    resetFiles(plan.tasks.length);
                  }}
                >
                  恢复推荐
                </button>
                <button
                  className="primary"
                  disabled={!valid || busy}
                  onClick={() => run(plan, ids)}
                >
                  确认并执行
                </button>
              </>
            )}
          </footer>
        </Modal>
      )}
    </div>
  );
}
