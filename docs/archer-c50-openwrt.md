# Install OpenWrt on the Archer C50 (EU) v6

This guide records the ESP32-S3, UART, and TFTP path used with the
TP-Link Archer C50 (EU) v6. It is for a router that still runs the vendor
firmware. If the C50 already boots OpenWrt and accepts SSH, continue with
the [DSP408 service installation](installation.md).

Confirm the model, hardware revision, and region on the router label
before using the procedure. The bootloader layout is specific to this
revision. Keep the router's original flash backup private, including the
radio calibration and device-specific configuration.
[OpenWrt device support and bootloader notes](https://github.com/openwrt/openwrt/commit/e9ac1b19e0f3d383ab83373c261bfb5527a29521)

## Connect the serial bridge

The reference setup used an ESP32-S3 board with a CH343 USB serial port.
The bridge runs both UARTs at 115200 baud, 8 data bits, no parity, and one
stop bit. On the tested board, Arduino's `Serial` connects to the CH343
and `Serial1` uses GPIO 17 for RX and GPIO 18 for TX. The Arduino bridge
uses `Serial1.begin(115200, SERIAL_8N1, 17, 18)` and forwards bytes in
both directions. The tested PlatformIO build used
`board = esp32-s3-devkitc-1` and `ARDUINO_USB_CDC_ON_BOOT=0`.

```cpp
#include <Arduino.h>

void setup() {
    Serial.begin(115200);
    Serial1.begin(115200, SERIAL_8N1, 17, 18);
}

void loop() {
    while (Serial.available()) {
        Serial1.write(Serial.read());
    }
    while (Serial1.available()) {
        Serial.write(Serial1.read());
    }
}
```

| Router J3 | ESP32-S3 |
| --- | --- |
| TX | GPIO 17 (RX) |
| RX | GPIO 18 (TX) |
| GND | GND |

Turn both devices off before wiring. Verify the J3 pin labels on the
board and leave its 3.3 V supply pin disconnected. Power the router from
its own adapter and the ESP32-S3 from USB.

Connect the computer to a router LAN port over Ethernet. On this
isolated link the computer used `192.168.0.66/24` and U-Boot used
`192.168.0.2/24`. Open the USB serial device in a terminal at
115200 8N1 with hardware flow control disabled. Send `4` repeatedly
while powering on the router until the `MT7628 #` prompt appears.

## Boot OpenWrt in RAM

Download the Archer C50 v6 initramfs image for OpenWrt 25.12.6 from the
official release directory and check its published SHA-256 digest.
Serve only that checked image from a TFTP directory on the computer,
using the interface at `192.168.0.66`.
[OpenWrt 25.12.6 images and checksums](https://downloads.openwrt.org/releases/25.12.6/targets/ramips/mt76x8/)

On the Linux computer, install `curl` and `dnsmasq`. Set `lan_if` to
the Ethernet interface on the isolated C50 link. Check its address with
`ip -br -4 address show dev enp6s0`, substituting your interface. If the
address is missing, add it with
`sudo ip addr add 192.168.0.66/24 dev enp6s0`. Run this in a separate
Bash terminal and leave it open until the TFTP transfer finishes.

```bash
(
  set -euo pipefail
  lan_if=enp6s0
  tftp_root=$(mktemp -d)
  chmod 755 "$tftp_root"
  base=https://downloads.openwrt.org/releases/25.12.6/targets/ramips/mt76x8
  image=openwrt-25.12.6-ramips-mt76x8-tplink_archer-c50-v6-initramfs-kernel.bin
  curl -fL -o "$tftp_root/$image" "$base/$image"
  printf '%s  %s\n' ddc2063784dab48bc5d01b252ce2e3296d409cffbefc2f89a9d6ea7d936b8a23 \
    "$tftp_root/$image" | sha256sum -c -
  sudo dnsmasq --conf-file=/dev/null --keep-in-foreground --port=0 \
    --bind-interfaces --listen-address=192.168.0.66 \
    --enable-tftp="$lan_if" --tftp-root="$tftp_root" --log-facility=-
)
```

At the U-Boot prompt, set the addresses for the current session and
load the image into RAM.

```text
setenv autostart no
setenv serverip 192.168.0.66
setenv ipaddr 192.168.0.2
tftpboot 0x82000000 openwrt-25.12.6-ramips-mt76x8-tplink_archer-c50-v6-initramfs-kernel.bin
crc32 82000000 620cac
```

For that exact image, the expected transfer size is 6,425,772 bytes
(`0x620cac`) and the expected CRC32 is `8f8b9a82`. Stop if the transfer
size or checksum differs. After validation, run `bootm 82000000`.
Keep the U-Boot environment changes in RAM.

Once OpenWrt starts, run `ubus call system board`. Check that the board is
`tplink,archer-c50-v6` and that `rootfs_type` is `initramfs`.
Use this RAM session to verify Ethernet, serial access, and the flash
layout before installing OpenWrt permanently.

## Back up the original flash

From the serial OpenWrt shell, check `ip -4 addr show dev br-lan`. If the
RAM system does not yet have the reference address, add it with
`ip addr add 192.168.0.2/24 dev br-lan`. Set a temporary root password with
`passwd` on the isolated link so the computer can SSH into this RAM
session. Verify the SSH host key against the router before accepting it.

Check `cat /proc/mtd` from the serial shell. For the reference partition
layout, indices 0, 1, 2, 6, 7, 8, and 9 are `factory-uboot`, `boot`,
`firmware`, `config`, `rom`, `romfile`, and `radio` in that order. The
remaining indices describe regions inside `firmware`. Use the commands
below only if the partition map matches. From the computer, make a
private 8 MiB backup and compare it with a second read from the router.

```bash
(
  set -euo pipefail
  umask 077
  backup_dir=$(mktemp -d "$HOME/archer-c50-backup.XXXXXXXX")
  cd "$backup_dir"
  ssh -T root@192.168.0.2 'cat /proc/mtd' > partitions.txt
  ssh -T root@192.168.0.2 'cat /dev/mtd[0126789]ro' > original-flash.bin
  test "$(wc -c < original-flash.bin)" -eq 8388608
  sha256sum original-flash.bin > SHA256SUMS
  router_hash=$(ssh -T root@192.168.0.2 'cat /dev/mtd[0126789]ro | sha256sum' | awk '{print $1}')
  test "$router_hash" = "$(awk '{print $1}' SHA256SUMS)"
  printf 'Verified original flash backup at %s\n' "$backup_dir"
)
```

## Install OpenWrt in flash

After the flash backup verifies, download the matching SquashFS
sysupgrade image on the computer and upload it to the RAM session.

```bash
(
  set -euo pipefail
  base=https://downloads.openwrt.org/releases/25.12.6/targets/ramips/mt76x8
  image=openwrt-25.12.6-ramips-mt76x8-tplink_archer-c50-v6-squashfs-sysupgrade.bin
  curl -fL -o "$image" "$base/$image"
  printf '%s  %s\n' 1cb88ec9dfca5ba9a188be0f431e0ef7c42e3fa41172bff8cf7e90db3d5ea2b3 \
    "$image" | sha256sum -c -
  ssh -T root@192.168.0.2 'cat > /tmp/c50-v6-sysupgrade.bin' < "$image"
)
```

In the RAM OpenWrt shell over serial, verify the uploaded file and test
the image with OpenWrt's own checker.

```sh
printf '%s  %s\n' 1cb88ec9dfca5ba9a188be0f431e0ef7c42e3fa41172bff8cf7e90db3d5ea2b3 \
  /tmp/c50-v6-sysupgrade.bin | sha256sum -c -
sysupgrade -T /tmp/c50-v6-sysupgrade.bin
```

If both checks succeed, the following command writes the firmware and
reboots the router. The clean-install option `-n` discards the temporary
RAM configuration. Keep serial access available during the reboot.
[OpenWrt 25.12.6 sysupgrade implementation and options](https://github.com/openwrt/openwrt/blob/v25.12.6/package/base-files/files/sbin/sysupgrade)

```sh
sysupgrade -n /tmp/c50-v6-sysupgrade.bin
```

After the router reboots, run `ubus call system board` and `mount` in the
serial shell. Check that OpenWrt is running from SquashFS with a writable
overlay. The clean install starts with the standard OpenWrt settings. Set
the LAN address used by the DSP408 service before continuing.

```sh
uci set network.lan.ipaddr='192.168.0.2'
uci set network.lan.netmask='255.255.255.0'
uci commit network
/etc/init.d/network restart
```

Set a root password from serial with `passwd`. To use key-based SSH,
append the computer's public key to `/etc/dropbear/authorized_keys` on
the router and set the file to mode `0600`. Verify the flashed system's
SSH host key from the serial console before trusting it on the computer.
The RAM session and the flashed system can have different host keys.

On the computer, add this entry to `~/.ssh/config`. Add an `IdentityFile`
entry if you use a dedicated key.

```sshconfig
Host archer-c50
    HostName 192.168.0.2
    User root
```

Check `ssh -o BatchMode=yes archer-c50 true` to verify key-based login.
Then continue with the [DSP408 service installer](installation.md).
