"""Fetches the models once, into the models volume."""
from pathlib import Path

COSYVOICE_REPO = "FunAudioLLM/Fun-CosyVoice3-0.5B-2512"
# Only what is needed to speak: the repository also holds training and alternative engine files.
COSYVOICE_FILES = ["cosyvoice3.yaml", "config.json", "configuration.json", "llm.pt", "flow.pt", "hift.pt",
                   "campplus.onnx", "speech_tokenizer_v3.onnx", "CosyVoice-BlankEN/*"]
WHISPER_FILES = ["*.json", "*.txt", "model.safetensors"]


def fetch(repo: str, target: Path, files: list) -> None:
    done = Path(target) / ".complete"
    if done.exists():
        return                      # works without internet from now on
    from huggingface_hub import snapshot_download

    print(f"[models] downloading {repo} (first start only)", flush=True)
    snapshot_download(repo_id=repo, local_dir=str(target), allow_patterns=files)
    done.write_text(repo, encoding="utf-8")
