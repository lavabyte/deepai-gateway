export class RateLimiter {
  constructor({ limit, windowMs, maxEntries = 10_000 }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  hit(key, now = Date.now()) {
    const entry = this.entries.get(key);
    if (entry === undefined || entry.resetAt <= now) {
      if (this.entries.size >= this.maxEntries) this.evict(now);
      this.entries.set(key, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, retryAfter: 0, remaining: this.limit - 1 };
    }
    entry.count += 1;
    if (entry.count > this.limit) {
      return {
        allowed: false,
        retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
        remaining: 0,
      };
    }
    return { allowed: true, retryAfter: 0, remaining: this.limit - entry.count };
  }

  evict(now) {
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

export class ConcurrencyGate {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
  }

  tryAcquire() {
    if (this.active >= this.limit) return null;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
  }
}
