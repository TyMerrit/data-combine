"""Static def/use analysis of notebook code cells (run by Data Combine with a local Python, stdlib only).

stdin:  JSON list of cell sources (strings)
stdout: JSON list of {"defs": [...], "uses": [...], "ok": bool}
A name is "used" if the cell reads it before defining it itself. Mutations like df["x"] = ..., df.x = ...,
df.drop(..., inplace=True) are not distinguishable statically, so subscript/attribute assignment counts as
both a use and a def of the base name.
"""
import ast
import builtins
import json
import re
import sys

BUILTINS = set(dir(builtins)) | {"display", "get_ipython", "In", "Out", "exit", "quit"}
SQL_ASSIGN = re.compile(r"^%%sql\s+(\w+)\s*<<")


def strip_magics(src: str) -> str:
    lines = []
    for line in src.splitlines():
        s = line.lstrip()
        if s.startswith(("%", "!")):
            # keep indentation valid: replace with pass
            lines.append(line[: len(line) - len(s)] + "pass")
        else:
            lines.append(line)
    return "\n".join(lines)


def base_name(node):
    while isinstance(node, (ast.Attribute, ast.Subscript)):
        node = node.value
    return node.id if isinstance(node, ast.Name) else None


class Collector(ast.NodeVisitor):
    def __init__(self):
        self.loads, self.stores = [], []

    def visit_Name(self, n):
        (self.loads if isinstance(n.ctx, ast.Load) else self.stores).append(n.id)

    def visit_Attribute(self, n):
        if isinstance(n.ctx, ast.Store):
            b = base_name(n)
            if b:
                self.loads.append(b)
                self.stores.append(b)
            self.visit(n.value)
        else:
            self.generic_visit(n)

    visit_Subscript = visit_Attribute

    def visit_FunctionDef(self, n):
        self.stores.append(n.name)
        for d in n.decorator_list:
            self.visit(d)
        # free variables read inside the body count as uses
        inner = Collector()
        for stmt in n.body:
            inner.visit(stmt)
        args = {a.arg for a in ast.walk(n.args) if isinstance(a, ast.arg)}
        self.loads.extend(x for x in inner.loads if x not in args and x not in inner.stores)

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, n):
        self.stores.append(n.name)
        for b in n.bases:
            self.visit(b)

    def visit_Lambda(self, n):
        inner = Collector()
        inner.visit(n.body)
        args = {a.arg for a in ast.walk(n.args) if isinstance(a, ast.arg)}
        self.loads.extend(x for x in inner.loads if x not in args)

    def visit_Import(self, n):
        for a in n.names:
            self.stores.append((a.asname or a.name).split(".")[0])

    def visit_ImportFrom(self, n):
        for a in n.names:
            if a.name != "*":
                self.stores.append(a.asname or a.name)

    def visit_AugAssign(self, n):
        b = base_name(n.target)
        if b:
            self.loads.append(b)
            self.stores.append(b)
        self.visit(n.value)

    def _comp(self, n):
        inner = Collector()
        inner.generic_visit(n)
        targets = set(inner.stores)
        self.loads.extend(x for x in inner.loads if x not in targets)

    visit_ListComp = visit_SetComp = visit_DictComp = visit_GeneratorExp = _comp


def analyze(src: str):
    m = SQL_ASSIGN.match(src.lstrip())
    if m:
        return {"defs": [m.group(1)], "uses": [], "ok": True}
    if src.lstrip().startswith("%%"):
        return {"defs": [], "uses": [], "ok": True}
    try:
        tree = ast.parse(strip_magics(src))
    except SyntaxError:
        return {"defs": [], "uses": [], "ok": False}
    defined, uses, defs = set(), [], []
    for stmt in tree.body:
        c = Collector()
        c.visit(stmt)
        for x in c.loads:
            if x not in defined and x not in BUILTINS and x not in uses:
                uses.append(x)
        for x in c.stores:
            defined.add(x)
            if x not in defs:
                defs.append(x)
    return {"defs": defs, "uses": uses, "ok": True}


if __name__ == "__main__":
    cells = json.load(sys.stdin)
    json.dump([analyze(s) for s in cells], sys.stdout)
