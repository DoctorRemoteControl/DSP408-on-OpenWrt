#!/bin/sh
# OpenWrt WLAN uplink for the router; the DSP LAN and AP keep their own setup.
umask 077
export LC_ALL=C
set -f

state_dir=${DSP408_WLAN_STATE_DIR:-/tmp/dsp408-wlan}
config_dir=${DSP408_WLAN_CONFIG_DIR:-/etc/config}
jshn_path=${DSP408_WLAN_JSHN:-/usr/share/libubox/jshn.sh}
firewall_command=${DSP408_WLAN_FIREWALL:-/etc/init.d/firewall}
lease_wait=${DSP408_WLAN_WAIT:-35}
packages='firewall network wireless'
sections='network.dsp_uplink wireless.dsp408_uplink firewall.dsp408_uplink firewall.dsp408_dhcp firewall.dsp408_lan_uplink'
job=$state_dir/worker

fail() {
    # Only constant strings are passed here.
    printf '{"ok":false,"phase":"error","message":"%s"}\n' "$1"
    return 1
}

load_json() {
    [ -r "$jshn_path" ] && command -v jshn >/dev/null 2>&1 || return 1
    . "$jshn_path"
}

safe_state_dir() {
    local details
    [ ! -L "$state_dir" ] && [ -d "$state_dir" ] || return 1
    details=$(ls -ldn "$state_dir" 2>/dev/null) || return 1
    # Read the mode and numeric owner from BusyBox ls; this image has no stat applet.
    set -- $details
    [ "$1" = drwx------ ] && [ "$3" = "$(id -u)" ]
}

create_state_dir() {
    if [ ! -e "$state_dir" ] && [ ! -L "$state_dir" ]; then
        mkdir "$state_dir" 2>/dev/null || :
    fi
    safe_state_dir
}

record_phase() {
    json_init
    json_add_boolean ok 1
    json_add_string phase "$1"
    [ -z "${ssid:-}" ] || json_add_string ssid "$ssid"
    [ -z "${2:-}" ] || json_add_string message "$2"
    json_dump > "$state_dir/.status" &&
        mv -f "$state_dir/.status" "$state_dir/status"
}

live_uci() {
    uci -q -c "$config_dir" "$@"
}

candidate_uci() {
    uci -q -c "$job/candidate" -C "$job/candidate" -t "$job/delta" "$@"
}

run_local() {
    if command -v timeout >/dev/null 2>&1; then
        timeout "$@"
    else
        shift
        "$@"
    fi
}

find_radio() {
    local device section band
    for device in radio0 radio1; do
        section=wireless.$device
        [ "$(live_uci get "$section")" = wifi-device ] || continue
        band=$(live_uci get "$section.band")
        if [ -z "$band" ]; then
            case "$(live_uci get "$section.hwmode")" in
                11b|11g) band=2g ;;
                11a) band=5g ;;
            esac
        fi
        [ "$band" = "$1" ] || continue
        printf '%s\n' "$device"
        return 0
    done
    return 1
}

valid_ssid() {
    case "$1" in ''|DSP408|*[[:cntrl:]]*) return 1 ;; esac
    [ "${#1}" -le 32 ]
}

valid_channel() {
    case "$2" in ''|0*|*[!0-9]*) return 1 ;; esac
    [ "${#2}" -le 3 ] || return 1
    case "$1" in
        2g) [ "$2" -le 14 ] ;;
        5g) [ "$2" -ge 32 ] && [ "$2" -le 177 ] ;;
        *) return 1 ;;
    esac
}

valid_key() {
    case "$1" in '' ) return 0 ;; *[[:cntrl:]]*) return 1 ;; esac
    if [ "${#1}" -eq 64 ]; then
        case "$1" in *[!0-9a-fA-F]*) return 1 ;; esac
    else
        [ "${#1}" -ge 8 ] && [ "${#1}" -le 63 ]
    fi
}

add_scan_entry() {
    valid_ssid "$1" && valid_channel "$2" "$3" || return 0
    case "${4#-}" in ''|*[!0-9]*) return 0 ;; esac
    [ "${#4}" -le 4 ] || return 0
    [ "$4" -ge -256 ] && [ "$4" -le 0 ] || return 0
    json_set_namespace scan_output
    json_add_object ''
    json_add_string ssid "$1"
    json_add_string band "$2"
    json_add_int channel "$3"
    json_add_int signal "$4"
    json_add_boolean secure "$5"
    json_close_object
    json_set_namespace ''
}

scan_rpc() {
    local raw keys id name channel signal enabled versions suites
    raw=$(ubus -t 8 call iwinfo scan "{\"device\":\"$1\"}" 2>/dev/null) || return 1
    json_load "$raw" 2>/dev/null && json_select results 2>/dev/null || return 1
    json_get_keys keys
    for id in $keys; do
        json_select "$id"
        json_get_vars channel signal
        json_get_var name ssid
        if json_select encryption 2>/dev/null; then
            json_get_var enabled enabled
            case "$enabled" in
                0) add_scan_entry "$name" "$2" "$channel" "$signal" 0 ;;
                1)
                    json_get_values versions wpa
                    json_get_values suites authentication
                    case " $versions / $suites " in
                        *' 2 '*/*' psk '*) add_scan_entry "$name" "$2" "$channel" "$signal" 1 ;;
                    esac ;;
            esac
            json_select ..
        fi
        json_select ..
    done
    json_select ..
}

scan_cli() {
    local raw tab name channel signal secure
    raw=$(run_local 10 iwinfo "$1" scan 2>/dev/null) || return 1
    case "$raw" in 'Scanning not possible'*) return 1 ;; esac
    tab=$(printf '\t')
    printf '%s\n' "$raw" | awk '
        /^Cell / { ssid = channel = signal = "" }
        /^ +ESSID: "/ { ssid = $0; sub(/^ +ESSID: "/, "", ssid); sub(/"$/, "", ssid) }
        /^ +Mode: .* Channel: [0-9]+$/ { channel = $NF }
        /^ +Signal: -?[0-9]+ dBm/ { signal = $2 }
        /^ +Encryption: / && ssid !~ /[[:cntrl:]]/ && ssid != "" &&
            channel != "" && signal != "" {
            if ($2 == "none") print ssid "\t" channel "\t" signal "\t0"
            else if ($0 ~ /WPA2([\/ ]|$)/ && $0 ~ /[ \/]PSK([\/ ]|$)/)
                print ssid "\t" channel "\t" signal "\t1"
        }
    ' > "$scan_file"
    while IFS="$tab" read -r name channel signal secure; do
        add_scan_entry "$name" "$2" "$channel" "$signal" "$secure"
    done < "$scan_file"
}

scan() (
    local band radio scanned=0
    load_json || { fail 'The Wi-Fi uplink JSON helper is unavailable.'; return; }
    create_state_dir || { fail 'The Wi-Fi uplink status directory is unavailable or unsafe.'; return; }
    scan_file=$(mktemp "$state_dir/scan.XXXXXX") ||
        { fail 'Could not prepare the Wi-Fi scan.'; return; }
    trap 'rm -f "$scan_file"' EXIT
    trap 'exit 1' HUP INT TERM
    json_set_namespace scan_output
    json_init
    json_add_boolean ok 1
    json_add_array networks
    json_set_namespace ''
    for band in 2g 5g; do
        radio=$(find_radio "$band") || continue
        if scan_rpc "$radio" "$band" || scan_cli "$radio" "$band"; then
            scanned=1
        fi
    done
    if [ "$scanned" = 1 ]; then
        json_set_namespace scan_output
        json_close_array
        json_dump
    else
        fail 'The Wi-Fi scan failed.'
    fi
)

no_pending_changes() {
    local package change_bytes
    for package in $packages; do
        if [ "$config_dir" = /etc/config ] && [ -e "/var/run/uci/$package" ]; then
            return 1
        fi
        change_bytes=$(set -o pipefail; live_uci changes "$package" | wc -c) || return 1
        [ "$change_bytes" -eq 0 ] || return 1
    done
}

snapshot() {
    local package
    mkdir "$job/before" "$job/candidate" "$job/delta" || return 1
    for package in $packages; do
        [ -f "$config_dir/$package" ] && [ ! -L "$config_dir/$package" ] &&
            cp -p "$config_dir/$package" "$job/before/$package" &&
            cp -p "$job/before/$package" "$job/candidate/$package" || return 1
    done
}

# UCI uses the same single-quote escaping in its own output. The value is
# passed through shell builtins only, including when it is a passphrase.
emit_set() {
    local value=$2
    printf "set %s='" "$1"
    while [ "${value#*\'}" != "$value" ]; do
        printf '%s%s' "${value%%\'*}" "'\''"
        value=${value#*\'}
    done
    printf "%s'\n" "$value"
}

emit_restore() {
    if [ "$2" = missing ]; then
        printf 'delete %s\n' "$1"
    else
        emit_set "$1" "$2"
    fi
}

managed_or_absent() {
    local section
    for section in $sections; do
        if candidate_uci get "$section" >/dev/null; then
            [ "$(candidate_uci get "$section.dsp408_managed")" = 1 ] || return 1
        fi
    done
}

stage() {
    local package section old_radio old_channel saved_channel radio_channel encryption=none
    local saved_disabled radio_disabled
    [ -z "$key" ] || encryption=psk2
    managed_or_absent || return 1
    old_radio=$(candidate_uci get wireless.dsp408_uplink.device)
    case "$old_radio" in *[!a-zA-Z0-9_]*) return 1 ;; esac
    old_channel=$(candidate_uci get wireless.dsp408_uplink.dsp408_channel)
    saved_channel=$(candidate_uci get wireless.dsp408_uplink.dsp408_saved_channel)
    saved_disabled=$(candidate_uci get wireless.dsp408_uplink.dsp408_saved_disabled)
    radio_channel=$(candidate_uci get "wireless.$radio.channel")
    radio_disabled=$(candidate_uci get "wireless.$radio.disabled")
    if [ "$old_radio" = "$radio" ] && [ "$radio_channel" = "$old_channel" ] &&
        [ -n "$saved_channel" ]; then
        radio_channel=$saved_channel
    fi
    if [ "$old_radio" = "$radio" ] && [ "$radio_disabled" = 0 ] &&
        [ -n "$saved_disabled" ]; then
        radio_disabled=$saved_disabled
    fi
    {
        for section in $sections; do
            if candidate_uci get "$section" >/dev/null; then
                printf 'delete %s\n' "$section"
            fi
        done
        if [ -n "$old_radio" ] && [ "$old_radio" != "$radio" ]; then
            if [ -n "$saved_channel" ] &&
                [ "$(candidate_uci get "wireless.$old_radio.channel")" = "$old_channel" ]; then
                emit_restore "wireless.$old_radio.channel" "$saved_channel"
            fi
            if [ -n "$saved_disabled" ] &&
                [ "$(candidate_uci get "wireless.$old_radio.disabled")" = 0 ]; then
                emit_restore "wireless.$old_radio.disabled" "$saved_disabled"
            fi
        fi
        cat <<'UCI'
set network.dsp_uplink=interface
set network.dsp_uplink.dsp408_managed=1
set network.dsp_uplink.proto=dhcp
set network.dsp_uplink.ipv6=0
set network.dsp_uplink.classlessroute=0
set network.dsp_uplink.metric=20
set firewall.dsp408_uplink=zone
set firewall.dsp408_uplink.dsp408_managed=1
set firewall.dsp408_uplink.name=dsp_uplink
add_list firewall.dsp408_uplink.network=dsp_uplink
add_list firewall.dsp408_uplink.device=dsp-uplink
set firewall.dsp408_uplink.input=REJECT
set firewall.dsp408_uplink.output=ACCEPT
set firewall.dsp408_uplink.forward=REJECT
set firewall.dsp408_uplink.masq=1
set firewall.dsp408_lan_uplink=forwarding
set firewall.dsp408_lan_uplink.dsp408_managed=1
set firewall.dsp408_lan_uplink.src=lan
set firewall.dsp408_lan_uplink.dest=dsp_uplink
set firewall.dsp408_lan_uplink.family=ipv4
set firewall.dsp408_dhcp=rule
set firewall.dsp408_dhcp.dsp408_managed=1
set firewall.dsp408_dhcp.name=DSP408-Allow-DHCP-Renew
set firewall.dsp408_dhcp.src=dsp_uplink
set firewall.dsp408_dhcp.proto=udp
set firewall.dsp408_dhcp.src_port=67
set firewall.dsp408_dhcp.dest_port=68
set firewall.dsp408_dhcp.family=ipv4
set firewall.dsp408_dhcp.target=ACCEPT
set wireless.dsp408_uplink=wifi-iface
set wireless.dsp408_uplink.dsp408_managed=1
set wireless.dsp408_uplink.mode=sta
set wireless.dsp408_uplink.ifname=dsp-uplink
set wireless.dsp408_uplink.network=dsp_uplink
UCI
        emit_set "wireless.$radio.channel" "$channel"
        emit_set "wireless.$radio.disabled" 0
        emit_set wireless.dsp408_uplink.dsp408_saved_channel "${radio_channel:-missing}"
        emit_set wireless.dsp408_uplink.dsp408_saved_disabled "${radio_disabled:-missing}"
        emit_set wireless.dsp408_uplink.dsp408_channel "$channel"
        emit_set wireless.dsp408_uplink.device "$radio"
        emit_set wireless.dsp408_uplink.ssid "$ssid"
        emit_set wireless.dsp408_uplink.encryption "$encryption"
        if [ -n "$key" ]; then
            emit_set wireless.dsp408_uplink.key "$key"
        fi
    } | candidate_uci batch >/dev/null 2>&1 || return 1

    # The UCI batch command can return success after individual command errors.
    [ "$(candidate_uci get network.dsp_uplink.proto)" = dhcp ] &&
        [ "$(candidate_uci get firewall.dsp408_uplink.input)" = REJECT ] &&
        [ "$(candidate_uci get firewall.dsp408_uplink.forward)" = REJECT ] &&
        [ "$(candidate_uci get firewall.dsp408_uplink.network)" = dsp_uplink ] &&
        [ "$(candidate_uci get firewall.dsp408_uplink.device)" = dsp-uplink ] &&
        [ "$(candidate_uci get firewall.dsp408_uplink.masq)" = 1 ] &&
        [ "$(candidate_uci get firewall.dsp408_lan_uplink)" = forwarding ] &&
        [ "$(candidate_uci get firewall.dsp408_lan_uplink.src)" = lan ] &&
        [ "$(candidate_uci get firewall.dsp408_lan_uplink.dest)" = dsp_uplink ] &&
        [ "$(candidate_uci get firewall.dsp408_lan_uplink.family)" = ipv4 ] &&
        [ "$(candidate_uci get firewall.dsp408_dhcp.target)" = ACCEPT ] &&
        [ "$(candidate_uci get wireless.dsp408_uplink.ifname)" = dsp-uplink ] &&
        [ "$(candidate_uci get wireless.dsp408_uplink.device)" = "$radio" ] &&
        [ "$(candidate_uci get wireless.dsp408_uplink.ssid)" = "$ssid" ] &&
        [ "$(candidate_uci get wireless.dsp408_uplink.encryption)" = "$encryption" ] &&
        [ "$(candidate_uci get wireless.dsp408_uplink.key)" = "$key" ] &&
        [ "$(candidate_uci get "wireless.$radio.channel")" = "$channel" ] || return 1
    for package in $packages; do
        candidate_uci commit "$package" || return 1
    done
    chmod 600 "$job/candidate/wireless"
}

replace_config() {
    local source=$1 package=$2 tmp
    tmp=$(mktemp "$config_dir/.dsp408-$package.XXXXXX") || return 1
    if cp -p "$source/$package" "$tmp" && mv -f "$tmp" "$config_dir/$package"; then
        return 0
    fi
    rm -f "$tmp"
    return 1
}

apply_config() {
    local package
    no_pending_changes || return 1
    for package in $packages; do
        cmp -s "$job/before/$package" "$config_dir/$package" || return 1
        installed="$package $installed"
        replace_config "$job/candidate" "$package" || return 1
    done
    run_local 15 "$firewall_command" reload || return 2
    if [ "$had_uplink" = 1 ]; then
        # Invalidate the previous lease before bringing the new STA up.
        ubus -t 5 call network.interface.dsp_uplink down >/dev/null || return 3
    fi
    ubus -t 12 call network reload >/dev/null || return 4
    if [ "$had_uplink" = 1 ]; then
        ubus -t 5 call network.interface.dsp_uplink up >/dev/null || return 5
    fi
}

check_association() (
    local raw associated bssid
    raw=$(ubus -t 2 call iwinfo info '{"device":"dsp-uplink"}' 2>/dev/null) || return 1
    json_load "$raw" 2>/dev/null || return 1
    json_get_var associated ssid
    json_get_var bssid bssid
    [ "$associated" = "$ssid" ] || return 1
    case "$bssid" in ''|00:00:00:00:00:00|[fF][fF]:[fF][fF]:[fF][fF]:[fF][fF]:[fF][fF]:[fF][fF]) return 1 ;; esac
    printf '%s\n' "$bssid" | grep -Eq '^[[:xdigit:]][02468ACEace](:[[:xdigit:]]{2}){5}$'
)

# A stale DHCP address is rejected unless the live netifd interface is up.
# Compare both IPv4 prefixes at the less-specific prefix length.
check_lease() (
    local raw up proto l3_device keys id address mask accepted=0 result
    raw=$(ubus -t 2 call network.interface.dsp_uplink status 2>/dev/null) || return 1
    json_load "$raw" 2>/dev/null || return 1
    json_get_vars up proto l3_device
    [ "$up" = 1 ] && [ "$proto" = dhcp ] && [ "$l3_device" = dsp-uplink ] || return 1
    json_select ipv4-address 2>/dev/null || return 1
    json_get_keys keys
    for id in $keys; do
        json_select "$id"
        json_get_vars address mask
        awk -v address="$address" -v mask="$mask" 'BEGIN {
            if (split(address, octet, ".") != 4 ||
                mask !~ /^[0-9]+$/ || mask > 32) exit 1
            for (i = 1; i <= 4; i++) {
                if (octet[i] !~ /^[0-9]+$/ || octet[i] > 255) exit 1
                ip = ip * 256 + octet[i]
            }
            if (octet[1] == 0 || octet[1] == 127 || octet[1] >= 224 ||
                (octet[1] == 169 && octet[2] == 254)) exit 1
            block = 1
            for (i = mask < 24 ? mask : 24; i < 32; i++) block *= 2
            if (int(ip / block) == int(3232235520 / block)) exit 2
        }'
        result=$?
        [ "$result" != 2 ] || return 2
        [ "$result" != 0 ] || accepted=1
        json_select ..
    done
    [ "$accepted" = 1 ] || return 1
    check_association || return 3
)

uptime_seconds() {
    local value rest
    read -r value rest < /proc/uptime
    printf '%s\n' "${value%%.*}"
}

wait_for_lease() {
    local deadline now result
    deadline=$(( $(uptime_seconds) + lease_wait ))
    while :; do
        check_lease
        result=$?
        case "$result" in 0|2) return "$result" ;; esac
        now=$(uptime_seconds)
        [ "$now" -lt "$deadline" ] || return "$result"
        sleep 1
    done
}

restore_config() {
    local package restore_ok=0
    for package in $installed; do
        if cmp -s "$job/before/$package" "$config_dir/$package"; then
            continue
        fi
        if ! cmp -s "$job/candidate/$package" "$config_dir/$package" ||
            ! replace_config "$job/before" "$package"; then
            restore_ok=1
        fi
    done
    ubus -t 5 call network reload >/dev/null || restore_ok=1
    if [ "$had_uplink" = 1 ]; then
        ubus -t 2 call network.interface.dsp_uplink up >/dev/null || restore_ok=1
    fi
    run_local 8 "$firewall_command" reload || restore_ok=1
    return "$restore_ok"
}

finish_worker() {
    local phase=$1 message=$2 recovery
    trap '' INT TERM
    if [ "$phase" != connected ] && [ -n "$installed" ]; then
        if restore_config; then
            phase=rolled-back
        else
            phase=error
            message='Could not fully restore the Wi-Fi configuration.'
            # Keep the original configs available to root while removing the draft key.
            recovery=$(mktemp -d "$state_dir/recovery.XXXXXX") &&
                mv "$job/before" "$recovery/" &&
                message="Could not fully restore the Wi-Fi configuration. Backup saved in $recovery/before."
        fi
    fi
    rm -rf "$job/candidate" "$job/delta"
    if [ "$phase" != error ] || [ -z "$installed" ]; then
        rm -rf "$job/before"
    fi
    record_phase "$phase" "$message"
}

worker() {
    local radio installed='' had_uplink activation
    trap 'rmdir "$job" 2>/dev/null' EXIT
    trap 'finish_worker error "The Wi-Fi connection attempt was canceled."; exit 1' INT TERM
    if ! no_pending_changes; then
        finish_worker error 'OpenWrt has pending configuration changes.'
        return
    fi
    radio=$(find_radio "$band") ||
        { finish_worker error 'No Wi-Fi radio found for this band.'; return; }
    had_uplink=$(live_uci get network.dsp_uplink.dsp408_managed)
    if ! snapshot || ! stage; then
        finish_worker error 'Could not prepare the Wi-Fi configuration.'
        return
    fi
    unset key
    apply_config
    case "$?" in
        0) activation='' ;;
        1) activation='Could not apply the Wi-Fi settings.' ;;
        2) activation='Could not reload the firewall.' ;;
        3) activation='Could not stop the previous Wi-Fi uplink.' ;;
        4) activation='OpenWrt could not reload the network.' ;;
        5) activation='Could not restart the Wi-Fi uplink.' ;;
    esac
    if [ -n "$activation" ]; then
        finish_worker error "$activation"
        return
    fi
    wait_for_lease
    case "$?" in
        0) finish_worker connected 'The Wi-Fi uplink is connected.' ;;
        2) finish_worker error 'The Wi-Fi network overlaps the DSP network (192.168.0.0/24).' ;;
        3) finish_worker error 'Could not verify the connection to the selected Wi-Fi network.' ;;
        *) finish_worker error 'The Wi-Fi network did not provide an IPv4 address via DHCP.' ;;
    esac
}

connect() {
    local band ssid key channel extra
    unset key
    if ! IFS= read -r band || ! IFS= read -r ssid || ! IFS= read -r key ||
        ! IFS= read -r channel || IFS= read -r extra || [ -n "$extra" ] ||
        ! valid_ssid "$ssid" || ! valid_key "$key" || ! valid_channel "$band" "$channel"; then
        fail 'Invalid Wi-Fi credentials or channel.'
        return
    fi
    load_json || { fail 'The Wi-Fi uplink JSON helper is unavailable.'; return; }
    create_state_dir || { fail 'The Wi-Fi uplink status directory is unavailable or unsafe.'; return; }
    if ! mkdir "$job" 2>/dev/null; then
        fail 'A Wi-Fi connection attempt is already in progress.'
        return
    fi
    if ! record_phase connecting; then
        rmdir "$job"
        fail 'Could not save the Wi-Fi uplink status.'
        return
    fi
    # Ignore the CGI session hangup and detach all streams.
    trap '' HUP
    (
        exec </dev/null >/dev/null 2>&1
        worker
    ) &
    printf '{"ok":true,"phase":"connecting"}\n'
}

status() {
    local ssid phase
    if [ -e "$state_dir" ] || [ -L "$state_dir" ]; then
        safe_state_dir || { fail 'The Wi-Fi uplink status directory is unavailable or unsafe.'; return; }
    fi
    if [ -r "$state_dir/status" ]; then
        if load_json && json_load_file "$state_dir/status" &&
            json_get_vars phase ssid && [ "$phase" = connected ] && ! check_lease; then
            json_init
            json_add_boolean ok 1
            json_add_string phase error
            json_add_string ssid "$ssid"
            json_add_string message 'The Wi-Fi uplink is disconnected.'
            json_dump
        else
            cat "$state_dir/status"
        fi
    elif command -v uci >/dev/null 2>&1 &&
        [ "$(live_uci get wireless.dsp408_uplink.dsp408_managed)" = 1 ] &&
        ssid=$(live_uci get wireless.dsp408_uplink.ssid) && load_json && check_lease; then
        json_init
        json_add_boolean ok 1
        json_add_string phase connected
        json_add_string ssid "$ssid"
        json_dump
    else
        printf '{"ok":true,"phase":"idle"}\n'
    fi
}

case "${1:-}" in
    status) status ;;
    scan) scan ;;
    connect) connect ;;
    *) fail 'Unknown Wi-Fi uplink action.' ;;
esac
