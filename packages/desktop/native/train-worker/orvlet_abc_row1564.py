# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""A strict ABC-notation subset: parser, validator, MIDI writer and deterministic sine renderer.

Row 1564's pretraining experiments use this as the *domain validity* measurement for models trained
on structured music notation. It is pure Python (no MLX, no third-party packages) so Main can test
it without the training add-on. Everything here is a measurement of *notation*: a valid tune parses,
fills its bars and can be rendered to MIDI and to a plain sine-wave file. None of that says anything
about the quality of a performance, singing, instrument timbre or music video.

Supported subset (anything else is reported as an error with its line number):
  headers  X: M: L: K: required (K: last); T: Q: and the informational fields C: O: A: R: S: Z: N: G:
           H: B: D: F: W: are accepted
  notes    [^ ^^ _ __ =] A-G a-g, octave marks ' and ,, lengths n, /n, n/m, / and //
  rests    z and x (lengths as notes)
  chords   [ceg] with an optional length after ]
  rhythm   broken rhythm > >> < <<, tuplets (p, (p:q, (p:q:r
  bars     |  ||  |]  [|  |:  :|  ::, numbered endings |1 :|2 [1 [2
  fields   inline [K:] [M:] [L:] and body lines K: M: L: (T: P: Q: W: w: N: R: I: are ignored)
  extras   spaces, "chord symbols", !decorations! +decorations+, shortcut decorations .~HLMOPSTuv,
           grace notes {…} (no time), slurs ( ), ties (-), line-continuation backslashes, y spacers,
           %-comments
K:none and M:none are accepted (no key signature; no metre, so bars are not checked).
Bars: interior bars fill the metre in force; a bar that opens or closes a section (a pickup, the bar
after a repeat or ending mark, or the bar the next pickup completes) may be shorter, never longer.
"""

import re
import struct
import wave
import math
from fractions import Fraction

TICKS_PER_QUARTER = 480
SAMPLE_RATE = 16000

_LETTER_SEMITONE = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
_SHARP_ORDER = "FCGDAEB"
_FLAT_ORDER = "BEADGCF"
_MAJOR_SHARPS = {
    "C": 0, "G": 1, "D": 2, "A": 3, "E": 4, "B": 5, "F#": 6, "C#": 7,
    "F": -1, "Bb": -2, "Eb": -3, "Ab": -4, "Db": -5, "Gb": -6, "Cb": -7,
}
_MODE_OFFSET = {"": 0, "maj": 0, "ion": 0, "mix": -1, "dor": -2, "m": -3, "min": -3, "aeo": -3, "phr": -4, "lyd": 1, "loc": -5}

_KEY_RE = re.compile(r"^([A-G])([#b]?)\s*([A-Za-z]{0,3})$")
_METER_RE = re.compile(r"^(\d{1,2})/(\d{1,2})$")
_UNIT_RE = re.compile(r"^1/(\d{1,2})$")
_TEMPO_RE = re.compile(r"^(?:\d{1,2}/\d{1,2}\s*=\s*)?(\d{2,3})$")
_NOTE_RE = re.compile(r"(\^\^|\^|__|_|=)?([A-Ga-gzx])([',]*)(\d*)(/*)(\d*)")
_LENGTH_RE = re.compile(r"(\d*)(/*)(\d*)")
_BAR_RE = re.compile(r"\[\||\|\]|\|\||::|:+\||\|:+|\|")
_ENDING_RE = re.compile(r"\[\d")
_ENDING_NUMBER_RE = re.compile(r"\[?\d+(?:[,-]\d+)*")
_TUPLET_RE = re.compile(r"\((\d)(?::(\d)?(?::(\d))?)?")
_INLINE_FIELD_RE = re.compile(r"\[([KMLQPIr]):([^\]]*)\]")
_HEADER_FIELDS = "XTMLQKCOARSZNGHBDFW"
_BODY_IGNORED_FIELDS = "TPQWwNRI"
# ABC decoration shortcuts placed before a note: staccato, roll, fermata, accent, mordent, coda, segno, trill, bowings.
_DECORATION_SHORTCUTS = ".~HLMOPSTuv"

MAX_BODY_CHARS = 20000


def _key_signature(key_text):
    """Returns {letter: semitone offset} for a K: field, or None when unsupported."""
    match = _KEY_RE.match(key_text.strip())
    if not match:
        return None
    letter, accidental, mode = match.group(1), match.group(2), match.group(3).lower()
    if mode not in _MODE_OFFSET:
        return None
    base = _MAJOR_SHARPS.get(letter + accidental)
    if base is None:
        return None
    sharps = base + _MODE_OFFSET[mode]
    if sharps > 7 or sharps < -7:
        return None
    signature = {}
    if sharps > 0:
        for name in _SHARP_ORDER[:sharps]:
            signature[name] = 1
    elif sharps < 0:
        for name in _FLAT_ORDER[: -sharps]:
            signature[name] = -1
    return signature


def _duration(match_groups, unit):
    numerator, slashes, denominator = match_groups
    top = int(numerator) if numerator else 1
    if slashes:
        if denominator:
            if len(slashes) != 1:
                return None
            bottom = int(denominator)
        else:
            bottom = 2 ** len(slashes)
    else:
        if denominator:
            return None
        bottom = 1
    if top < 1 or bottom < 1 or top > 64 or bottom > 64:
        return None
    return unit * Fraction(top, bottom)


def _parse_meter(text, errors):
    if text in ("C", "C|"):
        return Fraction(4, 4) if text == "C" else Fraction(2, 2)
    if text.lower() == "none":
        return None
    match = _METER_RE.match(text)
    if match and int(match.group(1)) > 0 and int(match.group(2)) in (1, 2, 4, 8, 16):
        return Fraction(int(match.group(1)), int(match.group(2)))
    errors.append(f"M: {text!r} is not a supported meter.")
    return None


def _parse_unit(text, errors):
    match = _UNIT_RE.match(text)
    if match and int(match.group(1)) in (1, 2, 4, 8, 16, 32):
        return Fraction(1, int(match.group(1)))
    errors.append(f"L: {text!r} is not a supported unit note length.")
    return None


def _parse_key(text, errors):
    if text.strip().lower() == "none":
        return {}
    signature = _key_signature(text)
    if signature is None:
        errors.append(f"K: {text!r} is not a supported key.")
    return signature


def _tuplet_q(p, meter):
    if p in (2, 4, 8):
        return 3
    if p in (3, 6):
        return 2
    compound = meter is not None and meter.numerator % 3 == 0 and meter.numerator > 3
    return 3 if compound else 2


def parse_abc(text):
    """Parses one tune. Always returns a dict; `valid` is syntax, `barsComplete` is metre accounting."""
    errors = []
    result = {
        "valid": False,
        "barsComplete": False,
        "playable": False,
        "errors": errors,
        "title": None,
        "meter": None,
        "unit": None,
        "key": None,
        "tempoQpm": 120,
        "bars": 0,
        "noteCount": 0,
        "notes": [],
        "totalWholeNotes": Fraction(0),
    }
    if not isinstance(text, str):
        errors.append("The tune is not text.")
        return result
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    headers = {}
    body_lines = []
    in_body = False
    for number, raw in enumerate(lines, 1):
        line = raw.split("%", 1)[0].rstrip() if not raw.startswith("%%") else ""
        if not line.strip():
            continue
        if not in_body:
            match = re.match(r"^([A-Za-z]):\s*(.*)$", line)
            if match:
                field = match.group(1)
                if field in headers:
                    errors.append(f"Line {number}: header {field}: appears twice.")
                    continue
                if field not in _HEADER_FIELDS:
                    errors.append(f"Line {number}: header {field}: is outside the supported subset.")
                    continue
                headers[field] = match.group(2).strip()
                if field == "K":
                    in_body = True
                continue
            errors.append(f"Line {number}: body text before the K: header.")
            in_body = True
        body_lines.append((number, line))
    for field in "XMLK":
        if field not in headers:
            errors.append(f"Missing required header {field}:.")
    if "X" in headers and not re.fullmatch(r"\d{1,6}", headers["X"]):
        errors.append("X: must be a whole number.")
    if "T" in headers and not headers["T"]:
        errors.append("T: must not be empty.")
    meter = _parse_meter(headers["M"], errors) if "M" in headers else None
    unit = _parse_unit(headers["L"], errors) if "L" in headers else None
    signature = _parse_key(headers["K"], errors) if "K" in headers else None
    if "Q" in headers:
        match = _TEMPO_RE.match(headers["Q"])
        if match and 30 <= int(match.group(1)) <= 300:
            result["tempoQpm"] = int(match.group(1))
        else:
            errors.append(f"Q: {headers['Q']!r} is not a supported tempo.")
    result["title"] = headers.get("T")
    result["meter"] = f"{meter.numerator}/{meter.denominator}" if meter is not None else None
    result["unit"] = f"1/{unit.denominator}" if unit is not None else None
    result["key"] = headers.get("K")
    header_meter = meter

    notes = []
    # Each closed bar: [length, meter in force, starts a section, ends a section].
    bars = []
    current = Fraction(0)
    elapsed = Fraction(0)
    body_chars = 0
    syntax_ok = True
    bar_has_content = False
    section_start = True
    last_group = None  # (note indices, base length) of the last note or chord, for broken rhythm
    pending_factor = None  # the second half of a broken rhythm
    tuplet = None  # [remaining notes, factor]

    def close_bar(section_token):
        nonlocal current, bar_has_content, section_start
        if bar_has_content:
            bars.append([current, meter, section_start, section_token])
            section_start = section_token
        elif section_token:
            if bars:
                bars[-1][3] = True
            section_start = True
        current = Fraction(0)
        bar_has_content = False

    def add_group(group_notes, advance):
        """Appends simultaneous notes (one note or a chord) and advances time by `advance`."""
        nonlocal current, elapsed, bar_has_content, last_group, pending_factor, tuplet
        factor = Fraction(1)
        if tuplet is not None:
            factor *= tuplet[1]
            tuplet[0] -= 1
            if tuplet[0] <= 0:
                tuplet = None
        if pending_factor is not None:
            factor *= pending_factor
            pending_factor = None
        indices = []
        for midi, length in group_notes:
            notes.append({"midi": midi, "start": elapsed, "length": length * factor})
            indices.append(len(notes) - 1)
        step = advance * factor
        current += step
        elapsed += step
        bar_has_content = True
        last_group = (indices, step)

    def apply_field(field, value, number):
        nonlocal meter, unit, signature
        if field == "K":
            parsed = _parse_key(value, errors)
            if parsed is not None:
                signature = parsed
        elif field == "M":
            meter = _parse_meter(value, errors)
        elif field == "L":
            parsed = _parse_unit(value, errors)
            if parsed is not None:
                unit = parsed
        elif field not in _BODY_IGNORED_FIELDS:
            errors.append(f"Line {number}: field {field}: is outside the supported subset.")
            return False
        return True

    def read_note(line, position, number):
        """One note or rest at `position`: (midi or None, length, end) or None."""
        note = _NOTE_RE.match(line, position)
        if not note or note.end() <= position:
            return None
        accidental, letter, marks, numerator, slashes, denominator = note.groups()
        length = _duration((numerator, slashes, denominator), unit)
        if length is None:
            errors.append(f"Line {number}: unsupported note length near column {position + 1}.")
            return ("error", None, note.end())
        if letter in "zx":
            if accidental or marks:
                errors.append(f"Line {number}: a rest cannot carry accidentals or octave marks.")
                return ("error", None, note.end())
            return (None, length, note.end())
        name = letter.upper()
        octave = 5 if letter.islower() else 4
        octave += marks.count("'") - marks.count(",")
        if "'" in marks and "," in marks:
            errors.append(f"Line {number}: an octave mark pair cancels itself.")
            return ("error", None, note.end())
        alter = {"^^": 2, "^": 1, "=": 0, "_": -1, "__": -2}.get(accidental) if accidental else signature.get(name, 0)
        midi = 12 * (octave + 1) + _LETTER_SEMITONE[name] + alter
        if not 0 <= midi <= 127:
            errors.append(f"Line {number}: a pitch is outside the MIDI range.")
            return ("error", None, note.end())
        return (midi, length, note.end())

    for number, line in body_lines:
        body_chars += len(line)
        if body_chars > MAX_BODY_CHARS:
            errors.append("The body is longer than the supported limit.")
            syntax_ok = False
            break
        field_line = re.match(r"^([A-Za-z]):\s*(.*)$", line)
        if field_line:
            if not apply_field(field_line.group(1), field_line.group(2).strip(), number):
                syntax_ok = False
            continue
        position = 0
        while position < len(line) and unit is not None and signature is not None:
            char = line[position]
            if char in " \t\\y":
                position += 1
                continue
            if char == '"':
                end = line.find('"', position + 1)
                if end < 0:
                    errors.append(f"Line {number}: unterminated chord symbol.")
                    syntax_ok = False
                    break
                position = end + 1
                continue
            if char in "!+":
                end = line.find(char, position + 1)
                if end < 0 or end - position > 40:
                    errors.append(f"Line {number}: unterminated decoration.")
                    syntax_ok = False
                    break
                position = end + 1
                continue
            if char in _DECORATION_SHORTCUTS or char in "-)":
                position += 1
                continue
            if char == "{":
                end = line.find("}", position + 1)
                if end < 0:
                    errors.append(f"Line {number}: unterminated grace notes.")
                    syntax_ok = False
                    break
                position = end + 1  # grace notes take no time
                continue
            if char == "(":
                match = _TUPLET_RE.match(line, position)
                if match:
                    p = int(match.group(1))
                    q = int(match.group(2)) if match.group(2) else _tuplet_q(p, meter)
                    r = int(match.group(3)) if match.group(3) else p
                    if not 2 <= p <= 9 or q < 1 or r < 1:
                        errors.append(f"Line {number}: unsupported tuplet near column {position + 1}.")
                        syntax_ok = False
                    tuplet = [r, Fraction(q, p)]
                    position = match.end()
                else:
                    position += 1  # a slur
                continue
            if char in "<>":
                run = re.match(r"<+|>+", line[position:]).group(0)
                if last_group is None or len(run) > 3:
                    errors.append(f"Line {number}: a broken rhythm needs a note before it.")
                    syntax_ok = False
                    position += len(run)
                    continue
                half = Fraction(1, 2 ** len(run))
                first, second = (2 - half, half) if run[0] == ">" else (half, 2 - half)
                indices, step = last_group
                for index in indices:
                    notes[index]["length"] *= first
                delta = step * (first - 1)
                current += delta
                elapsed += delta
                last_group = (indices, step * first)
                pending_factor = second
                position += len(run)
                continue
            inline = _INLINE_FIELD_RE.match(line, position)
            if inline:
                if not apply_field(inline.group(1), inline.group(2).strip(), number):
                    syntax_ok = False
                position = inline.end()
                continue
            ending = _ENDING_RE.match(line, position)
            if ending:
                if bar_has_content:
                    close_bar(True)
                section_start = True
                position = ending.end()
                continue
            bar = _BAR_RE.match(line, position)
            if bar:
                token = bar.group(0)
                position = bar.end()
                numbered = _ENDING_NUMBER_RE.match(line, position)
                if numbered:
                    position = numbered.end()
                close_bar(token != "|" or numbered is not None)
                continue
            if char == "[":
                end = line.find("]", position + 1)
                inner = line[position + 1:end] if end > 0 else ""
                if end < 0 or not inner:
                    errors.append(f"Line {number}: unterminated chord.")
                    syntax_ok = False
                    break
                chord, cursor, ok = [], 0, True
                while cursor < len(inner):
                    if inner[cursor] in " -" or inner[cursor] in _DECORATION_SHORTCUTS:
                        cursor += 1
                        continue
                    parsed = read_note(inner, cursor, number)
                    if parsed is None or parsed[0] == "error" or parsed[0] is None:
                        if parsed is None:
                            errors.append(f"Line {number}: unsupported token in a chord near column {position + 1}.")
                        ok = False
                        break
                    chord.append((parsed[0], parsed[1]))
                    cursor = parsed[2]
                position = end + 1
                multiplier = _duration(_LENGTH_RE.match(line, position).groups(), Fraction(1))
                position = _LENGTH_RE.match(line, position).end()
                if not ok or not chord or multiplier is None:
                    syntax_ok = False
                    continue
                add_group([(midi, length * multiplier) for midi, length in chord], chord[0][1] * multiplier)
                continue
            parsed = read_note(line, position, number)
            if parsed is not None:
                position = parsed[2]
                if parsed[0] == "error":
                    syntax_ok = False
                    continue
                add_group([(parsed[0], parsed[1])], parsed[1])
                continue
            errors.append(f"Line {number}: unsupported token {char!r} at column {position + 1}.")
            syntax_ok = False
            position += 1
        if len(errors) > 20:
            errors.append("Further errors were omitted.")
            break
    if bar_has_content:
        bars.append([current, meter, section_start, True])
    elif bars:
        bars[-1][3] = True  # the tune's last bar closes the final section

    real = [note for note in notes if note["midi"] is not None]
    result["noteCount"] = len(real)
    result["bars"] = len(bars)
    result["notes"] = notes
    result["totalWholeNotes"] = elapsed
    if not real and syntax_ok and not errors:
        errors.append("The tune has no notes.")
    result["valid"] = bool(not errors and syntax_ok and real)
    if result["valid"] and header_meter is not None and bars and all(bar[1] is not None for bar in bars):
        # Interior bars fill the meter in force. A bar that opens a section (a pickup, or the first bar
        # after a repeat or an ending mark) or closes one (the bar the next pickup completes) may be
        # shorter, never longer. A single-bar tune must be full.
        if len(bars) == 1:
            complete = bars[0][0] == bars[0][1]
        elif len(bars) == 2 and not any(bar[2] and bar is not bars[0] for bar in bars):
            first, last = bars
            complete = (first[0] == first[1] and last[0] <= last[1]) or (first[0] < first[1] and first[0] + last[0] == first[1])
        else:
            complete = all(bar[0] == bar[1] or ((bar[2] or bar[3]) and bar[0] < bar[1]) for bar in bars)
        result["barsComplete"] = complete
        result["playable"] = complete
    return result


def split_abc_collection(text):
    """Splits a multi-tune ABC file on `X:` header lines. Returns a list of tune texts."""
    tunes = []
    current = []
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if re.match(r"^X:\s*\d+", line):
            if current and any(part.strip() for part in current):
                tunes.append("\n".join(current).strip("\n"))
            current = [line]
        elif current:
            current.append(line)
        elif line.strip() and not line.startswith("%"):
            current = [line]
    if current and any(part.strip() for part in current):
        tunes.append("\n".join(current).strip("\n"))
    return tunes


def seconds_for(tune):
    return float(tune["totalWholeNotes"]) * 4.0 * 60.0 / tune["tempoQpm"]


def _variable_length(value):
    data = [value & 0x7F]
    value >>= 7
    while value:
        data.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes(reversed(data))


def render_midi(tune):
    """A type-0 Standard MIDI File for a parsed tune. Returns bytes."""
    events = []
    for note in tune["notes"]:
        if note["midi"] is None:
            continue
        start = int(note["start"] * 4 * TICKS_PER_QUARTER)
        stop = int((note["start"] + note["length"]) * 4 * TICKS_PER_QUARTER)
        events.append((start, 1, note["midi"]))
        events.append((stop, 0, note["midi"]))
    events.sort()
    micros = int(60_000_000 / tune["tempoQpm"])
    track = bytearray()
    track += _variable_length(0) + b"\xff\x51\x03" + micros.to_bytes(3, "big")
    last = 0
    for tick, kind, midi in events:
        track += _variable_length(tick - last)
        track += bytes([0x90 if kind else 0x80, midi, 80 if kind else 0])
        last = tick
    track += _variable_length(0) + b"\xff\x2f\x00"
    return b"MThd" + struct.pack(">IHHH", 6, 0, 1, TICKS_PER_QUARTER) + b"MTrk" + struct.pack(">I", len(track)) + bytes(track)


def parse_midi_notes(data):
    """Reads back the note-on events of a type-0 file written by render_midi: [(tick, midi)]."""
    if data[:4] != b"MThd" or data[14:18] != b"MTrk":
        raise ValueError("Not a type-0 MIDI file written by Orvlet.")
    length = struct.unpack(">I", data[18:22])[0]
    track = data[22:22 + length]
    index, tick, notes = 0, 0, []
    while index < len(track):
        delta = 0
        while True:
            byte = track[index]
            index += 1
            delta = (delta << 7) | (byte & 0x7F)
            if not byte & 0x80:
                break
        tick += delta
        status = track[index]
        if status == 0xFF:
            kind, size = track[index + 1], track[index + 2]
            index += 3 + size
            if kind == 0x2F:
                break
        else:
            if status == 0x90 and track[index + 2] > 0:
                notes.append((tick, track[index + 1]))
            index += 3
    return notes


def render_wav(tune, path):
    """Writes a deterministic mono 16-bit sine rendition. Returns {seconds, frames, sampleRate}."""
    seconds_per_whole = 4.0 * 60.0 / tune["tempoQpm"]
    total_frames = int(round(float(tune["totalWholeNotes"]) * seconds_per_whole * SAMPLE_RATE))
    samples = [0] * total_frames
    for note in tune["notes"]:
        if note["midi"] is None:
            continue
        begin = int(round(float(note["start"]) * seconds_per_whole * SAMPLE_RATE))
        end = min(total_frames, int(round(float(note["start"] + note["length"]) * seconds_per_whole * SAMPLE_RATE)))
        frequency = 440.0 * 2 ** ((note["midi"] - 69) / 12)
        fade = max(1, min(80, (end - begin) // 4))
        for frame in range(begin, end):
            envelope = min(1.0, (frame - begin) / fade, (end - 1 - frame) / fade)
            samples[frame] = int(9000 * envelope * math.sin(2 * math.pi * frequency * (frame - begin) / SAMPLE_RATE))
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(struct.pack("<%dh" % total_frames, *samples))
    return {"seconds": total_frames / SAMPLE_RATE, "frames": total_frames, "sampleRate": SAMPLE_RATE}


def _dominant_frequency(frames, start, end):
    segment = frames[start:end]
    crossings = sum(1 for a, b in zip(segment, segment[1:]) if a <= 0 < b)
    span = (end - start) / SAMPLE_RATE
    return crossings / span if span > 0 else 0.0


def check_playback(tune, midi_bytes, wav_path):
    """Verifies the rendered files against the parsed tune (notation round trip, not audio quality)."""
    problems = []
    expected = sorted((int(n["start"] * 4 * TICKS_PER_QUARTER), n["midi"]) for n in tune["notes"] if n["midi"] is not None)
    try:
        if parse_midi_notes(midi_bytes) != expected:
            problems.append("The MIDI note-on events do not match the parsed notes.")
    except (ValueError, IndexError) as error:
        problems.append(f"The MIDI file could not be read back: {error}")
    with wave.open(str(wav_path), "rb") as handle:
        frames = handle.getnframes()
        rate = handle.getframerate()
        raw = handle.readframes(frames)
    pcm = struct.unpack("<%dh" % frames, raw)
    expected_frames = int(round(seconds_for(tune) * SAMPLE_RATE))
    if rate != SAMPLE_RATE or abs(frames - expected_frames) > 1:
        problems.append("The rendered duration does not match the notated duration.")
    energy = math.sqrt(sum(value * value for value in pcm) / max(1, frames))
    if energy < 100:
        problems.append("The rendered file is silent.")
    first = next((n for n in tune["notes"] if n["midi"] is not None), None)
    if first is not None and frames > 0:
        seconds_per_whole = 4.0 * 60.0 / tune["tempoQpm"]
        begin = int(round(float(first["start"]) * seconds_per_whole * SAMPLE_RATE))
        end = min(frames, int(round(float(first["start"] + first["length"]) * seconds_per_whole * SAMPLE_RATE)))
        inner_start = begin + (end - begin) // 4
        inner_end = end - (end - begin) // 4
        if inner_end - inner_start >= 160:
            measured = _dominant_frequency(pcm, inner_start, inner_end)
            wanted = 440.0 * 2 ** ((first["midi"] - 69) / 12)
            if abs(measured - wanted) / wanted > 0.08:
                problems.append("The first rendered note does not have the notated pitch.")
    return {"ok": not problems, "problems": problems, "frames": frames, "expectedFrames": expected_frames, "rms": round(energy, 3)}
