# Injected into the Jupyter kernel by Data Combine. Talks to Snowflake with snowflake-connector-python,
# using a connection from ~/.snowflake/connections.toml (named, or the default one).
# __DC_PARAMS__ = {"action": "query"|"databases"|"schemas"|"objects"|"columns", "connection": str,
#                  "sql": str, "var": str|null, "limit": int, "db": str, "schema": str, "table": str}
def __dc_sql(p):
    import json
    import time

    g = globals()
    name = p.get("connection") or ""
    conn = g.get("_dc_sf_conn")
    if conn is None or conn.is_closed() or g.get("_dc_sf_name", "") != name:
        import snowflake.connector as sc
        conn = sc.connect(connection_name=name) if name else sc.connect()
        g["_dc_sf_conn"], g["_dc_sf_name"] = conn, name

    q = lambda s: '"' + str(s).replace('"', '""') + '"'

    def show(sql, field="name"):
        cur = conn.cursor()
        try:
            cur.execute(sql)
            cols = [d[0].lower() for d in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]
        finally:
            cur.close()

    a = p["action"]
    if a == "query":
        cur = conn.cursor()
        try:
            t0 = time.time()
            cur.execute(p["sql"])
            if cur.description is None:
                res = {"rows": cur.rowcount, "columns": [], "preview": {"columns": [], "data": []},
                       "elapsed": time.time() - t0, "query_id": cur.sfqid, "var": None}
            else:
                try:
                    df = cur.fetch_pandas_all()
                except Exception:
                    import pandas as pd
                    df = pd.DataFrame(cur.fetchall(), columns=[d[0] for d in cur.description])
                if p.get("var"):
                    g[p["var"]] = df
                lim = int(p.get("limit") or 100)
                prev = json.loads(df.head(lim).to_json(orient="split", date_format="iso", default_handler=str))
                res = {"rows": len(df), "columns": [{"name": str(c), "dtype": str(t)} for c, t in df.dtypes.items()],
                       "preview": {"columns": prev["columns"], "data": prev["data"]},
                       "elapsed": time.time() - t0, "query_id": cur.sfqid, "var": p.get("var")}
        finally:
            cur.close()
    elif a == "databases":
        res = [r["name"] for r in show("SHOW TERSE DATABASES")]
    elif a == "schemas":
        res = [r["name"] for r in show(f"SHOW TERSE SCHEMAS IN DATABASE {q(p['db'])}")]
    elif a == "objects":
        res = [{"name": r["name"], "kind": r.get("kind")} for r in show(f"SHOW TERSE OBJECTS IN SCHEMA {q(p['db'])}.{q(p['schema'])}")]
    elif a == "columns":
        cur = conn.cursor()
        try:
            cur.execute(f"SELECT column_name, data_type, is_nullable, comment FROM {q(p['db'])}.information_schema.columns "
                        "WHERE table_schema = %s AND table_name = %s ORDER BY ordinal_position", (p["schema"], p["table"]))
            res = [{"name": r[0], "type": r[1], "nullable": r[2] == "YES", "comment": r[3]} for r in cur.fetchall()]
        finally:
            cur.close()
    else:
        raise ValueError(f"unknown action {a}")
    print("<<DC>>" + json.dumps(res, default=str) + "<<DC>>")


try:
    try:
        __dc_sql(__DC_PARAMS__)
    except Exception as __dc_e:
        import json as __dc_json
        print("<<DC>>" + __dc_json.dumps({"error": f"{type(__dc_e).__name__}: {__dc_e}"}) + "<<DC>>")
        del __dc_json, __dc_e
finally:
    del __dc_sql
