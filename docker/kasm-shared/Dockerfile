ARG RUNTIME_BASE
FROM ${RUNTIME_BASE} AS certificates

FROM debian:bookworm-slim AS build
ENV KASMVNC_BUILD_OS=debian KASMVNC_BUILD_OS_CODENAME=bookworm XORG_VER=21.1.7 DEBIAN_FRONTEND=noninteractive
COPY --from=certificates /etc/ssl/certs/ca-certificates.crt /usr/local/share/ca-certificates/woc-runtime.crt
ENV GIT_SSL_CAINFO=/usr/local/share/ca-certificates/woc-runtime.crt CURL_CA_BUNDLE=/usr/local/share/ca-certificates/woc-runtime.crt
RUN sed -i 's/^Types: deb$/Types: deb deb-src/; s|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
 && printf 'Acquire::https::CaInfo "/usr/local/share/ca-certificates/woc-runtime.crt";\n' > /etc/apt/apt.conf.d/90woc-ca \
 && apt-get update \
 && apt-get -y build-dep xorg-server libxfont-dev \
 && apt-get -y install --no-install-recommends ca-certificates git curl wget cmake ninja-build nasm sccache quilt libgnutls28-dev libpng-dev libtiff-dev libgif-dev libavcodec-dev libssl-dev libxrandr-dev libxcursor-dev libavformat-dev libswscale-dev libva-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# v1.5.2 and upstream EncCache fix 5aa6aa1, plus an input-permission refresh
# for inactive clients and release of keys/buttons held during handoff.
ARG KASM_REF=b3ab9ac88e5283e986c65236cf0ed7462ec1505e
RUN git init . \
 && git fetch --depth 1 https://github.com/kasmtech/KasmVNC.git "${KASM_REF}" \
 && git checkout --detach FETCH_HEAD
COPY kasmvnc-1.5.2.patch /tmp/shared.patch
RUN git apply --whitespace=nowarn /tmp/shared.patch \
 && install -d /build /src/builder/www \
 && printf '#!/bin/sh\necho 5\n' > /usr/local/bin/nproc \
 && chmod 755 /usr/local/bin/nproc \
 && CONFIG_OPTIONS=--disable-devel-docs MAKEFLAGS=-j5 bash builder/build.sh \
 && install -s unix/xserver/hw/vnc/Xvnc /build/Xkasmvnc

FROM scratch
COPY --from=build /build/Xkasmvnc /Xkasmvnc
