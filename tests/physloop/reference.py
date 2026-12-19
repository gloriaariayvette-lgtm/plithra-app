#!/usr/bin/env python3
"""physloop_audio.py — the two numbers her phone may send during a session, and how they are computed.

The phone computes these itself (the iOS listener, PhysloopAudio.swift in the app, mirrors this file line for line);
this module is the reference it is tested against, and the validator the server applies to whatever arrives.
NOTHING ELSE IS EVER SENT OR KEPT: no audio, no spectrum, no transcription, no words.

    rms_db       loudness of the last second, dBFS (0 = full scale; silence is about -90)
    breath_bpm   breathing rate estimate over the last 30 s, breaths per minute (6-40), or None when unsure
    breath_conf  0-1, how periodic the loudness envelope was (the autocorrelation peak); below 0.3 -> None

Method: 100 ms frames; each frame's RMS (DC removed) forms a 10 Hz loudness envelope. Over the newest 30 s (at least
20 s) the envelope's mean is removed and its autocorrelation is taken for lags 1.5-10 s (40-6 breaths a minute). The
first local peak within 90% of the best one is the period (so a harmonic at twice the period is never chosen),
refined by a parabola. Frames under -70 dBFS are silence: no breathing estimate is made from silence.
"""
import math

FRAME_S = 0.1
WINDOW_S = 30.0
MIN_WINDOW_S = 20.0
MIN_LAG_S, MAX_LAG_S = 1.5, 10.0
CONF_MIN = 0.3
SILENCE_DB = -70.0

FIELDS = {"t": (1.0e9, 4.0e9), "rms_db": (-160.0, 20.0), "breath_bpm": (2.0, 60.0), "breath_conf": (0.0, 1.0)}
MAX_BATCH = 120


def db(x):
    return 20.0 * math.log10(max(float(x), 1e-9))


def frame_rms(samples):
    n = len(samples)
    if not n:
        return 0.0
    m = sum(samples) / n
    return math.sqrt(sum((s - m) * (s - m) for s in samples) / n)


def breathing(envelope, frame_s=FRAME_S):
    """(bpm or None, conf) from a loudness envelope (linear RMS per frame)."""
    n = len(envelope)
    if n * frame_s < MIN_WINDOW_S:
        return None, 0.0
    if db(sum(envelope) / n) < SILENCE_DB:
        return None, 0.0
    mean = sum(envelope) / n
    x = [e - mean for e in envelope]
    r0 = sum(v * v for v in x)
    if r0 <= 0:
        return None, 0.0
    lo, hi = int(round(MIN_LAG_S / frame_s)), min(int(round(MAX_LAG_S / frame_s)), n // 2)
    if hi <= lo + 2:
        return None, 0.0
    r = {}
    for lag in range(lo - 1, hi + 2):
        r[lag] = sum(x[i] * x[i + lag] for i in range(n - lag)) / r0 * n / (n - lag)
    best = max(r[l] for l in range(lo, hi + 1))
    if best <= 0:
        return None, 0.0
    pick = None
    for l in range(lo, hi + 1):
        if r[l] >= r[l - 1] and r[l] >= r[l + 1] and r[l] >= 0.9 * best:
            pick = l
            break
    if pick is None:
        pick = max(range(lo, hi + 1), key=lambda l: r[l])
    a, b, c = r[pick - 1], r[pick], r[pick + 1]
    den = a - 2 * b + c
    off = 0.5 * (a - c) / den if den else 0.0
    off = max(-0.5, min(0.5, off))
    conf = max(0.0, min(1.0, b))
    if conf < CONF_MIN:
        return None, round(conf, 3)
    period = (pick + off) * frame_s
    return round(60.0 / period, 2), round(conf, 3)


class Features:
    """Feed raw mono samples (floats, -1..1) as they come; get one result per completed second."""

    def __init__(self, sample_rate):
        self.sr = int(sample_rate)
        self.frame = max(1, int(round(self.sr * FRAME_S)))
        self.buf = []
        self.env = []
        self.second = []
        self.frames_per_s = int(round(1.0 / FRAME_S))

    def push(self, samples):
        out = []
        self.buf.extend(samples)
        while len(self.buf) >= self.frame:
            fr, self.buf = self.buf[:self.frame], self.buf[self.frame:]
            rms = frame_rms(fr)
            self.env.append(rms)
            self.env = self.env[-int(round(WINDOW_S / FRAME_S)):]
            self.second.append(rms)
            if len(self.second) >= self.frames_per_s:
                loud = math.sqrt(sum(v * v for v in self.second) / len(self.second))
                self.second = []
                bpm, conf = breathing(self.env)
                out.append({"rms_db": round(db(loud), 2), "breath_bpm": bpm, "breath_conf": conf})
        return out


def clean(body, now):
    """Validate what the phone posted. Returns (samples, None) or (None, why). Only the four numeric fields pass;
    anything else in a sample, or any other top-level key than samples/source, is refused whole."""
    if not isinstance(body, dict):
        return None, "body is not an object"
    extra = set(body) - {"samples", "source"}
    if extra:
        return None, "unexpected field"
    if body.get("source") not in (None, "iphone"):
        return None, "unknown source"
    samples = body.get("samples")
    if not isinstance(samples, list) or not samples or len(samples) > MAX_BATCH:
        return None, "samples must be a list of 1-%d" % MAX_BATCH
    out = []
    for s in samples:
        if not isinstance(s, dict) or set(s) - set(FIELDS) or "t" not in s or "rms_db" not in s:
            return None, "a sample holds only t, rms_db, breath_bpm, breath_conf"
        row = {}
        for k, (lo, hi) in FIELDS.items():
            v = s.get(k)
            if v is None:
                if k in ("t", "rms_db"):
                    return None, "t and rms_db are required"
                row[k] = None
                continue
            if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v or not (lo <= v <= hi):
                return None, "%s out of range" % k
            row[k] = round(float(v), 3)
        if abs(row["t"] - now) > 300:
            return None, "t is more than 5 minutes from now"
        out.append(row)
    return out, None
