"""Parse and edit ``export NAME=value`` lines in a bashrc.

Only ``export`` statements are considered, because those are the variables a
login shell actually hands to child processes. Every assignment is located by
its exact character span, so edits touch nothing else in the file (comments,
functions, conditionals and formatting stay as they are).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_EXPORT_RE = re.compile(r"^(\s*)export\s+")


@dataclass
class Assignment:
    name: str
    value: str  # decoded value (quotes removed)
    line: int  # 0-based line index
    start: int  # span of "NAME=value" inside the line
    end: int
    quote: str  # '', "'" or '"'


def _parse_word(s: str, i: int) -> tuple[str, int, str]:
    """Parse one shell word starting at ``i``. Returns (decoded, end, quote)."""
    out: list[str] = []
    quote = ""
    n = len(s)
    while i < n:
        c = s[i]
        if c in " \t;&|" or c == "\n":
            break
        if c == "'":
            quote = quote or "'"
            j = s.find("'", i + 1)
            if j < 0:
                j = n
            out.append(s[i + 1 : j])
            i = j + 1
            continue
        if c == '"':
            quote = quote or '"'
            i += 1
            while i < n and s[i] != '"':
                if s[i] == "\\" and i + 1 < n and s[i + 1] in '"\\`$':
                    # keep \$ and \` literal so a round-trip does not change meaning
                    if s[i + 1] in '"\\':
                        out.append(s[i + 1])
                    else:
                        out.append(s[i : i + 2])
                    i += 2
                    continue
                out.append(s[i])
                i += 1
            i += 1
            continue
        if c == "\\" and i + 1 < n:
            out.append(s[i + 1])
            i += 2
            continue
        out.append(c)
        i += 1
    return "".join(out), i, quote


def parse_line(text: str, lineno: int = 0) -> list[Assignment]:
    m = _EXPORT_RE.match(text)
    if not m:
        return []
    i = m.end()
    result: list[Assignment] = []
    n = len(text)
    while i < n:
        while i < n and text[i] in " \t":
            i += 1
        if i >= n or text[i] in "#;&|":
            break
        if text[i] == "-":  # export -n / -f etc.
            if text.startswith("-n", i) or text.startswith("-f", i):
                return []
            _, i, _ = _parse_word(text, i)
            continue
        nm = NAME_RE.match(text, i)
        if not nm:
            break
        name_end = nm.end()
        if name_end < n and text[name_end] == "=":
            value, end, quote = _parse_word(text, name_end + 1)
            result.append(Assignment(nm.group(0), value, lineno, i, end, quote))
            i = end
        else:  # "export NAME" without value
            _, i, _ = _parse_word(text, i)
    return result


def parse(content: str) -> list[Assignment]:
    found: list[Assignment] = []
    for idx, line in enumerate(content.split("\n")):
        found.extend(parse_line(line, idx))
    return found


def env_vars(content: str) -> list[dict]:
    """Effective exported variables (last export wins), in file order."""
    last: dict[str, Assignment] = {}
    for a in parse(content):
        last.pop(a.name, None)
        last[a.name] = a
    return [{"name": a.name, "value": a.value, "line": a.line + 1} for a in last.values()]


def quote_value(value: str) -> str:
    """Double-quote a value. ``$VAR`` keeps expanding, like a hand-written bashrc."""
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("`", "\\`")
    # \\$ would turn an intended literal "\$" into an expansion; undo for that pair
    escaped = escaped.replace("\\\\$", "\\$")
    return f'"{escaped}"'


def set_var(content: str, name: str, value: str) -> tuple[str, str]:
    """Set ``name`` to ``value``. Returns (new_content, 'updated'|'added')."""
    if not NAME_RE.fullmatch(name):
        raise ValueError(f"invalid variable name: {name!r}")
    lines = content.split("\n")
    hits = [a for a in parse(content) if a.name == name]
    new_assign = f"{name}={quote_value(value)}"
    if hits:
        # replace right-to-left so spans on the same line stay valid
        for a in sorted(hits, key=lambda a: (a.line, a.start), reverse=True):
            ln = lines[a.line]
            lines[a.line] = ln[: a.start] + new_assign + ln[a.end :]
        return "\n".join(lines), "updated"
    if content and not content.endswith("\n"):
        content += "\n"
    return content + f"export {new_assign}\n", "added"


def rename_var(content: str, old: str, new: str, value: str | None = None) -> tuple[str, bool]:
    """Rename ``old`` to ``new`` in place (optionally with a new value)."""
    if not NAME_RE.fullmatch(new):
        raise ValueError(f"invalid variable name: {new!r}")
    hits = [a for a in parse(content) if a.name == old]
    if not hits:
        return content, False
    if new != old:
        content, _ = delete_var(content, new)  # the renamed variable replaces any existing one
        hits = [a for a in parse(content) if a.name == old]
    final = value if value is not None else hits[-1].value
    lines = content.split("\n")
    for a in sorted(hits, key=lambda a: (a.line, a.start), reverse=True):
        ln = lines[a.line]
        lines[a.line] = ln[: a.start] + f"{new}={quote_value(final)}" + ln[a.end :]
    return "\n".join(lines), True


def delete_var(content: str, name: str) -> tuple[str, bool]:
    """Remove every export of ``name``. Returns (new_content, removed?)."""
    lines = content.split("\n")
    hits = [a for a in parse(content) if a.name == name]
    if not hits:
        return content, False
    drop: set[int] = set()
    for a in sorted(hits, key=lambda a: (a.line, a.start), reverse=True):
        ln = lines[a.line]
        others = [b for b in parse_line(ln, a.line) if b.name != name]
        if not others:
            drop.add(a.line)
            continue
        lines[a.line] = (ln[: a.start].rstrip(" \t") + " " + ln[a.end :].lstrip(" \t")).rstrip()
    lines = [ln for i, ln in enumerate(lines) if i not in drop]
    return "\n".join(lines), True
