import { useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  SquarePen,
  MessageSquare,
  Waypoints,
  Search,
  PanelLeft,
  Moon,
  Sun,
  Monitor,
  Ellipsis,
  Trash2,
  Download,
  Pencil,
  ChevronRight,
  Check,
} from "lucide-react";
import {
  api,
  Modal,
  type State,
  type Chat as Conversation,
  type Settings,
} from "./core";
import { Control } from "./Control";
import { Chat } from "./Chat";
import { Projects } from "./workspace";
import "./style.css";

const blank = { id: "", title: "新对话", turns: [] };
function App() {
  const [state, set] = useState<State>(),
    [draft, change] = useState<Settings>(),
    [control, page] = useState(true),
    [chat, open] = useState<Conversation>(blank),
    [busy, lock] = useState(false);
  const [dark, theme] = useState(localStorage.theme === "dark"),
    [fold, toggle] = useState(innerWidth <= 800),
    [search, filter] = useState(""),
    [menu, more] = useState(""),
    [msg, tell] = useState(""),
    [error, fail] = useState(false),
    [generation, inc] = useState(0);
  const timer = useRef(0);
  const [projects, manage] = useState(false);
  function notice(x: string) {
    tell(x);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => tell(""), 4200);
  }
  async function refresh() {
    const next: State = await api("state");
    set(next);
    return next;
  }
  useEffect(() => {
    const narrow = matchMedia("(max-width: 800px)");
    const resize = () => toggle(narrow.matches);
    narrow.addEventListener("change", resize);
    return () => narrow.removeEventListener("change", resize);
  }, []);
  useEffect(() => {
    refresh()
      .then((s) =>
        page(
          !s.settings.pool.length || (s.settings.smart && !s.settings.router),
        ),
      )
      .catch(() => fail(true));
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = localStorage.theme = dark
      ? "dark"
      : "light";
  }, [dark]);
  if (!state)
    return (
      <main className="loading">
        <img width="38" src="/mark.svg" />
        {error ? "未连接到本地服务" : "OmniRoute"}
        {error && <button onClick={() => location.reload()}>重新连接</button>}
      </main>
    );
  const s = draft || state.settings;
  const dirty = JSON.stringify(s) !== JSON.stringify(state.settings);
  function patch(x: Partial<Settings>) {
    change({ ...s, ...x });
  }
  async function save() {
    if (
      !s.pool.length &&
      !confirm("调度名单为空，保存后对话将暂停。继续保存？")
    )
      return;
    try {
      await api("settings", s);
      await refresh();
      change(undefined);
      notice("路由配置已保存");
    } catch (e) {
      notice((e as Error).message);
    }
  }
  async function navigate(settings: boolean, id?: string) {
    if (busy) return notice("请先停止当前执行或等待完成");
    if (!settings && dirty) {
      if (!confirm("路由配置尚未保存，要放弃修改吗？")) return;
      change(undefined);
    }
    if (id !== undefined) {
      try {
        open(id ? await api("chats/" + id) : blank);
        inc((g) => g + 1);
      } catch (e) {
        return notice((e as Error).message);
      }
    }
    page(settings);
    if (innerWidth <= 800) toggle(true);
  }
  const chosen = state.chats.find((c) => c.id === menu);
  async function action(kind: string) {
    if (!chosen) return;
    try {
      if (kind === "delete") {
        if (!confirm("确定删除这段会话？")) return;
        await api("chats/" + menu, undefined, "DELETE");
        if (chat.id === menu) open(blank);
      } else if (kind === "rename") {
        const title = prompt("会话标题", chosen.title)?.trim();
        if (!title) return;
        await api("chats/" + menu, { title }, "PATCH");
        if (chat.id === menu) open({ ...chat, title });
      } else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(
          new Blob([JSON.stringify(await api("chats/" + menu), null, 2)], {
            type: "application/json",
          }),
        );
        a.download = chosen.title + ".json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }
      await refresh();
      more("");
    } catch (e) {
      notice((e as Error).message);
    }
  }
  return (
    <div className={"shell " + (fold ? "fold" : "")}>
      {!fold && (
        <>
          <div className="shade" onClick={() => toggle(true)} />
          <aside>
            <div className="brand">
              <img width="35" src="/mark.svg" />
              OmniRoute
            </div>
            <button className="create" onClick={() => navigate(false, "")}>
              <SquarePen />
              新建对话
            </button>
            <button
              className={"side " + (!control ? "active" : "")}
              onClick={() => navigate(false)}
            >
              <MessageSquare />
              对话
            </button>
            <button
              className={"side " + (control ? "active" : "")}
              onClick={() => navigate(true)}
            >
              <Waypoints />
              路由控制
            </button>
            <div className="history">
              <label>
                <Search />
                <input
                  aria-label="搜索历史会话"
                  placeholder="搜索历史会话"
                  value={search}
                  onChange={(e) => filter(e.target.value)}
                />
              </label>
              <small>历史会话</small>
              <div className="scroll">
                {!state.chats.length && <p>暂无对话记录</p>}
                {state.chats
                  .filter((c) =>
                    c.title.toLowerCase().includes(search.toLowerCase()),
                  )
                  .map((c) => (
                    <div
                      className={
                        "session " +
                        (chat.id === c.id && !control ? "here" : "")
                      }
                      key={c.id}
                    >
                      <button onClick={() => navigate(false, c.id)}>
                        {c.title}
                      </button>
                      <button
                        disabled={busy}
                        aria-label="管理会话"
                        onClick={() => more(c.id)}
                      >
                        <Ellipsis />
                      </button>
                    </div>
                  ))}
              </div>
            </div>
            <button
              className="local"
              aria-label="本地工作空间"
              disabled={busy}
              onClick={() => manage(true)}
            >
              <Monitor />
              <div>
                本地工作空间
                <small>
                  <i />
                  服务运行中
                </small>
              </div>
            </button>
          </aside>
        </>
      )}
      <main>
        <div className="bar">
          <button
            className="bare"
            aria-label={fold ? "展开侧栏" : "折叠导航"}
            onClick={() => toggle(!fold)}
          >
            <PanelLeft />
          </button>
          <span>工作空间</span>
          <ChevronRight />
          <strong>{control ? "路由控制" : chat.title}</strong>
          <button
            className="bare theme"
            aria-label="切换主题"
            onClick={() => theme(!dark)}
          >
            {dark ? <Sun /> : <Moon />}
          </button>
        </div>
        {control ? (
          <Control {...{ state, s, patch, refresh, notice, save }} />
        ) : (
          <Chat
            key={generation}
            {...{ state, chat, busy, lock, refresh, notice }}
            setChat={open}
            configure={() => navigate(true)}
          />
        )}
      </main>
      {projects && <Projects close={() => manage(false)} />}
      {chosen && (
        <Modal title={chosen.title} close={() => more("")}>
          <button className="item" onClick={() => action("rename")}>
            <Pencil />
            重命名
          </button>
          <button className="item" onClick={() => action("export")}>
            <Download />
            导出 JSON
          </button>
          <button className="item error" onClick={() => action("delete")}>
            <Trash2 />
            删除会话
          </button>
        </Modal>
      )}
      {msg && (
        <div role="status" className="toast" onClick={() => tell("")}>
          {msg.includes("已保存") && <Check />}
          {msg}
        </div>
      )}
    </div>
  );
}
createRoot(document.querySelector("#root")!).render(<App />);
