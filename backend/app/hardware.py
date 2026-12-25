"""Optional NVIDIA telemetry. The UI remains functional without the driver."""

try:
    import pynvml as nv
except (ImportError, OSError):
    nv = None


def gpu_memory():
    if nv is None:
        return None
    try:
        nv.nvmlInit()
        try:
            devices = [
                nv.nvmlDeviceGetMemoryInfo(nv.nvmlDeviceGetHandleByIndex(i))
                for i in range(nv.nvmlDeviceGetCount())
            ]
            devices = [d for d in devices if d.total > 0 and 0 <= d.free <= d.total]
            if not devices:
                return None
            card = max(devices, key=lambda d: d.free)
            return dict(
                total=round(card.total / 2**30, 1),
                free=round(card.free / 2**30, 1),
                usedPercent=round(100 * (card.total - card.free) / card.total, 1),
                low=card.free < 2**30 or card.free < card.total * 0.10,
            )
        finally:
            nv.nvmlShutdown()
    except (nv.NVMLError, OSError, AttributeError):
        return None
