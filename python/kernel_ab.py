# Injected into the Jupyter kernel by Data Combine's A/B panel.
# __DC_PARAMS__ is replaced with a JSON object:
#   {"df": name, "variant": col, "metric": col, "covariate": col|null, "control": value|null,
#    "weights": [..]|null, "alpha": 0.05}
# Prints a JSON result between <<DC>> markers.
def __dc_ab(params):
    import json
    import math
    import numpy as np

    try:
        from scipy import stats as st
    except Exception:  # scipy is optional
        st = None

    def norm_sf(z):
        return 0.5 * math.erfc(z / math.sqrt(2))

    def norm_ppf(p):  # Acklam-free: bisection on erfc, enough for CI quantiles
        lo, hi = -10.0, 10.0
        for _ in range(100):
            mid = (lo + hi) / 2
            if 1 - norm_sf(mid) < p:
                lo = mid
            else:
                hi = mid
        return (lo + hi) / 2

    def t_quant(q, dof):
        return float(st.t.ppf(q, dof)) if st is not None and math.isfinite(dof) else norm_ppf(q)

    def t_p(t, dof):  # two-sided
        return float(2 * st.t.sf(abs(t), dof)) if st is not None and math.isfinite(dof) else 2 * norm_sf(abs(t))

    def chi2_sf(x, k):
        if st is not None:
            return float(st.chi2.sf(x, k))
        # Wilson-Hilferty approximation
        z = ((x / k) ** (1 / 3) - (1 - 2 / (9 * k))) / math.sqrt(2 / (9 * k))
        return norm_sf(z)

    df = globals()[params["df"]]
    if type(df).__module__.startswith("polars"):
        df = df.to_pandas()

    alpha = float(params.get("alpha") or 0.05)
    cols = [params["variant"], params["metric"]] + ([params["covariate"]] if params.get("covariate") else [])
    d = df[cols].copy()
    n_total = len(d)
    d = d.dropna()
    dropped = n_total - len(d)
    var_col, y_col = params["variant"], params["metric"]
    d[y_col] = d[y_col].astype(float)
    labels = sorted(d[var_col].unique().tolist(), key=lambda v: str(v))
    if len(labels) < 2:
        raise ValueError(f"variant column has {len(labels)} group(s); need at least 2")

    control = params.get("control")
    ctrl = next((l for l in labels if str(l) == str(control)), labels[0]) if control is not None else labels[0]
    order = [ctrl] + [l for l in labels if l != ctrl]

    y_all = d[y_col].to_numpy()
    binary = bool(np.isin(np.unique(y_all), [0.0, 1.0]).all())

    # CUPED: y_adj = y - theta * (x - mean(x)), theta = cov(y, x) / var(x) estimated on the pooled sample
    cuped = None
    if params.get("covariate"):
        x = d[params["covariate"]].astype(float).to_numpy()
        vx = x.var(ddof=1)
        if vx > 0:
            theta = float(np.cov(y_all, x, ddof=1)[0, 1] / vx)
            d["__y_adj"] = y_all - theta * (x - x.mean())
            cuped = {"theta": theta, "variance_reduction": float(1 - d["__y_adj"].var(ddof=1) / d[y_col].var(ddof=1))}

    def group_stats(col):
        res = {}
        for l in order:
            y = d.loc[d[var_col] == l, col].to_numpy()
            n = len(y)
            m = float(y.mean()) if n else float("nan")
            sd = float(y.std(ddof=1)) if n > 1 else float("nan")
            res[l] = {"n": n, "mean": m, "sd": sd, "se": sd / math.sqrt(n) if n > 1 else float("nan")}
        return res

    def compare(gs):
        out = []
        c = gs[ctrl]
        for l in order[1:]:
            t = gs[l]
            diff = t["mean"] - c["mean"]
            v_t, v_c = t["se"] ** 2, c["se"] ** 2
            se = math.sqrt(v_t + v_c)
            # Welch-Satterthwaite degrees of freedom
            dof = (v_t + v_c) ** 2 / (v_t ** 2 / (t["n"] - 1) + v_c ** 2 / (c["n"] - 1)) if se > 0 else float("inf")
            q = t_quant(1 - alpha / 2, dof)
            tstat = diff / se if se > 0 else float("nan")
            # relative lift (mean_t / mean_c - 1), delta-method variance
            rel = rel_lo = rel_hi = None
            if c["mean"] != 0:
                rel = t["mean"] / c["mean"] - 1
                v_rel = v_t / c["mean"] ** 2 + t["mean"] ** 2 * v_c / c["mean"] ** 4
                rel_lo, rel_hi = rel - q * math.sqrt(v_rel), rel + q * math.sqrt(v_rel)
            out.append({"group": str(l), "diff": diff, "ci": [diff - q * se, diff + q * se], "se": se,
                        "df": dof, "t": tstat, "p": t_p(tstat, dof) if se > 0 else float("nan"),
                        "rel": rel, "rel_ci": [rel_lo, rel_hi] if rel is not None else None})
        return out

    gs = group_stats(y_col)
    result = {
        "control": str(ctrl), "groups": [str(l) for l in order], "binary": binary, "alpha": alpha,
        "rows_used": len(d), "rows_dropped_na": int(dropped),
        "group_stats": [{"group": str(l), **gs[l]} for l in order],
        "comparisons": compare(gs),
        "test": "Welch t-test" + (" (≈ z-test for proportions)" if binary else ""),
        "scipy": st is not None,
    }
    if cuped:
        gs_adj = group_stats("__y_adj")
        result["cuped"] = {**cuped, "comparisons": compare(gs_adj)}

    # SRM: chi-square goodness of fit of group sizes against the expected split
    counts = np.array([gs[l]["n"] for l in order], dtype=float)
    w = params.get("weights")
    w = np.array(w, dtype=float) if w and len(w) == len(order) else np.ones(len(order))
    expected = counts.sum() * w / w.sum()
    chi2 = float(((counts - expected) ** 2 / expected).sum())
    result["srm"] = {"chi2": chi2, "df": len(order) - 1, "p": chi2_sf(chi2, len(order) - 1),
                     "observed": counts.tolist(), "expected": expected.tolist()}

    # histograms on shared bins (1st-99th percentile for display; binary metrics -> 2 bins)
    if binary:
        edges = np.array([-0.5, 0.5, 1.5])
    else:
        lo, hi = np.percentile(y_all, [1, 99])
        if hi <= lo:
            lo, hi = float(y_all.min()), float(y_all.max()) + 1e-9
        edges = np.linspace(lo, hi, 31)
    hist = []
    for l in order:
        y = d.loc[d[var_col] == l, y_col].to_numpy()
        h, _ = np.histogram(np.clip(y, edges[0], edges[-1]), bins=edges)
        hist.append({"group": str(l), "density": (h / max(h.sum(), 1)).tolist()})
    result["hist"] = {"edges": edges.tolist(), "groups": hist}

    def clean(o):  # NaN/inf are not valid JSON
        if isinstance(o, float):
            return o if math.isfinite(o) else None
        if isinstance(o, dict):
            return {k: clean(v) for k, v in o.items()}
        if isinstance(o, list):
            return [clean(v) for v in o]
        return o

    print("<<DC>>" + json.dumps(clean(result)) + "<<DC>>")


try:
    try:
        __dc_ab(__DC_PARAMS__)
    except Exception as __dc_e:
        import json as __dc_json
        print("<<DC>>" + __dc_json.dumps({"error": f"{type(__dc_e).__name__}: {__dc_e}"}) + "<<DC>>")
        del __dc_json, __dc_e
finally:
    del __dc_ab
