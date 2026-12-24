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
} from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Modal,
  Pick,
  api,
  headers,
  modes,
  type State,
  type Turn,
  type Plan,
  type Chat as Conversation,
} from "./core";
const blank = { picture: "", document: "", filename: "" };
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
  setChat: (x: Conversation) => void;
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
    [plan, show] = useState<Plan>(),
    [ids, select] = useState<string[]>([]),
    [remember, keep] = useState(false),
    [current, live] = useState<Turn>(),
    [merging, merge] = useState(false);
  const input = useRef<HTMLInputElement>(null),
    area = useRef<HTMLDivElement>(null);
  const s = state.settings,
    pool = state.agents.filter((a) => s.pool.includes(a.id));
  useEffect(() => {
    if (area.current) area.current.scrollTop = area.current.scrollHeight;
  }, [current, chat, merging]);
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
  async function submit(retry?: number) {
    if (busy || (!text.trim() && retry == null)) return;
    lock(true);
    keep(false);
    try {
      const p: Plan = await api("plan", {
        text: retry == null ? text.trim() : "重试",
        chat: chat.id,
        multi,
        agent,
        ...(retry == null ? file : blank),
        retry,
      });
      const assigned = p.tasks.map((t) => t.agent);
      if (p.confirm || p.resources?.low) {
        show(p);
        select(assigned);
        lock(false);
      } else await run(p, assigned, "", false);
    } catch (e) {
      notice((e as Error).message);
      lock(false);
    }
  }
  async function run(
    p: Plan,
    assigned: string[],
    decision = "",
    save = remember,
  ) {
    lock(true);
    show(undefined);
    try {
      const r = await fetch("/api/run", {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: p.id,
          agents: assigned,
          decision,
          remember: save,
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
        text: p.retry == null ? text : chat.turns.at(-1)!.text,
        filename: p.retry == null ? file.filename : "",
        summary: "",
        serial: decision === "serial",
      };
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
      if (p.retry == null) {
        write("");
        pick("");
        toggle(false);
        attach(blank);
      }
      setChat(await api("chats/" + p.chat));
      await refresh();
    } catch (e) {
      notice((e as Error).message);
    } finally {
      lock(false);
      live(undefined);
      merge(false);
    }
  }
  const stop = (index = -1) =>
    current &&
    api("stop/" + current.id + "/" + index, {}).catch((e) => notice(e.message));
  const turns = current
    ? [
        ...(current.retry == null ? chat.turns : chat.turns.slice(0, -1)),
        current,
      ]
    : chat.turns;
  const res = plan?.resources;
  return (
    <div className={"chat " + (turns.length ? "" : "start")}>
      <div className="scroll" ref={area}>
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
              </div>
              {t.reason && (
                <details>
                  <summary>路由详情</summary>
                  <p>{t.reason}</p>
                </details>
              )}
              {t.tasks.map((x, i) => (
                <div key={i} className={"result " + x.status}>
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
                      {x.elapsed != null && x.elapsed + "s"}
                      {t === current &&
                        t.mode === "multi" &&
                        ["running", "waiting"].includes(x.status) && (
                          <button className="bare" onClick={() => stop(i)}>
                            停止
                          </button>
                        )}
                      {t.mode === "multi" &&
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
                </div>
              ))}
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
      {pool.length > 0 && (
        <div className="compose">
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
              disabled={busy}
              onClick={() => input.current?.click()}
            >
              <Paperclip />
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
      {plan && (
        <Modal
          title={plan.retry != null ? "重试子任务" : "确认任务分配"}
          close={() => show(undefined)}
        >
          <p>
            {modes[plan.mode]}
            {plan.mode === "multi" && plan.retry == null
              ? " · 默认并行执行"
              : ""}{" "}
            {plan.reason}
          </p>
          {plan.tasks.map((x, i) =>
            plan.retry != null && i !== plan.retry ? null : (
              <div className="row" key={i}>
                <div>
                  <strong>
                    {i + 1}. {x.title}
                  </strong>
                  <small>{x.instruction}</small>
                </div>
                <Pick
                  placeholder="选择执行者"
                  list={pool.filter((a) => x.choices.includes(a.id))}
                  id={ids[i]}
                  set={(v) => select(ids.map((id, j) => (i === j ? v : id)))}
                />
              </div>
            ),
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
            <button className="bare" onClick={() => show(undefined)}>
              取消
            </button>
            {res?.low ? (
              <>
                <button
                  disabled={ids.includes("")}
                  onClick={() => run(plan, ids, "parallel")}
                >
                  继续并行
                </button>
                <button
                  className="primary"
                  disabled={ids.includes("")}
                  onClick={() => run(plan, ids, "serial")}
                >
                  改用串行
                </button>
              </>
            ) : (
              <>
                <button onClick={() => select(plan.tasks.map((t) => t.agent))}>
                  恢复推荐
                </button>
                <button
                  className="primary"
                  disabled={ids.includes("")}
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
