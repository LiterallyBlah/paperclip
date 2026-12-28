/**
 * A run's copy of its workspace on an SSH host: `<runs>/<run id>/workspace`.
 *
 * The copy is removed when its sync-back is verified, or later by the server's
 * sweep. Both use the same remote check, so neither removes work that has not
 * landed in the local workspace. Four small files beside `workspace` hold what
 * that check needs, because the server that made the copy can be gone:
 *
 * - the marker is written when the upload is complete and holds the run id. A
 *   file or git object changed after it is the run's own work;
 * - the repositories record names the project repositories that were uploaded.
 *   With one or more of them, a sync-back copies nothing else from their folder;
 * - the landed record is written when a sync-back finished. Its time is the
 *   start of that sync-back, so a later change still counts as unlanded. It
 *   says if git history landed by HEAD only, or with all files;
 * - the kept record is the reason that was already reported, so that a copy
 *   which stays gives one warning and not one a day.
 */
import { PROJECT_REPOSITORIES_DIR } from "./git-workspace-sync.js";

const MARKER = ".paperclip-run-copy";
const REPOSITORIES = ".paperclip-run-repositories";
const SYNCING = ".paperclip-run-syncing";
const LANDED = ".paperclip-run-landed";
const KEPT = ".paperclip-run-kept";
const REMOVING = ".paperclip-run-removing";
/** Points at the uploaded commit, in each repository whose HEAD the sync-back lands. */
const UPLOADED_REF = "refs/paperclip/run-copy";
const RESULT_PREFIX = "paperclip-ssh-run-copy.v1";
const RUN_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const LISTED_RE = new RegExp(`^${RESULT_PREFIX} (\\d+) (${UUID})$`);

const KEPT_REASONS = {
  files: "files changed after the last sync-back or upload",
  commits: "commits that are on no remote branch and were not synced back",
  stash: "a git stash",
  beside: "files that the run left beside its workspace",
  process: "a live process uses the folder",
  unverified: "the host cannot show if a process uses the folder",
  link: "the workspace is a symbolic link",
} as const;

export type SshRunCopy = { runsDir: string; runId: string };
export type SshRunCopyRelease =
  | { state: "removed" | "absent" | "unmarked" }
  /** `reported`: an earlier check already gave this reason. */
  | { state: "kept"; reported: true }
  | { state: "kept"; reported: false; reason: string; sizeKb: number | null; process: string | null };

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export const sshRunsDir = (remoteCwd: string) => `${remoteCwd.replace(/\/+$/, "")}/.paperclip-runtime/runs`;

/** Sets the names used below. Stops unless the folder is a real one directly in `runs`. */
function openFolder({ runsDir, runId }: SshRunCopy, otherwise: string): string {
  if (!RUN_ID_RE.test(runId) || !runsDir.startsWith("/") || !runsDir.endsWith("/.paperclip-runtime/runs")) {
    throw new Error("Not an SSH run copy");
  }
  return [
    `runs=${shellQuote(runsDir)}; id=${shellQuote(runId)}; d="$runs/$id"; w="$d/workspace"`,
    `for p in "\${runs%/runs}" "$runs" "$d"; do [ -d "$p" ] && [ ! -L "$p" ] || { ${otherwise}; }; done`,
  ].join("\n");
}

/** After the upload. `repositories` are the paths in `workspace` whose HEAD is synced back; "." is the workspace. */
export function markSshRunCopyCommand(copy: SshRunCopy, repositories: string[]): string {
  const projects = repositories.filter(repository => repository !== ".");
  return [
    "set -e",
    openFolder(copy, "exit 1"),
    `rm -f -- "$d/${REPOSITORIES}" "$d/${SYNCING}" "$d/${LANDED}" "$d/${KEPT}" "$d/${MARKER}"`,
    ...repositories.map(repository => `git -C "$w"/${shellQuote(repository)} update-ref ${UPLOADED_REF} HEAD`),
    ...(projects.length > 0
      ? [`printf '%s\\n' ${projects.map(repository => shellQuote(`./${repository}`)).join(" ")} > "$d/${REPOSITORIES}"`] : []),
    `printf '%s\\n' "$id" > "$d/${MARKER}"`,
  ].join("\n");
}

/** Directly before a sync-back. */
export function startSshRunCopySyncBackCommand(copy: SshRunCopy, gitHistory: boolean): string {
  return [
    "set -e",
    openFolder(copy, "exit 1"),
    `rm -f -- "$d/${SYNCING}" "$d/${LANDED}"`,
    `printf '%s\\n' ${gitHistory ? "history" : "files"} > "$d/${SYNCING}"`,
  ].join("\n");
}

const RECORD_LANDED = `if [ -f "$d/${SYNCING}" ] && [ ! -L "$d/${SYNCING}" ]; then mv -f -- "$d/${SYNCING}" "$d/${LANDED}"; fi`;

/** After a sync-back that returned without error, for a folder that a later turn still uses. */
export function finishSshRunCopySyncBackCommand(copy: SshRunCopy): string {
  return ["set -e", openFolder(copy, "exit 1"), RECORD_LANDED].join("\n");
}

const RELEASE_SCRIPT = String.raw`
[ -O "$d" ] && [ -f "$d/${MARKER}" ] && [ ! -L "$d/${MARKER}" ] && [ "$(head -c 512 "$d/${MARKER}")" = "$id" ] || out unmarked
# Prints "kept <reason> <KiB> <process>", or only "kept" for a reason that was given before.
keep() {
  if [ ! -L "$d/${KEPT}" ] && [ "$(cat "$d/${KEPT}" 2>/dev/null)" = "$1" ]; then out kept; fi
  size=$(du -sk "$d" 2>/dev/null | cut -f1)
  rm -f -- "$d/${KEPT}"; printf '%s\n' "$1" > "$d/${KEPT}"
  out "kept $1 $size $2"
}
# A tool can leave directories without write permission, such as Go's module
# cache, and rm -rf then fails. Symbolic links are never followed.
drop() {
  [ -e "$1" ] || [ -L "$1" ] || return 0
  rm -rf -- "$1" 2>/dev/null && return 0
  find "$1" -type d ! -perm -0700 -exec chmod u+rwx {} \;
  rm -rf -- "$1" || exit 1
}
# Verified by an earlier pass that could not finish.
drop "$d/${REMOVING}"

# A process that works in the folder, runs or maps a file of it, or has one open.
[ -d /proc/self/fd ] && find / -maxdepth 0 -lname x >/dev/null 2>&1 || keep unverified
real=$(cd "$d" && pwd -P) || keep unverified
glob=$(printf '%s\n' "$real" | sed 's/[][*?\\]/\\&/g')
# The run's own last processes get a moment to stop.
for wait in 1 1 0; do
  used=$(find /proc/[0-9]*/cwd /proc/[0-9]*/exe /proc/[0-9]*/fd -maxdepth 1 \( -lname "$glob" -o -lname "$glob/*" \) -print 2>/dev/null | head -n 1)
  [ -n "$used" ] || used=$(grep -lF -- "$real/" /proc/[0-9]*/maps 2>/dev/null | head -n 1)
  [ -n "$used" ] || break
  sleep $wait
done
if [ -n "$used" ]; then
  pid=${"$"}{used#/proc/}; pid=${"$"}{pid%%/*}
  keep process "$pid $(tr -cd 'A-Za-z0-9_.:-' 2>/dev/null < "/proc/$pid/comm")"
fi

[ ! -L "$w" ] || keep link
if [ -d "$w" ]; then
  since="$d/${MARKER}"; landed=
  if [ -f "$d/${LANDED}" ] && [ ! -L "$d/${LANDED}" ]; then since="$d/${LANDED}"; landed=$(cat "$d/${LANDED}"); fi
  # The change time also shows a rename, a deletion and a file with an old saved
  # time. In .git only new objects count: reading a repository writes its index.
  # An error is output too, so a folder that cannot be read counts as changed.
  set -- -path ./.paperclip-runtime
  if [ -e "$d/${REPOSITORIES}" ]; then
    # The sync-back skips all but the uploaded repositories here.
    extra=$( (cd "$w" && find ./${PROJECT_REPOSITORIES_DIR} -path './${PROJECT_REPOSITORIES_DIR}/*' -prune -print) 2>&1 |
      grep -vxF -f "$d/${REPOSITORIES}" | head -n 1)
    [ -z "$extra" ] || keep files
    # The sync-back writes its git bundle in each repository's own runtime folder.
    set -- "$@" -o -path './${PROJECT_REPOSITORIES_DIR}/*/.paperclip-runtime' ! -path './${PROJECT_REPOSITORIES_DIR}/*/*/.paperclip-runtime'
  fi
  changed=$( (cd "$w" && find . \( "$@" \) -prune -o -cnewer "$since" \
    \( ! -path '*/.git' ! -path '*/.git/*' -o -type f -path '*/.git/*' -path '*/objects/*' \) -print) 2>&1 | head -n 1)
  [ -z "$changed" ] || keep files
  # A plain sync-back lands .git as files. Otherwise only the HEAD of a repository
  # that was uploaded lands, so other branches, stashes and clones are checked.
  # --all includes the HEAD of each linked worktree. Tags are often only fetched.
  if [ "$landed" != files ]; then
    unlanded=$( (cd "$w" && find . \( -path ./.paperclip-runtime -o -name node_modules -o -name '.scratch-*' \) -prune -o -name .git -print -prune) 2>&1 |
      while IFS= read -r entry; do
        r=${"$"}{entry%/.git}
        g() { git -C "$w/$r" "$@" 2>/dev/null; }
        # A folder that git cannot read is not proven landed.
        g rev-parse --git-dir >/dev/null || { echo commits; break; }
        if g rev-parse -q --verify refs/stash >/dev/null; then echo stash; break; fi
        if g rev-parse -q --verify ${UPLOADED_REF} >/dev/null; then
          # Without a landed record nothing has changed since the upload.
          [ -n "$landed" ] || continue
          new=$(g rev-list -n 1 --exclude='refs/tags/*' --all --not main-worktree/HEAD --remotes ${UPLOADED_REF}) || new=unknown
        else
          new=$(g rev-list -n 1 --exclude='refs/tags/*' --all --not --remotes) || new=unknown
        fi
        [ -z "$new" ] || { echo commits; break; }
      done)
    [ -z "$unlanded" ] || keep "$unlanded"
  fi
  # One rename, so that a removal that stops halfway does not look like new work.
  mv -- "$w" "$d/${REMOVING}" || exit 1
  drop "$d/${REMOVING}"
fi

# Nothing is uploaded beside the workspace, so a file there is the run's own.
beside=
for f in "$d"/* "$d"/.[!.]* "$d"/..?*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  case "${"$"}{f##*/}" in
    ${MARKER}|${REPOSITORIES}|${SYNCING}|${LANDED}|${KEPT}) continue;;
    .cache|.npm|.npm-cache|npm-cache|.pip-cache|pip-cache|go-build|go-cache|gocache|.gocache|go-mod|gomodcache|.gomodcache) drop "$f"; continue;;
    # Only Go's module cache, which always has this download folder. The rest can be the run's own source.
    go|gopath|.gopath) if [ ! -L "$f" ] && [ ! -L "$f/pkg" ] && [ ! -L "$f/pkg/mod" ] && [ -d "$f/pkg/mod/cache/download" ]; then
      drop "$f/pkg/mod"; drop "$f/pkg/sumdb"; fi;;
  esac
  if [ -z "$(find "$f" ! -type d -print 2>&1 | head -n 1)" ]; then drop "$f"; else beside=1; fi
done
[ -z "$beside" ] || keep beside
rm -f -- "$d/${REPOSITORIES}" "$d/${SYNCING}" "$d/${LANDED}" "$d/${KEPT}" "$d/${MARKER}"
# The marker stays for as long as the folder does, so that a later check finds it.
rmdir -- "$d" || { printf '%s\n' "$id" > "$d/${MARKER}"; exit 1; }
out removed`;

/**
 * Removes the folder, unless it holds work that has not landed or a live process
 * uses it. `landed`: a sync-back that `startSshRunCopySyncBackCommand` announced
 * has just returned without error.
 */
export function releaseSshRunCopyCommand(copy: SshRunCopy, landed: boolean): string {
  return [
    `out() { printf '${RESULT_PREFIX} %s\\n' "$1"; exit 0; }`,
    openFolder(copy, "out absent"),
    ...(landed ? [RECORD_LANDED] : []),
    RELEASE_SCRIPT,
  ].join("\n");
}

/** Throws when the host did not give one complete answer. */
export function parseSshRunCopyRelease(stdout: string): SshRunCopyRelease {
  const match = new RegExp(`^${RESULT_PREFIX} (removed|absent|unmarked|kept)(?: ([a-z]+) (\\d*) (.*))?\\n$`).exec(stdout);
  if (!match) throw new Error("Unexpected answer to an SSH run copy check");
  const state = match[1] as SshRunCopyRelease["state"];
  if (state !== "kept") return { state };
  const reason = KEPT_REASONS[match[2] as keyof typeof KEPT_REASONS];
  if (!reason) return { state, reported: true };
  return { state, reported: false, reason, sizeKb: match[3] ? Number(match[3]) : null, process: match[4] || null };
}

/** Lists this user's marked folders in each `runs` directory. */
export function listSshRunCopiesCommand(runsDirs: string[]): string {
  return [
    "i=0",
    `for runs in ${runsDirs.map(shellQuote).join(" ")}; do`,
    `  if [ ! -L "$runs" ] && [ ! -L "\${runs%/runs}" ]; then for d in "$runs"/*; do`,
    `    m="$d/${MARKER}"`,
    `    [ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] && [ -f "$m" ] && [ ! -L "$m" ] || continue`,
    `    [ "$(head -c 512 "$m")" = "\${d##*/}" ] && printf '${RESULT_PREFIX} %s %s\\n' "$i" "\${d##*/}"`,
    "  done; fi",
    "  i=$((i + 1))",
    "done",
    "exit 0",
  ].join("\n");
}

/** Only folders named by a run id. The folder of an ACP session has another name. */
export function parseSshRunCopies(stdout: string, runsDirs: string[]): SshRunCopy[] {
  return stdout.split("\n").flatMap(line => {
    const match = LISTED_RE.exec(line);
    const runsDir = match && runsDirs[Number(match[1])];
    return match && runsDir ? [{ runsDir, runId: match[2]! }] : [];
  });
}
