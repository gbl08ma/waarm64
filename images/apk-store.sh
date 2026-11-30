# Alpine's packages for images/build.sh, from a store of our own (docs/images.md "Alpine's packages"). Sourced by the
# scripts images/build.sh runs in Alpine's containers, from the repository's root.
#
# Alpine's repositories keep only the latest build of each package, so a pinned version leaves them (the index stops
# listing it, the mirror deletes its file) and a build that reads them breaks. The store keeps what the builds took:
# $APK_STORE/<branch>/<UTC time>/{main,community}/<arch>/ holds each repository's signed APKINDEX.tar.gz as the mirror
# served it at that time and the packages fetched from it. apk resolves against every stored index (and never the live
# one), takes the packages from the store, and checks them against those signed indexes as it would a mirror's.
# A package missing from the store is fetched from the mirror once; a pin no stored index lists takes the live
# indexes into the store (a new dated directory) once, and fails if they don't list it either.
#
#   apk_add [-X repo]... pkg...        apk add, from the store (and the extra repositories, e.g. the ISO's)
#   apk_stage root dir [-X repo]... pkg...
#                                      what `apk add pkg...` needs in the system at root, copied from the store into
#                                      root/dir (indexes and packages) with root/dir/repositories listing it as seen
#                                      from root (for `chroot root apk --repositories-file dir/repositories add`)
#
# APK_STORE (default target/images/dl/apk, absolute) and APK_STORE_MIRROR (default the container's own, e.g.
# https://dl-cdn.alpinelinux.org/alpine/v3.24) can be overridden: tests/images-apk-store.sh does both.

APK_STORE=${APK_STORE:-$PWD/target/images/dl/apk}
APK_STORE_MIRROR=${APK_STORE_MIRROR:-$(sed -n '1s|/main/*$||p' /etc/apk/repositories)}

# The store's directory for this container's branch, and the repositories file of the stored indexes and $apk_x.
_apk_store_repos() {
  _as_dir=$APK_STORE/${APK_STORE_MIRROR##*/}
  _as_arch=$(apk --print-arch)
  _as_repos=/tmp/apk-store.repositories
  : > $_as_repos
  for _d in "$_as_dir"/*/main "$_as_dir"/*/community; do
    if [ -f "$_d/$_as_arch/APKINDEX.tar.gz" ]; then echo "$_d" >> $_as_repos; fi
  done
  for _x in $apk_x; do echo "$_x" >> $_as_repos; done
}

# The mirror's indexes now, into a new dated directory of the store.
_apk_store_snapshot() {
  _s=$_as_dir/$(date -u +%Y%m%dT%H%M%SZ)
  rm -rf "$_s.tmp"
  for _r in main community; do
    mkdir -p "$_s.tmp/$_r/$_as_arch"
    wget -q -O "$_s.tmp/$_r/$_as_arch/APKINDEX.tar.gz" "$APK_STORE_MIRROR/$_r/$_as_arch/APKINDEX.tar.gz" ||
      { echo "apk-store: no index from $APK_STORE_MIRROR/$_r" >&2; rm -rf "$_s.tmp"; return 1; }
  done
  mv "$_s.tmp" "$_s"
  echo "apk-store: took the live indexes of $APK_STORE_MIRROR into $_s" >&2
}

# What apk add would install into the root $_as_root ("name version" lines), resolved against the store.
_apk_store_plan() {
  apk --root "$_as_root" add --simulate --no-network --no-cache --repositories-file $_as_repos "$@" > /tmp/apk-store.plan 2>&1
}

# The repositories (store directories) whose index lists name $1 at version $2.
_apk_store_where() {
  apk policy --no-network --no-cache --repositories-file $_as_repos "$1" 2>/dev/null |
    awk -v v="  $2:" '$0 == v { f = 1; next } /^  [^ ]/ { f = 0 } f { print $1 }' | grep -F "$_as_dir/"
}

# Every package apk add "$@" needs into $_as_root, in the store; the plan in /tmp/apk-store.plan.
_apk_store_ensure() {
  _apk_store_repos
  mkdir -p "$_as_dir"
  if ! _apk_store_plan "$@"; then
    grep -q 'unable to select' /tmp/apk-store.plan || { cat /tmp/apk-store.plan >&2; return 1; }
    _apk_store_snapshot && _apk_store_repos
    _apk_store_plan "$@" || { echo "apk-store: not in the live indexes either (a pin to bump?):" >&2; cat /tmp/apk-store.plan >&2; return 1; }
  fi
  sed -n -E 's/^\( *[0-9]+\/[0-9]+\) (Installing|Upgrading|Downgrading|Replacing|Reinstalling) ([^ ]+) \((.* -> )?([^)]+)\).*/\2 \4/p' \
    /tmp/apk-store.plan > /tmp/apk-store.need
  while read -r _n _v; do
    _f=$_n-$_v.apk _have=
    for _d in $(_apk_store_where "$_n" "$_v"); do
      if [ -f "$_d/$_as_arch/$_f" ]; then _have=$_d/$_as_arch/$_f; fi
    done
    for _d in $(_apk_store_where "$_n" "$_v"); do
      if [ -f "$_d/$_as_arch/$_f" ]; then continue; fi
      if [ -n "$_have" ]; then
        ln "$_have" "$_d/$_as_arch/$_f" 2>/dev/null || cp "$_have" "$_d/$_as_arch/$_f"
      else
        wget -q -O "$_d/$_as_arch/$_f.tmp" "$APK_STORE_MIRROR/${_d##*/}/$_as_arch/$_f" ||
          { echo "apk-store: $_f is in the store's index but neither in the store nor on the mirror" >&2; rm -f "$_d/$_as_arch/$_f.tmp"; return 1; }
        mv "$_d/$_as_arch/$_f.tmp" "$_d/$_as_arch/$_f"
        _have=$_d/$_as_arch/$_f
      fi
    done
  done < /tmp/apk-store.need
}

# The leading -X options into $apk_x; the count to shift in $_as_shift.
_apk_store_x() {
  apk_x= _as_shift=0
  while [ "${1:-}" = -X ]; do
    case $2 in /*) apk_x="$apk_x $2" ;; *) apk_x="$apk_x $PWD/$2" ;; esac
    _as_shift=$((_as_shift + 2))
    shift 2
  done
}

apk_add() {
  _apk_store_x "$@"; shift $_as_shift
  _as_root=/
  _apk_store_ensure "$@" || return 1
  apk add -q --no-network --no-cache --repositories-file $_as_repos "$@"
}

apk_stage() {
  _as_root=$1 _as_stage=${2#/}; shift 2
  _apk_store_x "$@"; shift $_as_shift
  _apk_store_ensure "$@" || return 1
  mkdir -p "$_as_root/$_as_stage"
  : > "$_as_root/$_as_stage/repositories"
  for _x in $apk_x; do # an extra repository (a directory) is copied whole
    _t=$_as_stage/x/$(echo "$_x" | tr / _)
    mkdir -p "$_as_root/$_t" && cp -r "$_x/." "$_as_root/$_t/"
  done
  while read -r _d; do
    case $_d in
      "$_as_dir"/*)
        _t=$_as_stage/s/${_d#"$_as_dir"/}
        mkdir -p "$_as_root/$_t/$_as_arch"
        cp "$_d/$_as_arch/APKINDEX.tar.gz" "$_as_root/$_t/$_as_arch/"
        ;;
      *) _t=$_as_stage/x/$(echo "$_d" | tr / _) ;;
    esac
    echo "/$_t" >> "$_as_root/$_as_stage/repositories"
  done < $_as_repos
  while read -r _n _v; do
    for _d in $(_apk_store_where "$_n" "$_v"); do
      cp "$_d/$_as_arch/$_n-$_v.apk" "$_as_root/$_as_stage/s/${_d#"$_as_dir"/}/$_as_arch/"
    done
  done < /tmp/apk-store.need
}
