"""Local development fixture. Uses an isolated DB and no remote provider."""

import asyncio, os, tempfile, json, re
from fastapi.responses import StreamingResponse
import uvicorn
from fastapi import Request

root = tempfile.TemporaryDirectory()
os.environ["OMNI_HOME"] = root.name
from backend.app.main import app
from backend.app import ollama
from fastapi import FastAPI


async def empty_inventory():
    return []


ollama.inventory = empty_inventory
# Mounting the API alone does not run its health scheduler.
server = FastAPI(lifespan=app.router.lifespan_context)


@server.get("/mock/v1/models")
def models():
    return {"data": [{"id": "demo"}]}


@server.post("/mock/v1/chat/completions")
async def chat(r: Request):
    data = await r.json()
    text = data["messages"][0]["content"]
    if isinstance(text, list):
        text = text[0]["text"]
    answer = "OK"
    if text.startswith("选择项目工具"):
        answer = json.dumps(dict(tool="validate", query=""))
    if "候选模型" in text:
        id = re.search('"id": "([^"]+)"', text)[1]
        answer = json.dumps(
            dict(
                reason="测试服务",
                tasks=[
                    dict(
                        title="测试任务" + str(i + 1),
                        instruction="子任务" + str(i + 1),
                        agent=id,
                        type="simple",
                    )
                    for i in range(2 if "拆解为" in text else 1)
                ],
            )
        )
    if data.get("stream"):

        async def chunks():
            parts = ["执行完成", text]
            if data["model"] == "fixture-files" and "BRAVO" in text:
                parts = []
            if data["model"] == "fixture-queue":
                await asyncio.sleep(0.5)
                if text == "模拟空响应":
                    parts = []
                if "目标相对路径" in text:
                    parts = [json.dumps({"src/a.py": "a = 2\n", "b.py": "b = 2\n"})]
            if "生成错误语法" in text:
                parts = [chr(96) * 3 + "typescript\nconst a: = ;\n" + chr(96) * 3]
            if "生成加法脚本" in text:
                parts = [
                    chr(96) * 3 + "js\nfunction add(a,b){return a+b;}\n" + chr(96) * 3
                ]
            if data["model"] in ("fixture-east", "fixture-west"):
                await asyncio.sleep(0.4 if data["model"] == "fixture-east" else 0.85)
                parts = ["完成了", text.splitlines()[0]]
            if all(
                item in text
                for item in ("demo.py", "value = 1", "将 value 改为 2", "完整内容")
            ):
                parts = [chr(96) * 3 + "python\n", "value = 2\n" + chr(96) * 3]
            for part in parts:
                yield (
                    "data: "
                    + json.dumps(dict(choices=[dict(delta=dict(content=part))]))
                    + "\n\n"
                )
            if text == "模拟用量":
                yield 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'
            yield "data: [DONE]\n\n"

        return StreamingResponse(chunks(), media_type="text/event-stream")
    return dict(choices=[dict(message=dict(content=answer))])


server.mount("/", app)
if __name__ == "__main__":
    uvicorn.run(server, host="127.0.0.1", port=18767, log_level="warning")
