"""Start a single loopback-only instance. A stop request drains active HTTP calls."""

import asyncio
import sys
import webbrowser
import uvicorn
from backend.app.main import app
from backend.app.store import ROOT, HOME

STOP = HOME / "stop.request"
URL = "http://127.0.0.1:8765"


async def start():
    if not (ROOT / "frontend/dist/index.html").is_file():
        raise SystemExit("Build frontend first: npm --prefix frontend run build")
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=8765, access_log=False)
    )

    async def watch():
        while not server.started:
            await asyncio.sleep(0.1)
        STOP.unlink(missing_ok=True)
        if "--open" in sys.argv:
            webbrowser.open(URL)
        while not STOP.exists():
            await asyncio.sleep(0.5)
        server.should_exit = True

    task = asyncio.create_task(watch())
    try:
        await server.serve()
    finally:
        task.cancel()


if __name__ == "__main__":
    if "--stop" in sys.argv:
        STOP.touch()
    else:
        asyncio.run(start())
