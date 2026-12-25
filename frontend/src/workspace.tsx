import { useState, useEffect, useRef } from "react";
import { Verification, verifyCandidate, type TestSpec } from "./Verification";
import {
  FolderOpen,
  FolderPlus,
  Trash2,
  ShieldCheck,
  FileDiff,
  RotateCcw,
  Search,
} from "lucide-react";
import { api, Modal, type Project, type Task, type Analysis } from "./core";

async function analyze(path: string, text: string): Promise<Analysis> {
  const report: Analysis = await api("analyze", { path, text });
  if (!report.problem && /\.(js|jsx|mjs|ts|tsx)$/i.test(path)) {
    const { parse } = await import("@babel/parser");
    const ts = /\.tsx?$/i.test(path);
    report.parser = ts ? "TypeScript" : "JavaScript";
    try {
      parse(text, {
        sourceType: "unambiguous",
        plugins: [
          ...(ts ? ["typescript" as const] : []),
          ...(/\.(tsx|jsx|js)$/i.test(path) ? ["jsx" as const] : []),
        ],
      });
    } catch (e) {
      report.problem = (e as Error).message.slice(0, 160);
    }
  }
  return report;
}
export function Report({ value }: { value: Analysis }) {
  return (
    <small className={value.problem ? "error" : "analysisLine"}>
      {value.parser} · {value.lines} 行 ·{" "}
      {value.problem ||
        (value.parser === "文本" ? "仅检查冲突标记" : "语法检查通过")}
      {!value.problem &&
        value.symbols.length > 0 &&
        " · " + value.symbols.slice(0, 4).join("、")}
    </small>
  );
}

export function targets(item: { targets?: number[]; target?: number | null }) {
  return item.targets?.length
    ? item.targets
    : item.target == null
      ? []
      : [item.target];
}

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
    [editable, edit] = useState<string[]>([]),
    [hits, results] = useState<Map<string, string>>(),
    [searching, scanning] = useState(false),
    [report, note] = useState(""),
    [limited, limit] = useState(false);
  const sequence = useRef(0);
  useEffect(
    () => () => {
      sequence.current++;
    },
    [],
  );
  function resetSearch(value = "") {
    sequence.current++;
    search(value);
    results(undefined);
    scanning(false);
    note("");
  }
  async function searchText() {
    if (!active || !filter.trim()) return;
    const token = ++sequence.current;
    const term = filter.trim().toLowerCase();
    const matches = new Map<string, string>();
    scanning(true);
    note("");
    let scanned = 0,
      bytes = 0;
    for (const path of files) {
      if (token !== sequence.current) return;
      if (bytes >= 12000000) break;
      try {
        const file = await (await fileAt(active.root, path)).getFile();
        if (file.size > 60000 || file.size + bytes > 12000000) continue;
        bytes += file.size;
        const body = new TextDecoder("utf-8", { fatal: true }).decode(
          await file.arrayBuffer(),
        );
        if (body.includes("\0")) continue;
        scanned++;
        const lines = body.split(/\r?\n/);
        const index = lines.findIndex((line) =>
          line.toLowerCase().includes(term),
        );
        if (index !== -1) {
          const line = lines[index],
            start = Math.max(0, line.toLowerCase().indexOf(term) - 24);
          matches.set(
            path,
            "第 " +
              (index + 1) +
              " 行 · " +
              (start ? "…" : "") +
              line.slice(start, start + 100),
          );
        }
      } catch {
        continue;
      }
    }
    if (token !== sequence.current) return;
    results(matches);
    scanning(false);
    note(
      "已在本机检索 " +
        scanned +
        " 个文件，命中 " +
        matches.size +
        " 个。" +
        (files.length > scanned
          ? "跳过 " + (files.length - scanned) + " 个超限或不可读取的文件。"
          : ""),
    );
  }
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
      resetSearch();
      const same = initial?.id === entry.id;
      check(
        same
          ? initial.files.map((f) => f.path).filter((p) => next.includes(p))
          : [],
      );
      edit(
        same
          ? targets(initial)
              .map((i) => initial.files[i].path)
              .filter((p) => next.includes(p))
          : [],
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
          return { path, digest: v.digest, text: v.text };
        }),
      );
      if (size > 60000) throw Error("所选文件合计超过 60,000 字节");
      select({
        name: active.root.name,
        id: active.id,
        files: chosen.map(({ path, digest }) => ({ path, digest })),
        reports: await Promise.all(chosen.map((x) => analyze(x.path, x.text))),
        target: null,
        targets: checked
          .map((_, i) => i)
          .filter((i) => editable.includes(checked[i])),
      });
      close();
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  }
  const folders = new Map<string, string[]>();
  for (const path of files) {
    if (
      hits
        ? !hits.has(path)
        : !path.toLowerCase().includes(filter.trim().toLowerCase())
    )
      continue;
    const folder = path.slice(0, path.lastIndexOf("/") + 1) || "根目录";
    if (!folders.has(folder)) folders.set(folder, []);
    folders.get(folder)!.push(path);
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
              onChange={(e) => resetSearch(e.target.value)}
            />
            <button
              disabled={!filter.trim()}
              onClick={() =>
                searching || hits ? resetSearch(filter) : searchText()
              }
            >
              {searching ? "停止检索" : hits ? "按路径筛选" : "搜索正文"}
            </button>
          </div>
          <small>
            {report ||
              (searching
                ? "正在本机检索…"
                : "共 " +
                  files.length +
                  " 个可选文件。正文检索仅在本机进行，单文件上限 60 KB，合计 12 MB。")}
          </small>
          <div className="fileList">
            {Array.from(folders).map(([folder, items]) => (
              <details open key={folder + filter + !!hits}>
                <summary>
                  <FolderOpen size={15} />
                  {folder} · {items.length}
                </summary>
                {items.map((path) => (
                  <label key={path}>
                    {select && (
                      <input
                        type="checkbox"
                        checked={checked.includes(path)}
                        disabled={
                          busy ||
                          (checked.length >= 8 && !checked.includes(path))
                        }
                        onChange={(e) => {
                          check(
                            e.target.checked
                              ? [...checked, path]
                              : checked.filter((p) => p !== path),
                          );
                          if (!e.target.checked)
                            edit(editable.filter((p) => p !== path));
                        }}
                      />
                    )}
                    <span>
                      {path.split("/").at(-1)}
                      {hits && <small>{hits.get(path)}</small>}
                    </span>
                  </label>
                ))}
              </details>
            ))}
            {!files.length && <p>未找到支持的源代码或文本文件。</p>}
            {!!files.length && !folders.size && <p>没有匹配的文件。</p>}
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
              {checked.length <= 1 ? (
                <label className="target">
                  允许提出修改的文件
                  <select
                    value={editable[0] || ""}
                    onChange={(e) =>
                      edit(e.target.value ? [e.target.value] : [])
                    }
                  >
                    <option value="">只读分析</option>
                    {checked.map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="grants target">
                  <strong>允许提出修改的文件</strong>
                  <small>未勾选的文件保持只读。</small>
                  {checked.map((path) => (
                    <label key={path}>
                      <input
                        type="checkbox"
                        aria-label={"允许修改 " + path}
                        checked={editable.includes(path)}
                        onChange={(e) =>
                          edit(
                            e.target.checked
                              ? [...editable, path]
                              : editable.filter((p) => p !== path),
                          )
                        }
                      />
                      {path}
                    </label>
                  ))}
                </div>
              )}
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
              resetSearch();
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
  report: Analysis;
  path: string;
  handle: FileSystemFileHandle;
  before: string;
  after: string;
  bom: boolean;
  lines: string[];
};
type Diff = { content: string; lines: string[] };

async function loadPreviews(project: Project, tasks: Task[]) {
  const { root } = await find(project);
  await authorize(root as Access, "read");
  const changes: Preview[] = [];
  const seen = new Set<number>();
  for (const task of tasks) {
    if (task.status !== "done" || !targets(task).length) continue;
    const input = [];
    for (const i of targets(task)) {
      if (
        !targets(project).includes(i) ||
        !task.grants?.includes(i) ||
        seen.has(i)
      )
        throw Error("修改目标不在授权范围内或重复出现");
      seen.add(i);
      const file = project.files[i],
        handle = await fileAt(root, file.path);
      const src = await snapshot(handle);
      if (src.digest !== file.digest)
        throw Error(file.path + " 原文件已变化，不能应用旧建议");
      input.push({ path: file.path, handle, bom: src.bom, before: src.text });
    }
    const diffs: Record<string, Diff | null> =
      input.length === 1
        ? {
            [input[0].path]: await api("compare", {
              before: input[0].before,
              answer: task.output,
            }),
          }
        : await api("compare-batch", {
            originals: Object.fromEntries(input.map((x) => [x.path, x.before])),
            answer: task.output,
          });
    for (const item of input) {
      const diff = diffs[item.path];
      if (diff)
        changes.push({
          ...item,
          after: diff.content,
          lines: diff.lines,
          report: await analyze(item.path, diff.content),
        });
    }
  }
  if (!changes.length) throw Error("文件内容没有变化");
  return changes;
}

export function Proposal({
  project,
  tasks,
}: {
  project: Project;
  tasks: Task[];
}) {
  const [data, show] = useState<Preview[]>(),
    [specs, setSpecs] = useState<Map<string, TestSpec>>(new Map()),
    [verified, record] = useState(""),
    [saved, applied] = useState<Preview[]>([]),
    [checked, select] = useState<string[]>([]),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  async function preview() {
    wait(true);
    fail("");
    try {
      const list = await loadPreviews(project, tasks);
      setSpecs(new Map());
      record("");
      select(list.filter((x) => !x.report.problem).map((x) => x.path));
      show(list);
    } catch (e) {
      fail(message(e));
    } finally {
      wait(false);
    }
  }
  async function commit(files: Preview[], undo: boolean) {
    if (!files.length || busy) return;
    if (!undo && files.some((item) => item.report.problem))
      return fail("检查失败的文件不能写入");
    const selected = files.filter((f) => specs.has(f.path));
    const commands = selected.map((f) => {
      const spec = specs.get(f.path)!;
      return (
        f.path +
        " · " +
        (spec.kind === "js" ? "QuickJS 执行脚本及断言" : "包含文本") +
        "\n" +
        spec.assertion
      );
    });
    if (
      !undo &&
      selected.length &&
      !confirm(
        "批准本次验证并写入？\n以下检查会在写入前和写入后各执行一次。前测失败将阻止写入。\n\n" +
          commands.join("\n\n"),
      )
    )
      return;
    wait(true);
    fail("");
    const staged: { item: Preview; stream: FileSystemWritableFileStream }[] =
      [];
    const completed: Preview[] = [];
    async function verify(item: Preview, root: Directory) {
      if (!(await item.handle.isSameEntry(await fileAt(root, item.path))))
        throw Error(item.path + " 已移动");
      const now = await snapshot(item.handle, undo ? 120003 : 60000);
      if (
        now.text !== (undo ? item.after : item.before) ||
        now.bom !== item.bom
      )
        throw Error(item.path + " 原文件已变化，未覆盖磁盘内容");
    }
    try {
      const { root } = await find(project);
      await authorize(root as Access, "readwrite");
      if (!undo)
        for (const item of selected) {
          try {
            await verifyCandidate(item, specs.get(item.path)!);
          } catch (e) {
            throw Error(item.path + " · " + message(e) + "，未写入");
          }
        }
      // Stage every selected file first. Browsers commit each stream separately.
      for (const item of files) {
        const stream = await item.handle.createWritable({
          mode: "exclusive",
        } as FileSystemCreateWritableOptions);
        staged.push({ item, stream });
        await verify(item, root);
        await stream.write(
          (item.bom ? "\ufeff" : "") + (undo ? item.before : item.after),
        );
      }
      for (const { item, stream } of staged) {
        await verify(item, root);
        await stream.close();
        completed.push(item);
      }
      applied(undo ? [] : files);
      show(undefined);
      record("");
      if (!undo) {
        try {
          for (const item of files) {
            const value = await snapshot(item.handle, 120003);
            if (value.text !== item.after || value.bom !== item.bom)
              throw Error(item.path + " 内容已变化");
            const report = await analyze(item.path, value.text);
            if (report.problem) throw Error(item.path + " · " + report.problem);
            const spec = specs.get(item.path);
            if (spec) await verifyCandidate(item, spec);
          }
          record(
            "写入后复核通过" +
              (selected.length ? "，" + selected.length + " 项测试通过" : ""),
          );
        } catch (e) {
          fail("文件已写入，但复核失败，请核对或撤销。" + message(e));
        }
      }
    } catch (e) {
      await Promise.allSettled(
        staged.slice(completed.length).map((x) => x.stream.abort()),
      );
      if (completed.length) {
        applied(undo ? files.filter((x) => !completed.includes(x)) : completed);
        show(undefined);
      }
      fail(
        (completed.length
          ? "仅完成 " +
            completed.map((x) => x.path).join("、") +
            "。其余文件请核对。"
          : "") + message(e),
      );
    } finally {
      wait(false);
    }
  }
  return (
    <div className="proposal">
      {saved.length ? (
        <>
          <span className="success">
            <ShieldCheck />
            已写入 {saved.map((p) => p.path).join("、")}
          </span>
          <button disabled={busy} onClick={() => commit(saved, true)}>
            <RotateCcw />
            撤销写入
          </button>
          <small>离开本次对话或刷新页面后将无法撤销。</small>
          {verified && <small role="status">{verified}</small>}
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
            {project.name} · 已选 {checked.length} / {data.length} 个变更
          </strong>
          <p>
            绿色为新增，红色为删除。
            {data.length > 1
              ? "仅写入勾选的文件。写入前会检查全部选中文件，提交时按文件依次保存。"
              : ""}
          </p>
          {data.map((item) => (
            <div key={item.path} className="changeGroup">
              <label>
                {data.length > 1 && (
                  <input
                    type="checkbox"
                    checked={checked.includes(item.path)}
                    onChange={(e) =>
                      select(
                        e.target.checked
                          ? [...checked, item.path]
                          : checked.filter((path) => path !== item.path),
                      )
                    }
                    disabled={busy || !!item.report.problem}
                  />
                )}
                {item.path}
              </label>
              <Report value={item.report} />
              {item.report.problem && (
                <small>已阻止写入此文件，请修改建议后重新生成。</small>
              )}
              <pre className="changes">
                {item.lines.map((line, i) => (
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
              {checked.includes(item.path) && !item.report.problem && (
                <Verification
                  file={item}
                  busy={busy}
                  spec={specs.get(item.path)}
                  change={(v) => {
                    const next = new Map(specs);
                    if (v) next.set(item.path, v);
                    else next.delete(item.path);
                    setSpecs(next);
                    fail("");
                  }}
                />
              )}
            </div>
          ))}
          {error && <p className="error">{error}</p>}
          <footer>
            <button disabled={busy} onClick={() => show(undefined)}>
              取消
            </button>
            <button
              className="primary"
              disabled={
                busy ||
                !checked.length ||
                checked.some(
                  (k) => specs.has(k) && !specs.get(k)!.assertion.trim(),
                )
              }
              onClick={() =>
                commit(
                  data.filter((x) => checked.includes(x.path)),
                  false,
                )
              }
            >
              确认写入
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
