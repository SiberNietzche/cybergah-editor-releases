import json, subprocess, struct, sys, re
d = json.load(open(sys.argv[1]))
ff = sys.argv[2]
def run(expr, n, rate):
    g = f"aevalsrc=exprs='{expr}':s={rate}:d={n/rate:.6f}"
    out = subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", g, "-f", "f64le", "-"], capture_output=True)
    if out.returncode: return None, out.stderr.decode()[:300]
    b = out.stdout
    return list(struct.unpack(f"<{len(b)//8}d", b)), None
worst = []
for o in d["out"]:
    assert not re.search(r"\bL\b", o["e"]), o["name"]
    e = "st(0,t);" + o["e"]  # exactly what Motion::at emits (time = t)
    vals, err = run(e, len(d["times"]), 10)
    if vals is None: print("ERR", o["name"], err); continue
    diff = max(abs(a - b) for a, b in zip(vals, o["js"]))
    worst.append((diff, o["name"]))
for m in d["masks"]:
    assert not re.search(r"\bQ\b", m["e"]), m["name"]
    for i, js in enumerate(m["js"]):
        X, Y, Q = (i*37) % 160, (i*23) % 90, (i % 10)/9
        e = m["e"].replace("W", "160").replace("H", "90")
        e = re.sub(r"\bX\b", str(X), e); e = re.sub(r"\bY\b", str(Y), e)
        e = "st(1,%r);" % Q + e  # exactly what the Rust mask filter emits
        vals, err = run(e, 1, 1)
        if vals is None: print("ERR", m["name"], err); break
        if abs(vals[0] - js) > 1e-9: worst.append((abs(vals[0]-js), f"mask.{m['name']}[{i}]"))
worst.sort(reverse=True)
print("checked", len(d["out"]), "motion +", len(d["masks"]), "masks; worst:", worst[:6])
