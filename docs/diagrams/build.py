#!/usr/bin/env python3
"""Draws docs/diagrams/*.svg with fixed positions: straight lines, right angles, nothing auto-laid-out.
Usage: python3 docs/diagrams/build.py"""
import os
HERE = os.path.dirname(os.path.abspath(__file__))
FONT = "system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
INK, MUTED, LINE = "#1d1d1b", "#6b6b66", "#5b5b57"
FILL = {"step": ("#ffffff", "#c9c9c2"), "ask": ("#eef4fb", "#2f5d8a"), "good": ("#e8f4ec", "#2e7d4f"),
        "back": ("#fbf1e1", "#9a6700"), "stop": ("#fbe9e7", "#b3261e"), "wait": ("#f0ebf7", "#6a4c93"),
        "zone": ("#f7f7f5", "#e4e4df"), "store": ("#ffffff", "#2f5d8a")}

class Svg:
    def __init__(s, w, h): s.w, s.h, s.out = w, h, []
    def box(s, x, y, w, h, lines, kind="step", r=10, bold=None, size=15):
        f, st = FILL[kind]
        s.out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{f}" stroke="{st}" stroke-width="1.5"/>')
        lines = lines if isinstance(lines, list) else [lines]
        lh = size * 1.35; y0 = y + h / 2 - lh * (len(lines) - 1) / 2
        for i, t in enumerate(lines):
            weight = 600 if (bold if bold is not None else i == 0) else 400
            color = INK if i == 0 else MUTED
            s.text(x + w / 2, y0 + i * lh, t, size=size if i == 0 else size - 2, weight=weight, color=color)
    def zone(s, x, y, w, h, title):
        f, st = FILL["zone"]
        s.out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="14" fill="{f}" stroke="{st}" stroke-width="1.5"/>')
        s.text(x + 16, y + 24, title, size=13, weight=700, color=MUTED, anchor="start", caps=True)
    def text(s, x, y, t, size=15, weight=400, color=INK, anchor="middle", caps=False):
        t = t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        extra = ' letter-spacing="1.2"' if caps else ""
        s.out.append(f'<text x="{x}" y="{y}" font-family="{FONT}" font-size="{size}" font-weight="{weight}" fill="{color}" text-anchor="{anchor}" dominant-baseline="middle"{extra}>{t.upper() if caps else t}</text>')
    def path(s, pts, dashed=False, label=None, at=0, dx=0, dy=-10, anchor="middle", color=LINE):
        d = "M" + " L".join(f"{x},{y}" for x, y in pts)
        dash = ' stroke-dasharray="6 5"' if dashed else ""
        s.out.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="1.6"{dash} marker-end="url(#arrow)"/>')
        if label:
            (x1, y1), (x2, y2) = pts[at], pts[at + 1]
            s.label((x1 + x2) / 2 + dx, (y1 + y2) / 2 + dy, label, anchor)
    def label(s, x, y, t, anchor="middle"):
        w = len(t) * 6.9 + 12
        x0 = x - w / 2 if anchor == "middle" else x - 6 if anchor == "start" else x - w + 6
        s.out.append(f'<rect x="{x0}" y="{y - 11}" width="{w}" height="22" rx="5" fill="#ffffff" opacity="0.92"/>')
        s.text(x, y, t, size=13, color=MUTED, anchor=anchor)
    def save(s, name):
        head = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{s.w}" height="{s.h}" viewBox="0 0 {s.w} {s.h}">'
                f'<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
                f'<path d="M0,0 L10,5 L0,10 z" fill="{LINE}"/></marker></defs>'
                f'<rect width="{s.w}" height="{s.h}" rx="16" fill="#ffffff"/>')
        open(os.path.join(HERE, name), "w").write(head + "".join(s.out) + "</svg>\n")
        print("wrote", name)

# ---- What happens to a change: one straight spine; every exit goes right to its outcome.
def flow():
    s = Svg(980, 960)
    X, W, H = 40, 400, 54            # spine
    OX, OW = 560, 300                 # outcomes
    rows = [
        ("step", ["Intent filed", "what should be true when it is done"], None),
        ("step", ["Agent starts an attempt", "its own branch and a time-limited lease"], None),
        ("step", ["Agent pushes its branch and submits"], None),
        ("step", ["Queue", "oldest first, one at a time"], None),
        ("ask", ["Inside its paths, its token's scope and the size limit?"], ("no", "back", ["Failed", "back to the agent with the reason"])),
        ("ask", ["Changes a path docket.json marks never?"], ("yes", "stop", ["Rejected", "agents may not change it"])),
        ("ask", ["Merges cleanly onto the newest main?"], ("no", "back", ["Conflict", "back to the agent with the files"])),
        ("step", ["Checks run on that merge result", "your tests, then your GitHub Actions"], None),
        ("ask", ["Every required check passed?"], ("no", "back", ["Failed", "back to the agent with the output"])),
        ("ask", ["Needs a person, and not approved yet?"], ("yes", "wait", ["Waiting for a named approver", "in the review inbox"])),
        ("good", ["Server pushes that exact commit to main", "trailers: intent, agent, evidence, approver"], None),
    ]
    gap, y = 26, 30
    ys = []
    for i, (kind, lines, exit_) in enumerate(rows):
        s.box(X, y, W, H, lines, kind, r=27 if kind == "ask" else 10)
        ys.append(y)
        if i:
            s.path([(X + W / 2, ys[i - 1] + H), (X + W / 2, y)], label=("yes" if rows[i - 1][0] == "ask" and rows[i - 1][2][0] == "no" else "no" if rows[i - 1][0] == "ask" else None), dx=18, dy=0, anchor="start")
        if exit_:
            word, okind, olines = exit_
            s.box(OX, y, OW, H, olines, okind)
            s.path([(X + W, y + H / 2), (OX, y + H / 2)], label=word, dy=-12)
        y += H + gap
    # Return lanes, far right: back to the agent re-enters at "submits"; an approval re-enters the queue.
    LX, LX2 = OX + OW + 28, OX + OW + 52
    back = [ys[4], ys[6], ys[8]]
    for yy in back:
        s.out.append(f'<path d="M{OX + OW},{yy + H / 2} L{LX},{yy + H / 2}" fill="none" stroke="#9a6700" stroke-width="1.6" stroke-dasharray="6 5"/>')
    s.path([(LX, back[-1] + H / 2), (LX, ys[2] + H / 2), (X + W, ys[2] + H / 2)], dashed=True, color="#9a6700")
    s.label(LX - 8, ys[4] - 14, "fixed: resubmitted", anchor="end")
    s.out.append(f'<path d="M{OX + OW},{ys[9] + H / 2} L{LX2},{ys[9] + H / 2} L{LX2},{ys[3] + H / 2 + 8}" fill="none" stroke="#6a4c93" stroke-width="1.6" stroke-dasharray="6 5"/>')
    s.path([(LX2, ys[3] + H / 2 + 8), (X + W, ys[3] + H / 2 + 8)], dashed=True, color="#6a4c93")
    s.label(LX2 - 8, ys[9] - 14, "approved: judged again", anchor="end")
    s.text(X, s.h - 34, "If main moved while the checks ran, the push is refused and the attempt is queued and judged again.", size=13, color=MUTED, anchor="start")
    s.save("flow.svg")

# ---- The parts: three columns, every line horizontal or vertical.
def parts():
    s = Svg(1060, 640)
    s.zone(30, 30, 230, 400, "Who uses it")
    s.zone(300, 30, 420, 400, "Docket server, one per repository")
    s.zone(760, 30, 270, 400, "Services it calls")
    cx, cw, h = 330, 360, 60
    rows = [80, 170, 260, 350]
    s.box(55, rows[0], 180, h, ["Agents", "docket CLI or docket mcp"])
    s.box(55, rows[1], 180, h, ["People", "a browser"])
    s.box(cx, rows[0], cw, h, ["HTTP API and review page", "tokens, sessions, single sign-on"], "store")
    s.box(cx, rows[1], cw, h, ["Engine and queue", "judges each attempt against docket.json"], "store")
    s.box(cx, rows[2], cw, h, ["Checks sandbox", "a copy of the merge result, separate user"], "store")
    s.box(cx, rows[3], cw, h, ["Mirror clone", "branches, plus Docket's state in refs/docket/*"], "store")
    s.box(785, rows[0], 220, h, ["Entra ID", "or any OpenID Connect"])
    s.box(785, rows[1], 220, h, ["GitHub Actions", "your workflows, unchanged"])
    s.box(785, rows[2], 220, h, ["Slack", "a webhook, optional"])
    s.box(30, 500, 1000, 70, ["Git remote: GitHub, GitLab or any git host", "main, the agents' branches docket/<intent>/<attempt>, and refs/docket/*"], "good")
    m = lambda r: r + h / 2
    s.path([(235, m(rows[0])), (cx, m(rows[0]))], label="token")
    s.path([(235, m(rows[1])), (280, m(rows[1])), (280, m(rows[0]) + 14), (cx, m(rows[0]) + 14)], label="sign-in", at=0)
    s.path([(cx + cw / 2, rows[0] + h), (cx + cw / 2, rows[1])])
    s.path([(cx + cw / 2, rows[1] + h), (cx + cw / 2, rows[2])])
    s.path([(cx, m(rows[1])), (cx - 15, m(rows[1])), (cx - 15, m(rows[3])), (cx, m(rows[3]))])
    s.path([(cx + cw, m(rows[0])), (785, m(rows[0]))], label="sign-in")
    s.path([(cx + cw, m(rows[1]) - 10), (785, m(rows[1]) - 10)], label="CI", dx=-26)
    s.path([(cx + cw, m(rows[1]) + 10), (740, m(rows[1]) + 10), (740, m(rows[2])), (785, m(rows[2]))])
    s.label(740, m(rows[2]) - 40, "notify")
    s.path([(cx + cw / 2, rows[3] + h), (cx + cw / 2, 500)], label="fetches branches; pushes main and state", dx=8, dy=0, anchor="start")
    s.path([(55, m(rows[0])), (42, m(rows[0])), (42, 500)], dashed=True)
    s.label(50, 465, "agents push only their own branch", anchor="start")
    s.save("parts.svg")

flow(); parts()
