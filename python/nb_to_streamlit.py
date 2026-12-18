"""Convert notebook cells to a Streamlit app (run by Data Combine with a local Python, stdlib only).

stdin:  JSON {"title": str, "cells": [{"kind": "code"|"markdown", "source": str}]}
stdout: app source code

- markdown cells -> st.markdown
- a trailing bare expression in a code cell -> st.write(expr)  (DataFrames, plotly/altair/matplotlib figures, text)
- plt.show() -> st.pyplot(plt.gcf()); display(x) -> st.write(x)
- IPython magics / shell lines are commented out
- cells whose first line is "# hide" or "# no-app" are skipped
"""
import ast
import json
import sys


class Rewrite(ast.NodeTransformer):
    def visit_Expr(self, node):
        self.generic_visit(node)
        call = node.value
        if isinstance(call, ast.Call):
            f = call.func
            if isinstance(f, ast.Attribute) and f.attr == "show" and isinstance(f.value, ast.Name) and f.value.id == "plt":
                return ast.parse("st.pyplot(plt.gcf(), clear_figure=True)").body[0]
            if isinstance(f, ast.Name) and f.id == "display":
                return ast.Expr(ast.Call(ast.Attribute(ast.Name("st", ast.Load()), "write", ast.Load()), call.args, []))
        return node


def convert_code(src: str) -> str:
    lines = []
    for line in src.splitlines():
        s = line.lstrip()
        lines.append(line[: len(line) - len(s)] + "# " + s if s.startswith(("%", "!")) else line)
    text = "\n".join(lines)
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return "# (cell skipped: syntax error)\n" + "\n".join("# " + l for l in text.splitlines())
    tree = Rewrite().visit(tree)
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last = tree.body[-1].value
        is_call_to = lambda name: isinstance(last, ast.Call) and isinstance(last.func, ast.Attribute) and \
            isinstance(last.func.value, ast.Name) and last.func.value.id == name
        if not is_call_to("st") and not (isinstance(last, ast.Constant) and isinstance(last.value, str)):
            tree.body[-1] = ast.Expr(ast.Call(ast.Attribute(ast.Name("st", ast.Load()), "write", ast.Load()), [last], []))
    ast.fix_missing_locations(tree)
    return ast.unparse(tree)


def main():
    nb = json.load(sys.stdin)
    out = [
        '"""Streamlit app generated from a notebook by Data Combine. Edit freely; the preview reloads on save."""',
        "import streamlit as st",
        "",
        f"st.set_page_config(page_title={nb.get('title', 'Analysis')!r}, layout='wide')",
        "",
    ]
    for c in nb["cells"]:
        src = c["source"].rstrip()
        if not src or src.splitlines()[0].strip().lower() in ("# hide", "# no-app"):
            continue
        if c["kind"] == "markdown":
            out.append(f"st.markdown({src!r})")
        else:
            out.append(convert_code(src))
        out.append("")
    sys.stdout.write("\n".join(out))


if __name__ == "__main__":
    main()
