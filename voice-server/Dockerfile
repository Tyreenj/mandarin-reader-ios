# CosyVoice3 + speech recognition for an NVIDIA graphics card (used on the voice computer).
FROM python:3.10-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
        git build-essential ffmpeg sox libsox-dev libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

# A fixed version of CosyVoice, so a rebuild can't suddenly behave differently.
ARG COSYVOICE_REF=074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc
RUN git clone https://github.com/FunAudioLLM/CosyVoice.git /opt/CosyVoice \
    && cd /opt/CosyVoice && git checkout ${COSYVOICE_REF} && git submodule update --init --recursive

ENV PIP_NO_CACHE_DIR=1 PIP_DEFAULT_TIMEOUT=120 PIP_DISABLE_PIP_VERSION_CHECK=1

# The image's older pip rejects a package that PyTorch's index needs ("inconsistent Name").
RUN pip install pip==24.0

# Some of CosyVoice's older packages need these exact kinds of tools to build and run.
COPY constraints.txt /tmp/constraints.txt
RUN pip install -c /tmp/constraints.txt setuptools wheel Cython numpy
# PyTorch built for CUDA 12.1 (RTX 20-series and newer)
RUN pip install torch==2.3.1 torchaudio==2.3.1 --index-url https://download.pytorch.org/whl/cu121
RUN pip install --no-build-isolation -c /tmp/constraints.txt openai-whisper==20231117 pyworld==0.3.4

# CosyVoice's own list, without what only training, TensorRT and its web demos need.
RUN grep -vE '^(--|deepspeed|tensorrt|gradio|grpcio|fastapi-cli|onnxruntime|openai-whisper|pyworld)' \
        /opt/CosyVoice/requirements.txt > /tmp/requirements.txt
COPY requirements.txt /tmp/requirements-server.txt
RUN pip install -c /tmp/constraints.txt -r /tmp/requirements.txt -r /tmp/requirements-server.txt

ENV PYTHONPATH=/opt/CosyVoice:/opt/CosyVoice/third_party/Matcha-TTS \
    HF_HOME=/models/huggingface MODELSCOPE_CACHE=/models/modelscope PYTHONUNBUFFERED=1

# Fail the build now, with the reason, rather than at the first sentence.
RUN python -c "import pkg_resources, wetext, opencc, onnxruntime; \
import cosyvoice.cli.cosyvoice, cosyvoice.llm.llm, cosyvoice.flow.flow, cosyvoice.hifigan.generator, cosyvoice.dataset.processor; \
import matcha.models.components.flow_matching; \
from transformers import Qwen2ForCausalLM, WhisperForConditionalGeneration"

WORKDIR /srv
COPY app ./app

EXPOSE 8880
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8880"]
