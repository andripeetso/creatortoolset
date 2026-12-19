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
// The installer comes from the server, so a released copy predating the setup UI works too.
export const changeLinuxWork = (mode: Exclude<LinuxWork, "speech">, server: string) => {
  if (!server.startsWith("https://")) return "node apps/captions/public/helper/setup-linux-worker.mjs " + mode;
  return "curl -fsSL " + quote(server + "/helper/setup-linux-worker.mjs") + " | node --input-type=module - " + mode;
};
export function linuxCommand(url: string, code: string, mode: LinuxWork = "speech") {
  const server = url.replace(/\/$/, "");
  const install = mode === "speech" ? "curl -fsSL " + quote(server + "/helper/install.sh") + " | sh -s --" : changeLinuxWork(mode, server);
  return [install, quote(server), quote(code)].join(" ");
}
