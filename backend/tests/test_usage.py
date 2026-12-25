from types import SimpleNamespace
from backend.app import hardware


def test_gpu_uses_raw_bytes(monkeypatch):
    cards = [
        SimpleNamespace(total=0, free=0),
        SimpleNamespace(total=8 * 2**30, free=6208 * 2**20),
    ]
    fake = SimpleNamespace(
        nvmlInit=lambda: None,
        nvmlShutdown=lambda: None,
        nvmlDeviceGetCount=lambda: len(cards),
        nvmlDeviceGetHandleByIndex=lambda i: i,
        nvmlDeviceGetMemoryInfo=cards.__getitem__,
    )
    monkeypatch.setattr(hardware, "nv", fake)
    assert hardware.gpu_memory() == dict(total=8, free=6.1, usedPercent=24.2, low=False)
    cards.pop()
    assert hardware.gpu_memory() is None
