// The navigation response still contains the configured state after hydration
// removes the script from the page. OLX serializes the state as a JSON string.
export function parseOlxState(html: string): unknown {
  const config = html.match(
    /<script\b[^>]*\sid=["']olx-init-config["'][^>]*>([\s\S]*?)<\/script>/i
  )?.[1];
  const stateLiteral = config?.match(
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
