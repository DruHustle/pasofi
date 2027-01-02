# The machine around the virtual router: QEMU for this processor, the phones' networks, the made-up internet. MikroTik's image is not in here.
FROM node:24.22.1-alpine
LABEL eu.onesa.product="pasofi-router-lab"
RUN case "$(uname -m)" in x86_64) machine=x86_64;; *) machine=aarch64;; esac \
 && apk add --no-cache "qemu-system-$machine" curl dnsmasq iproute2 iproute2-tc jq openssl python3 unzip \
 && { test "$machine" = aarch64 || test -f /usr/share/qemu/bios-256k.bin; }
