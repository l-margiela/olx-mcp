// The lookahead keeps this linear: matching the id in the same pass as the closing
// bracket backtracks quadratically on an unclosed tag that repeats the id.
const CONFIG_SCRIPT_OPEN = /<script\b(?=[^<>]*\sid=["']olx-init-config["'])[^<>]*>/i;
const STATE_ASSIGNMENT = /(?:^|[;\s])window\.__PRERENDERED_STATE__\s*=\s*(?=")/m;
const STATE_LITERAL =
  /(?:^|[;\s])window\.__PRERENDERED_STATE__\s*=\s*("(?:[^"\\\r\n]|\\.)*")\s*(?:;|$)/m;

// The navigation response still contains the configured state after hydration
// removes the script from the page. OLX serializes the state as a JSON string.
export function parseOlxState(html: string): unknown {
  const openTag = CONFIG_SCRIPT_OPEN.exec(html);
  if (!openTag) return undefined;

  const contentStart = openTag.index + openTag[0].length;
  const closeTag = /<\/script>/gi;
  closeTag.lastIndex = contentStart;
  const closeMatch = closeTag.exec(html);
  if (!closeMatch) return undefined;

  const config = html.slice(contentStart, closeMatch.index);
  try {
    const serialized = readStateLine(config) ?? readStateLiteral(config);
    return typeof serialized === 'string' ? JSON.parse(serialized) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * OLX writes the assignment on a line of its own, so the literal runs to the last
 * quote on that line. JSON.parse accepts neither an unescaped quote nor a line break
 * inside a string, so if it succeeds the guess was right. This avoids matching a
 * multi-megabyte literal with a regex, which needs tens of MB of backtracking stack
 * and throws a RangeError once the state outgrows it.
 */
function readStateLine(config: string): unknown {
  const assignment = STATE_ASSIGNMENT.exec(config);
  if (!assignment) return undefined;

  const start = assignment.index + assignment[0].length;
  const lineEnd = config.indexOf('\n', start);
  const end = config.lastIndexOf('"', lineEnd === -1 ? config.length : lineEnd) + 1;

  const statementEnd = /\s*(?:;|$)/my;
  statementEnd.lastIndex = end;
  if (!statementEnd.test(config)) return undefined;

  try {
    return JSON.parse(config.slice(start, end));
  } catch {
    return undefined;
  }
}

/** Finds the literal wherever it ends, for when other statements share its line. */
function readStateLiteral(config: string): unknown {
  const literal = STATE_LITERAL.exec(config)?.[1];
  return literal === undefined ? undefined : JSON.parse(literal);
}
