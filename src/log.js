const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, silent: 100 });

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const write = (name, args) => {
    if (LEVELS[name] < threshold) return;
    const line = args
      .map((value) => (typeof value === 'string' ? value : inspectValue(value)))
      .join(' ')
      .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ');
    const stamp = new Date().toISOString();
    const stream = LEVELS[name] >= LEVELS.error ? process.stderr : process.stdout;
    stream.write(`${stamp} ${name.toUpperCase().padEnd(5)} ${line}\n`);
  };
  return {
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    enabled: (name) => (LEVELS[name] ?? 100) >= threshold,
  };
}

function inspectValue(value) {
  if (value instanceof Error) return value.message;
  if (value === null || typeof value !== 'object') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const silentLogger = createLogger('silent');
