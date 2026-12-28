# validate_examples.py — validate every *.dsp.xml under a directory against the DSP protocol XSD,
# then run the structural rules the XSD cannot express (tool-body match, references, write declaration).
# usage: python validate_examples.py <protocol.xsd> <examples_dir>
import glob
import io
import os
import sys
from lxml import etree

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
xsd_path, ex_dir = sys.argv[1], sys.argv[2]
schema = etree.XMLSchema(etree.parse(xsd_path))
NS = {"p": "urn:dsp:protocol:2"}
P = "{urn:dsp:protocol:2}"

FORMULA_OPS = {"select", "filter", "derive", "join", "aggregate", "sort", "pivot", "unpivot", "limit", "union", "unnest"}
BODY = {
    # sql 步骤的正文二选一：手写 <sql>，或声明式 <query>（内核按方言转写成 SQL）
    "sql": lambda st: st.get("datasource") and (st.find("p:sql", NS) is not None) != (st.find("p:query", NS) is not None),
    "formula": lambda st: any(st.find("p:" + op, NS) is not None for op in FORMULA_OPS),
    "expr": lambda st: st.find("p:expr", NS) is not None,
    "script": lambda st: st.find("p:code", NS) is not None and st.find("p:out", NS) is not None,
    "http": lambda st: st.find("p:request", NS) is not None,
    "render": lambda st: st.get("to") is not None,
    "llm": lambda st: st.find("p:prompt", NS) is not None,
    "protocol": lambda st: st.find("p:call", NS) is not None,
}


def ref_ok(ref, products):
    """A reference is valid if it names a step (main product) or step.product, or inputs.<file input>."""
    head, _, rest = ref.partition(".")
    if head == "inputs":
        return rest in products["__inputs__"]
    return head in products and (rest == "" or rest in products[head])


def check_semantics(root):
    problems = []
    steps = root.findall(".//p:step", NS)
    products = {"__inputs__": {p.get("name") for p in root.findall(".//p:inputs/p:param[@type='file']", NS)}}
    for st in steps:
        names = [o.get("name") for o in st.findall("p:out", NS)]
        products.setdefault(st.get("id"), set()).update(names or ["out"])
    for st in steps:
        sid, tool = st.get("id"), st.get("tool")
        rule = BODY.get(tool)
        if rule is None:
            problems.append(f"step {sid}: unknown tool {tool}")
        elif not rule(st):
            problems.append(f"step {sid}: body does not match tool {tool}")
        if tool == "sql" and not st.get("datasource"):
            problems.append(f"step {sid}: sql step without datasource (no in-memory SQL)")
        if tool == "sql" and st.find("p:sql", NS) is not None and st.find("p:query", NS) is not None:
            problems.append(f"step {sid}: sql step must use either <sql> or <query>, not both")
        if tool == "http":
            req = st.find("p:request", NS)
            if req is not None:
                if req.get("method", "GET") != "GET" and req.get("effect") is None:
                    problems.append(f"step {sid}: non-GET request must declare effect")
                url = req.get("url", "")
                if url and not url.startswith(("https://", "http://")):
                    problems.append(f"step {sid}: url must have a literal scheme and host")
        if st.get("depends"):
            problems.append(f"step {sid}: depends is replaced by from")
    refs = []
    for st in steps:
        sid = st.get("id")
        refs += [(sid, r) for r in (st.get("from") or "").split(",") if r]
        refs += [(sid, e.get("from")) for e in st.iterfind(".//p:in", NS)]
        for j in st.iterfind(".//p:join", NS):
            refs += [(sid, j.get("left")), (sid, j.get("right"))]
        for u in st.iterfind(".//p:union", NS):
            refs += [(sid, r) for r in (u.get("with") or "").split(",") if r]
        refs += [(sid, e.get("from")) for e in st.iterfind(".//p:sheet", NS)]
    refs += [("outputs", e.get("from")) for e in root.iterfind(".//p:outputs/p:output", NS)]
    refs += [("tests", e.get("from")) for e in root.iterfind(".//p:tests//p:expect", NS)]
    for where, r in refs:
        if r and not ref_ok(r, products):
            problems.append(f"{where}: dangling reference {r}")
    return problems


files = sorted(glob.glob(os.path.join(ex_dir, "*.dsp.xml")))
bad = 0
for f in files:
    doc = etree.parse(f)
    name = os.path.basename(f)
    if not schema.validate(doc):
        bad += 1
        print("INVALID", name)
        for e in schema.error_log:
            print("   ", e.line, e.message)
        continue
    root = doc.getroot()
    problems = check_semantics(root)
    steps = root.findall(".//p:step", NS)
    if problems:
        bad += 1
        print("INVALID", name)
        for p in problems:
            print("   ", p)
        continue
    print("VALID  ", name, "| steps:", len(steps), "| tools:", ",".join(sorted({s.get("tool") for s in steps})))
print("files:", len(files), "invalid:", bad)
sys.exit(1 if bad else 0)
