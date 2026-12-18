# Injected into the Jupyter kernel by Data Combine. Prints a JSON description of the
# dataframes / arrays that live in the kernel, between <<DC>> markers. Does not leave names behind.
def __dc_snapshot(max_cols=200, head_rows=5):
    import json

    g = globals()
    out = []

    def col_info(name, s, kind):
        info = {"name": str(name), "dtype": str(s.dtype)}
        try:
            if kind == "pandas":
                info["nulls"] = int(s.isna().sum())
                if len(s) <= 2_000_000:
                    info["nunique"] = int(s.nunique(dropna=True))
                if s.dtype.kind in "biufc" and len(s):
                    d = s.describe()
                    info["min"], info["mean"], info["max"] = float(d["min"]), float(d["mean"]), float(d["max"])
            else:  # polars
                info["nulls"] = int(s.null_count())
                if len(s) <= 2_000_000:
                    info["nunique"] = int(s.n_unique())
                if s.dtype.is_numeric() and len(s):
                    info["min"], info["mean"], info["max"] = float(s.min()), float(s.mean()), float(s.max())
        except Exception:
            pass
        return info

    for name, v in list(g.items()):
        if name.startswith("_"):
            continue
        t = type(v)
        mod, tn = t.__module__ or "", t.__name__
        try:
            if mod.startswith("pandas") and tn == "DataFrame":
                cols = [col_info(v.columns[i], v.iloc[:, i], "pandas") for i in range(min(v.shape[1], max_cols))]
                out.append({"name": name, "kind": "pandas.DataFrame", "shape": list(v.shape), "columns": cols,
                            "head": v.head(head_rows).to_string(max_cols=30, max_colwidth=40)})
            elif mod.startswith("polars") and tn == "DataFrame":
                cols = [col_info(c, v.get_column(c), "polars") for c in v.columns[:max_cols]]
                out.append({"name": name, "kind": "polars.DataFrame", "shape": list(v.shape), "columns": cols,
                            "head": str(v.head(head_rows))})
            elif mod.startswith("pandas") and tn == "Series":
                out.append({"name": name, "kind": "pandas.Series", "shape": [len(v)], "dtype": str(v.dtype),
                            "head": v.head(head_rows).to_string(max_rows=head_rows)})
            elif mod == "numpy" and tn == "ndarray":
                out.append({"name": name, "kind": "numpy.ndarray", "shape": list(v.shape), "dtype": str(v.dtype)})
        except Exception as e:  # never break the user's kernel
            out.append({"name": name, "kind": tn, "error": str(e)[:200]})

    print("<<DC>>" + json.dumps(out) + "<<DC>>")


try:
    __dc_snapshot()
finally:
    del __dc_snapshot
