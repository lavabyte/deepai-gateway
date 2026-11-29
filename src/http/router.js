function compile(path) {
  const names = [];
  const source = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        names.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { pattern: new RegExp(`^${source}${source.endsWith('/') ? '' : '/?'}$`), names };
}

export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, path, handler) {
    const { pattern, names } = compile(path);
    this.routes.push({ method, pattern, names, handler, path });
    return this;
  }

  get(path, handler) { return this.add('GET', path, handler); }
  post(path, handler) { return this.add('POST', path, handler); }
  patch(path, handler) { return this.add('PATCH', path, handler); }
  delete(path, handler) { return this.add('DELETE', path, handler); }

  async handle(req, res, url, context) {
    const pathMatches = [];
    for (const route of this.routes) {
      const match = route.pattern.exec(url.pathname);
      if (match === null) continue;
      pathMatches.push(route);
      if (route.method !== req.method) continue;
      const params = Object.create(null);
      try {
        route.names.forEach((name, index) => {
          params[name] = decodeURIComponent(match[index + 1]);
        });
      } catch {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: { message: 'Malformed path parameter.', code: 'invalid_path' } }));
        return true;
      }
      await route.handler({ ...context, req, res, url, params });
      return true;
    }
    if (pathMatches.length > 0) {
      const allow = [...new Set(pathMatches.map((route) => route.method))].join(', ');
      res.setHeader('Allow', allow);
      res.statusCode = 405;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: { message: 'Method not allowed.', code: 'method_not_allowed' } }));
      return true;
    }
    return false;
  }
}
