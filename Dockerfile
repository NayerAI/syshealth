FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    SYSHEALTH_DATA_DIR=/data

WORKDIR /app
COPY server/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server/syshealth_server ./syshealth_server
COPY install.sh ./install.sh

VOLUME ["/data"]
EXPOSE 8000
CMD ["uvicorn", "syshealth_server.app:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
