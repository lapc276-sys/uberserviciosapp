"""The golden set: what people saw in a recording, set against what the
system said. Guide for the people: docs/ANOTACION.md.

    annotation_video    one MP4 for an annotator, on the recording's own clock
    import_annotations  their CSV → Annotation rows, source "human"
    evaluate            the system against each person, and the people
                        against each other

All DERIVED: the raw layer is read and never written. Human rows are
append-only like every Annotation — a corrected sheet is a new batch, and
the old one stays in the table, superseded by date.

Why the clock matters: an annotator types what they see in the corner of
the video. If that number were the player's time, every gap and every
300 ms overlap between segments would shift every later label, and the
comparison with the system would measure the video player. So the corner
shows the recording offset itself — the same number the database uses for
frames, sensor windows and voice marks.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import re
import statistics
import subprocess
import tempfile
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import PIPELINE_VERSION
from .context import Context
from .db import jsonb, new_id
from .queue import PermanentError
from .storage import MissingObject

# ── Vocabulary ──────────────────────────────────────────────────────────────

_WORDS_FILE = Path(__file__).with_name("object_words.json")


def _plain(text: str) -> str:
    """Lower case, no accents, single spaces: "Baño " → "bano"."""
    folded = unicodedata.normalize("NFD", text.strip().lower())
    return re.sub(r"\s+", " ", "".join(c for c in folded if unicodedata.category(c) != "Mn"))


def _load_words() -> dict[str, str]:
    """Every word a cleaner uses for a catalogue object → its key. A copy of
    lib/workers/objects.ts, checked against it by tests/objects-mirror.test.ts."""
    data = json.loads(_WORDS_FILE.read_text("utf-8"))
    table: dict[str, str] = {}
    for key, words in data["words"].items():
        table[_plain(key)] = key
        for word in words:
            table.setdefault(_plain(word), key)
    for alias, key in data["sameAs"].items():
        table[_plain(alias)] = key
    return table


OBJECT_KEYS = _load_words()


def object_key(text: str) -> str:
    """The catalogue key for what the annotator wrote, or the word itself (normalized) when it has none.

    "piso" has no key — floors are in each room's base time, not timed as an
    object — and stays "piso": a task the system cannot produce, which the
    evaluation says rather than hides."""
    plain = _plain(text)
    return OBJECT_KEYS.get(plain, plain)


# ── Times ───────────────────────────────────────────────────────────────────

_TIME = re.compile(r"^(?:(\d+):)?(?:(\d+):)?(\d+(?:[.,]\d+)?)$")


def parse_time(text: str) -> float:
    """"75", "1:15", "01:15.5", "0:01:15,5" → milliseconds. Comma decimals too: Spanish spreadsheets write them."""
    value = text.strip()
    match = _TIME.match(value)
    if not match:
        raise ValueError(f"no es una hora: {text!r} (usa mm:ss o hh:mm:ss, como la esquina del video)")
    first, second, seconds = match.groups()
    hours, minutes = (int(first), int(second)) if second is not None else (0, int(first or 0))
    secs = float(seconds.replace(",", "."))
    if (first is not None and second is None and secs >= 60) or (second is not None and (minutes >= 60 or secs >= 60)):
        raise ValueError(f"minutos o segundos de más en {text!r}")
    return round(((hours * 60 + minutes) * 60 + secs) * 1000, 1)


def parse_intervals(text: str) -> list[tuple[float, float]]:
    """"1:10-1:25; 3:00-3:40" → [(70000, 85000), (180000, 220000)]. Separated by ';' — a comma can be a decimal."""
    out = []
    for part in re.split(r"[;|\n]", text or ""):
        part = part.strip()
        if not part:
            continue
        pieces = re.split(r"\s*(?:-|–|—| a )\s*", part)
        if len(pieces) != 2:
            raise ValueError(f"un intervalo es inicio-fin: {part!r}")
        start, end = parse_time(pieces[0]), parse_time(pieces[1])
        if end <= start:
            raise ValueError(f"el intervalo {part!r} termina antes de empezar")
        out.append((start, end))
    return sorted(out)


def format_time(ms: float) -> str:
    total = ms / 1000
    hours, rest = divmod(total, 3600)
    minutes, seconds = divmod(rest, 60)
    return f"{int(hours):d}:{int(minutes):02d}:{seconds:04.1f}" if hours else f"{int(minutes):d}:{seconds:04.1f}"


# ── Annotation video ────────────────────────────────────────────────────────

FPS = 15
# A hole shorter than a frame is jitter between segments, not missing video.
FILL_MIN_MS = 1000 / FPS


def _ffmpeg(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], capture_output=True, text=True, stdin=subprocess.DEVNULL, check=False)


def _probe_size(path: Path) -> tuple[int, int]:
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(path)],
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=False,
    )
    try:
        width, height = (int(v) for v in result.stdout.strip().split(",")[:2])
    except ValueError as err:
        raise PermanentError(f"cannot read the size of {path.name}: {result.stderr.strip()}") from err
    return width - width % 2, height - height % 2


def _clock(offset_ms: float, font: str | None) -> str:
    """drawtext showing the RECORDING offset: the part's own time plus where the part starts."""
    fontfile = f"fontfile='{font}':" if font else ""
    return (
        f"drawtext={fontfile}text='%{{pts\\:hms\\:{offset_ms / 1000:.3f}}}':x=12:y=12:fontsize=22:"
        "fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=6"
    )


def _label(text: str, font: str | None) -> str:
    fontfile = f"fontfile='{font}':" if font else ""
    return f"drawtext={fontfile}text='{text}':x=(w-tw)/2:y=(h-th)/2:fontsize=28:fontcolor=white"


def annotation_video(
    ctx: Context,
    recording_id: str,
    *,
    from_ms: float | None = None,
    to_ms: float | None = None,
    out_path: str | None = None,
    actor: str = "pipeline",
) -> dict[str, Any]:
    conn = ctx.conn
    rec = conn.execute('SELECT * FROM "JobRecording" WHERE id = %s', [recording_id]).fetchone()
    if not rec:
        raise PermanentError(f"unknown recording {recording_id}")
    segments = conn.execute('SELECT * FROM "VideoSegment" WHERE "recordingId" = %s ORDER BY "monoStartMs", index', [recording_id]).fetchall()
    if not segments:
        raise PermanentError("no video segments: nothing to annotate (if it was saved on the phone, ingest its ZIP first)")
    broken = {
        row["segmentId"]
        for row in conn.execute(
            'SELECT "segmentId" FROM "QualityFinding" WHERE "recordingId" = %s AND severity = \'error\' AND "segmentId" IS NOT NULL AND "resolvedAt" IS NULL',
            [recording_id],
        ).fetchall()
    }
    pauses = [
        e["monoMs"]
        for e in conn.execute(
            'SELECT "monoMs" FROM "RecordingEvent" WHERE "recordingId" = %s AND kind = \'privacy_pause\' AND "monoMs" IS NOT NULL', [recording_id]
        ).fetchall()
    ]

    start = max(0.0, from_ms or 0.0)
    end = to_ms if to_ms is not None else max(s["monoEndMs"] for s in segments)
    if end <= start:
        raise PermanentError("the window ends before it starts")
    font = os.environ.get("PIPELINE_FONT_FILE") or None

    with tempfile.TemporaryDirectory(prefix="klaudy-annot-") as tmp_dir:
        tmp = Path(tmp_dir)
        usable: list[tuple[dict[str, Any], Path]] = []
        for seg in segments:
            if seg["monoEndMs"] <= start or seg["monoStartMs"] >= end or seg["id"] in broken:
                continue
            try:
                data = ctx.storage.get(seg["objectKey"])
            except MissingObject:
                continue
            # Bytes that are not what the phone signed are not the job: a hole, said as one.
            if hashlib.sha256(data).hexdigest() != seg["sha256"]:
                continue
            path = tmp / f"src_{seg['index']:05d}.media"
            path.write_bytes(data)
            usable.append((seg, path))
        if not usable:
            raise PermanentError("no verified video in that window")
        width, height = _probe_size(usable[0][1])
        frame = f"fps={FPS},scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1"
        encode = ["-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", "-r", str(FPS)]

        # The timeline: video where a verified segment covers it, black where
        # nothing does, each 300 ms overlap played once.
        plan: list[dict[str, Any]] = []
        cursor = start
        for seg, path in usable:
            if seg["monoEndMs"] <= cursor:
                continue
            if seg["monoStartMs"] - cursor >= FILL_MIN_MS:
                plan.append({"kind": "gap", "fromMs": cursor, "toMs": seg["monoStartMs"]})
                cursor = seg["monoStartMs"]
            begin = max(seg["monoStartMs"], cursor)
            finish = min(seg["monoEndMs"], end)
            if finish - begin < FILL_MIN_MS:
                continue
            plan.append({"kind": "video", "fromMs": begin, "toMs": finish, "segmentIndex": seg["index"], "skipMs": begin - seg["monoStartMs"], "path": path})
            cursor = finish
        if end - cursor >= FILL_MIN_MS:
            plan.append({"kind": "gap", "fromMs": cursor, "toMs": end})
        for part in plan:
            if part["kind"] == "gap":
                part["reason"] = "privacy_pause" if any(part["fromMs"] - 3000 <= p <= part["toMs"] + 1000 for p in pauses) else "no_video"

        def render(burn: bool) -> list[Path]:
            files = []
            for n, part in enumerate(plan):
                out = tmp / f"part_{n:05d}.mp4"
                seconds = (part["toMs"] - part["fromMs"]) / 1000
                overlay = f",{_clock(part['fromMs'], font)}" if burn else ""
                if part["kind"] == "video":
                    args = ["-ss", f"{part['skipMs'] / 1000:.3f}", "-i", str(part["path"]), "-t", f"{seconds:.3f}", "-vf", frame + overlay, *encode, str(out)]
                else:
                    text = "PAUSA DE PRIVACIDAD" if part["reason"] == "privacy_pause" else "SIN VIDEO"
                    label = f",{_label(text, font)}" if burn else ""
                    args = ["-f", "lavfi", "-i", f"color=c=black:s={width}x{height}:r={FPS}:d={seconds:.3f}", "-vf", f"setsar=1{overlay}{label}", *encode, str(out)]
                result = _ffmpeg(args)
                if result.returncode != 0:
                    raise RuntimeError(result.stderr[-1500:])
                files.append(out)
            return files

        burned = True
        try:
            parts = render(True)
        except RuntimeError as err:
            # An ffmpeg without fonts can still cut the video. The clock is
            # then the player's time plus the window's start — said in the
            # sidecar and in the output, never silently.
            if "drawtext" not in str(err).lower() and "font" not in str(err).lower():
                raise
            burned = False
            parts = render(False)

        listing = tmp / "parts.txt"
        listing.write_text("".join(f"file '{p.name}'\n" for p in parts))
        video = tmp / "annotation.mp4"
        result = _ffmpeg(["-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", "-movflags", "+faststart", str(video)])
        if result.returncode != 0:
            raise RuntimeError(result.stderr[-1500:])

        timeline = {
            "recordingId": recording_id,
            "startedAt": rec["startedAt"].isoformat() if rec["startedAt"] else None,
            "windowMs": [start, end],
            "clockBurnedIn": burned,
            "clock": "recording offset (h:mm:ss.mmm)" if burned else f"player time + {format_time(start)}",
            "parts": [{k: (round(v, 1) if isinstance(v, float) else v) for k, v in p.items() if k != "path"} for p in plan],
            "pipelineVersion": PIPELINE_VERSION,
            "createdAt": datetime.now(timezone.utc).isoformat(),
        }
        stem = f"derived/{recording_id}/annotation/{PIPELINE_VERSION}/{int(start):09d}-{int(end):09d}"
        data = video.read_bytes()
        ctx.storage.put(f"{stem}.mp4", data, "video/mp4")
        ctx.storage.put(f"{stem}.json", json.dumps(timeline, indent=2).encode(), "application/json")
        if out_path:
            Path(out_path).write_bytes(data)
            Path(out_path).with_suffix(".json").write_text(json.dumps(timeline, indent=2))

    conn.execute(
        'INSERT INTO "DataAccessLog" (id, actor, action, resource, reason) VALUES (%s, %s, %s, %s, %s)',
        [new_id("da"), actor, "read", f"recording:{recording_id}", f"annotation video {format_time(start)}-{format_time(end)}"],
    )
    return {
        "key": f"{stem}.mp4",
        "out": out_path,
        "bytes": len(data),
        "seconds": round((end - start) / 1000, 1),
        "parts": len(plan),
        "gaps": [p for p in timeline["parts"] if p["kind"] == "gap"],
        "clockBurnedIn": burned,
    }


# ── Import ──────────────────────────────────────────────────────────────────

COLUMNS = {
    "grabacion": "recording",
    "anotador": "annotator",
    "tarea": "task",
    "objeto": "object",
    "cuarto": "room",
    "inicio": "start",
    "fin": "end",
    "interrupciones": "interruptions",
    "esperas": "waits",
    "herramientas": "tools",
    "nivel_antes": "dirt",
    "notas": "notes",
}
REQUIRED = ("recording", "object", "start", "end")


class SheetError(ValueError):
    """Every problem in the sheet at once: a person fixing a CSV should not have to re-run it once per row."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("\n".join(problems))
        self.problems = problems


def _read_rows(raw: bytes) -> list[dict[str, str]]:
    text = raw.decode("utf-8-sig")
    try:
        dialect = csv.Sniffer().sniff(text.splitlines()[0] if text else ",", delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    reader = csv.DictReader(io.StringIO(text), dialect=dialect)
    header = {name: COLUMNS.get(_plain(name or "").replace(" ", "_")) for name in reader.fieldnames or []}
    missing = [es for es, en in COLUMNS.items() if en in REQUIRED and en not in header.values()]
    if missing:
        raise SheetError([f"faltan columnas: {', '.join(missing)}"])
    rows = []
    for row in reader:
        clean = {header[k]: (v or "").strip() for k, v in row.items() if k in header and header[k]}
        if any(clean.values()):
            rows.append(clean)
    return rows


def import_annotations(ctx: Context, csv_path: str, annotator: str | None = None) -> dict[str, Any]:
    raw = Path(csv_path).read_bytes()
    batch = hashlib.sha256(raw).hexdigest()[:12]
    rows = _read_rows(raw)
    conn = ctx.conn
    recordings: dict[str, dict[str, Any] | None] = {}
    problems: list[str] = []
    prepared: list[dict[str, Any]] = []

    for number, row in enumerate(rows, start=2):  # row 1 is the header
        where = f"fila {number}"
        who = (row.get("annotator") or annotator or "").strip()
        if not who:
            problems.append(f"{where}: falta el anotador (columna anotador o --annotator)")
            continue
        rec_id = row.get("recording", "")
        if rec_id not in recordings:
            recordings[rec_id] = conn.execute('SELECT id, "sessionId", "startedAt", "endedAt" FROM "JobRecording" WHERE id = %s', [rec_id]).fetchone()
        rec = recordings[rec_id]
        if not rec:
            problems.append(f"{where}: no existe la grabación {rec_id!r}")
            continue
        if not row.get("object"):
            problems.append(f"{where}: falta el objeto")
            continue
        try:
            start, end = parse_time(row["start"]), parse_time(row["end"])
            interruptions = parse_intervals(row.get("interruptions", ""))
            waits = parse_intervals(row.get("waits", ""))
        except ValueError as err:
            problems.append(f"{where}: {err}")
            continue
        if end <= start:
            problems.append(f"{where}: el fin ({row['end']}) no va después del inicio ({row['start']})")
            continue
        length = (rec["endedAt"] - rec["startedAt"]).total_seconds() * 1000 if rec["endedAt"] else None
        if length is not None and end > length + 5000:
            problems.append(f"{where}: el fin {row['end']} pasa del final de la grabación ({format_time(length)})")
            continue
        breaks = sorted(interruptions + waits)
        if any(s < start or e > end for s, e in breaks):
            problems.append(f"{where}: una interrupción o espera cae fuera de la tarea")
            continue
        if any(b[0] < a[1] for a, b in zip(breaks, breaks[1:])):
            problems.append(f"{where}: dos interrupciones o esperas se pisan")
            continue
        dirt = row.get("dirt", "")
        if dirt and dirt not in {"1", "2", "3", "4", "5"}:
            problems.append(f"{where}: nivel_antes es 1 a 5, no {dirt!r}")
            continue
        stopped = sum(e - s for s, e in interruptions)
        waited = sum(e - s for s, e in waits)
        tools = sorted({_plain(t) for t in re.split(r"[;,|]", row.get("tools", "")) if t.strip()})
        fields = {
            "recording": rec_id,
            "annotator": who,
            "object": object_key(row["object"]),
            "room": _plain(row.get("room", "")) or None,
            "start": start,
            "end": end,
            "interruptions": interruptions,
            "waits": waits,
            "tools": tools,
            "dirt": int(dirt) if dirt else None,
            "task": row.get("task") or None,
            "notes": row.get("notes") or None,
        }
        fields["key"] = hashlib.sha256(json.dumps([batch, fields], sort_keys=True, default=str).encode()).hexdigest()[:16]
        fields["session"] = rec["sessionId"]
        fields["active"] = round(end - start - stopped - waited)
        fields["waited"] = round(waited)
        fields["row"] = number
        prepared.append(fields)

    if problems:
        raise SheetError(problems)

    inserted = 0
    for f in prepared:
        exists = conn.execute(
            'SELECT 1 FROM "Annotation" WHERE source = \'human\' AND "annotatorId" = %s AND attributes->>\'importKey\' = %s LIMIT 1', [f["annotator"], f["key"]]
        ).fetchone()
        if exists:
            continue
        conn.execute(
            'INSERT INTO "Annotation" (id, kind, label, "recordingId", "sessionId", "startOffsetMs", "endOffsetMs", "activeMs", "waitingMs", '
            '"objectKey", "roomKey", tools, attributes, source, "annotatorId") '
            "VALUES (%s, 'task', %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'human', %s)",
            [
                new_id("an"),
                f["task"] or f["object"],
                f["recording"],
                f["session"],
                f["start"],
                f["end"],
                f["active"],
                f["waited"],
                f["object"],
                f["room"],
                f["tools"],
                jsonb(
                    {
                        "interruptions": [list(i) for i in f["interruptions"]],
                        "waits": [list(w) for w in f["waits"]],
                        "dirtLevel": f["dirt"],
                        "notes": f["notes"],
                        "batch": batch,
                        "importKey": f["key"],
                        "row": f["row"],
                        "file": Path(csv_path).name,
                    }
                ),
                f["annotator"],
            ],
        )
        inserted += 1
    return {"rows": len(prepared), "inserted": inserted, "alreadyThere": len(prepared) - inserted, "batch": batch}


# ── Evaluation ──────────────────────────────────────────────────────────────

# Where "agree" ends. Hypotheses with names, like every other cut here: two
# seconds is about how long it takes to put a bottle down and pick up a
# cloth, and nobody can see a task boundary more sharply than that on a
# chest camera.
BOUNDARY_TOLERANCE_MS = 2000
ACTIVE_TOLERANCE = 0.10


def _human_tasks(conn, recording_id: str) -> dict[str, list[dict[str, Any]]]:
    """Each annotator's latest sheet for this recording. Older batches stay in the table, unread."""
    rows = conn.execute(
        'SELECT id, "annotatorId", "objectKey", "roomKey", "startOffsetMs", "endOffsetMs", "activeMs", "waitingMs", tools, attributes, "createdAt" '
        'FROM "Annotation" WHERE "recordingId" = %s AND source = \'human\' AND kind = \'task\' ORDER BY "createdAt", id',
        [recording_id],
    ).fetchall()
    latest: dict[str, str] = {}
    for r in rows:
        latest[r["annotatorId"]] = (r["attributes"] or {}).get("batch", "")
    out: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        attrs = r["attributes"] or {}
        if attrs.get("batch", "") != latest[r["annotatorId"]]:
            continue
        out.setdefault(r["annotatorId"], []).append(
            {
                "object": r["objectKey"],
                "room": r["roomKey"],
                "start": r["startOffsetMs"],
                "end": r["endOffsetMs"],
                "active": r["activeMs"],
                "interruptions": len(attrs.get("interruptions") or []),
                "tools": set(r["tools"] or []),
                "dirt": attrs.get("dirtLevel"),
            }
        )
    return out


def _system_tasks(conn, recording: dict[str, Any]) -> list[dict[str, Any]]:
    """What the worker marked by voice, placed on this recording's clock, with
    the motion sensors' active time inside each window when they ran."""
    marks = conn.execute(
        'SELECT "taskKey", "roomKey", "startedAt", "endedAt", excluded FROM "ActivitySegment" '
        'WHERE "sessionId" = %s AND "taskKey" IS NOT NULL AND "endedAt" IS NOT NULL ORDER BY "startedAt"',
        [recording["sessionId"]],
    ).fetchall()
    motion = conn.execute(
        'SELECT "startOffsetMs", "endOffsetMs", label FROM "Annotation" WHERE "recordingId" = %s AND source = \'machine\' AND kind = \'activity\' '
        'AND "supersedesId" IS NULL ORDER BY "startOffsetMs"',
        [recording["id"]],
    ).fetchall()
    tasks = []
    for m in marks:
        if m["excluded"]:
            continue
        start = (m["startedAt"] - recording["startedAt"]).total_seconds() * 1000
        end = (m["endedAt"] - recording["startedAt"]).total_seconds() * 1000
        active = None
        if motion:
            active = sum(
                max(0.0, min(end, a["endOffsetMs"]) - max(start, a["startOffsetMs"])) for a in motion if a["label"] == "moving"
            )
        tasks.append({"object": m["taskKey"], "room": m["roomKey"], "start": start, "end": end, "active": active})
    return tasks


def _iou(a: dict[str, Any], b: dict[str, Any]) -> float:
    inter = max(0.0, min(a["end"], b["end"]) - max(a["start"], b["start"]))
    union = max(a["end"], b["end"]) - min(a["start"], b["start"])
    return inter / union if union > 0 else 0.0


def match(reference: list[dict[str, Any]], other: list[dict[str, Any]]) -> tuple[list[tuple[dict, dict]], list[dict], list[dict]]:
    """Same object, overlapping in time, best overlap first. Returns pairs, unmatched reference, unmatched other."""
    candidates = sorted(
        ((_iou(r, o), i, j) for i, r in enumerate(reference) for j, o in enumerate(other) if r["object"] == o["object"] and _iou(r, o) > 0),
        reverse=True,
    )
    used_r: set[int] = set()
    used_o: set[int] = set()
    pairs = []
    for _, i, j in candidates:
        if i in used_r or j in used_o:
            continue
        used_r.add(i)
        used_o.add(j)
        pairs.append((reference[i], other[j]))
    return pairs, [r for i, r in enumerate(reference) if i not in used_r], [o for j, o in enumerate(other) if j not in used_o]


def _stats(values: list[float]) -> dict[str, float] | None:
    if not values:
        return None
    ordered = sorted(values)
    p90 = ordered[min(len(ordered) - 1, int(round(0.9 * (len(ordered) - 1))))]
    return {"n": len(values), "median": round(statistics.median(values), 1), "p90": round(p90, 1), "max": round(max(values), 1)}


def weighted_kappa(a: list[int], b: list[int], levels: int = 5) -> float | None:
    """Quadratic-weighted Cohen's kappa for two raters on 1..levels. None when it is undefined (one level only)."""
    if len(a) != len(b) or len(a) < 2:
        return None
    n = len(a)
    observed = [[0.0] * levels for _ in range(levels)]
    for x, y in zip(a, b):
        observed[x - 1][y - 1] += 1
    row = [sum(r) for r in observed]
    col = [sum(observed[i][j] for i in range(levels)) for j in range(levels)]
    num = den = 0.0
    for i in range(levels):
        for j in range(levels):
            w = ((i - j) ** 2) / ((levels - 1) ** 2)
            num += w * observed[i][j]
            den += w * row[i] * col[j] / n
    return None if den == 0 else round(1 - num / den, 3)


def compare(reference: list[dict[str, Any]], other: list[dict[str, Any]], *, other_is_system: bool) -> dict[str, Any]:
    pairs, missed, extra = match(reference, other)
    start_err = [abs(r["start"] - o["start"]) for r, o in pairs]
    end_err = [abs(r["end"] - o["end"]) for r, o in pairs]
    within = [max(abs(r["start"] - o["start"]), abs(r["end"] - o["end"])) <= BOUNDARY_TOLERANCE_MS for r, o in pairs]
    active_pairs = [(r, o) for r, o in pairs if r.get("active") is not None and o.get("active") is not None and r["active"] > 0]
    active_err = [abs(r["active"] - o["active"]) / r["active"] for r, o in active_pairs]
    out: dict[str, Any] = {
        "tasks": len(reference),
        "matched": len(pairs),
        "missed": sorted({m["object"] for m in missed}),
        "extra": sorted({e["object"] for e in extra}),
        "recall": round(len(pairs) / len(reference), 3) if reference else None,
        "precision": round(len(pairs) / len(other), 3) if other else None,
        "startErrorMs": _stats(start_err),
        "endErrorMs": _stats(end_err),
        "boundariesWithinTolerance": round(sum(within) / len(within), 3) if within else None,
        "iou": _stats([round(_iou(r, o), 3) for r, o in pairs]),
        "activeTimeError": _stats([round(e * 100, 1) for e in active_err]),
        "activeWithinTolerance": round(sum(e <= ACTIVE_TOLERANCE for e in active_err) / len(active_err), 3) if active_err else None,
    }
    if other_is_system:
        # Said, not left blank: a measurement system that does not measure
        # these has not been validated on them, however good the rest looks.
        out["notProduced"] = ["interrupciones", "herramientas", "suciedad por objeto"] + ([] if active_err else ["tiempo activo"])
    else:
        dirt = [(r["dirt"], o["dirt"]) for r, o in pairs if r.get("dirt") and o.get("dirt")]
        tool_sets = [(r["tools"], o["tools"]) for r, o in pairs if r["tools"] or o["tools"]]
        out.update(
            {
                "interruptionCountDiff": _stats([abs(r["interruptions"] - o["interruptions"]) for r, o in pairs]),
                "toolsJaccard": _stats([round(len(a & b) / len(a | b), 3) for a, b in tool_sets]),
                "dirtExact": round(sum(a == b for a, b in dirt) / len(dirt), 3) if dirt else None,
                "dirtWithinOne": round(sum(abs(a - b) <= 1 for a, b in dirt) / len(dirt), 3) if dirt else None,
                "dirtKappa": weighted_kappa([a for a, _ in dirt], [b for _, b in dirt]),
            }
        )
    return out


def evaluate(ctx: Context, recording_ids: list[str] | None = None) -> dict[str, Any]:
    conn = ctx.conn
    if not recording_ids:
        recording_ids = [
            r["recordingId"]
            for r in conn.execute(
                'SELECT DISTINCT "recordingId" FROM "Annotation" WHERE source = \'human\' AND kind = \'task\' AND "recordingId" IS NOT NULL ORDER BY 1'
            ).fetchall()
        ]
    per_recording = []
    pooled_people: list[tuple[list[dict], list[dict]]] = []
    pooled_system: list[tuple[list[dict], list[dict]]] = []
    for rec_id in recording_ids:
        rec = conn.execute('SELECT id, "sessionId", "startedAt" FROM "JobRecording" WHERE id = %s', [rec_id]).fetchone()
        if not rec:
            raise PermanentError(f"unknown recording {rec_id}")
        people = _human_tasks(conn, rec_id)
        system = _system_tasks(conn, rec)
        names = sorted(people)
        entry: dict[str, Any] = {"recordingId": rec_id, "annotators": names, "systemTasks": len(system), "vsSystem": {}, "betweenPeople": {}}
        for name in names:
            entry["vsSystem"][name] = compare(people[name], system, other_is_system=True)
            pooled_system.append((people[name], system))
        for i, a in enumerate(names):
            for b in names[i + 1 :]:
                entry["betweenPeople"][f"{a} / {b}"] = compare(people[a], people[b], other_is_system=False)
                pooled_people.append((people[a], people[b]))
        per_recording.append(entry)

    def pool(pairs: list[tuple[list[dict], list[dict]]], *, system: bool) -> dict[str, Any] | None:
        if not pairs:
            return None
        # One comparison over every task, so a recording with forty tasks
        # weighs forty times one with a single stove.
        refs = [dict(t, object=f"{k}|{t['object']}") for k, (r, _) in enumerate(pairs) for t in r]
        others = [dict(t, object=f"{k}|{t['object']}") for k, (_, o) in enumerate(pairs) for t in o]
        return compare(refs, others, other_is_system=system)

    report = {
        "recordings": per_recording,
        "overall": {"vsSystem": pool(pooled_system, system=True), "betweenPeople": pool(pooled_people, system=False)},
        "tolerances": {"boundaryMs": BOUNDARY_TOLERANCE_MS, "activeTime": ACTIVE_TOLERANCE},
        "pipelineVersion": PIPELINE_VERSION,
        "createdAt": datetime.now(timezone.utc).isoformat(),
    }
    report["summary"] = summary_lines(report)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    key = f"derived/evaluations/{PIPELINE_VERSION}/{stamp}.json"
    ctx.storage.put(key, json.dumps(report, indent=2, default=list).encode(), "application/json")
    report["key"] = key
    return report


def _pct(x: float | None) -> str:
    return "—" if x is None else f"{round(x * 100)}%"


def summary_lines(report: dict[str, Any]) -> list[str]:
    """The answer in Spanish, for the founder: is this a measurement, or a demonstration?"""
    lines = []
    people = report["overall"]["betweenPeople"]
    system = report["overall"]["vsSystem"]
    if not report["recordings"]:
        return ["No hay anotaciones humanas todavía: importa una hoja con import-annotations."]
    if people:
        lines.append(
            f"Entre personas: {_pct(people['boundariesWithinTolerance'])} "
            f"de los inicios y finales a ±{BOUNDARY_TOLERANCE_MS // 1000} s; suciedad igual {_pct(people.get('dirtExact'))}, a ±1 {_pct(people.get('dirtWithinOne'))}. "
            "Este es el techo: el sistema no puede acordar con una persona más de lo que dos personas acuerdan entre sí."
        )
    else:
        lines.append("Solo hay un anotador por grabación: sin un segundo no se sabe cuánto acuerdan las personas, y eso es el techo de todo lo demás.")
    if system:
        lines.append(
            f"Sistema contra personas: encontró {_pct(system['recall'])} de las tareas; {_pct(system['boundariesWithinTolerance'])} de las encontradas con inicio y fin a ±{BOUNDARY_TOLERANCE_MS // 1000} s; "
            f"tiempo activo dentro de ±{round(ACTIVE_TOLERANCE * 100)}%: {_pct(system['activeWithinTolerance'])}."
        )
        if system.get("notProduced"):
            lines.append(f"Sin validar porque el sistema no lo produce todavía: {', '.join(system['notProduced'])}.")
    return lines
