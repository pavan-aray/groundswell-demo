"""Prepare the official Windows x64 CPU runtime and the local Qwen model."""

from bisect import bisect_right
from concurrent.futures import ThreadPoolExecutor
from hashlib import file_digest, sha256
from pathlib import Path, PurePosixPath
from urllib.request import Request, urlopen
from zipfile import ZipFile
import json
import os
import platform
import shutil


ROOT = Path(__file__).resolve().parent
RUNTIME = ROOT / "runtime"
DOWNLOADS = RUNTIME / "downloads"
PORTABLE = RUNTIME / "ollama"
OLLAMA_EXE = PORTABLE / "ollama.exe"
MODELS = RUNTIME / "models"
RELEASE = "v0.40.21"
ARCHIVE_URL = f"https://github.com/ollama/ollama/releases/download/{RELEASE}/ollama-windows-amd64.zip"
ARCHIVE_LENGTH = 1_742_541_101
# Half-open ranges in the pinned release ZIP. They cover the notices, CPU
# libraries, executable, and central directory. GPU libraries are omitted.
CPU_SPANS = [(75, 770), (1_698_952_276, 1_715_066_445), (1_727_329_741, 1_741_492_525), (1_741_492_525, ARCHIVE_LENGTH)]
MODEL_REGISTRY = "https://registry.ollama.ai/v2/library/qwen3"
MANIFEST_DIGEST = "8f68893c685c3ddff2aa3fffce2aa60a30bb2da65ca488b61fff134a4d1730e7"


def runtime_env(port: int) -> dict:
    """Give only the demo-owned Ollama child a sandboxed profile and cache."""
    profile = RUNTIME / "profile"
    appdata = profile / "AppData" / "Roaming"
    localdata = profile / "AppData" / "Local"
    temp = RUNTIME / "tmp"
    for directory in (appdata, localdata, temp, MODELS):
        directory.mkdir(parents=True, exist_ok=True)
    return {
        **os.environ,
        "USERPROFILE": str(profile),
        "APPDATA": str(appdata),
        "LOCALAPPDATA": str(localdata),
        "TEMP": str(temp),
        "TMP": str(temp),
        "OLLAMA_HOST": f"127.0.0.1:{port}",
        "OLLAMA_MODELS": str(MODELS),
        "OLLAMA_NO_CLOUD": "1",
        "OLLAMA_NOPRUNE": "1",
        "OLLAMA_NUM_PARALLEL": "1",
        "OLLAMA_MAX_LOADED_MODELS": "1",
        "OLLAMA_VULKAN": "0",
        "CUDA_VISIBLE_DEVICES": "-1",
        "ROCR_VISIBLE_DEVICES": "-1",
    }


def download_zip_span(span: tuple[int, int]) -> tuple[int, bytes]:
    start, stop = span
    path = DOWNLOADS / f"ollama-range-{start}-{stop}.bin"
    if path.exists() and path.stat().st_size == stop - start:
        return start, path.read_bytes()
    request = Request(ARCHIVE_URL, headers={"Range": f"bytes={start}-{stop - 1}"})
    expected_range = f"bytes {start}-{stop - 1}/{ARCHIVE_LENGTH}"
    for attempt in range(3):
        try:
            with urlopen(request, timeout=45) as response:
                if response.status != 206 or response.headers.get("Content-Range") != expected_range:
                    raise OSError("The official release server did not return the requested ZIP range.")
                contents = response.read(stop - start + 1)
            if len(contents) != stop - start:
                raise OSError("The ZIP range download was incomplete.")
            path.write_bytes(contents)
            return start, contents
        except OSError:
            if attempt == 2:
                raise


class CpuZipView:
    """Expose the downloaded ranges as a seekable ZIP to the standard library."""

    def __init__(self, blocks: list[tuple[int, bytes]]):
        self.blocks = dict(blocks)
        self.offsets = sorted(self.blocks)
        self.position = 0

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self.position

    def seek(self, offset: int, whence: int = 0) -> int:
        self.position = (0, self.position, ARCHIVE_LENGTH)[whence] + offset
        return self.position

    def read(self, length: int = -1) -> bytes:
        stop = ARCHIVE_LENGTH if length < 0 else min(self.position + length, ARCHIVE_LENGTH)
        segments = []
        while self.position < stop:
            index = bisect_right(self.offsets, self.position) - 1
            if index < 0:
                raise OSError("A requested ZIP member is outside the downloaded CPU files.")
            start = self.offsets[index]
            block = self.blocks[start]
            end = min(start + len(block), stop)
            if end <= self.position:
                raise OSError("A requested ZIP member is outside the downloaded CPU files.")
            segments.append(block[self.position - start : end - start])
            self.position = end
        return b"".join(segments)


def install_portable() -> None:
    marker = PORTABLE / "version.txt"
    if OLLAMA_EXE.is_file() and marker.is_file() and marker.read_text().strip() == RELEASE:
        print(f"Portable Ollama {RELEASE} is already ready.", flush=True)
        return
    print(f"Downloading CPU files from official Ollama release {RELEASE}.", flush=True)
    block_size = 1 << 20
    spans = [(offset, min(offset + block_size, stop)) for start, stop in CPU_SPANS for offset in range(start, stop, block_size)]
    with ThreadPoolExecutor(max_workers=12) as executor:
        blocks = list(executor.map(download_zip_span, spans))
    print("Extracting and checking the CPU files.", flush=True)
    with ZipFile(CpuZipView(blocks)) as package:
        cpu_files = [
            name for name in package.namelist()
            if (entry := PurePosixPath(name)).parent == PurePosixPath("lib/ollama")
            and not name.endswith("/")
        ]
        for name in [*cpu_files, "ollama.exe"]:
            destination = PORTABLE.joinpath(*PurePosixPath(name).parts)
            destination.parent.mkdir(parents=True, exist_ok=True)
            with package.open(name) as source, destination.open("wb") as target:
                shutil.copyfileobj(source, target)
    marker.write_text(f"{RELEASE}\n", encoding="utf-8")


def digest(path: Path) -> str:
    with path.open("rb") as source:
        return file_digest(source, "sha256").hexdigest()


def install_model_blob(layer: dict) -> None:
    expected = layer["digest"].removeprefix("sha256:")
    destination = MODELS / "blobs" / f"sha256-{expected}"
    if destination.exists() and digest(destination) == expected:
        return
    cached = DOWNLOADS / destination.name
    if not cached.exists():
        staging = DOWNLOADS / f"{destination.name}.setup-partial"
        with urlopen(f"{MODEL_REGISTRY}/blobs/{layer['digest']}", timeout=45) as response, staging.open("wb") as output:
            shutil.copyfileobj(response, output, 1 << 20)
        if staging.stat().st_size != layer["size"] or digest(staging) != expected:
            raise OSError(f"Official Qwen download failed its SHA-256 check for blob {expected}.")
        staging.replace(cached)
    elif digest(cached) != expected:
        raise OSError(f"Cached Qwen blob at {cached} failed its SHA-256 check.")
    cached.replace(destination)


def install_model() -> None:
    print("Preparing qwen3:1.7b from the official Ollama model registry (1.4 GB on first setup).", flush=True)
    destination = MODELS / "manifests" / "registry.ollama.ai" / "library" / "qwen3" / "1.7b"
    manifest = destination.read_bytes() if destination.is_file() else b""
    if sha256(manifest).hexdigest() != MANIFEST_DIGEST:
        with urlopen(f"{MODEL_REGISTRY}/manifests/1.7b", timeout=45) as response:
            manifest = response.read(8193)
    if sha256(manifest).hexdigest() != MANIFEST_DIGEST:
        raise OSError("The official Qwen3 1.7B manifest differs from the demo's pinned model revision.")
    metadata = json.loads(manifest)
    (MODELS / "blobs").mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=6) as executor:
        list(executor.map(install_model_blob, [metadata["config"], *metadata["layers"]]))
    if destination.exists() and destination.read_bytes() == manifest:
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    staging = destination.with_suffix(".partial")
    staging.write_bytes(manifest)
    staging.replace(destination)


def main() -> None:
    if os.name != "nt" or platform.machine().upper() not in {"AMD64", "X86_64"}:
        raise SystemExit("The bundled Ollama setup targets Windows x64. An existing local Ollama service can also be used.")
    DOWNLOADS.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=2) as executor:
        tasks = (executor.submit(install_portable), executor.submit(install_model))
        for task in tasks:
            task.result()
    print(f"Portable Ollama and qwen3:1.7b are ready in {RUNTIME}.", flush=True)


if __name__ == "__main__":
    main()
