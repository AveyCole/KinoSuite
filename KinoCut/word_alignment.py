import json
from difflib import SequenceMatcher
from functools import lru_cache
from pathlib import Path
import re
import wave


@lru_cache(maxsize=1)
def load_aligner(model_dir):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    model = ort.InferenceSession(str(model_dir / "model.onnx"), options, providers=["CPUExecutionProvider"])
    tokens = {index: token for token, index in json.loads((model_dir / "vocab.json").read_text()).items()}
    return model, tokens


def acoustic_words(wav, start, end, model, tokens):
    import numpy as np

    with wave.open(str(wav), "rb") as source:
        frame = min(source.getnframes(), round(start * 16000))
        source.setpos(frame)
        data = source.readframes(round((end - start) * 16000))
    if len(data) < 6400:
        return []
    signal = np.frombuffer(data, dtype="<i2").astype(np.float32)
    signal = (signal - signal.mean()) / max(float(signal.std()), 1)
    labels = model.run(None, {model.get_inputs()[0].name: signal[None, :]})[0][0].argmax(axis=-1)
    words = []
    letters = []
    begin = finish = 0
    previous = None
    for i, label in enumerate(labels):
        if label == previous:
            if letters and re.fullmatch(r"[A-Z']", tokens.get(label, "")):
                finish = i + 1
            continue
        previous = label
        token = tokens.get(label, "")
        if token == "|":
            if letters:
                words.append(("".join(letters), start + begin * .02, start + finish * .02))
                letters.clear()
        elif re.fullmatch(r"[A-Z']", token):
            if not letters:
                begin = i
            letters.append(token)
            finish = i + 1
    if letters:
        words.append(("".join(letters), start + begin * .02, start + finish * .02))
    return words


def align_words(words, wav, duration, model_dir):
    model, tokens = load_aligner(Path(model_dir))
    # Overlap windows to give words near a boundary acoustic context.
    for left in range(0, int(duration) + 1, 12):
        right = min(duration, left + 12)
        start, end = max(0, left - 5), min(duration, right + 5)
        core = [i for i, word in enumerate(words) if left <= word["start"] < right]
        if not core:
            continue
        nearby = [i for i, word in enumerate(words) if start <= word["start"] < end]
        heard = acoustic_words(wav, start, end, model, tokens)
        expected = [re.sub(r"[^A-Z']", "", words[i]["text"].upper()) for i in nearby]
        matches = SequenceMatcher(None, expected, [word[0] for word in heard], autojunk=False)
        core = set(core)
        for match in matches.get_matching_blocks():
            for offset in range(match.size):
                index = nearby[match.a + offset]
                _, onset, finish = heard[match.b + offset]
                word = words[index]
                unique = expected.count(expected[match.a + offset]) == 1
                tolerance = 5 if match.size > 1 or unique else 1
                if index not in core or abs(onset - word["start"]) > tolerance:
                    continue
                # CTC spikes identify the word, with a little room for its leading/trailing phonemes.
                word["playStart"] = max(0, onset - .075)
                word["playEnd"] = min(duration, max(onset + .1, finish + .085))


    # If the acoustic model spells a word differently, use the nearby matched
    # words to correct local drift without guessing across long unmatched runs.
    anchors = [i for i, word in enumerate(words) if "playStart" in word]
    for previous, following in zip(anchors, anchors[1:]):
        if not 1 < following - previous <= 4:
            continue
        before, after = words[previous], words[following]
        old_start, old_end = before["start"], after["start"]
        new_start, new_end = before["playStart"], after["playStart"]
        if not (0 < old_end - old_start <= 5 and .08 < new_end - new_start <= 3):
            continue
        scale = (new_end - new_start) / (old_end - old_start)
        for word in words[previous+1:following]:
            onset = new_start + (word["start"] - old_start) * scale
            finish = min(new_end, new_start + (word["end"] - old_start) * scale)
            if finish - onset >= .02:
                word["playStart"], word["playEnd"] = onset, finish
