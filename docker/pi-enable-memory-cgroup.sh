#!/usr/bin/env bash
# Enables the memory cgroup on Raspberry Pi OS, so Docker can enforce the
# gateway's mem_limit (the firmware boots the kernel with cgroup_disable=memory).
# Run it on the Pi, then reboot:
#   sudo bash docker/pi-enable-memory-cgroup.sh && sudo reboot
# Safe to run again. It verifies the write and restores the backup on failure.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "run it with sudo: sudo bash $0" >&2; exit 1; }

flags=(cgroup_memory=1 cgroup_enable=memory)
file=/boot/firmware/cmdline.txt
[[ -f $file ]] || file=/boot/cmdline.txt
[[ -f $file ]] || { echo "no cmdline.txt found" >&2; exit 1; }

if [[ -r /sys/fs/cgroup/cgroup.controllers ]] && grep -qw memory /sys/fs/cgroup/cgroup.controllers; then
    echo "memory cgroup is already active: nothing to do"
    exit 0
fi

# cmdline.txt must stay one line; keep it without a trailing newline, like the original.
line=$(head -n 1 "$file" | tr -d '\r\n')
missing=()
for f in "${flags[@]}"; do
    [[ " $line " == *" $f "* ]] || missing+=("$f")
done

if ((${#missing[@]})); then
    cp -p "$file" "$file.bak"
    printf '%s %s' "$line" "${missing[*]}" > "$file.new"
    mv -f "$file.new" "$file"
    sync
    for f in "${flags[@]}"; do
        if ! grep -qw -- "$f" "$file"; then
            mv -f "$file.bak" "$file"
            sync
            echo "write to $file did not stick; original restored" >&2
            exit 1
        fi
    done
    echo "added '${missing[*]}' to $file (backup: $file.bak)"
else
    echo "$file already has: ${flags[*]}"
fi
echo "reboot to apply: sudo reboot"
echo "after the reboot, 'cat /sys/fs/cgroup/cgroup.controllers' must list memory"
