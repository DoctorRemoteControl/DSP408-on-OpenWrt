#!/bin/sh
set -eu
umask 077

base=$1
init=$2
lock=$3
archive=$4
cli_link=${5-}
cli_target="$base/dspctl"

[ -d "$base/www" ] && [ ! -L "$base" ] && [ ! -L "$base/www" ] && [ -x "$init" ]
exec 9>>"$lock.update"
if ! flock -xn 9; then
    printf '%s\n' 'Another DSP408 update holds the update lock.'
    exit 1
fi
stage="$(mktemp -d "$base/.update.XXXXXXXX")"
unpacked=
changed=0
linked=0
retire_cli=0
wlan_assets='wlan.html wlan.js wlan.css'
lock_waiter=

stop_lock_wait() {
    if [ -n "$lock_waiter" ]; then
        kill "$lock_waiter" 2>/dev/null || :
        wait "$lock_waiter" || :
        lock_waiter=
    fi
}

update_target() {
    case "$1" in
        init.dsp408) printf '%s\n' "$init" ;;
        *) printf '%s\n' "$base/$1" ;;
    esac
}

restore() {
    stopped=1
    "$init" stop >&2 || stopped=0
    while IFS= read -r file; do
        target="$(update_target "$file")"
        if [ -f "$stage/old/$file" ]; then
            if [ ! "$stage/old/$file" -ef "$target" ]; then
                mv -f "$stage/old/$file" "$target" || return
            fi
        else
            rm -f -- "$target" || return
        fi
    done < "$stage/new/UPDATE_FILES"
    for name in $wlan_assets; do
        if [ -f "$stage/retired/$name" ]; then
            mv "$stage/retired/$name" "$base/www/$name" || return
        fi
    done
    if [ "$linked" -eq 1 ]; then
        rm -f -- "$cli_link" || return
    fi
    if [ "$retire_cli" -eq 1 ] && [ -f "$stage/old/dspctl" ]; then
        mv -f "$stage/old/dspctl" "$cli_target" || return
    fi
    if [ -L "$stage/old/dspctl.link" ]; then
        mv -T "$stage/old/dspctl.link" "$cli_link" || return
    fi
    # A replacement that failed to start may also reject stop.
    if [ "$stopped" -eq 0 ]; then "$init" stop >&2 || :; fi
    "$init" start >&2
}

finish() {
    result=$?
    trap - EXIT
    trap '' HUP INT TERM PIPE
    stop_lock_wait
    if [ "$changed" -eq 1 ]; then
        # Rollback must run even if the SSH client has closed both output streams.
        if restore >&5 2>&1; then
            printf 'ROLLED_BACK\n' || :
        else
            cat "$stage/rollback.log" >&2 || :
            printf 'ROLLBACK_FAILED %s\n' "$stage" || :
            if [ -n "$unpacked" ]; then rm -rf -- "$unpacked"; fi
            exit 1
        fi
    fi
    rm -rf -- "$stage"
    if [ -n "$unpacked" ]; then rm -rf -- "$unpacked"; fi
    exit "$result"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM PIPE

mkdir -p "$stage/new/www/cgi-bin" "$stage/old/www/cgi-bin" "$stage/retired"
exec 5>"$stage/rollback.log"
unpacked="$(mktemp -d "${archive%/*}/files.XXXXXXXX")"
tar -xf "$archive" -C "$unpacked"
(
    cd "$unpacked"
    sha256sum -c SHA256SUMS >&2
)

: > "$stage/new/UPDATE_FILES"
while IFS= read -r file; do
    case "$file" in
        www/cgi-bin/dsp)
            [ -d "$base/www/cgi-bin" ] && [ ! -L "$base/www/cgi-bin" ]
            mode=755
            sh -n "$unpacked/$file"
            ;;
        www/*/*|www/initial-status.json|*[!a-zA-Z0-9/._-]*) exit 1 ;;
        init.dsp408)
            mode=755
            sh -n "$unpacked/$file"
            ;;
        usb-required) mode=600 ;;
        dsp408-info|dsp408-wlan.sh|dspctl) mode=700 ;;
        www/[a-zA-Z0-9]*) mode=644 ;;
        *) exit 1 ;;
    esac
    target="$(update_target "$file")"
    [ ! -L "$target" ]
    if [ -e "$target" ]; then
        [ -f "$target" ]
        if [ -n "$(find "$target" -prune -perm "$mode" -print)" ] && cmp -s "$unpacked/$file" "$target"; then
            continue
        fi
        # Installation replaces each file by rename, so a hard link keeps its
        # original contents and metadata without a second copy in flash.
        ln "$target" "$stage/old/$file" 2>/dev/null ||
            cp -p "$target" "$stage/old/$file"
    fi
    cp "$unpacked/$file" "$stage/new/$file"
    chmod "$mode" "$stage/new/$file"
    printf '%s\n' "$file" >> "$stage/new/UPDATE_FILES"
done < "$unpacked/UPDATE_FILES"

("$unpacked/dsp408-info" --capabilities >/dev/null)
usb_requirements="$base/usb-required"
if [ -f "$unpacked/usb-required" ]; then usb_requirements="$unpacked/usb-required"; fi
if [ -f "$usb_requirements" ] && grep -qx 1 "$usb_requirements" &&
        ! "$unpacked/dsp408-info" --help | grep -q -- '--cgi --usb-device'; then
    printf '%s\n' 'The configured USB devices require a USB-enabled DSP408 binary.' >&2
    exit 1
fi
if [ -f "$unpacked/dsp408-wlan.sh" ]; then sh -n "$unpacked/dsp408-wlan.sh"; fi
if [ -f "$unpacked/dspctl" ]; then
    sh -n "$unpacked/dspctl"
    "$unpacked/dspctl" --help >/dev/null
    if [ -n "$cli_link" ] && { [ -e "$cli_link" ] || [ -L "$cli_link" ]; }; then
        if [ ! -L "$cli_link" ] || [ "$(readlink -- "$cli_link")" != "$cli_target" ]; then
            printf 'The DSP408 command path %s is already in use.\n' "$cli_link"
            exit 1
        fi
        cli_link=
    fi
elif [ -f "$cli_target" ] && [ ! -L "$cli_target" ]; then
    retire_cli=1
else
    cli_link=
fi

lock_with_timeout() {
    # Defer interruption until the waiter PID is available for cleanup.
    interrupted=0
    trap 'interrupted=1' HUP INT TERM PIPE
    # The inherited descriptor keeps the lock in this shell after flock exits.
    (
        cancel_flock() {
            kill "$flock_pid" 2>/dev/null || :
            wait "$flock_pid" 2>/dev/null || :
            exit 1
        }
        cancelled=0
        trap 'cancelled=1' HUP INT TERM
        flock -x "$1" &
        flock_pid=$!
        trap cancel_flock HUP INT TERM
        if [ "$cancelled" -eq 1 ]; then cancel_flock; fi
        status=0
        wait "$flock_pid" || status=$?
        printf '%s\n' "$status"
    ) >&6 &
    lock_waiter=$!
    trap 'exit 1' HUP INT TERM PIPE
    if [ "$interrupted" -eq 1 ]; then exit 1; fi
    if ! IFS= read -r -t 12 status <&6; then
        stop_lock_wait
        return 1
    fi
    wait "$lock_waiter" || status=1
    lock_waiter=
    [ "$status" = 0 ]
}

mkfifo "$stage/lock-result"
exec 6<>"$stage/lock-result"
exec 8>>"$lock.manual"
if ! lock_with_timeout 8; then
    printf '%s\n' 'Stopped waiting for the DSP408 settings lock.'
    exit 1
fi
changed=1
"$init" stop >&2
exec 7>>"$lock"
if ! lock_with_timeout 7; then
    printf '%s\n' 'Stopped waiting for the DSP408 session lock after stopping the service.' >&2
    exit 1
fi
exec 6>&-
for name in $wlan_assets; do
    installed="$base/www/$name"
    if [ ! -e "$unpacked/www/$name" ] && [ ! -L "$installed" ] && [ -f "$installed" ] &&
        grep -Fq 'DSP408 C50 managed WLAN asset' "$installed"; then
        mv "$installed" "$stage/retired/$name"
    fi
done
while IFS= read -r file; do
    mv -f "$stage/new/$file" "$(update_target "$file")"
done < "$stage/new/UPDATE_FILES"
if [ "$retire_cli" -eq 1 ]; then
    if [ -n "$cli_link" ] && [ -L "$cli_link" ] && [ "$(readlink -- "$cli_link")" = "$cli_target" ]; then
        mv "$cli_link" "$stage/old/dspctl.link"
    fi
    mv "$cli_target" "$stage/old/dspctl"
elif [ -n "$cli_link" ]; then
    ln -sT "$cli_target" "$cli_link"
    linked=1
fi
"$init" start >&2

printf 'READY\n'
IFS= read -r -t 60 decision
[ "$decision" = COMMIT ]
changed=0
printf 'COMMITTED\n'
