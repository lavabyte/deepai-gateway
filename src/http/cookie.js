export function requestCookie(req, name) {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || header === '') return undefined;
  let value;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    if (value !== undefined) return undefined;
    try {
      value = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      value = part.slice(index + 1).trim();
    }
  }
  return value;
}
