import { useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FileText, X, Upload, Check } from "lucide-react";
import { api, Modal, type Attachment, type Plan, type Turn } from "./core";

export const accept =
  ".pdf,.md,.txt,.csv,.json,.py,.ts,.js,image/jpeg,image/png,image/webp";
type UploadFile = Attachment & { content: string; size: number };

async function read(f: File): Promise<UploadFile> {
  if (f.size > 5500000) throw Error(f.name + " 超过 5.5 MB");
  if (!f.name.trim() || f.name.length > 255 || /[\\/\x00-\x1f]/.test(f.name))
    throw Error("请使用有效的文件名");
  const image = /^image\/(png|jpeg|webp)$/.test(f.type);
  let content: string;
  if (image) {
    content = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(Error("无法读取图片"));
      reader.readAsDataURL(f);
    });
    const bytes = new Uint8Array(await f.slice(0, 12).arrayBuffer());
    const sig = String.fromCharCode(...bytes);
    if (!(
      (f.type === "image/png" && sig.startsWith("\x89PNG\r\n\x1a\n")) ||
      (f.type === "image/jpeg" && sig.startsWith("\xff\xd8\xff")) ||
      (f.type === "image/webp" &&
        sig.startsWith("RIFF") &&
        sig.endsWith("WEBP"))
    ))
      throw Error("图片内容与格式不符");
  } else if (/\.pdf$/i.test(f.name)) {
    const body = new FormData();
    body.set("file", f);
    content = (await api("pdf", body)).text;
  } else {
    if (!/\.(md|txt|csv|json|py|ts|js)$/i.test(f.name))
      throw Error("支持 PDF、文本、代码和 PNG、JPEG、WebP 图片");
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(
        await f.arrayBuffer(),
      );
    } catch {
      throw Error(f.name + " 请使用 UTF-8 编码");
    }
  }
  if (!content.trim() || content.includes("\0"))
    throw Error(f.name + " 没有可用内容");
  const digest = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content)),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  return { name: f.name, kind: image ? "image" : "text", digest, content, size: f.size };
}
function matching(f: Attachment, files: UploadFile[]) {
  return files.find(
    (v) => v.name === f.name && v.kind === f.kind && v.digest === f.digest,
  );
}
export function wanted(plan: Plan, i: number) {
  if (plan.retry != null) return plan.tasks[i].received || [];
  if (plan.tasks[i].type === "image") return [];
  return (plan.attachments || []).flatMap((f, j) =>
    f.kind === "text" || plan.tasks[i].type === "vision" ? [j] : [],
  );
}

export function useUploads(notice: (msg: string) => void) {
  const [files, set] = useState<UploadFile[]>([]);
  const [resend, bind] = useState<UploadFile[]>([]);
  const [reading, wait] = useState(false);
  const pending = useRef(false);
  const recent = useRef<UploadFile[]>([]);
  const [error, fail] = useState("");
  async function upload(list: File[], retry?: Plan) {
    if (!list.length || pending.current) return;
    pending.current = true;
    wait(true);
    fail("");
    try {
      const next = retry ? [...resend] : [...files];
      if (list.length > 6 || (!retry && files.length + list.length > 6))
        throw Error("一次最多添加 6 张图片或 6 份文档");
      for (const item of list) {
        const value = await read(item);
        if (retry) {
          const required = wanted(retry, retry.retry!).map(
            (j) => retry.attachments![j],
          );
          if (!required.some((f) => matching(f, [value])))
            throw Error(value.name + " 与原附件不符，请核对文件名和内容");
          if (!matching(value, next)) next.push(value);
        } else {
          if (
            next.some((v) => v.name.toLowerCase() === value.name.toLowerCase())
          )
            throw Error(value.name + " 已添加，请先移除同名文件");
          next.push(value);
        }
        if (next.some((v) => v.kind !== value.kind))
          throw Error("图片和文档请分开发送");
        if (
          value.kind === "image" &&
          next.reduce((n, f) => n + f.size, 0) > 7_000_000
        )
          throw Error("图片合计最多 7 MB，请分批添加");
        if (
          next.reduce(
            (n, f) =>
              n + (f.kind === "text" ? Array.from(f.content).length : 0),
            0,
          ) > 60000
        )
          throw Error("文档合计超过 6 万字符，请分批添加");
      }
      if (retry) bind(next);
      else set(next);
      if (list.some((f) => /\.pdf$/i.test(f.name)))
        notice("PDF 最多提取前 50 页、6 万字符，发送前可预览提取结果");
    } catch (e) {
      const message = (e as Error).message;
      if (retry) fail(message);
      else notice(message);
    } finally {
      wait(false);
      pending.current = false;
    }
  }
  function prepare(p?: Plan) {
    fail("");
    bind(
      p?.retry != null && p.attachments
        ? wanted(p, p.retry).flatMap(
            (j) => matching(p.attachments![j], recent.current) ?? [],
          )
        : [],
    );
  }
  function source(p: Plan) {
    return p.retry != null ? resend : files;
  }
  function valid(p: Plan, rows: number[][], agents: string[]) {
    if (!p.attachments) return true;
    const required =
      p.retry != null ? wanted(p, p.retry) : p.attachments.map((_, j) => j);
    return (
      !reading &&
      required.every(
        (j) =>
          matching(p.attachments![j], source(p)) &&
          rows.some((row) => row.includes(j)),
      ) &&
      p.tasks.every(
        (t, i) =>
          (p.retry != null && p.retry !== i) ||
          p.attachments![0].kind !== "image" ||
          t.type !== "vision" ||
          (rows[i]?.length > 0 &&
            rows[i].length <= (p.imageLimits?.[agents[i]] ?? 1)),
      )
    );
  }
  function delivery(p: Plan, grants: number[][], merge: boolean, agents: string[]) {
    if (!p.attachments) return undefined;
    if (!valid(p, grants, agents)) throw Error("请补齐附件并确认授权");
    const contents = Object.fromEntries(
      [...new Set(grants.flat())].map((j) => [
        j,
        matching(p.attachments![j], source(p))!.content,
      ]),
    );
    return { grants, contents, merge };
  }
  function complete(turn: Turn) {
    const needed = new Set(
      turn.tasks
        .filter((t) => t.status !== "done" && turn.mode === "multi")
        .flatMap((t) => t.received || []),
    );
    const available = [...files, ...resend, ...recent.current];
    recent.current = (turn.attachments || []).flatMap((f, j) =>
      needed.has(j) ? (matching(f, available) ?? []) : [],
    );
    bind([]);
  }
  return {
    files,
    set,
    reading,
    error,
    upload,
    valid,
    source,
    delivery,
    prepare,
    complete,
    descriptors: files.map(({ name, kind, digest }) => ({
      name,
      kind,
      digest,
    })),
  };
}
type Uploads = ReturnType<typeof useUploads>;

export function Strip({
  uploads,
  disabled,
}: {
  uploads: Uploads;
  disabled: boolean;
}) {
  const [preview, view] = useState<UploadFile>();
  function move(from: number, to: number) {
    const next = [...uploads.files];
    [next[from], next[to]] = [next[to], next[from]];
    uploads.set(next);
  }
  return (
    <>
      {!!uploads.files.length && (
        <div className="attachmentTray">
          {uploads.files.map((f, i) => (
            <div className="attachmentChip" key={f.name}>
              <button
                className="bare"
                disabled={disabled}
                aria-label={"预览 " + f.name}
                onClick={() => view(f)}
              >
                {f.kind === "image" ? (
                  <img src={f.content} alt="" />
                ) : (
                  <FileText />
                )}
                <span>
                  {f.kind === "image" && uploads.files.length > 1
                    ? `${i + 1}. `
                    : ""}
                  {f.name}
                </span>
                {f.kind === "text" && (
                  <small>
                    {Array.from(f.content).length.toLocaleString()} 字符
                  </small>
                )}
              </button>
              {f.kind === "image" && uploads.files.length > 1 && (
                <>
                  <button
                    className="bare"
                    disabled={disabled || !i}
                    aria-label={"前移 " + f.name}
                    onClick={() => move(i, i - 1)}
                  >
                    <ChevronLeft />
                  </button>
                  <button
                    className="bare"
                    disabled={disabled || i === uploads.files.length - 1}
                    aria-label={"后移 " + f.name}
                    onClick={() => move(i, i + 1)}
                  >
                    <ChevronRight />
                  </button>
                </>
              )}
              <button
                className="bare"
                disabled={disabled}
                aria-label={"移除 " + f.name}
                onClick={() =>
                  uploads.set(uploads.files.filter((v) => v !== f))
                }
              >
                <X />
              </button>
            </div>
          ))}
        </div>
      )}
      {uploads.reading && <small role="status">正在读取附件…</small>}
      {preview && (
        <Modal title={preview.name} close={() => view(undefined)}>
          {preview.kind === "image" ? (
            <img className="picture" alt={preview.name} src={preview.content} />
          ) : (
            <pre className="attachmentPreview">{preview.content}</pre>
          )}
        </Modal>
      )}
    </>
  );
}

export function RetryFiles({
  plan,
  uploads,
}: {
  plan: Plan;
  uploads: Uploads;
}) {
  const input = useRef<HTMLInputElement>(null);
  const files = wanted(plan, plan.retry!).map((j) => plan.attachments![j]);
  if (!files.length) return <p>这项任务之前没有使用附件，本次只发送文字。</p>;
  const missing = files.filter((f) => !matching(f, uploads.source(plan)));
  return (
    <div className="retryFiles">
      <strong>核对原附件</strong>
      <small>
        {missing.length
          ? "请补齐同名且内容一致的文件，再勾选授权。"
          : "文件已核对。勾选后只重试这一项。"}
      </small>
      {files.map((f) => (
        <div key={f.name}>
          <span>{f.name}</span>
          {missing.includes(f) ? (
            <small>待补充</small>
          ) : (
            <span className="success">
              <Check />
              内容一致
            </span>
          )}
        </div>
      ))}
      {missing.length > 0 && (
        <>
          <input
            hidden
            ref={input}
            aria-label="重选原附件"
            type="file"
            accept={accept}
            multiple
            onChange={(e) => {
              uploads.upload(Array.from(e.target.files || []), plan);
              e.target.value = "";
            }}
          />
          <button
            disabled={uploads.reading}
            onClick={() => input.current?.click()}
          >
            <Upload />
            {uploads.reading ? "正在核对…" : "补充原附件"}
          </button>
        </>
      )}
      {uploads.error && <small className="error">{uploads.error}</small>}
    </div>
  );
}

export function DeliveryRows({
  plan,
  index,
  agent,
  uploads,
  selected,
  change,
}: {
  plan: Plan;
  index: number;
  agent: string;
  uploads: Uploads;
  selected: number[];
  change: (v: number[]) => void;
}) {
  const choices = wanted(plan, index);
  if (!choices.length) return <small>此任务只接收文字指令</small>;
  const images = plan.attachments![0].kind === "image";
  const limit = images ? (plan.imageLimits?.[agent] ?? 1) : 6;
  return (
    <div className="grants">
      {choices.length > limit && (
        <small>该模型每项最多接收 {limit} 张图片，请分开授权或改派。</small>
      )}
      {choices.length > 1 &&
        choices.length <= limit &&
        choices.every((j) =>
          matching(plan.attachments![j], uploads.source(plan)),
        ) && (
          <button
            className="link"
            onClick={() =>
              change(selected.length === choices.length ? [] : choices)
            }
          >
            {selected.length === choices.length
              ? "清空本项授权"
              : "本项全部勾选"}
          </button>
        )}
      {choices.map((j) => {
        const f = plan.attachments![j];
        return (
          <label key={f.name}>
            <input
              type="checkbox"
              aria-label={"任务 " + (index + 1) + " 接收 " + f.name}
              checked={selected.includes(j)}
              disabled={
                !matching(f, uploads.source(plan)) ||
                (!selected.includes(j) && selected.length >= limit)
              }
              onChange={(e) =>
                change(
                  e.target.checked
                    ? [...selected, j].sort((a, b) => a - b)
                    : selected.filter((k) => j !== k),
                )
              }
            />
            {images && plan.attachments!.length > 1 ? `图 ${j + 1} · ` : ""}
            {f.name}
          </label>
        );
      })}
    </div>
  );
}
