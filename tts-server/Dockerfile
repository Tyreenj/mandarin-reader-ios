FROM python:3.12-slim

# sox is needed by the qwen-tts audio code
RUN apt-get update && apt-get install -y --no-install-recommends sox libsox-fmt-all libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv
# PyTorch built for CUDA 12.4 (works with RTX 20-series and newer)
RUN pip install --no-cache-dir torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .

# Downloaded model files are kept in a mounted folder so they survive rebuilds.
ENV HF_HOME=/models PYTHONUNBUFFERED=1
EXPOSE 8880
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8880"]
