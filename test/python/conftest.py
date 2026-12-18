import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2] / "python"


def run_kernel_script(name, params=None, env=None):
    """Execute a kernel-injected script the way the extension does and parse its <<DC>> JSON."""
    import contextlib
    import io

    src = (ROOT / name).read_text()
    if params is not None:
        src = src.replace("__DC_PARAMS__", f'__import__("json").loads({json.dumps(json.dumps(params))})')
    g = dict(env or {})
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        exec(src, g)
    leftovers = [k for k in g if k.startswith("__dc")]
    assert not leftovers, f"script left names in the kernel: {leftovers}"
    return json.loads(re.search(r"<<DC>>(.*)<<DC>>", buf.getvalue(), re.S).group(1))
