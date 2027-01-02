import { loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import { type Skill, skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import "@oh-my-pi/pi-coding-agent/discovery/omp-plugins";

const pkg = process.argv[2];
if (!pkg) throw new Error("Pass the unpacked package directory");
const { items } = await loadCapability<Skill>(skillCapability.id, {
  cwd: process.cwd(),
  providers: ["omp-plugins"],
  extensionRoots: {
    mode: "explicit-only",
    explicit: [pkg],
    configured: [],
    configuredLevel: "user",
  },
});
console.log(JSON.stringify(items.map((skill) => skill.path).sort()));
