// The navigation response still contains the configured state after hydration
// removes the script from the page. OLX serializes the state as a JSON string.
export function parseOlxState(html: string): unknown {
  const openTag = /<script\b[^<>]*\sid=["']olx-init-config["'][^<>]*>/i.exec(html);
  if (!openTag) return undefined;

  const contentStart = openTag.index + openTag[0].length;
  const closeTag = /<\/script>/gi;
  closeTag.lastIndex = contentStart;
  const closeMatch = closeTag.exec(html);
  if (!closeMatch) return undefined;

  const config = html.slice(contentStart, closeMatch.index);
  const stateLiteral = config.match(
    /(?:^|[;\s])window\.__PRERENDERED_STATE__\s*=\s*("(?:[^"\\\r\n]|\\.)*")\s*(?:;|$)/m
  )?.[1];
  if (!stateLiteral) return undefined;

  try {
    const serialized = JSON.parse(stateLiteral);
    return typeof serialized === 'string' ? JSON.parse(serialized) : undefined;
  } catch {
    return undefined;
  }
}
