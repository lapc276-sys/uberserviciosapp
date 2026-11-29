"""The golden set: the annotation video, the sheet import and the evaluation."""

from __future__ import annotations

import csv
import json
import subprocess
import uuid
from datetime import timedelta
from pathlib import Path

import pytest

from conftest import T0, add_event, make_recording, make_session, put_segment, webm
from klaudy_pipeline.annotation import (
    SheetError,
    annotation_video,
    evaluate,
    import_annotations,
    object_key,
    parse_intervals,
    parse_time,
    weighted_kappa,
)
from klaudy_pipeline.db import jsonb


# ── Pure ────────────────────────────────────────────────────────────────────


def test_times_are_read_the_way_the_corner_of_the_video_writes_them():
    assert parse_time("75") == 75000
    assert parse_time("1:15") == 75000
    assert parse_time("01:15.5") == 75500
    assert parse_time("0:01:15,5") == 75500, "a Spanish spreadsheet writes a decimal comma"
    assert parse_time("1:02:03.250") == 3723250
    for bad in ["1:75", "1:61:00", "abc", "", "1.2.3"]:
        with pytest.raises(ValueError):
            parse_time(bad)
    assert parse_intervals("1:10-1:25; 3:00 – 3:40") == [(70000, 85000), (180000, 220000)]
    assert parse_intervals("") == []
    with pytest.raises(ValueError):
        parse_intervals("1:25-1:10")


def test_objects_are_read_in_the_cleaners_words():
    assert object_key("Estufa") == "stove"
    assert object_key("poceta") == "toilet"
    assert object_key("Nevera") == "refrigerator"
    assert object_key("fridge") == "refrigerator"
    assert object_key("range hood") == "range hood"
    assert object_key("Piso de la cocina") == "piso de la cocina", "no catalogue key: kept, and reported as one the system cannot produce"


def test_weighted_kappa():
    assert weighted_kappa([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]) == 1.0
    assert weighted_kappa([3, 3, 3], [3, 3, 3]) is None, "undefined with one level only"
    assert weighted_kappa([1, 2, 3, 4], [2, 3, 4, 5]) < 1.0
    assert weighted_kappa([1], [1]) is None


# ── Annotation video ────────────────────────────────────────────────────────


def _probe_seconds(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL,
    )
    return float(out.stdout.strip())


def _luma_at(path: Path, seconds: float) -> float:
    """Mean brightness of the frame at `seconds`, 0–255."""
    out = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-ss", f"{seconds}", "-i", str(path), "-frames:v", "1", "-vf", "scale=32:24,format=gray", "-f", "rawvideo", "pipe:1"],
        capture_output=True, check=True, stdin=subprocess.DEVNULL,
    )
    return sum(out.stdout) / max(1, len(out.stdout))


def _recording_with_a_pause(ctx):
    session = make_session(ctx.conn)
    rec = make_recording(ctx.conn, session, seconds=9.0)
    put_segment(ctx, rec, 0, webm(3.0), 0, 3000)
    put_segment(ctx, rec, 1, webm(3.3), 2700, 6000)  # the 300 ms overlap every cut has
    add_event(ctx.conn, rec, 5, "privacy_pause", 6050)
    add_event(ctx.conn, rec, 6, "privacy_resume", 7450)
    put_segment(ctx, rec, 2, webm(1.5), 7500, 9000)
    return session, rec


def test_the_annotation_video_runs_on_the_recordings_clock(ctx, tmp_path):
    _, rec = _recording_with_a_pause(ctx)
    out = tmp_path / "anotar.mp4"
    result = annotation_video(ctx, rec, out_path=str(out), actor="test")

    assert result["clockBurnedIn"] is True
    assert abs(_probe_seconds(out) - 9.0) < 0.25, "overlap played once, pause filled: same length as the job"
    assert [g["reason"] for g in result["gaps"]] == ["privacy_pause"]
    assert result["gaps"][0]["fromMs"] == 6000 and result["gaps"][0]["toMs"] == 7500
    assert _luma_at(out, 1.0) > 60, "the test pattern at 0:01"
    assert _luma_at(out, 6.6) < 40, "black where the cleaner paused filming"
    assert _luma_at(out, 8.0) > 60, "and the job again after it"

    timeline = json.loads(out.with_suffix(".json").read_text())
    assert [p["kind"] for p in timeline["parts"]] == ["video", "video", "gap", "video"]
    assert timeline["parts"][1]["skipMs"] == 300
    assert ctx.storage.exists(result["key"])
    log = ctx.conn.execute('SELECT actor, action, resource FROM "DataAccessLog"').fetchall()
    assert log == [{"actor": "test", "action": "read", "resource": f"recording:{rec}"}]


def test_a_window_keeps_the_recordings_clock_and_a_broken_segment_is_a_hole(ctx, tmp_path):
    _, rec = _recording_with_a_pause(ctx)
    seg = ctx.conn.execute('SELECT id FROM "VideoSegment" WHERE "recordingId" = %s AND index = 0', [rec]).fetchone()["id"]
    ctx.conn.execute(
        'INSERT INTO "QualityFinding" (id, "recordingId", "segmentId", kind, severity, "pipelineVersion") VALUES (%s, %s, %s, \'corrupt_video\', \'error\', \'t\')',
        [f"qf_{uuid.uuid4().hex[:8]}", rec, seg],
    )
    result = annotation_video(ctx, rec, from_ms=1000, to_ms=8000, out_path=str(tmp_path / "w.mp4"))
    assert abs(_probe_seconds(tmp_path / "w.mp4") - 7.0) < 0.25
    timeline = json.loads((tmp_path / "w.json").read_text())
    kinds = [(p["kind"], p["fromMs"], p["toMs"]) for p in timeline["parts"]]
    assert kinds[0] == ("gap", 1000, 2700), "segment 0 failed validation: not shown as if it were the job"
    assert kinds[1][0] == "video" and kinds[1][1] == 2700
    assert result["gaps"][0]["reason"] == "no_video"


# ── Import ──────────────────────────────────────────────────────────────────


def _sheet(tmp_path: Path, rec: str, rows: list[str], name: str = "hoja.csv") -> Path:
    """Written the way a spreadsheet in Spanish exports it: ';' between columns,
    a BOM in front, and quotes around any cell that itself holds a ';'. Rows
    are given with '|' between cells so a cell can hold a ';'."""
    path = tmp_path / name
    header = ["Grabación", "Anotador", "Tarea", "Objeto", "Cuarto", "Inicio", "Fin", "Interrupciones", "Esperas", "Herramientas", "Nivel_antes", "Notas"]
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f, delimiter=";")
        writer.writerow(header)
        for row in rows:
            writer.writerow(row.replace("REC", rec).split("|"))
    return path


def test_a_sheet_becomes_human_annotations_once(ctx, tmp_path):
    session = make_session(ctx.conn)
    rec = make_recording(ctx.conn, session, seconds=900)
    sheet = _sheet(
        tmp_path,
        rec,
        [
            "REC|ana|limpiar estufa|Estufa|kitchen-1|1:00|13:00,5|3:00-3:30|5:00-6:00|esponja; desengrasante|4|grasa vieja",
            "REC|ana||horno|kitchen-1|13:10|14:00||||3|",
        ],
    )
    first = import_annotations(ctx, str(sheet))
    assert first["inserted"] == 2
    again = import_annotations(ctx, str(sheet))
    assert again["inserted"] == 0, "the same sheet twice is the same rows"

    stove = ctx.conn.execute('SELECT * FROM "Annotation" WHERE "objectKey" = \'stove\'').fetchone()
    assert stove["source"] == "human" and stove["annotatorId"] == "ana" and stove["kind"] == "task"
    assert stove["startOffsetMs"] == 60000 and stove["endOffsetMs"] == 780500
    assert stove["waitingMs"] == 60000
    assert stove["activeMs"] == 780500 - 60000 - 30000 - 60000
    assert stove["tools"] == ["desengrasante", "esponja"]
    assert stove["attributes"]["dirtLevel"] == 4
    assert stove["sessionId"] == session


def test_a_corrected_sheet_is_a_new_batch_and_the_old_one_stays(ctx, tmp_path):
    session = make_session(ctx.conn)
    rec = make_recording(ctx.conn, session, seconds=900)
    import_annotations(ctx, str(_sheet(tmp_path, rec, ["REC|ana||estufa||1:00|13:00||||4|", "REC|ana||horno||13:10|14:00||||3|"])))
    import_annotations(ctx, str(_sheet(tmp_path, rec, ["REC|ana||estufa||1:02|13:00||||4|", "REC|ana||horno||13:10|14:00||||3|"], "hoja2.csv")))
    rows = ctx.conn.execute('SELECT attributes->>\'batch\' AS batch FROM "Annotation"').fetchall()
    assert len(rows) == 4, "nothing deleted"
    assert len({r["batch"] for r in rows}) == 2


def test_a_bad_sheet_imports_nothing_and_says_everything_wrong_with_it(ctx, tmp_path):
    session = make_session(ctx.conn)
    rec = make_recording(ctx.conn, session, seconds=900)
    sheet = _sheet(
        tmp_path,
        rec,
        [
            "REC|ana||estufa||1:00|13:00||||4|",
            "REC|ana||horno||2:00|1:00|||||",
            "REC|ana||horno||2:00|3:00|5:00-5:10||||",
            "rec_nope|ana||horno||2:00|3:00|||||",
            "REC|ana||horno||2:00|3:00||||7|",
            "REC|ana||horno||2:00|99:00|||||",
        ],
    )
    with pytest.raises(SheetError) as err:
        import_annotations(ctx, str(sheet))
    text = "\n".join(err.value.problems)
    assert "fila 3" in text and "fila 4" in text and "fila 5" in text and "fila 6" in text and "fila 7" in text
    assert ctx.conn.execute('SELECT count(*) AS n FROM "Annotation"').fetchone()["n"] == 0


# ── Evaluation ──────────────────────────────────────────────────────────────


def _voice_mark(conn, session: str, task: str, start_s: float, end_s: float) -> None:
    conn.execute(
        'INSERT INTO "ActivitySegment" (id, "sessionId", "roomType", "roomKey", "taskKey", "startedAt", "endedAt") VALUES (%s, %s, \'kitchen\', \'kitchen-1\', %s, %s, %s)',
        [f"seg_{uuid.uuid4().hex[:10]}", session, task, T0 + timedelta(seconds=start_s), T0 + timedelta(seconds=end_s)],
    )


def _moving(conn, rec: str, session: str, start_ms: float, end_ms: float, label: str = "moving") -> None:
    conn.execute(
        'INSERT INTO "Annotation" (id, kind, label, "recordingId", "sessionId", "startOffsetMs", "endOffsetMs", source) VALUES (%s, \'activity\', %s, %s, %s, %s, %s, \'machine\')',
        [f"an_{uuid.uuid4().hex[:10]}", label, rec, session, start_ms, end_ms],
    )


def test_the_stove_test(ctx, tmp_path):
    """Twelve minutes on a stove: when it began and ended, how long the hands
    were really on it, what with, how dirty — the system against two people,
    and the two people against each other."""
    session = make_session(ctx.conn)
    rec = make_recording(ctx.conn, session, seconds=1200)
    # The worker said "estufa" at 1:01 and "termino" at 13:03; then "horno", which nobody annotated.
    _voice_mark(ctx.conn, session, "stove", 61, 783)
    _voice_mark(ctx.conn, session, "oven", 790, 900)
    # The chest sensor: moving all through the stove except a still minute at 5:00.
    _moving(ctx.conn, rec, session, 60_000, 300_000)
    _moving(ctx.conn, rec, session, 300_000, 360_000, "still")
    _moving(ctx.conn, rec, session, 360_000, 785_000)

    import_annotations(ctx, str(_sheet(tmp_path, rec, ["REC|ana||estufa||1:00|13:00|3:00-3:30|5:00-6:00|esponja|4|"], "ana.csv")))
    import_annotations(ctx, str(_sheet(tmp_path, rec, ["REC|luis||estufa||1:01,5|13:02|3:00-3:20|5:00-6:00|esponja, estropajo|3|", "REC|luis||piso||14:00|15:00|||mopa|2|"], "luis.csv")))

    report = evaluate(ctx, [rec])
    entry = report["recordings"][0]
    assert entry["annotators"] == ["ana", "luis"]

    ana = entry["vsSystem"]["ana"]
    assert ana["recall"] == 1.0 and ana["matched"] == 1
    assert ana["extra"] == ["oven"], "the system timed something no person annotated"
    assert ana["startErrorMs"]["max"] == 1000 and ana["endErrorMs"]["max"] == 3000
    assert ana["boundariesWithinTolerance"] == 0.0, "3 s off at the end is outside ±2 s"
    assert "interrupciones" in ana["notProduced"] and "herramientas" in ana["notProduced"]
    # Active: ana says 12:00 − 0:30 − 1:00 = 10:30; the sensor says 12:02 moving minus the still minute = 11:02.
    assert ana["activeTimeError"]["max"] == pytest.approx(abs(662_000 - 630_000) / 630_000 * 100, abs=0.2)

    luis = entry["vsSystem"]["luis"]
    assert luis["missed"] == ["piso"], "a floor is not an object the system times"
    assert luis["recall"] == 0.5

    people = entry["betweenPeople"]["ana / luis"]
    assert people["matched"] == 1
    assert people["startErrorMs"]["max"] == 1500 and people["endErrorMs"]["max"] == 2000
    assert people["boundariesWithinTolerance"] == 1.0
    assert people["dirtExact"] == 0.0 and people["dirtWithinOne"] == 1.0
    assert people["toolsJaccard"]["max"] == 0.5
    assert people["interruptionCountDiff"]["max"] == 0

    assert any(line.startswith("Entre personas") for line in report["summary"])
    assert any("no lo produce" in line for line in report["summary"])
    assert ctx.storage.exists(report["key"])


def test_evaluate_without_people_says_so(ctx):
    report = evaluate(ctx)
    assert report["recordings"] == []
    assert report["summary"] == ["No hay anotaciones humanas todavía: importa una hoja con import-annotations."]
