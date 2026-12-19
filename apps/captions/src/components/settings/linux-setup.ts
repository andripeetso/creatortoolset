import { COPY_KIND, TRANSCRIBE_KIND } from "@contracts/devices";
import type { Device } from "@contracts/providers";

export const linuxWork = [
  { value: "speech", label: "Speech and copies" },
  { value: "library", label: "Media Library only" },
  { value: "editor", label: "Media Library and Editor" },
] as const;
export type LinuxWork = (typeof linuxWork)[number]["value"];

export function linuxRole(d: Pick<Device, "work" | "kinds">) {
  if (d.work?.libraryOnly) return "Media Library only";
  if (d.work) return d.work.library ? "Media Library and Editor" : "Editor";
  const speech = d.kinds?.includes(TRANSCRIBE_KIND);
  return d.kinds?.includes(COPY_KIND) ? (speech ? "Speech and copies" : "Copies") : speech ? "Speech" : null;
}

export const workDetails = {
  speech: "Transcribes speech and keeps copies of library files.",
  library: "Reads media on connected network shares and in its own cache and work folders. Can run several library jobs at once.",
  editor: "Also runs renders and other video jobs. Can read files accessible to the Linux user and runs one library job at a time.",
};

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

// Download completely before executing. A failed curl in a pipe can otherwise look like a successful install.
function command(server: string, speech: boolean, args: string[]) {
  const file = speech ? "install.sh" : "setup-linux-worker.mjs";
  const run = speech ? "sh" : "node";
  const url = quote(server + "/helper/" + file);
  return `(set -e; dir=$(mktemp -d); trap 'rm -rf -- "$dir"' EXIT; curl -fsSL ${url} -o "$dir/${file}"; ${run} "$dir/${file}" ${args.map(quote).join(" ")})`;
}

export function linuxCommand(url: string, code: string, mode: LinuxWork = "speech", version = "latest") {
  const server = new URL(url).origin;
  return mode === "speech" ? command(server, true, [server, code]) : command(server, false, ["pair", server, code, mode, version]);
}

export const changeLinuxWork = (mode: "library" | "editor", server: string, computer: string) =>
  command(server, false, ["change", server, computer, mode]);

export const updateLinuxWorker = (server: string, computer: string, version = "latest") =>
  command(server, false, ["update", server, computer, "keep", version]);

export const linuxVersionLine = (computer: Pick<Device, "workerRelease">, version?: string) => {
  if (!computer.workerRelease) return "Linux version unknown";
  const label = "Linux v" + computer.workerRelease;
  return version && version !== computer.workerRelease ? label + " · This Mac v" + version : label;
};
