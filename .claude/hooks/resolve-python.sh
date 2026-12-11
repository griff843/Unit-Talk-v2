# .claude/hooks/resolve-python.sh  (sourced, not executed; WORK-2026121101)
#
# resolve_python: set the array PYTHON to a WORKING Python 3 interpreter, or
# return 1. Callers must deny (exit 2) when it returns 1.
#
# Candidates are tried in order: python3, py -3 (the Windows launcher), python.
# Each one is PROBED by running it. `command -v` alone is not enough: on Windows
# `python3` and `python` can resolve to the Microsoft Store alias stub, which
# exists on PATH but exits 49 without running anything.
resolve_python() {
  PYTHON=()
  local candidate
  for candidate in python3 "py -3" python; do
    command -v "${candidate%% *}" >/dev/null 2>&1 || continue
    # shellcheck disable=SC2086  # word-splitting "py -3" is intended
    if $candidate -c 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)' >/dev/null 2>&1; then
      read -r -a PYTHON <<<"$candidate"
      return 0
    fi
  done
  return 1
}
