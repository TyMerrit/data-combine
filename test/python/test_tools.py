import ast
import json
import subprocess
import sys

from conftest import ROOT


def run(script, payload):
    p = subprocess.run([sys.executable, str(ROOT / script)], input=json.dumps(payload), capture_output=True, text=True, check=True)
    return p.stdout


def test_analyze_cells_defs_uses():
    cells = ["import pandas as pd", "df = pd.read_csv('x')\nn = len(df)", "df['y'] = df.x * 2", "%%sql out <<\nselect 1",
             "def f(a):\n    return a + n\nres = [f(i) for i in range(3)]"]
    r = json.loads(run("analyze_cells.py", cells))
    assert r[0]["defs"] == ["pd"]
    assert r[1] == {"defs": ["df", "n"], "uses": ["pd"], "ok": True}
    assert set(r[2]["defs"]) == {"df"} and r[2]["uses"] == ["df"]
    assert r[3]["defs"] == ["out"]
    assert r[4]["uses"] == ["n"]


def test_notebook_to_streamlit_is_valid_python():
    nb = {"title": "t", "cells": [
        {"kind": "markdown", "source": "# Title"},
        {"kind": "code", "source": "import matplotlib.pyplot as plt\n%matplotlib inline\nplt.plot([1, 2])\nplt.show()"},
        {"kind": "code", "source": "df.head()"},
        {"kind": "code", "source": "# hide\nsecret()"},
    ]}
    app = run("nb_to_streamlit.py", nb)
    ast.parse(app)
    assert "st.pyplot(plt.gcf(), clear_figure=True)" in app
    assert "st.write(df.head())" in app
    assert "secret" not in app
