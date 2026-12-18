import numpy as np
import pandas as pd
import pytest
from scipy import stats

from conftest import run_kernel_script


@pytest.fixture
def exp():
    rng = np.random.default_rng(1)
    n = 20000
    df = pd.DataFrame({"variant": rng.choice(["A", "B"], n), "pre": rng.normal(10, 3, n)})
    df["rev"] = 0.8 * df.pre + rng.normal(0, 2, n) + np.where(df.variant == "B", 0.1, 0)
    df["conv"] = (rng.random(n) < np.where(df.variant == "B", 0.11, 0.10)).astype(int)
    return df


def test_welch_matches_scipy(exp):
    r = run_kernel_script("kernel_ab.py", {"df": "exp", "variant": "variant", "metric": "rev", "covariate": None,
                                           "control": "A", "weights": None, "alpha": 0.05}, {"exp": exp})
    a, b = exp.rev[exp.variant == "A"], exp.rev[exp.variant == "B"]
    ref = stats.ttest_ind(b, a, equal_var=False)
    c = r["comparisons"][0]
    assert c["diff"] == pytest.approx(b.mean() - a.mean())
    assert c["p"] == pytest.approx(ref.pvalue, rel=1e-9)
    ci = ref.confidence_interval(0.95)
    assert c["ci"] == pytest.approx([ci.low, ci.high], rel=1e-9)


def test_cuped_reduces_variance_and_srm_ok(exp):
    r = run_kernel_script("kernel_ab.py", {"df": "exp", "variant": "variant", "metric": "rev", "covariate": "pre",
                                           "control": None, "weights": [1, 1], "alpha": 0.05}, {"exp": exp})
    assert r["cuped"]["variance_reduction"] > 0.4
    plain, adj = r["comparisons"][0], r["cuped"]["comparisons"][0]
    assert adj["ci"][1] - adj["ci"][0] < plain["ci"][1] - plain["ci"][0]
    assert r["srm"]["p"] > 0.001


def test_srm_detected(exp):
    skew = pd.concat([exp, exp[exp.variant == "B"].head(1500)])
    r = run_kernel_script("kernel_ab.py", {"df": "skew", "variant": "variant", "metric": "conv", "covariate": None,
                                           "control": None, "weights": None, "alpha": 0.05}, {"skew": skew})
    assert r["binary"] is True
    assert r["srm"]["p"] < 0.001


def test_errors_are_reported(exp):
    r = run_kernel_script("kernel_ab.py", {"df": "exp", "variant": "nope", "metric": "rev", "covariate": None,
                                           "control": None, "weights": None, "alpha": 0.05}, {"exp": exp})
    assert "error" in r


def test_snapshot_describes_frames(exp):
    out = run_kernel_script("kernel_snapshot.py", env={"exp": exp, "arr": np.zeros((3, 4))})
    by = {v["name"]: v for v in out}
    assert by["exp"]["shape"] == [20000, 4]
    assert {c["name"] for c in by["exp"]["columns"]} == {"variant", "pre", "rev", "conv"}
    assert by["arr"]["kind"] == "numpy.ndarray"
