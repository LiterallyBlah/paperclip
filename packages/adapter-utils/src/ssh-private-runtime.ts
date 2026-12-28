/**
 * The private runtime folder of a run on an SSH host: how it is made, removed,
 * and matched to its run after the server that made it has gone.
 *
 * The folder's own run id is saved in it, because nothing else links the two
 * when a server stops before it can remove the folder. The marker is removed
 * last, so a folder that was only partly removed can still be matched.
 */
const FOLDER_PREFIX = "/tmp/paperclip-ssh-runtime.";
const RUN_ID_FILE = ".paperclip-run-id";
const RESULT_PREFIX = "paperclip-ssh-runtime.v1";
const FOLDER_RE = /^\/tmp\/paperclip-ssh-runtime\.[A-Za-z0-9]+$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const RUN_ID_RE = new RegExp(`^${UUID}$`, "i");
const LISTED_RE = new RegExp(`^${RESULT_PREFIX} (/tmp/paperclip-ssh-runtime\\.[A-Za-z0-9]+) (${UUID})$`, "i");

export type SshPrivateRuntimeFolder = { directory: string; runId: string };

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export const isSshPrivateRuntimeFolder = (directory: string) => FOLDER_RE.test(directory);

function requireFolder(directory: string): string {
  if (!isSshPrivateRuntimeFolder(directory)) throw new Error("Not an SSH private runtime directory");
  return shellQuote(directory);
}

/**
 * Prints the new folder. `runId` is the one run that owns it. Pass null for a
 * folder that outlives its first run: that run's end must not remove it.
 */
export function createSshPrivateRuntimeCommand(runId: string | null): string {
  const make = `umask 077; d=$(mktemp -d ${FOLDER_PREFIX}XXXXXXXXXX) || exit 1`;
  const mark = runId && RUN_ID_RE.test(runId)
    ? `; printf '%s\\n' ${shellQuote(runId)} > "$d/${RUN_ID_FILE}" || { rm -rf -- "$d"; exit 1; }` : "";
  return `${make}${mark}; printf '%s\\n' "$d"`;
}

/**
 * A tool can leave directories without write permission, such as Go's module
 * cache, and `rm -rf` then fails. Symbolic links are never followed.
 */
export function removeSshPrivateRuntimeCommand(directory: string): string {
  const dir = requireFolder(directory);
  return [
    `[ -d ${dir} ] && [ ! -L ${dir} ] || exit 0`,
    `empty() { find ${dir} -mindepth 1 -maxdepth 1 ! -name ${RUN_ID_FILE} -exec rm -rf -- {} +; }`,
    `empty 2>/dev/null || { find ${dir} -type d ! -perm -0700 -exec chmod u+rwx {} \\; ; empty; } || exit 1`,
    `rm -rf -- ${dir}`,
  ].join("\n");
}

/** Lists this user's folders that name their run. A folder that does not is left out. */
export const LIST_SSH_PRIVATE_RUNTIMES_COMMAND = [
  `for d in ${FOLDER_PREFIX}*; do`,
  `  m="$d/${RUN_ID_FILE}"`,
  `  [ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] && [ -f "$m" ] && [ ! -L "$m" ] || continue`,
  `  printf '${RESULT_PREFIX} %s %s\\n' "$d" "$(head -c 64 "$m")"`,
  "done",
].join("\n");

export function parseSshPrivateRuntimes(stdout: string): SshPrivateRuntimeFolder[] {
  return stdout.split("\n").flatMap(line => {
    const match = LISTED_RE.exec(line);
    return match ? [{ directory: match[1]!, runId: match[2]!.toLowerCase() }] : [];
  });
}

/** Removes a listed folder. Does nothing when it no longer names the same run. */
export function removeOwnedSshPrivateRuntimeCommand(folder: SshPrivateRuntimeFolder): string {
  const dir = requireFolder(folder.directory);
  return `[ -O ${dir} ] && [ "$(head -c 64 ${dir}/${RUN_ID_FILE} 2>/dev/null)" = ${shellQuote(folder.runId)} ] || exit 0\n`
    + removeSshPrivateRuntimeCommand(folder.directory);
}
