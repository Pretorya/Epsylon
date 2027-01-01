import { spawnSync } from "node:child_process";
import { satisfies, valid } from "semver";

export type NpmInputs = {
  pkg: string;
  lock: string;
  node: string;
  npm: string | null;
};
export type NpmRunner = (
  inputs: NpmInputs,
  stage: "resolve" | "verify",
) => { lock: string; version: string };

// The trusted Node image gets two files over stdin and no bind mounts.
// A fresh container per call also keeps npm ci independent of resolution.
const program = `
const fs=require("node:fs");
const { execFileSync }=require("node:child_process");
const {pkg,lock,version,node,stage}=JSON.parse(fs.readFileSync(0,"utf8"));
const cwd=fs.mkdtempSync("/tmp/repair-");
process.chdir(cwd);
const npm=(...args)=>execFileSync("npm",args,{
  env:{PATH:process.env.PATH,HOME:"/tmp",npm_config_cache:"/tmp/cache"},
  timeout:420000,stdio:["ignore","pipe","ignore"],encoding:"utf8"
});
const actual=npm("--version").trim();
const matches=(actual,expected)=>!expected||actual===expected||actual.startsWith(expected+".");
if(!matches(actual,version)||!matches(process.versions.node,node))process.exit(2);
fs.writeFileSync("package.json",pkg);
fs.writeFileSync("package-lock.json",lock);
const command=stage==="resolve"?["install","--package-lock-only"]:["ci"];
npm(...command,"--ignore-scripts","--no-audit","--no-fund","--registry=https://registry.npmjs.org/");
const files=fs.readdirSync(".");
if(files.some(f=>!["package.json","package-lock.json"].includes(f)&&
  !(stage==="verify"&&f==="node_modules"&&fs.lstatSync(f).isDirectory()))) process.exit(3);
for(const f of ["package.json","package-lock.json"]){
  const stat=fs.lstatSync(f);
  if(!stat.isFile()||stat.nlink!==1)process.exit(3);
}
if(fs.readFileSync("package.json","utf8")!==pkg)process.exit(3);
process.stdout.write(JSON.stringify({version:actual,lock:fs.readFileSync("package-lock.json","utf8")}));
`;

export class NpmImageError extends Error {}

export const runNpm: NpmRunner = ({ pkg, lock, node, npm }, stage) => {
  const image = process.env.EPSYLON_NPM_IMAGE ?? `node:${node}-alpine`;
  if (!/^(?:[a-zA-Z0-9][a-zA-Z0-9._:-]*\/)*node(?::[\w.-]+)?(?:@sha256:[a-f0-9]{64})?$/.test(image))
    throw new NpmImageError();
  const {
    PATH,
    HOME,
    USERPROFILE,
    SYSTEMROOT,
    DOCKER_CONFIG,
    DOCKER_HOST,
    DOCKER_CONTEXT,
    XDG_RUNTIME_DIR,
  } = process.env;
  const env: NodeJS.ProcessEnv = {
    PATH,
    HOME,
    USERPROFILE,
    SYSTEMROOT,
    DOCKER_CONFIG,
    DOCKER_HOST,
    DOCKER_CONTEXT,
    XDG_RUNTIME_DIR,
  };
  const local = /^(?:unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/;
  if (DOCKER_HOST && !local.test(DOCKER_HOST)) throw new NpmImageError();
  const socket = spawnSync(
    "docker",
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    { env, encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  if (socket.status !== 0 || !local.test(socket.stdout.trim())) throw new NpmImageError();
  delete env.DOCKER_CONTEXT;
  env.DOCKER_HOST = socket.stdout.trim();
  const result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--pull=never",
      "--user",
      "node",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=3g",
      "--memory=4g",
      "--pids-limit=256",
      "-i",
      image,
      "node",
      "-e",
      program,
    ],
    {
      env,
      encoding: "utf8",
      input: JSON.stringify({ pkg, lock, node, version: npm, stage }),
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 480000,
    },
  );
  if (result.status === 2 || result.status === 125) throw new NpmImageError();
  if (result.status !== 0) throw Error();
  const output = JSON.parse(result.stdout);
  if (!valid(output.version) || (npm && !satisfies(output.version, npm))) throw new NpmImageError();
  return output;
};
