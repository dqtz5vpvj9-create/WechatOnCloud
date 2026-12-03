ARG FILE_SCREEN_BASE
FROM ${FILE_SCREEN_BASE}
RUN apt-get update && apt-get install -y --no-install-recommends \
    thunar tumbler tumbler-plugins-extra ristretto atril mousepad \
    libreoffice-writer libreoffice-impress libreoffice-calc libreoffice-l10n-zh-cn \
    && rm -rf /var/lib/apt/lists/* \
    && usermod -o -u 1000 abc
RUN apt-get update && apt-get install -y --no-install-recommends retext qt6-qpa-plugins \
    && rm -rf /var/lib/apt/lists/*
ENV DISPLAY=:3 HOME=/config \
    XDG_CONFIG_HOME=/config/.config/woc-file-screen \
    XDG_CACHE_HOME=/config/.cache/woc-file-screen
COPY start.sh /usr/local/bin/woc-file-screen
COPY mimeapps.list /usr/local/share/woc-file-screen/mimeapps.list
COPY tumbler.rc /usr/local/share/woc-file-screen/tumbler.rc
COPY woc-markdown.desktop /usr/share/applications/woc-markdown.desktop
COPY activate.py /usr/local/bin/woc-file-activate.py
ENTRYPOINT ["python3", "/usr/local/bin/woc-file-activate.py"]
