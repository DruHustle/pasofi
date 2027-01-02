#!/bin/sh
# Start the virtual router, or start it again like after a power cut (boot.sh cut).
# "boot.sh off" cuts the power and leaves it off. A start that hangs is tried again.
# On x86-64 with KVM the router runs at full speed. Without KVM, and on a Mac, it is calculated.
kill9(){ [ -f /run/qemu.pid ] && kill -9 "$(cat /run/qemu.pid)" 2>/dev/null; sleep 0.5; rm -f /run/mon /run/qemu.pid; }
case $(uname -m) in
 aarch64) machine="qemu-system-aarch64 -M virt -cpu cortex-a72 -m 384 -drive if=pflash,format=raw,readonly=on,file=/usr/share/qemu/edk2-aarch64-code.fd -drive if=pflash,format=raw,file=/vm/vars.fd"; patience=75;;
 *) machine="qemu-system-x86_64 -M pc -cpu max -m 512"; if [ -c /dev/kvm ]; then machine="$machine -accel kvm"; patience=75; else machine="$machine -accel tcg"; patience=240; fi;;
esac
hangs(){ [ "$(uname -m)" != aarch64 ] || ! grep -q "EFI stub" /run/serial.log 2>/dev/null; }   # that firmware says when it has handed over
run(){ kill9; : > /run/serial.log; setsid $machine -smp 2 -nographic -pidfile /run/qemu.pid -drive file=/vm/r.img,format=raw,if=virtio \
 -netdev tap,id=w,ifname=wan,script=no,downscript=no -device virtio-net-pci,netdev=w,mac=52:54:00:12:34:56 \
 -netdev tap,id=l,ifname=lan,script=no,downscript=no -device virtio-net-pci,netdev=l,mac=52:54:00:12:34:57 \
 -serial file:/run/serial.log -monitor unix:/run/mon,server,nowait > /run/qemu.log 2>&1 < /dev/null &
}
again=0; s=$(date +%s); [ "$1" = off ] && { kill9; echo "the router has no power"; exit 0; }; run
while :; do sleep 1; t=$(( $(date +%s) - s ))
 case "$(curl -s -m 3 -u admin: http://10.99.0.2/rest/system/resource 2>/dev/null)" in *uptime*) echo "router up after ${t} s"; exit 0;; esac
 if [ ! -f /run/qemu.pid ] && [ $t -gt 10 ]; then echo "QEMU did not start: $(tail -3 /run/qemu.log)"; exit 1; fi
 if [ $t -gt $patience ] && hangs && [ $again -lt 3 ]; then again=$((again+1)); echo "no answer after $t s, starting it again"; run; s=$(date +%s); fi
 [ $t -gt 300 ] && { echo "router did not answer: $(tail -c 300 /run/serial.log | tr -cd '[:print:]')"; exit 1; }
done
