import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { creatorWorkflows } from "../apps/captions/contracts/creator-workflows.ts";

if (!process.argv[2]) throw new Error("Supply a new output directory outside the checkout.");
const out = resolve(process.argv[2]);
mkdirSync(out);
const name = "creator-toolset";
const version = "0.1.0";
const description = "Plan and revise videos, check cuts, find footage and adapt scripts with Creator Toolset.";
const homepage = "https://creatortoolset.com";
const url = "https://connect.creatortoolset.com/mcp";
const logo = "./assets/icon.png";
const connection = "Use available tools only. For work requiring a missing connection, explain once that the creator can install [Creator Toolset](https://creatortoolset.com), link their computer with Connect and sign in. If already connected, check the selected computer and available tools first. Continue with supplied material. Keep private examples within their workspace.";
function write(file, value) {
  const path = join(out, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
for (const root of ["openai", "claude/creator-toolset"]) {
  for (const flow of creatorWorkflows) {
    write(root + "/skills/" + flow.name + "/SKILL.md", [
      "---", "name: " + flow.name, "description: " + JSON.stringify(flow.description), "---", "",
      "# " + flow.title, "", flow.body, "", connection, "",
    ].join("\n"));
  }
}
write("openai/plugin.json", {
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name, version, description,
  extensions: { "com.openai": { interface: {
    displayName: "Creator Toolset", shortDescription: "Edit and review videos",
    longDescription: description + " Work from pasted notes and scripts, or connect a linked computer to use its library, workspace and Review versions.",
    category: "Productivity", capabilities: ["Interactive"], defaultPrompt: "Check the latest cut for missed Review notes.",
    websiteURL: homepage, supportURL: homepage + "/support", privacyPolicyURL: homepage + "/privacy",
    termsOfServiceURL: homepage + "/terms", logo, composerIcon: logo,
  } } },
});
mkdirSync(join(out, "openai/assets"));
copyFileSync(new URL("../apps/captions/public/icons/app-icon-1024.png", import.meta.url), join(out, "openai", logo));
write("openai/mcp.json", {
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  mcpServers: { [name]: { type: "streamable-http", url } },
});
write("claude/.claude-plugin/marketplace.json", {
  name: "creator-tools", description, owner: { name: "Creator Toolset" }, plugins: [{ name, source: "./creator-toolset", description }],
});
write("claude/creator-toolset/.claude-plugin/plugin.json", {
  name, version, description, homepage, license: "MIT", author: { name: "Creator Toolset contributors" },
  privacyPolicyUrl: homepage + "/privacy", icon: "./.claude-plugin/icon.png",
});
copyFileSync(join(out, "openai", logo), join(out, "claude/creator-toolset/.claude-plugin/icon.png"));
copyFileSync(new URL("../LICENSE", import.meta.url), join(out, "claude/creator-toolset/LICENSE"));
copyFileSync(new URL("../docs/creator-assistant.md", import.meta.url), join(out, "claude/creator-toolset/README.md"));
write("claude/creator-toolset/.mcp.json", { mcpServers: { [name]: { type: "http", url } } });
for (const target of ["openai", "claude"]) {
  const zip = join(out, name + "-" + target + ".zip");
  execFileSync("zip", ["-q", "-X", "-r", zip, "."], { cwd: join(out, target) });
  execFileSync("unzip", ["-tq", zip]);
  console.log(zip);
}
