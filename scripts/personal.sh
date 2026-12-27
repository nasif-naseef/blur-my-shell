#!/bin/sh
# Personal build of Blur my Shell.
#   scripts/personal.sh install   build this folder and install it for the current user
#   scripts/personal.sh update    merge the latest upstream changes, then install and push
# Log out and in afterwards. The build has no version number, so GNOME never replaces it with
# the released one. To go back to the release, install it again from extensions.gnome.org.
set -eu
cd "$(dirname "$0")/.."

case "${1:-}" in
    install|update) ;;
    *) sed -n '2,6s/^# \{0,1\}//p' "$0"; exit 1 ;;
esac

if [ "$1" = update ]; then
    if [ -n "$(git status --porcelain)" ]; then
        echo "Commit or stash your changes first." >&2
        exit 1
    fi
    git fetch upstream
    if ! git merge --no-edit upstream/master; then
        git merge --abort
        echo "Upstream changed the same lines as this build. Nothing was changed or installed." >&2
        exit 1
    fi
fi

command -v msgfmt >/dev/null || PATH="$PWD/scripts/personal:$PATH"
export PATH
make user-install

if [ "$1" = update ]; then
    git push origin personal
fi
echo "Installed. Log out and in to load it."
