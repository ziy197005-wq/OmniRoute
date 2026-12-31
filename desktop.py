"""Windows tray entry point for the packaged loopback workbench."""

import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from pathlib import Path

import httpx
import uvicorn
import win32api
import win32con as wc
import win32gui as gui

CLASS = "OmniRoute.Desktop.016"
APP = "OmniRoute"
EVENT = wc.WM_USER + 7
OPEN = wc.WM_USER + 8
PORT = 8766


def launch(url):
    for key in ("ProgramFiles(x86)", "ProgramFiles"):
        exe = Path(os.environ.get(key, "")) / "Microsoft/Edge/Application/msedge.exe"
        if exe.is_absolute() and exe.is_file():
            subprocess.Popen([str(exe), "--app=" + url])
            return
    webbrowser.open(url)


def tray(server, url, check):
    def handle(hwnd, msg, wparam, lparam):
        if msg == OPEN or (msg == EVENT and lparam == wc.WM_LBUTTONUP):
            launch(url)
        elif msg == EVENT and lparam == wc.WM_RBUTTONUP:
            menu = gui.CreatePopupMenu()
            try:
                gui.AppendMenu(menu, wc.MF_STRING, 1, "打开 OmniRoute")
                gui.AppendMenu(menu, wc.MF_STRING, 2, "退出并停止服务")
                x, y = gui.GetCursorPos()
                gui.SetForegroundWindow(hwnd)
                gui.TrackPopupMenu(menu, wc.TPM_LEFTALIGN, x, y, 0, hwnd, None)
            finally:
                gui.DestroyMenu(menu)
        elif msg == wc.WM_COMMAND:
            if wparam == 1:
                launch(url)
            elif wparam == 2:
                gui.DestroyWindow(hwnd)
        elif msg == wc.WM_DESTROY:
            server.should_exit = True
            if not check:
                gui.Shell_NotifyIcon(gui.NIM_DELETE, (hwnd, 0))
            gui.PostQuitMessage(0)
        else:
            return gui.DefWindowProc(hwnd, msg, wparam, lparam)
        return 0

    cls = gui.WNDCLASS()
    cls.hInstance = win32api.GetModuleHandle(None)
    cls.lpszClassName = CLASS
    cls.lpfnWndProc = handle
    atom = gui.RegisterClass(cls)
    hwnd = gui.CreateWindow(atom, APP, 0, 0, 0, 0, 0, 0, 0, cls.hInstance, None)
    icon = gui.LoadImage(cls.hInstance, 1, wc.IMAGE_ICON, 0, 0, wc.LR_DEFAULTSIZE)
    if check:
        if not icon:
            raise RuntimeError("无法读取图标")
        gui.PostMessage(hwnd, wc.WM_COMMAND, 2, 0)
    else:
        flags = gui.NIF_ICON | gui.NIF_MESSAGE | gui.NIF_TIP
        gui.Shell_NotifyIcon(gui.NIM_ADD, (hwnd, 0, flags, EVENT, icon, APP))
        launch(url)
    gui.PumpMessages()


def run(check):
    from backend.app.main import app
    from backend.app.store import protect, reveal

    if not check:
        other = gui.FindWindow(CLASS, APP)
        if other:
            gui.PostMessage(other, OPEN, 0, 0)
            return
    # Bind first, so a different listener can never receive the launch URL.
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0 if check else PORT))
        url = "http://127.0.0.1:" + str(listener.getsockname()[1])
        server = uvicorn.Server(
            uvicorn.Config(
                app,
                host="127.0.0.1",
                log_config=None,
                access_log=False,
                loop="asyncio",
                http="h11",
                ws="none",
                timeout_graceful_shutdown=15,
            )
        )
        worker = threading.Thread(
            target=server.run, kwargs={"sockets": [listener]}, daemon=True
        )
        worker.start()
        try:
            deadline = time.monotonic() + 12
            while not server.started:
                if not worker.is_alive() or time.monotonic() >= deadline:
                    raise RuntimeError("本机服务启动失败")
                time.sleep(0.08)
            if check:
                with httpx.Client(
                    base_url=url, trust_env=False, headers={"X-OmniRoute": "1"}
                ) as c:
                    home = c.get("/").raise_for_status().text
                    state = c.get("/api/state").raise_for_status().json()
                    queue = c.get("/api/queue").raise_for_status().json()
                    config = c.get("/api/config").raise_for_status().json()
                    report = (
                        c.post(
                            "/api/analyze", json={"path": "demo.py", "text": "x = 1"}
                        )
                        .raise_for_status()
                        .json()
                    )
                    preview = c.post(
                        "/api/route-preview",
                        json={"draft": state["settings"], "text": "demo"},
                    ).raise_for_status().json()
                    asset = home.split('src="')[1].split('"')[0]
                    from backend.app.store import ROOT

                    wasm = next(
                        (ROOT / "frontend/dist/assets").glob("emscripten-module-*.wasm")
                    )
                    binary = c.get("/assets/" + wasm.name).raise_for_status()
                    if (
                        "OmniRoute" not in home
                        or binary.content[:4] != b"\x00asm"
                        or "budget" not in state
                        or "weights" not in state
                        or not {"openai", "ollama", "cli", "anthropic", "gemini"}
                        <= state["protocols"].keys()
                        or state["healthChecks"] != {}
                        or len(state["comparison"]["windows"]) != 3
                        or "mode" not in preview
                        or queue["items"]
                        or config["current"]["format"] != "OmniRoute.routes.1"
                        or report["parser"] != "Python"
                        or "任务模板" not in c.get(asset).raise_for_status().text
                    ):
                        raise RuntimeError("桌面资源检查失败")
                    if reveal("fixture", protect("fixture", "test")) != "test":
                        raise RuntimeError("无法访问本机凭据保护")
            tray(server, url, check)
        finally:
            server.should_exit = True
            worker.join(18)


if __name__ == "__main__":
    import multiprocessing

    multiprocessing.freeze_support()
    if "--verify" in sys.argv:
        with tempfile.TemporaryDirectory() as directory:
            os.environ["OMNI_HOME"] = directory
            try:
                run(True)
            except Exception:
                import traceback

                Path(sys.executable).with_suffix(".verify.log").write_text(
                    traceback.format_exc(), encoding="utf-8"
                )
                sys.exit(1)
    else:
        os.environ["OMNI_HOME"] = str(Path(os.environ["LOCALAPPDATA"]) / APP)
        try:
            run(False)
        except Exception as error:
            gui.MessageBox(
                0,
                f"无法启动工作台，请检查端口 {PORT} 和数据目录。\n{error}",
                APP,
                wc.MB_ICONERROR,
            )
            sys.exit(1)
