import { readFileSync } from "node:fs";
import { closingIssueNumbers } from "./closing-keywords.mjs";

const token = process.env.GITHUB_TOKEN;
const repository = process.env.GITHUB_REPOSITORY;
const eventPath = process.env.GITHUB_EVENT_PATH;

if (token === undefined || token === "" || repository === undefined || eventPath === undefined) {
  console.error("GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_EVENT_PATH are required.");
  process.exit(1);
}

const event = JSON.parse(readFileSync(eventPath, "utf8"));
const failures = [];
const pulls = await mergedPulls(event, repository, token);

if (pulls.length === 0) {
  console.log("No pull request merged into dev in this push.");
}

for (const pull of pulls) {
  try {
    const numbers = await issueNumbers(pull, repository, token);
    for (const number of numbers) {
      await closeIssue(repository, token, number, pull);
    }
    if (numbers.length === 0) {
      console.log(`No closing keyword in #${pull.number}.`);
    }
  } catch (error) {
    failures.push(redact(error instanceof Error ? error.message : String(error), token));
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(failure);
  }
  process.exit(1);
}

/**
 * @param {unknown} event
 * @param {string} repository
 * @param {string} token
 */
async function mergedPulls(event, repository, token) {
  const seen = new Set();
  const pulls = [];
  for (const sha of commitShas(event)) {
    const associated = await getAll(
      `https://api.github.com/repos/${repository}/commits/${sha}/pulls?per_page=100`,
      token,
    );
    for (const pull of associated) {
      if (!isRecord(pull) || typeof pull.number !== "number" || seen.has(pull.number)) {
        continue;
      }
      const base = isRecord(pull.base) ? pull.base.ref : undefined;
      if (base !== "dev" || typeof pull.merged_at !== "string") {
        continue;
      }
      seen.add(pull.number);
      pulls.push(pull);
    }
  }
  return pulls;
}

/**
 * @param {unknown} event
 * @returns {string[]}
 */
function commitShas(event) {
  const ids = new Set();
  if (isRecord(event) && Array.isArray(event.commits)) {
    for (const commit of event.commits) {
      if (isRecord(commit) && typeof commit.id === "string" && commit.id !== "") {
        ids.add(commit.id);
      }
    }
  }
  if (isRecord(event) && isRecord(event.head_commit) && typeof event.head_commit.id === "string") {
    ids.add(event.head_commit.id);
  }
  if (ids.size === 0 && process.env.GITHUB_SHA !== undefined && process.env.GITHUB_SHA !== "") {
    ids.add(process.env.GITHUB_SHA);
  }
  return [...ids];
}

/**
 * @param {Record<string, unknown>} pull
 * @param {string} repository
 * @param {string} token
 */
async function issueNumbers(pull, repository, token) {
  const texts = [typeof pull.body === "string" ? pull.body : ""];
  const commits = await getAll(
    `https://api.github.com/repos/${repository}/pulls/${pull.number}/commits?per_page=100`,
    token,
  );
  for (const commit of commits) {
    if (!isRecord(commit) || !isRecord(commit.commit)) {
      continue;
    }
    if (typeof commit.commit.message === "string") {
      texts.push(commit.commit.message);
    }
  }
  const numbers = new Set();
  for (const text of texts) {
    for (const number of closingIssueNumbers(text, repository)) {
      numbers.add(number);
    }
  }
  return [...numbers].sort((left, right) => left - right);
}

/**
 * @param {string} repository
 * @param {string} token
 * @param {number} number
 * @param {Record<string, unknown>} pull
 */
async function closeIssue(repository, token, number, pull) {
  const issue = await getJson(`https://api.github.com/repos/${repository}/issues/${number}`, token);
  if (!isRecord(issue)) {
    throw new Error(`Issue #${number} response was not an object.`);
  }
  if (issue.pull_request !== undefined) {
    console.log(`#${number} is a pull request, left open.`);
    return;
  }
  if (issue.state !== "open") {
    console.log(`#${number} is already ${String(issue.state)}.`);
    return;
  }
  await send(`https://api.github.com/repos/${repository}/issues/${number}`, token, "PATCH", {
    state: "closed",
    state_reason: "completed",
  });
  const url = typeof pull.html_url === "string" ? pull.html_url : `#${String(pull.number)}`;
  await send(
    `https://api.github.com/repos/${repository}/issues/${number}/comments`,
    token,
    "POST",
    {
      body: `Closed because ${url} was merged into \`dev\`.`,
    },
  );
  console.log(`Closed #${number} from #${String(pull.number)}.`);
}

/**
 * @param {string} url
 * @param {string} token
 */
async function getAll(url, token) {
  const items = [];
  let next = url;
  while (next !== undefined) {
    const response = await request(next, token, "GET");
    const page = await response.json();
    if (!Array.isArray(page)) {
      throw new Error(`Expected a list from ${next}.`);
    }
    items.push(...page);
    const header = response.headers.get("link");
    next = header === null ? undefined : nextLink(header);
  }
  return items;
}

/**
 * @param {string} url
 * @param {string} token
 */
async function getJson(url, token) {
  const response = await request(url, token, "GET");
  return response.json();
}

/**
 * @param {string} url
 * @param {string} token
 * @param {string} method
 * @param {unknown} body
 */
async function send(url, token, method, body) {
  await request(url, token, method, body);
}

/**
 * @param {string} url
 * @param {string} token
 * @param {string} method
 * @param {unknown} [body]
 */
async function request(url, token, method, body) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`${method} ${url} failed (${response.status}): ${redact(detail, token)}`);
  }
  return response;
}

/**
 * @param {string} header
 * @returns {string | undefined}
 */
function nextLink(header) {
  const match = header.match(/<([^>]+)>;\s*rel="next"/);
  return match?.[1];
}

/**
 * @param {string} detail
 * @param {string} token
 */
function redact(detail, token) {
  return token === "" ? detail : detail.replaceAll(token, "[redacted]");
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
