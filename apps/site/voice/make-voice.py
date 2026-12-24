"""Makes the website's sample interview: two computer voices, the clip and what was measured from it.

usage: python make-voice.py <folder holding kokoro-v1.0.onnx and voices-v1.0.bin>

Writes ../public/sample.webm, ../public/sample.m4a and ../src/data/voice.json. Needs ffmpeg on
PATH and the packages in requirements.txt. LICENCE.md beside the clip says what may be done with it.
"""

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile
from faster_whisper import WhisperModel
from kokoro_onnx import Kokoro

HERE = Path(__file__).parent
SITE = HERE.parent
RATE = 24000
STEP = 60  # milliseconds each bar stands for
INTERVIEWER, PARTICIPANT = "am_michael", "af_heart"

# (speaker, voice, silence before in ms, what the voice says, what the text shows)
# The text of one line differs from the voice on purpose: that wrong word is what the page teaches.
SCRIPT = [
    (0, INTERVIEWER, 100, "What do you like about working in the library?", None),
    (1, PARTICIPANT, 500, "It is quiet, and nobody asks me to help with the dishes.", None),
    (0, INTERVIEWER, 500, "Is there anything hard about it?", None),
    (1, PARTICIPANT, 500, "It closes at five.", "It closes at fine."),
    (1, PARTICIPANT, 900, "Um, that is when I finally start to focus.", None),
]
KEY_LINE = 3


def plain(word: str) -> str:
    return re.sub(r"[^a-z0-9]", "", word.lower()).replace("5", "five")


def main(models: Path) -> None:
    kokoro = Kokoro(str(models / "kokoro-v1.0.onnx"), str(models / "voices-v1.0.bin"))
    listener = WhisperModel("small.en", device="cpu", compute_type="int8")
    sound: list[np.ndarray] = []
    speakers: list[tuple[int, int, int]] = []
    words: list[list] = []
    at = 0
    key = 0

    for number, (speaker, voice, gap, spoken, shown) in enumerate(SCRIPT):
        samples, rate = kokoro.create(spoken, voice=voice, speed=0.95, lang="en-us")
        assert rate == RATE
        sound.append(np.zeros(gap * RATE // 1000, dtype=np.float32))
        at += gap * RATE // 1000
        start = at
        if number == KEY_LINE:
            key = start * 1000 // RATE

        # A second, independent model hears each line: it gives the word times and proves the words.
        # The listener takes 16 kHz samples; handing them over skips its own file decoding.
        heard_at = 16000
        resampled = np.interp(np.arange(0, len(samples), RATE / heard_at), np.arange(len(samples)), samples)
        segments, _ = listener.transcribe(resampled.astype(np.float32), language="en", word_timestamps=True)
        heard = [w for s in segments for w in s.words]
        expected = [plain(w) for w in spoken.split()]
        got = [plain(w.word) for w in heard]
        if got != expected:
            raise SystemExit(f"Heard {got} where the script says {expected}; change the voice or the line.")
        for text, timed in zip((shown or spoken).split(), heard):
            words.append([text, speaker, start * 1000 // RATE + round(timed.start * 1000)])

        sound.append(samples.astype(np.float32))
        at += len(samples)
        speakers.append((start, at, speaker))

    audio = np.concatenate(sound + [np.zeros(RATE // 4, dtype=np.float32)])
    audio *= 0.9 / np.abs(audio).max()

    per = RATE * STEP // 1000
    levels = [float(np.sqrt(np.mean(audio[i : i + per] ** 2))) for i in range(0, len(audio), per)]
    loudest = max(levels)
    bars = ""
    for i, level in enumerate(levels):
        middle = i * per + per // 2
        # Silence between lines belongs to the line that follows.
        speaker = next((who for _, end, who in speakers if middle < end), speakers[-1][2])
        letter = "abcdefghijklmnopqrstuvwxyz"[round((level / loudest) ** 0.62 * 25)]
        bars += letter if speaker else letter.upper()

    with tempfile.TemporaryDirectory() as temp:
        wav = Path(temp) / "sample.wav"
        soundfile.write(wav, audio, RATE)
        for name, codec in (("sample.webm", ["libopus", "-b:a", "32k"]), ("sample.m4a", ["aac", "-b:a", "48k"])):
            subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-i", str(wav), "-c:a", *codec,
                 "-map_metadata", "-1", "-fflags", "+bitexact", str(SITE / "public" / name)],
                check=True,
            )

    data = {"step": STEP, "enc": bars, "words": words, "key": key, "end": len(bars) * STEP}
    (SITE / "src" / "data" / "voice.json").write_text(json.dumps(data) + "\n", encoding="utf-8", newline="\n")
    print(len(bars), "bars,", data["end"], "ms, the second answer starts at", key)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
