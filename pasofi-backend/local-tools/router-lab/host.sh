#!/bin/bash
# Prepares a Linux machine for the lab: lets programs use KVM and loads the kernel's parts for slow lines, tunnels and phones. A Mac needs nothing of it.
set -euo pipefail
[ "$(uname -s)" = Linux ] || { echo "nothing to prepare on $(uname -s)"; exit 0; }
if [ -e /sys/module/kvm ] || sudo modprobe -a kvm_intel 2>/dev/null || sudo modprobe -a kvm_amd 2>/dev/null; then
  echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules > /dev/null
  sudo udevadm control --reload-rules; sudo udevadm trigger --name-match=kvm; sudo udevadm settle --timeout=10 || true
fi
if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then echo "KVM: ready"; else echo "KVM: not available. The router would be far too slow for the trials" >&2; exit 1; fi
parts="tun veth bridge wireguard sch_netem sch_htb sch_ingress cls_u32 act_gact"
missing(){ for m in $parts; do sudo modprobe "$m" 2>/dev/null || printf '%s ' "$m"; done; }
m=$(missing)
if [ -n "$m" ]; then
  echo "the kernel's package lacks: $m"; extra="linux-modules-extra-$(uname -r)"
  sudo apt-get update -qq; sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$extra"; m=$(missing)
fi
[ -z "$m" ] || { echo "this kernel has no $m" >&2; exit 1; }
echo "kernel $(uname -r): all parts are there"
