/**
 * Issue numbers named with GitHub closing keywords.
 * GitHub only honours these keywords on the default branch. The dev workflow uses the same words.
 *
 * @param {string} text Pull request description or commit message.
 * @param {string} repository `owner/name` of this repository. Other repositories are ignored.
 * @returns {number[]}
 */
export function closingIssueNumbers(text, repository) {
  const pattern =
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+))?#(\d+)/gi;
  const wanted = repository.toLowerCase();
  const numbers = new Set();
  for (const match of stripCode(text).matchAll(pattern)) {
    const owner = match[1];
    const repo = match[2];
    if (owner !== undefined && `${owner}/${repo}`.toLowerCase() !== wanted) {
      continue;
    }
    const number = Number(match[3]);
    if (Number.isInteger(number) && number > 0) {
      numbers.add(number);
    }
  }
  return [...numbers].sort((left, right) => left - right);
}

/** Keywords inside fenced or inline code are examples, not instructions. */
function stripCode(text) {
  return text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}
