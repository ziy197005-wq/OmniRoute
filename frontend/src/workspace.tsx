import { useState, useEffect } from "react";
import {
  FolderOpen,
  FolderPlus,
  Trash2,
  ShieldCheck,
  FileDiff,
  RotateCcw,
  Search,
} from "lucide-react";
import { api, Modal, type Project, type Task } from "./core";

type Directory = FileSystemDirectoryHandle & {
  values(): AsyncIterableIterator<FileSystemHandle>;
};
type Bookmark = { id: string; root: Directory };
type Mode = "read" | "readwrite";
type Access = {
  requestPermission?(arg: { mode: Mode }): Promise<PermissionState>;
};
const picker = (
  window as Window & {
    showDirectoryPicker?: (arg: { mode: Mode }) => Promise<Directory>;
  }
).showDirectoryPicker;
const blocked =
  /^\.|^(node_modules|dist|build|target|venv|__pycache__|vendor|coverage|out|secrets?|credentials?|id_rsa|id_ed25519)(\.|$)/i;
const allowed =
  /\.(txt|md|rst|py|ts|tsx|js|jsx|mjs|css|scss|html|vue|json|toml|ya?ml|rs|go|c|h|cpp|cs|java|kt|swift|rb|sql|xml|csv|sh|ps1|php|svelte|dart|lua)$/i;
const encoder = new TextEncoder();
function message(e: unknown) {
  return (e as Error).name === "NotAllowedError"
    ? "未获得授权，请重新选择项目目录"
    : (e as Error).message;
}
async function authorize(handle: Access, mode: Mode) {
  if (
    handle.requestPermission &&
    (await handle.requestPermission({ mode })) !== "granted"
  )
    throw Error("未获得文件访问权限");
}
async function bookmarks(
  action: "list" | "save" | "remove" = "list",
  item?: Bookmark,
): Promise<Bookmark[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open("omniroute-projects", 1);
    r.onupgradeneeded = () =>
      r.result.createObjectStore("roots", { keyPath: "id" });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    return await new Promise<Bookmark[]>((resolve, reject) => {
      const tx = db.transaction(
        "roots",
        action === "list" ? "readonly" : "readwrite",
      );
      const store = tx.objectStore("roots");
      if (action === "save") store.put(item);
      if (action === "remove") store.delete(item!.id);
      const all = store.getAll();
      tx.oncomplete = () => resolve(all.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
async function fileAt(root: Directory, path: string) {
  const parts = path.split("/");
  if (
    parts.some((n) => !n || blocked.test(n) || /[\\:]/.test(n)) ||
    !allowed.test(path)
  )
    throw Error("无法访问该文件");
  let dir: FileSystemDirectoryHandle = root;
  for (const sub of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(sub);
  return dir.getFileHandle(parts.at(-1)!);
}
async function snapshot(file: FileSystemFileHandle, limit = 60000) {
  const src = await file.getFile();
  if (src.size > limit) throw Error("文件过大，未读取或写入");
  const bytes = new Uint8Array(await src.arrayBuffer());
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw Error("请选择 UTF-8 文本文件");
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))),
  )
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
  return {
    digest,
    text,
    bom: bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191,
  };
}
async function find(project: Project) {
  const entry = (await bookmarks()).find((r) => r.id === project.id);
  if (!entry) throw Error("项目已移除，请重新选择");
  return entry;
}
export async function contents(project: Project) {
  const { root } = await find(project);
  let count = 0;
  return Promise.all(
    project.files.map(async (f) => {
      const value = await snapshot(await fileAt(root, f.path));
      if (value.digest !== f.digest)
        throw Error(f.path + " 已发生变化，请重新选择");
      count += encoder.encode(value.text).length;
      if (count > 60000) throw Error("文件总量超过 60,000 字节");
      return value.text;
    }),
  );
}
export function Projects({
  close,
  select,
  initial,
}: {
  close: () => void;
  select?: (p?: Project) => void;
  initial?: Project;
}) {
  const [roots, setRoots] = useState<Bookmark[]>([]),
    [active, activate] = useState<Bookmark>(),
    [files, list] = useState<string[]>([]),
    [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [filter, search] = useState(""),
    [checked, check] = useState<string[]>([]),
    [target, edit] = useState(""),
    [limited, limit] = useState(false);
  useEffect(() => {
    bookmarks()
      .then(setRoots)
      .catch((e) => fail(message(e)));
  }, []);
  async function add() {
    try {
      fail("");
      if (!picker)
        throw Error(
          "请选择桌面版 Edge 或 Chrome，在 localhost 或 127.0.0.1 打开工作台",
        );
      const root = await picker.call(window, { mode: "read" });
      for (const item of roots)
        if (await root.isSameEntry(item.root)) {
          if (select) await open(item);
          else fail("该目录已在列表中");
          return;
        }
      const entry = { root, id: crypto.randomUUID() };
      setRoots(await bookmarks("save", entry));
      if (select) await open(entry);
    } catch (e) {
      if ((e as Error).name !== "AbortError") fail(message(e));
    }
  }
  async function open(entry: Bookmark) {
    wait(true);
    fail("");
    limit(false);
    try {
      await authorize(entry.root as Access, "read");
      const next: string[] = [];
      let visited = 0;
      async function walk(dir: Directory, prefix = "", depth = 0) {
        if (depth > 10) {
          limit(true);
          return;
        }
        for await (const h of dir.values()) {
          if (next.length >= 1500 || ++visited > 6000) {
            limit(true);
            break;
          }
          if (blocked.test(h.name)) continue;
          if (h.kind === "directory")
            await walk(h as Directory, prefix + h.name + "/", depth + 1);
          else if (allowed.test(h.name)) next.push(prefix + h.name);
        }
      }
      await walk(entry.root);
      list(next.sort());
      activate(entry);
      search("");
      const same = initial?.id === entry.id;
      check(
        same
          ? initial.files.map((f) => f.path).filter((p) => next.includes(p))
          : [],
      );
      edit(
        same &&
          initial.target != null &&
          next.includes(initial.files[initial.target].path)
          ? initial.files[initial.target].path
          : "",
      );
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  }
  async function useFiles() {
    if (!active || !select) return;
    wait(true);
    fail("");
    try {
      let size = 0;
      const chosen = await Promise.all(
        checked.map(async (path) => {
          const v = await snapshot(await fileAt(active.root, path));
          size += encoder.encode(v.text).length;
          return { path, digest: v.digest };
        }),
      );
      if (size > 60000) throw Error("所选文件合计超过 60,000 字节");
      select({
        name: active.root.name,
        id: active.id,
        files: chosen,
        target: target ? checked.indexOf(target) : null,
      });
      close();
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Modal title={active ? active.root.name : "本地工作空间"} close={close}>
      {!active ? (
        <>
          <p>
            目录授权保存在此浏览器。发送任务前，选择文件和接收模型。移除项目不会删除磁盘文件。
          </p>
          {roots.map((item) => (
            <div className="bookmark" key={item.id}>
              <button
                className="item"
                disabled={busy}
                onClick={() => open(item)}
              >
                <FolderOpen />
                {item.root.name}
              </button>
              <button
                className="bare"
                disabled={busy}
                aria-label={"移除项目 " + item.root.name}
                onClick={async () => {
                  if (
                    !confirm(
                      "从工作空间移除此项目？该项目的已有建议将无法写回。",
                    )
                  )
                    return;
                  try {
                    setRoots(await bookmarks("remove", item));
                    if (initial?.id === item.id) select?.();
                  } catch (e) {
                    fail(message(e));
                  }
                }}
              >
                <Trash2 />
              </button>
            </div>
          ))}
          <button className="link" disabled={busy} onClick={add}>
            <FolderPlus />
            添加项目目录
          </button>
        </>
      ) : (
        <>
          <div className="fileFilter">
            <Search />
            <input
              placeholder="搜索文件或路径"
              value={filter}
              onChange={(e) => search(e.target.value)}
            />
          </div>
          <div className="fileList">
            {files
              .filter((x) => x.toLowerCase().includes(filter.toLowerCase()))
              .map((path) => (
                <label key={path}>
                  {select && (
                    <input
                      type="checkbox"
                      checked={checked.includes(path)}
                      disabled={
                        busy || (checked.length >= 8 && !checked.includes(path))
                      }
                      onChange={(e) => {
                        check(
                          e.target.checked
                            ? [...checked, path]
                            : checked.filter((p) => p !== path),
                        );
                        if (target === path) edit("");
                      }}
                    />
                  )}
                  <span>{path}</span>
                </label>
              ))}
            {!files.length && <p>未找到支持的源代码或文本文件。</p>}
          </div>
          {limited && (
            <small>目录较大，仅列出部分文件。可添加更具体的子目录。</small>
          )}
          {select ? (
            <>
              <small>
                已选 {checked.length} / 8 · UTF-8 文本合计最多 60,000
                字节。请排除密钥和私人数据。
              </small>
              <label className="target">
                允许提出修改的文件
                <select value={target} onChange={(e) => edit(e.target.value)}>
                  <option value="">只读分析</option>
                  {checked.map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
              <small>建议需预览差异并再次确认，模型没有直接写入权限。</small>
            </>
          ) : (
            <small>在对话输入框内点击「项目」选择本次任务使用的文件。</small>
          )}
        </>
      )}
      {busy && <small>正在读取项目…</small>}
      {error && <p className="error">{error}</p>}
      <footer>
        {active && (
          <button
            onClick={() => {
              activate(undefined);
              fail("");
            }}
          >
            返回目录
          </button>
        )}
        <button disabled={busy} onClick={close}>
          {select ? "取消" : "关闭"}
        </button>
        {select && active && (
          <button
            className="primary"
            disabled={busy || !checked.length}
            onClick={useFiles}
          >
            使用所选文件
          </button>
        )}
      </footer>
    </Modal>
  );
}

type Preview = {
  handle: FileSystemFileHandle;
  before: string;
  after: string;
  bom: boolean;
  lines: string[];
};
export function Proposal({ project, task }: { project: Project; task: Task }) {
  const f = project.files[task.target!];
  const [data, show] = useState<Preview>(),
    [saved, applied] = useState<Preview>(),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  async function preview() {
    wait(true);
    fail("");
    try {
      const { root } = await find(project);
      await authorize(root as Access, "read");
      const handle = await fileAt(root, f.path);
      const src = await snapshot(handle);
      if (src.digest !== f.digest) throw Error("原文件已变化，不能应用旧建议");
      const diff = await api("compare", {
        before: src.text,
        answer: task.output,
      });
      show({
        handle,
        before: src.text,
        after: diff.content,
        bom: src.bom,
        lines: diff.lines,
      });
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  }
  async function commit(p: Preview, undo: boolean) {
    wait(true);
    fail("");
    try {
      await authorize(p.handle as Access, "readwrite");
      const { root } = await find(project);
      if (!(await p.handle.isSameEntry(await fileAt(root, f.path))))
        throw Error("文件已移动，未写入");
      const stream = await p.handle.createWritable({
        mode: "exclusive",
      } as FileSystemCreateWritableOptions);
      try {
        const now = await snapshot(p.handle, undo ? 120003 : 60000);
        if (now.text !== (undo ? p.after : p.before) || now.bom !== p.bom)
          throw Error("原文件已变化，未覆盖磁盘内容");
        await stream.write(
          (p.bom ? "\ufeff" : "") + (undo ? p.before : p.after),
        );
        await stream.close();
      } catch (e) {
        await stream.abort().catch(() => {});
        throw e;
      }
      applied(undo ? undefined : p);
      show(undefined);
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  }
  return (
    <div className="proposal">
      {saved ? (
        <>
          <span className="success">
            <ShieldCheck />
            已写入 {f.path}
          </span>
          <button disabled={busy} onClick={() => commit(saved, true)}>
            <RotateCcw />
            撤销写入
          </button>
          <small>离开本次对话或刷新页面后将无法撤销。</small>
        </>
      ) : (
        <button disabled={busy} onClick={preview}>
          <FileDiff />
          预览修改
        </button>
      )}
      {!data && error && <small className="error">{error}</small>}
      {data && (
        <Modal
          title="核对文件修改"
          close={() => {
            if (!busy) show(undefined);
          }}
        >
          <strong>
            {project.name} / {f.path}
          </strong>
          <p>仅替换此文件。绿色为新增内容，红色为删除内容。</p>
          <pre className="changes">
            {data.lines.map((line, i) => (
              <span
                key={i}
                className={
                  line.startsWith("+")
                    ? "added"
                    : line.startsWith("-")
                      ? "removed"
                      : line.startsWith("@")
                        ? "range"
                        : ""
                }
              >
                {line}
              </span>
            ))}
          </pre>
          {error && <p className="error">{error}</p>}
          <footer>
            <button disabled={busy} onClick={() => show(undefined)}>
              取消
            </button>
            <button
              className="primary"
              disabled={busy}
              onClick={() => commit(data, false)}
            >
              确认写入
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
